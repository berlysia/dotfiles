# ADR-0077: gh のトークンは使える範囲で分け、org を求めるのは使う org が対象のときだけにする

gh の呼び出しに渡すトークンを、App のトークン、PAT、org の OAuth の 3 つに分け、それぞれ別の agent に置く。org のロックで停止する呼び出しを、使う org（マシンごとに追跡しないファイルへ書く）が対象のものと承認した広い利用だけにするためである。使う org の private データを名指しなしで読む手段は決めない。

## Status

accepted (2026-11-09)
K1 の split の読み取りの項と、「決定しないこと」の最初の 2 項は、ADR-0088（2026-11-13）が置き換えた。

## Context

- default の PAT（public_repo）は、org の OAuth と同じ org agent に置かれ、`ghk unlock org` で一緒に入っていた。org agent がロックされていると、他人の公開 repo を読む呼び出しや、自身の repo の外での `gh api user` まで停止した。
- 2026-11-08、dotfiles-feedback が自身の repo の worktree の中でも org agent を求めて停止した。wrapper は `gh api --method GET user` の `--method` を見て、書き込みと判定していた。そのため、自身の repo での名指しなし読み取りを App のトークンに回す例外が適用されなかった。
- ghtkn の App のユーザートークンは、App を入れていない公開 repo も読める（2026-11-09、gh 2.103.2）。`user/repos` は PAT より多くの repo を返し、PAT で見える repo はすべて含む。`user/orgs` は App のトークンでは 0 件で、PAT（public_repo）では権限が足りず読めない。
- PAT は public_repo だけを持ち、他人の private repo を読めない。App のトークンも読めない。
- 使う org はマシンで違う。会社の Mac では会社の org、個人機では個人で決めた org である。扱いはどのマシンでも同じにする（ユーザーの回答、2026-11-10）。

新規にした理由: ADR-0046（delivery-policy の台帳）は gh の認証が閉じたときの待ち方を扱うが、どのトークンをどの呼び出しに渡すかを扱っていない。gh-auth の振り分けはこれまで commit の本文にしか記録がなかった。

## Decision

### K1: 読み取りの振り分け

- 対象の owner が 1 つに決まり、それが使う org なら org を使う。対象は、名指しした owner、または名指しがないときの repo を対象とするコマンドの cwd の remote である。
- 名指しも cwd の対象もない読み取りは、cwd の remote にかかわらず App のトークンを使う。`gh api user`、`gh api graphql`、`gh search`、`user/*` がこれにあたる。使う org の repo の中でも同じである（ユーザーの判断、2026-11-09）。
- 名指しと cwd の remote が食い違う読み取り（split）は、関わる owner に使う org がなければ App のトークン、あれば PAT を使う。後者は食い違うときに狭い側を取る従来の決定のままである。
- 他人の repo の読み取りは App のトークンを使う。承認済みの値があれば、従来どおり org を使う。
- 書き込みの振り分けと承認の要求は変えない。PAT の置き場だけが変わる。

### K2: `gh api` の読み取りの判定

- GraphQL 以外で、`--method` がすべて GET（大文字小文字を問わない）で、`--input` がなければ読み取りとする。gh は GET の `-f` / `-F` をクエリ文字列にして送る。
- `-F` / `--field` の値が `@` で始まるものは、path と method によらず書き込みとする。GET でも gh はファイルの中身をクエリ文字列に入れて送るため、読み取りにすると承認なしでローカルのファイルを外へ出せる。

### K3: agent は 1 種類 1 トークン

- PAT は pat agent に置く。agent は 1 つの種類のトークンだけを持ち、その種類の要求にだけ答える。種類が違う要求には `bad_kind` を返し、トークンは種類を越えて渡らない。
- pat agent は、org agent と同じ寿命の上限と core dump の無効を持つ。unit・drop-in・配備先は、org の unit と同じく AI が書き換えられない対象にする。

### K4・K5: 入れ方

- `ghk unlock mine` が ghtkn のアンロックの後に PAT を入れる。pat agent がトークンを持っていれば何もしない。PAT を入れられなくても、`ghk unlock mine` の結果は ghtkn の結果のままで、理由と次にすることを 1 行出す。
- 1 回の `ghk unlock mine` で 1Password のサインインは多くても 1 回にする。期限切れの PAT と、寿命の上限が設定と違う unit には渡さない。
- `ghk unlock org` は org の OAuth だけを扱い、PAT の項目を求めない。

### K6: 閉じた agent と lock

- 選んだ agent が閉じていれば停止して案内を出し、別の種類のトークンに切り替えない。
- `ghk lock mine` は ghtkn と pat agent を、`ghk unlock mine` と同じロックの中で両方閉じる。
- 閉じた agent が開くのを待つときは `ghk wait` を使う。停止したときの案内には、閉じていた agent に合わせた `ghk wait mine`、`ghk wait pat`、`ghk wait org` を書く。待つだけのため人の操作は不要であり、AI も background で起動できる。
- 待つ処理と `ghk status` は、agent に `peek` を送って開いているかと期限だけを受け取り、トークンの値を受け取らない。状態を見るだけの処理がトークンを持つ理由がないからである。
- `ghk wait all` は mine と org を待ち、PAT を含めない。PAT が入らなくても `ghk unlock mine` は成功する（K4）ため、含めると PAT の入らない機械で待ちが終わらない。

### K7: 使う org の一覧

- 使う org は、各マシンの `~/.config/gh-auth/orgs.json` の `orgs` に書く。値は空でない小文字の org 名の並びで、`[]` は使う org がないことを表す。`orgs` と `onePasswordAccount` のほかのキーは読まない。一覧は追跡しない。
- chezmoi は、`orgs` が未設定（`null`）で書き方の説明を添えた雛形を、配置先にないときだけ置く。以後の apply は上書きしない。
- 置き場は config.json とともに `~/.config/gh-auth/` に固定し、`XDG_CONFIG_HOME` を見ない。端末と常駐のプロセスが同じファイルを読み、AI の Edit を拒む範囲もこのファイルを覆う。
- orgs.json か config.json がない、読めない、形が違う、または `orgs` が未設定なら、gh を起動せず 113 で停止し、ファイルの path と修正方法を 1 行で出す。空の一覧を雛形にしないのは、書き忘れたマシンで使う org への AI の書き込みに承認が求められなくなるからである。
- 承認を求めることを保証するのは、呼び出し側がトークン（`GH_TOKEN`、`GITHUB_TOKEN`、`GH_ENTERPRISE_TOKEN`）を渡さない呼び出しである。トークンを渡した呼び出しは、設定を読む前に gh へそのまま渡す。
- org の OAuth の 1Password 項目は、全マシンで共通にする。トークンはアカウントの入る org のいずれにも使え、項目を分けても org を絞れない。
- gh-auth が使う 1Password のアカウントは、orgs.json の `onePasswordAccount`（アカウントの URL）に書く。書いていなければ、URL が `my.1password.com` のアカウントを使う。それもなくアカウントが 1 つだけなら、それを使う。決めたアカウントは `op` の呼び出しすべてに渡す。複数のアカウントがある機械で、毎回の選択が自動の読み込みを停止させないようにするためである。
- orgs.json がないときは、アカウントの指定もないとみなす。読めない、形が違うときは停止する。読めないまま既定に切り替えると、別のアカウントに項目を作りうるからである。

### K8: macOS での agent の寿命と後始末

- macOS では、launchd が 3 つの agent ごとに監督（`lifetime.ts`）を起動し、監督が agent を子として起動する。寿命の上限は監督が config.json の分数から守る。Linux は systemd の `RuntimeMaxSec` のままにする。
- 監督は、上限が来るか launchd から SIGTERM を受けたら、自身の process group 全体に SIGTERM を送り、10 秒後も残っていれば SIGKILL を送る。子を別の group に移さないため、監督が先に停止しても launchd が group の残りを停止する。
- plist は core dump を無効にし（`Core = 0`）、`AbandonProcessGroup` を書かず、`ExitTimeOut` を監督の猶予より長くする。`ExitTimeOut` が短いと、`bootout` で監督だけが停止し、SIGTERM を無視する子が残る。
- 寿命の上限の確認は、起こし直した job の引数（bun、`lifetime.ts`、kind）を `launchctl print` で読んで行う。読めない、違う、のどちらでもトークンを渡さない。
- 私用で、主にサーバとして使う Mac（chezmoi の `is_private_machine` が true、`mac_role` が `server`）では、3 つの agent を launchd の `user/<uid>` に登録する。それ以外の Mac では、従来どおり `gui/<uid>` に登録する。`gui/<uid>` は GUI にログインするまで存在せず、再起動後に SSH だけで使うと agent を起動できないためである。
- 登録先は、template がこの 2 つから決めた 1 つの値を使う。TypeScript とシェルは、配置された `~/.config/gh-auth/launchd-domain` を読む。読めない、または `gui` と `user` のどちらでもないときは、既定に切り替えずに停止し、トークンを渡さない。
- `user/<uid>` では、`keys unlock` と `chezmoi apply` が未登録の agent を登録する。起動時の自動登録は前提にしない。
- 登録先を移すときは、前の登録を外して消えたことを確かめてから、新しい側に登録する。消えなければ新しい側を起動しない。同じ socket を使う agent が 2 つ並ぶと、トークンを持ったまま接続できない agent が残るためである。`keys lock` は、値によらず両方の登録先を見る。
- `user/<uid>` で使う Mac では、1Password の承認を、Mac を直接使っているときは 1Password アプリに、SSH 経由のときは端末に求める。端末に求めるときは、gh-auth が呼ぶ `op` にだけ `OP_BIOMETRIC_UNLOCK_ENABLED=false` を渡し、`op account add` で加えたアカウントでサインインする。
- 直接使っているとみなすのは、画面がロックされておらず、直近 60 秒以内にキーボードかマウスの入力があり、次のどちらかを満たすときに限る。Herdr の pane の中では、sshd の下にない Herdr のクライアントがある。それ以外では、GUI セッションの中にいて `SSH_CONNECTION` がない。判定できないときは端末に求める。端末のパスワード入力にはどちらからでも答えられるが、アプリの画面には SSH から答えられないためである。入力の有無まで見るのは、Herdr には両方のクライアントが同時につながっていることがあるためである。
- `user/<uid>` の agent は、GUI からログアウトした後も、寿命の上限までトークンを持ち続けることがある。早く閉じるには `keys lock` を使う。ログアウト時に実際に残るかは未確認である。
- 実行時 dir は、Linux が `$XDG_RUNTIME_DIR/gh-auth`、macOS が `~/.cache/gh-auth/run` である。
- 実行時 dir は、mode 0700 で自身が持つ dir のときだけ使う。
- ghtkn の unlock で passphrase を書く前に ghtkn の pid を 1 つに特定し、特定できなければ書かない。
- 書いた後に停止するときは、その pid を SIGKILL し、agent を再起動して locked を確認する。LOCK を送るだけにしないのは、ghtkn の agent が接続ごとに要求を並行に処理し、処理途中の UNLOCK が後から適用されうるからである。

### 決定しないこと

- 使う org の private データを名指しなしの GraphQL や search で読む手段は決めない。要望が出たら別の ADR で決める。
- 使う org を名指しした split の読み取りを org で通すかは決めない。今回とは逆向きの変更のため、要望が出たら別の ADR で決める。
- 各 agent の寿命、1Password の待ち時間は決めない。gh-auth の実装と config で決める。

## 却下した代替案

- 差分最小案（判定の誤りだけ修正し、自身の repo での例外を広げる）: 他人の repo への書き込みが org のロックで停止し続ける。
- 1 つの agent に org と PAT を別々に入れる: `ghk unlock org` は寿命の上限を確認するために unit を再起動するため、PAT も消える。
- 使う org の repo の中の名指しなし読み取りに org を使う: `gh api user` まで org を待つ。また、GraphQL では読む先を判定できないため、承認なしで使う org 以外の private も読めてしまう。
- org が開いていれば org、閉じていれば App のトークン: 同じ `gh search` の結果がロックの状態で変わり、ユーザーはそれに気づけない。
- 追跡している一覧を、ローカルのファイルがあればその値で上書きする: ファイルを作り忘れたマシンで、追跡している一覧の org が使う org として扱われ続け、ユーザーはそれに気づけない。

## Consequences

- PAT（公開 repo への書き込みができる）は、日常の `ghk unlock mine` で開くようになった。使える範囲は公開 repo に限られ、寿命の上限で閉じる。
- R1: `user/*` の読み取りを App のトークンに移しても、PAT で読めていた結果は失われない。所属する org の一覧は、どちらのトークンでも読めない。
- R3: agent や unit を変えて適用すると、ghtkn・org・pat の 3 つが閉じる。`ghk unlock mine` と `ghk unlock org` をやり直す。
- 承認の境界は変わらない。使う org への読み取りは従来どおり承認なしで org を使い、書き込みは従来どおり承認を求める。
- 新しいマシンや apply の直後は、orgs.json の `orgs` を書くまで gh が 113 で停止する。書けば次の呼び出しから振り分けに使われ、agent の再起動は不要である。

## Amendments

### 2026-12-13: サーバとして使う私用の Mac の agent を GUI ログインなしで使えるようにした

再起動後に SSH だけで使うと `keys unlock` が失敗したため、K8 に launchd の登録先と `op` のサインイン方法を追加した。適用先を私用でサーバとして使う Mac に限ること、承認を SSH 経由なら端末に、直接なら GUI に求めることは、ユーザーの判断である。次の点は、2026-12-13 の時点で実機では未確認である。

- この変更を配置した状態での、再起動から `keys unlock` までの動作
- `user/<uid>` の ghtkn の agent がトークンを更新するときの TLS の検証
- `LimitLoadToSessionType` が `Background` の plist が、ログイン時に自動で登録されるか

### 2026-11-10: agent が開くのを待つ手段を足した

閉じた agent で停止した後、ユーザーの unlock を会話で待つしかなかったため、K6 に `ghk wait` と `peek` を追加した。

### 2026-11-11: 1Password のアカウントの選び方を足した

プライベートの Mac に 1Password のアカウントが 2 つあり、`op signin` の選択が ghtkn の passphrase と PAT の自動の読み込みを停止させた。そのため、K7 にアカウントの選び方を追加した。下の 2026-11-10 の項は配置の理由を会社の Mac だけと書いたが、プライベートの Mac でも使う。

### 2026-11-10: macOS にも配置した

会社の Mac でも gh-auth を使うため、macOS に配置し、寿命と後始末の決定を K8 に追加した。

### 2026-11-10: 使う org の一覧をマシンごとのファイルへ移した

会社の Mac と個人機で使う org が違い、一覧を追跡すると全マシンで同じ一覧になるため、K7 を追加し、本文の「会社の org」を「使う org」に修正した。振り分けと承認のルールは変えていない。

### 2026-11-09: R1 の比較の結果を反映した

`user/orgs` と `user/repos` を PAT と App のトークンで全ページ取得して比べ、Context と R1 の見立てを結果に合わせて修正した。決定は変えていない。

## References

- ADR-0046（delivery-policy の台帳）
- GitHub REST API: [List organizations for the authenticated user](https://docs.github.com/en/rest/orgs/orgs#list-organizations-for-the-authenticated-user)
