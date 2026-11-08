# ADR-0077: gh のトークンは使える範囲で分け、org を求めるのは会社の org が対象のときだけにする

gh の呼び出しに渡すトークンを、App のトークン、PAT、org の OAuth の 3 つに分け、それぞれ別の agent に置く。org のロックで止まる呼び出しを、会社の org が対象のものと承認した広い利用だけにするためである。会社の private データを名指しなしで読む手段は決めない。

## Status

accepted (2026-11-09)

## Context

- default の PAT（public_repo）は、org の OAuth と同じ org agent に置かれ、`ghk unlock org` で一緒に入っていた。org agent がロックされていると、他人の公開 repo を読む呼び出しや、自分の repo の外での `gh api user` まで止まった。
- 2026-11-08、dotfiles-feedback が自分の repo の worktree の中でも org agent を求めて止まった。wrapper は `gh api --method GET user` の `--method` を見て、書き込みと判定していた。そのため、自分の repo での名指しなし読み取りを App のトークンに回す例外が適用されなかった。
- ghtkn の App のユーザートークンは、App を入れていない公開 repo も読める（2026-11-09、gh 2.103.2）。`user/repos` は PAT より多くの repo を返し、PAT で見える repo はすべて含む。`user/orgs` は App のトークンでは 0 件で、PAT（public_repo）では権限が足りず読めない。
- PAT は public_repo だけを持ち、他人の private repo を読めない。App のトークンも読めない。

新規にした理由: ADR-0046（delivery-policy の台帳）は gh の認証が閉じたときの待ち方を扱うが、どのトークンをどの呼び出しに渡すかを扱っていない。gh-auth の振り分けはこれまで commit の本文にしか記録が無かった。

## Decision

### K1: 読み取りの振り分け

- 対象の owner が 1 つに決まり、それが会社の org なら org を使う。対象は、名指しした owner、または名指しが無いときの repo を対象とするコマンドの cwd の remote である。
- 名指しも cwd の対象も無い読み取りは、cwd の remote にかかわらず App のトークンを使う。`gh api user`、`gh api graphql`、`gh search`、`user/*` がこれにあたる。会社の repo の中でも同じである（利用者の判断、2026-11-09）。
- 名指しと cwd の remote が食い違う読み取り（split）は、関わる owner に会社の org が無ければ App のトークン、あれば PAT を使う。後者は食い違うときに狭い側を取る従来の決定のままである。
- 他人の repo の読み取りは App のトークンを使う。承認済みの値があれば、今までどおり org を使う。
- 書き込みの振り分けと承認の要求は変えない。PAT の置き場だけが変わる。

### K2: `gh api` の読み取りの判定

- GraphQL 以外で、`--method` がすべて GET（大文字小文字を問わない）で、`--input` が無ければ読み取りとする。gh は GET の `-f` / `-F` をクエリ文字列にして送る。
- `-F` / `--field` の値が `@` で始まるものは、path と method によらず書き込みとする。GET でも gh はファイルの中身をクエリ文字列に入れて送るので、読み取りにすると承認なしでローカルのファイルを外へ出せる。

### K3: agent は 1 種類 1 トークン

- PAT は pat agent に置く。agent は 1 つの種類のトークンだけを持ち、その種類の要求にだけ答える。種類が違う要求には `bad_kind` を返し、トークンは種類を越えて渡らない。
- pat agent は、org agent と同じ寿命の上限と core dump の無効を持つ。unit・drop-in・配備先は、org の unit と同じく AI が書き換えられない対象にする。

### K4・K5: 入れ方

- `ghk unlock mine` が ghtkn のアンロックの後に PAT を入れる。pat agent がトークンを持っていれば何もしない。PAT を入れられなくても、`ghk unlock mine` の結果は ghtkn の結果のままで、理由と次にすることを 1 行出す。
- 1 回の `ghk unlock mine` で 1Password のサインインは多くても 1 回にする。期限切れの PAT と、寿命の上限が設定と違う unit には渡さない。
- `ghk unlock org` は org の OAuth だけを扱い、PAT の項目を求めない。

### K6: 閉じた agent と lock

- 選んだ agent が閉じていれば止めて案内を出し、別の種類のトークンに切り替えない。
- `ghk lock mine` は ghtkn と pat agent を、`ghk unlock mine` と同じロックの中で両方閉じる。

### 決定しないこと

- 会社の private データを名指しなしの GraphQL や search で読む手段は決めない。要望が出たら別の ADR で決める。
- 会社の org を名指しした split の読み取りを org で通すかは決めない。今回とは逆向きの変更なので、要望が出たら別の ADR で決める。
- 各 agent の寿命、1Password の待ち時間は決めない。gh-auth の実装と config で決める。

## 却下した代替案

- 差分最小案（判定の誤りだけ直し、自分の repo での例外を広げる）: 他人の repo への書き込みが org のロックで止まり続ける。
- 1 つの agent に org と PAT を別々に入れる: `ghk unlock org` は寿命の上限を確かめるために unit を再起動するので、PAT も消える。
- 会社の repo の中の名指しなし読み取りに org を使う: `gh api user` まで org を待つ。また、GraphQL では読む先を判定できないので、承認なしで会社以外の private も読めてしまう。
- org が開いていれば org、閉じていれば App のトークン: 同じ `gh search` の結果がロックの状態で変わり、利用者はそれに気づけない。

## Consequences

- PAT（公開 repo への書き込みができる）は、日常の `ghk unlock mine` で開くようになった。使える範囲は公開 repo に限られ、寿命の上限で閉じる。
- R1: `user/*` の読み取りを App のトークンに移しても、PAT で読めていた結果は失われない。所属する org の一覧は、どちらのトークンでも読めない。
- R3: agent や unit を変えて適用すると、ghtkn・org・pat の 3 つが閉じる。`ghk unlock mine` と `ghk unlock org` をやり直す。
- 承認の境界は変わらない。会社の org への読み取りは従来どおり承認なしで org を使い、書き込みは従来どおり承認を求める。

## Amendments

### 2026-11-09: R1 の比較の結果を反映した

`user/orgs` と `user/repos` を PAT と App のトークンで全ページ取得して比べ、Context と R1 の見立てを結果に合わせて直した。決定は変えていない。

## References

- ADR-0046（delivery-policy の台帳）
- GitHub REST API: [List organizations for the authenticated user](https://docs.github.com/en/rest/orgs/orgs#list-organizations-for-the-authenticated-user)
