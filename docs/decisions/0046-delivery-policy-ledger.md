# ADR-0046: 済んだ作業の範囲を利用者の回答から台帳に記録し、merge はラッパーが条件を確かめて行う

作業の完了範囲は、検証したユーザーの回答だけを共有の台帳へ記録する。Claude と Codex で回答の取得方法を分け、エージェントの自己申告を merge の根拠にしない。

## Status

accepted (2026-10-23)

D5 のうち必須 context の条件の一文は、2026-10-25 の Amendments で改訂した（Bot が付けた commit status もカウントする）。

## Context

Claude Code の Bash ツールの説明文には `Commit or push only when the user asks.` があり、オーダーの「片付いたら」を「PR は頼まれていない」と解釈して commit で停止することが多かった。PR berlysia/dotfiles-archive#367 で、完了した作業をどこまで進めるか（`commit` / `pr` / `merge`）を repo ごとに `.tmp/docs/CONTEXT.md` に記録する Delivery Policy を導入した。

しかし、次の 2 つの問題が残った。

- auto mode の classifier が `gh pr merge` を拒否することがあり、そのたびにユーザーが `!` で打ち直していた。拒否されるかどうかは会話の内容によって揺れた。
- 記録が、agent の Edit 1 回で書き換えられるファイルに置かれていた。

公式 docs（permission-modes、auto-mode-config）によると、`Bash(npm test)` のような狭い allow rule に一致した操作は classifier より前に判定され、classifier を通らない。つまり merge のラッパーを allow に入れると、classifier が担っていた判断をラッパー自身が持つことになる。その判断の根拠になる記録を agent が書き換えられるなら、無条件の merge 許可と変わらない。

既存の Document Workflow の承認機構は、同じ脅威にすでに対処している。`tool_response` のみを読む、`answers` を事前に埋めた質問を拒否する、台帳への Write/Edit を guard が拒否する、の 3 点である。

また、Codex の回答は AskUserQuestion の hook を通らないため、ユーザーが範囲を回答しても台帳に記録できなかった。Codex でも、実際のユーザー発言とエージェントの自己申告を区別する記録方法が必要になった。

## Decision

- **D1 台帳**: 範囲の記録は `~/.claude/state/delivery-policy/ledger.jsonl` の 1 箇所に集約し、`CONTEXT.md` の Delivery policy 区分は廃止する。1 行は `{v:1, repo, scope, at}` の形式とし、repo ごとに最後の有効な行を有効とする。順序は追記順のみで決め、`at` は表示専用とする。無効な行が 1 行でもあれば merge を停止する（範囲を狭めた記録が壊れていた場合に、古い `merge` が復活するのを防ぐためである）。無効な行はユーザーが手動で削除する。出力に出す行番号はエディタで見える物理行とする。
- **D2 ユーザーの回答だけを記録する**: Claude では、PostToolUse(AskUserQuestion) の hook が `tool_response` を再構築した質問と照合し、一致したときのみ追記する。subagent、afk のタイムアウト、自由記述、notes 付きの回答は記録しない。Codex では、質問の repo・親セッション・発行時刻・識別値・台帳の状態を保存し、その後の実ユーザー発言を実セッションの記録から確認する。指定した repo・範囲・識別値の完全な 1 行が一致した場合のみ、`sync` が一度だけ追記する。依頼は repo と親セッションのペアで管理し、再発行は同じペアのみを失効させる。台帳が変わった依頼と消費済みの回答は再適用しない。Claude の hook と Codex の CLI は、依頼の発行・消費・追記を排他制御する。
- **D3 書き込みの拒否**: guard と permissions の deny で、台帳ディレクトリ、配布先の hooks、ラッパー、`settings.json` への Write/Edit を拒否する。ラッパーの bun と CLI が読む設定および依存（global の bunfig、mise の設定と配置先、`node_modules`、`package.json`、`tsconfig.json`）も拒否対象とする。Bash は、台帳ディレクトリまたはラッパーのパスを含むコマンドについて、許可された単独の `show`・`ask`・`sync`・`land`・`merge`・`wait` の形でなければ拒否する。
- **D4 ラッパーの起動環境**: allow rule は classifier をバイパスするため、ラッパーは実行時の cwd と PATH を固定し、環境変数を許可リストで渡す。shebang は `/bin/bash` とし、最初に PATH を固定する。home は passwd から取得し、`~/.claude/hooks` に `cd` してから `env -i` で bun を起動する。Codex のセッション識別値のみを引き継ぎ、passwd home 配下の実記録と照合する。呼び出し元の `HOME` や `CODEX_HOME` で証跡の参照先を変えない。bun の `os.userInfo().homedir` は `HOME` を読むため、CLI・recorder・guard も passwd（linux は `getent`、darwin は `dscl`）から home を取得する。
- **D5 merge の条件**: 次のすべてを満たす場合のみ、`gh pr merge <N> -R <repo> --merge --match-head-commit <sha>` を実行する。
  - 台帳でその repo が `merge` である
  - 実行者が repo の owner（個人アカウント）であり、PR の author も実行者である
  - PR が OPEN であり、base が default branch、head が default branch でなく、fork からでない
  - PR の変更ファイルが保護パスに該当しない
  - 必須の context（ruleset と classic protection を合わせたもの）が 1 件以上あり、すべてが head の sha の check-run で `SUCCESS`・`NEUTRAL`・`SKIPPED` のいずれかである（commit status は gh の token で書けるためカウントしない）
  - `mergeStateStatus` が `CLEAN` である

  判定は 10 行のテーブルで順序を定め、失敗は待機より先に判定する。

- **D6 待ち方**: 1 回の呼び出しは開始から 100 秒で打ち切り、gh の各呼び出しの timeout は 10 秒と残り時間の短い方とする。Bash ツールの既定タイムアウトが 2 分であり、打ち切られると終了コードも理由も出力されないためである。`(repo, PR, head sha)` ごとに最初に待った時刻を記録し、20 分以上経過したら停止する。待機中に head の sha が変わった場合も停止する。
- **D7 保護パス**: guard と delivery-policy の実行、またはその登録に関わるファイルに触れる PR は merge せず人間へ戻す。対象は `.github/`、delivery-policy の lib・hook・CLI・ラッパー、guard と run-guard、settings と permissions の断片および統合スクリプト、hook の依存、hook を配置する設定とスクリプト（`.chezmoiscripts/`、`.chezmoiignore`、`.chezmoitemplates/`、`.chezmoiexternal*`、`mods/`）である。guard・recorder・CLI から import でたどれる証跡の読み取り処理などの依存も含める。

## 却下した代替案

- **CONTEXT.md の記録をそのまま根拠にし、GitHub 側の条件だけを検証するラッパー**: 実装は早いが、merge 可否を決める行が agent に書き換え可能なファイルに残る。ユーザーは hook が記録した承認を選択した。
- **PreToolUse の hook が `gh pr merge` を allow/deny する**: ラッパーも allow rule も増えない。しかし、hook の allow が auto mode の classifier をバイパスできるかは公式 docs で確認できなかった。
- **`merge` だけを台帳に置き、`commit` / `pr` は CONTEXT.md に残す**: 範囲の読み方が 2 段になり、食い違ったときの優先順位を決めるルールが増える。
- **PR ごとの承認**: 安全性は高いが merge のたびに質問が発生する。ユーザーは repo ごとの永続許可を選択した。
- **`--admin` / `--auto`**: 前者は保護を回避し、後者は無人の merge を予約する。
- **任意の範囲を書ける record コマンド**: 回答の出所を確認できず、エージェントの自己申告を台帳に記録できてしまう。

## Consequences

- **受け入れた限界**:
  - hook と agent は同じ OS ユーザーで動作し、sandbox がない。変数・符号化・`cd` 後の相対パスで台帳のパスを隠した Bash は防げない。
  - bun の shim、`/usr/bin/gh`、global の bunfig、mise の設定、`node_modules` を Bash で書き換える経路も防げない。ただしこれらの経路を通っても transcript には残る。
  - repo の同一性は cwd で `gh repo view` した結果で決まるため、remote を差し替えた clone では照合を偽装できる。merge の対象は `-R` と `baseRepository` の照合により、記録の repo と同一の repo に限定される。
  - `integration_id` のない必須 context（dotfiles の `status-check`）は、別の GitHub App が同じ名前の check-run を出せる状態になるとそれで満たされる。
  - 必須 check が実行するテストやスクリプトは、保護パスの外であれば PR 自身が書き換えられる。
- 台帳のパスまたはラッパーのパスを文字列に含む Bash は、`git commit -m` の本文であっても guard に拒否される。commit の本文にはこれらのパスを書かない。
- 台帳はローカルマシンにあるため、別の環境では未記録になり、環境ごとに 1 回確認される。
- Codex の実セッションを読めない場合と、sandbox が状態への書き込みを拒否した場合は記録しない。任意の `CODEX_HOME` の利用や書き込み範囲の拡大は扱わない。操作と復旧は delivery-policy スキルで案内する。
- 記録処理が異常終了してロックが残った場合は、自動で奪わず記録を停止する。競合中の処理を古いものと誤認しないためであり、稼働中の処理がないことを確認してからユーザーが復旧する。
- 台帳の `v` を上げるときは、新しいバージョンを読める CLI を先に配布し、書き込む hook を後に配布する。古い CLI は未知の `v` を無効な行として扱い、merge を停止する。
- 他プロジェクトの `.tmp/docs/CONTEXT.md` に PR berlysia/dotfiles-archive#367 の `## Delivery policy` が残っていても読まれない。
- delivery-policy 自身を変更する PR は保護パスに該当するため、このラッパーでは merge できない。人間または従来の `gh pr merge` で merge する。

## Amendments

### 2026-11-05: Codex の実ユーザー発言を回答として記録する

Claude 専用の質問 hook では Codex の回答を記録できないため、検証済みの実セッションから記録する方法を追加した。

### 2026-10-25: Bot が付けた commit status を必須の context として数える

D5 の「check-run で SUCCESS・NEUTRAL・SKIPPED のどれか。commit status は gh の token で書けるので数えない」という一文を、次のように改訂した。判定テーブルの順序、ほかの条件、終了コードは変更していない。

- `integration_id` のない必須 context は、check run に加えて、creator の型が `Bot` と完全一致する commit status でも満たせる。creator が `User` などの Bot 以外の型または null の commit status は判定にカウントしない（pass、fail、pending のいずれにもしない）。
- `integration_id` の付いた必須 context は commit status では満たさない。commit status からは投稿した App の ID を読めないためである。一致する check run が来るまで待機する。
- commit status の state は大文字に揃えて比較する。`SUCCESS` は pass、`PENDING` と `EXPECTED` は pending、`FAILURE` と `ERROR` は fail、それ以外は pending とする。
- 1 つの context について、一致する check run とカウント対象の commit status を合算する。いずれかが fail なら fail、いずれかが pending なら pending、1 件もなければ pending とする。GraphQL の `status.contexts` は context ごとに最新の 1 件のみを返す。
- 待機時の理由は次の 4 種類に分けた。
  - まだ終わっていない
  - App に固定されている
  - Bot 以外の commit status しかない
  - 報告がない

**きっかけ**: dotfiles の唯一の必須 context `status-check` は commit status であり、`status-check.yml` が `statuses: write` で付与している。本 ADR は Consequences で `status-check` を check-run として記述していたが実態と異なっていた。そのためラッパーは一度も merge できず、待機の exit 10 を繰り返した。

**creator の型をカウントする根拠**: agent が使用する gh の token は OAuth App の token（`gho_`）である。2026-10-25 にこの token で status を 1 件付与した（id 57195279968、context は `delivery-policy-creator-probe`、対象は merge 済みの commit `1e358b674d16260634f85bf383b14bf021873b0d`）。REST の `creator.type` も GraphQL の `creator.__typename` も `User`（login `berlysia`）だった。同じ commit の `status-check` は `Bot`（`github-actions`）だった。gh の token で付与した status は Bot としてカウントされないため、D5 が commit status を除外した理由は creator が Bot のものには当てはまらない。

**却下した案**:

- すべての commit status をカウントする。agent の gh の token で `success` を付与すれば merge 条件を満たせてしまう。
- creator を github-actions の Bot に限定する。限定すれば status を付与する他 App の経路は閉じられるが、最も手軽な経路（下の受け入れた限界の 1 つ目）は github-actions 名義なので閉じない。また外部 CI の App が付与する status もカウントできなくなる。
- `status-check.yml` が check run を出すように変更し、ラッパーは変更しない。dotfiles の症状は消えるが、commit status を必須にする他 repo では同じ症状が残る。

**受け入れた限界**:

- agent は SSH の push で別ブランチに `statuses: write` の workflow を置ける。その workflow は github-actions 名義で、任意の sha に任意の context の status を付与できる。PR の diff の保護パス（`.github/`）は別ブランチへの push を見ない。この経路は `checks: write` で同名の check run も作成できるため、改訂前の判定でも開いていた。閉じる手段は ruleset で workflow の変更を人間に限定することだが、未実施である（`docs/plans/workflow-push-restriction.md`）。
- 保証の強さに差がある。check run は `integration_id` で投稿元 App を固定できるが、commit status は creator の型しか見られない。そのため、commit status で満たす必須 context の保証は App に固定した check run より弱い。具体的には、投稿元 App を特定できない点と、repo に入った任意の Bot および `GITHUB_TOKEN` の workflow がカウントされる点が弱みとなる。status のみを付与できる App（`checks: write` を持たないもの）が、偽装可能な主体として新たに加わった。
- `integration_id` の付いた必須 context に commit status しか付かない repo では、20 分待って exit 12 で停止する。待機理由の文言から原因は判別できる。
- Bot の `SUCCESS` の後に User が同名の status を付与すると、最新の 1 件が User になる。ラッパーは待機し続け、20 分後に exit 12 で停止する。
- `mergeStateStatus` が `CLEAN` かどうかは、GitHub が User の status でも必須 context を満たしたとみなすため偽装対策にならない。偽装を防ぐのはラッパーの creator 判定のみである。
- 前提として、agent が使用する token は `gho_` である。GitHub App の user-to-server token（`ghu_`）で付与した status の creator は Bot になりうる。

**拡張点**: カウント対象の creator を login または `databaseId` の allowlist で絞る案があるが、現時点では導入していない。

### 2026-10-29: merge は背景の 1 回の呼び出しで check の完了まで待つ

D6 の「1 回の呼び出しは開始から 100 秒で打ち切る」を次のように改訂した。D3 の Bash 判定にも条件を 1 つ追加した。判定テーブルの順序、ほかの条件、終了コードの意味は変更していない。

- 1 回の呼び出しは、`(repo, PR, head sha)` ごとの予算である 20 分まで待機する。呼び出しの締切は開始から 23 分（予算 + 3 分）とした。
- guard は、Bash の `run_in_background` が JSON の `true` の場合のみ `merge <PR>` を通す。フォアグラウンドで呼ぶと拒否し、バックグラウンドで起動し直すよう理由文に記載する。`show` と `ask` はすぐ終わるためフォアグラウンドのまま通す。
- 待機中も台帳を 1 周ごとに読み直す。待機中に範囲を狭めた場合は次の周で停止する。
- gh の読み込みが失敗した周は 4 周連続するまで再試行する。失敗した周は待機記録を書き込まない。
- 待機中に同じ head のまま PR が merge された場合は exit 0 とする。理由文は `already merged at <sha>; merger not determined` とし、誰が merge したかは判定しない。
- signal を受けた場合は終わりの行を 1 行出力して exit 10 で終了する。

**きっかけ**: 2026-10-25 に直近に merge した PR 39 件を計測したところ、最初の check run が始まってから `status-check` が success になるまで中央値 143 秒、上位 10% で 234 秒、最大 513 秒かかった。100 秒では多くの PR が exit 10 になり、agent は merge 前に `gh pr checks` を繰り返す監視ループを Bash で独自に書いていた。

**バックグラウンドで起動する根拠**: 2026-10-29 にこの環境の Claude Code で `sleep 200` と `sleep 1260`（21 分）を `run_in_background: true` で起動した。いずれも打ち切られずに exit 0 で終了し、完了通知も届いた。21 分の方は終了まで sleep 時間より 41 秒長くかかった。原因は未調査だが締切の余裕 3 分より短い。同日に headless の Claude Code を起動して PreToolUse hook の入力を記録したところ、`"run_in_background": true` は JSON の真偽値だった。

**黙って打ち切られないことの保証**: D6 が防いでいたのは、Bash の打ち切りにより終了コードと理由が出なくなる問題である。この保証は guard の拒否が支え、バックグラウンドで打ち切られない実測がその前提となる。保証範囲は guard を通る Claude Code の Bash のみである。ユーザーが端末で直接起動する場合は対象外であり、2 分の制約もない。

**却下した案**:

- 1 回の待機を 240 秒（上位 10% の値）にし、ルールでフォアグラウンド Bash の `timeout` を 300 秒にする。上位 10% の PR では呼び直しが依然として必要になる。フォアグラウンド Bash の上限は 600 秒のため予算の 20 分にも届かない。`timeout` を付け忘れると D6 の問題が再発する。
- GitHub の auto-merge（`gh pr merge --auto`）。本 ADR が無人 merge の予約として却下した案である。予約後に台帳の範囲を狭めても merge は停止しない。
- check がすでに success ならフォアグラウンド呼び出しも通す。guard の判定時点では待機秒数が分からない。check が success のときはバックグラウンド呼び出しもすぐ終わって通知が届く。

**受け入れた差**:

- 締切（呼び出し開始から）と予算（最初に待った時刻から）の 2 つの時計を残した。gh の各呼び出しの timeout を残り時間で抑える仕組み（`DeadlineError`）が締切を前提にしているためである。この仕組みを予算の残り時間に合わせれば時計は 1 つにできる。
- 台帳の読み直しは `gh pr merge` の直前までである。読み直してから merge を起動するまでの間に狭めた範囲と、その間に届いた signal は反映されない。
- 台帳判定を待機ループ内に移したため、開始時から範囲を狭めてある場合も、停止するのは repo・viewer・最初の head を読んだ後になる。その間に gh が失敗すると exit 20 ではなく 40 になる。いずれの場合も merge は実行しない。
- 待機記録ファイルは読み込んでから書き戻す構造である。同時に書き込むと片方の記録が消えうる。消えると予算が少し延びるが、merge の条件は緩まない（`docs/plans/delivery-policy-waits-concurrency.md`）。

### 2026-10-31: 保護パスの PR は CI の後に権限プロンプトで merge する

保護パスに触れる PR の扱いを次のように改訂した。保護パス以外の PR の自動 merge、保護パス一覧、台帳形式は変更していない。

- 保護パスの判定を判定テーブルの最後に移した。check の完了まで待機し、すべての条件を満たすと終了コード 31 で終了する。CLI は保護パスの PR に対して `gh pr merge` を起動しない。必須 check の失敗と、必須 check が 0 件の repo は従来どおり 30 とする。
- 31 の結果行の形式は次のとおりである。結果行は 500 文字で切れるためコマンドを先頭に置く。ファイル名は PR が決めるデータなので、エージェントは最初の `;` より前のみを起動する。

  ```text
  delivery-policy: 31: gh pr merge <N> -R <repo> --merge --match-head-commit <sha>; base <base>; touches <保護パス>
  ```

- `permissions.ask` に次の 5 つを追加した。ユーザーの回答はその head に対する 1 回限りの判断とする。31 の後に台帳の範囲が狭まっても回答が優先する。
  - `Bash(gh pr merge *)`
  - `Bash(gh api */merge*)`
  - `Bash(gh api *mutation*)`
  - `Bash(gh api *--input*)`
  - `Bash(gh api *=@*)`
- `delivery-policy wait <PR>` を追加した。`merge` と同じループで必須 check の完了を待機し、台帳は読まず merge もしない。guard はバックグラウンド起動のみを通す。
- 同じ周の読み直しで、PR が MERGED かつ head が待機していた sha と同じなら、30 ではなく 0 で終了する。head が異なれば 11 とする。

**きっかけ**: 保護パスの PR は 30 で停止し、ユーザーの `!` が必要だった。`!` は Remote Control から使えない。PR berlysia/dotfiles-archive#528 では、CI を待つためにエージェントが `gh run watch` を独自に起動した。

**却下した案**:

- ask ルールだけを追加し、30 の後に `gh pr merge` を起動する。30 は CI を待たないため、未完了や失敗の head に対して確認が出てしまう。
- AskUserQuestion の回答を hook が `(repo, PR, sha)` で記録し、CLI が merge する。本 ADR の「agent が書けない記録を根拠にする」設計に揃い、CLI 内で条件を再検証できる。ただし recorder の拡張、記録の失効、guard の拒否と各テストが必要になる。ask ルールなら承認の記録を harness に任せられ、head の固定は `--match-head-commit` で済むため、新たな永続状態が不要である。
- 事前のオートマージ（`gh pr merge --auto`）。CI 失敗を修正して push すると予約が残り、修正内容を確認せずに merge されうる。ユーザーは CI が落ちたときの修正方法に意見を出したい。

**受け入れた差**:

- エージェントが規約を破って `gh pr merge` を起動しても、停止するのはプロンプトのみである。
- ask は文字列の形式で判定する。シェル変数やコマンド置換に隠した merge（`G=gh; "$G" pr merge 5`、`gh api graphql -f query="$(cat m.graphql)"`）は一致しない。API 形式は `Bash(gh api *)` の allow でプロンプトなしに通る。エージェントが規約を破って隠す場合に限るため、allow を読み取り専用に絞ることはしなかった。
- ファイルで渡す読み取りと `GET .../pulls/N/merge` にもプロンプトが出る。
- CLI が PR を読んだ後から merge までの間に base が変わると、head が同じなら新しい base へ merge される。新しい base の必須 check は判定していないことがある（`--match-head-commit` は head のみを固定する）。変更できるのは書き込み権限を持つ人であり、この短い間に変える理由はない。
- Remote Control の実機での表示は、この変更時点では確認していない。

### 2026-11-01: 範囲に `push` と `direct` を足し、PR なしの着地は `land` が判定する

D1 の範囲を 3 値から 5 値に拡張し、D2 の質問を 2 問にした。`land` を追加し、禁止項に例外を 1 つ追加した。D5 の merge 条件、D3 の台帳書き込み拒否、保護パス一覧は変更していない。

- **K1 台帳は 1 値のまま 5 値にする**: 値は `commit | push | pr | merge | direct` とし、行の形式と `v: 1` は変えない。古い CLI は未知の値を無効な行として扱い merge を停止する。安全側（停止）に倒れるため `v` は上げない。
- **K2 質問は 2 問にして、recorder が 1 つの範囲にまとめる**: 1 問目は到達点（`commit` / `push` / `pr` / `merge`）、2 問目は merge の方法（`via-pr` / `no-pr`）とする。`merge` と `no-pr` の組み合わせのみ `direct` になり、`merge` と `via-pr` は `merge`、ほかの到達点は 1 問目の値になる。2 問目は到達点が `merge` でなくても回答を検査する。

  AskUserQuestion の `options` は最大 4 件であり、1 問に 5 択は出せない。2 問の質問文は別の文字列とし、どちらも同じ接頭辞を持たせる。`answers` のキーが質問文なので、同じ文だと片方が消える。接頭辞が共通なので、手書きの質問は guard が拒否する。記録するのは、全体が再構築した質問と一致し、キーが 2 つで、両方の答えが選択肢の中にある場合のみとする。従来形式の 1 問の回答は記録しない。記録後の返答に範囲の値を出力する。

- **K3 `land <sha>` は判定だけを行う**: fetch も push も行わない。次の順で判定し、最初に該当した行で終了する。
  1. 台帳が読めない、または無効な行がある（40）。範囲が `direct` でない（20）。
  2. 実行者が owner でない、または organization の repo である（30）。D5 と同じ条件である。
  3. `rules/branches/<default>` を全ページ読む。許可する種類は `deletion`、`non_fast_forward`、`required_linear_history` のみとし、未知の種類も含めてほかは 30 とする。`required_signatures` は満たすか検証できないため 30 とする。種類を限定して停止する形にしないのは、`merge_queue` などを bypass で越えないためである。
  4. classic の `branches/<default>/protection` が 200 の場合、`required_pull_request_reviews`、`required_status_checks`、`restrictions` のいずれかがあるか、`required_signatures`、`required_conversation_resolution`、`lock_branch` の `enabled` が真なら 30 とする。本文が object でない、未知のキーがある、形式が読めない場合は 40 とする。404 は本文が `Branch not protected` の場合のみルールなしとみなし、ほかの 404 や 403 は 40 とする。
  5. `git remote get-url --push origin` が 1 行でない、または読めない場合は 40 とする。形式は `https://github.com/<o>/<n>`、`git@github.com:<o>/<n>`、`ssh://git@github.com/<o>/<n>`（いずれも `.git` 付き可）の完全一致のみを許可し、ほかは 40 とする。owner と name が判定した repo と異なれば 30 とする。
  6. `<sha>` が cwd の `HEAD` でなければ 30 とする。`HEAD` が branch を指さない、または default branch なら 30 とする。
  7. default branch の名前が `^[A-Za-z0-9._/-]+$` に一致しなければ 40 とする。
  8. default branch の先頭 sha のみを `branches/<default>` から読み、残りはローカルの git で判定する（未 push の `<sha>` は GitHub に存在せず compare API が使えないためである）。先頭 commit がローカルになければ 40 とする。`<sha>` が先頭の子孫でない、または同じなら 30 とする（理由に fetch と rebase を記載する）。linear history ルールがあり、先頭から `<sha>` までに親が 2 つ以上の commit があれば 30 とする。rename を分けない差分が保護パスに該当すれば 30 とし、D7 を `direct` でも守る。
  9. `git config --get-regexp` の `url.*.insteadof` と `pushinsteadof` の値のいずれかが検証した URL の先頭に一致するか、読めない場合は 40 とする。git は push 時に URL を再書き換えするため、判定した repo とは別の宛先へ送る恐れがあるためである。

  通過すると exit 32 で `delivery-policy: 32: git push --no-follow-tags --recurse-submodules=no <確かめた URL> <sha>:refs/heads/<default>` を出力する。2 つのフラグは、設定に関わらず default branch の ref のみを更新するためである。remote 名ではなく URL を書くことで、判定後に `origin` を差し替えても判定した repo へ送る。exit 0 は `merge` で「merge した」を意味するため、まだ push していないこの結果には使わない。bypass 権限の有無は見ない（bypass があっても停止するのがユーザーの決定である）。GitHub の読み取りが途中で失敗した場合は 40 とし、push の行は出力しない。

- **K4 guard は `land <40 桁の sha>` をフォアグラウンドで通す**: check を待たないためバックグラウンドを求めず、バックグラウンド起動も拒否しない。シェルのメタ文字、余分な引数、短い sha、大文字の sha は拒否する。`merge` と `wait` の判定は変えない。拒否メッセージの許可形式に `land <40 桁の sha>` を追加した。
- **K5 禁止項に、`land` が 32 を返した場合のみの例外を追加する**: 例外は 32 の結果行の `git push` を変更せずに起動することのみとする。force push、`--admin`、保護回避の禁止は変えない。`direct` でも branch protection の回避は認めない。更新先は `developer-experience.md`、`delivery-policy` の `SKILL.md`、hooks の `README` である。
- **K6 `push` は作業ブランチのみを送る**: 現在の branch を `origin` の同名 branch へ送り、PR は作成しない。現在の branch が default branch なら push しない。force は使わない。自身の repo でなければ `commit` で停止する。CLI の判定は入れず規約で定める。
- **K7 `land` が停止したら別経路に切り替えない**: 20 は `ask`、30 と 40 は理由を報告して人間へ戻す。理由が古い先頭（K3 の 8）なら、fetch・rebase・テスト・`land` からやり直す。commit はローカルの作業ブランチに残し、`pr` や `merge` へ自動切り替えしない。push が non-fast-forward で拒否されたら、rebase・テスト・`land` からやり直す。ほかの理由で拒否されたら報告して人間へ戻し、別経路も保護回避も試さない。接続切断などで成否が不明な場合は、`git ls-remote` で default branch の sha を読み、`<sha>` なら完了、異なれば人間へ戻す。

**きっかけ**: PR を作成せずに remote へ出す範囲がなく、default branch への push は規約で常に禁止だった。ユーザーは、個人 repo で PR を経由しない着地を選べるようにし、PR 必須または必須 check のルールを持つ branch では push せず人間へ戻すと決めた。対象はユーザー本人が owner の個人 repo に限る。組織 repo で直接 push してよいかを判断する材料がないため、merge の D5 と同じ条件に揃えた。

**却下した案**:

- 1 問に 5 択を出す。`options` が最大 4 件のため出せない。ルールの判定を agent の読み取りに任せると条件が実行ごとに揺れる。
- CLI が `git push` まで実行する。ラッパーは `env -i` で動作し SSH 環境がない。allow rule は classifier とプロンプトの両方をバイパスする。exit 31 で採用した「CLI は判定、起動は agent」の分担に揃えた。
- bypass 権限でルールを越えて push する。ルールを満たせない push を権限で通すと、K5 の「保護の回避は認めない」に反する。
- 台帳を到達点と取り込み方の 2 列にする。2 列の組み合わせには commit と PR なしのような意味のない組が含まれる。また `v` を上げて、台帳を読むすべてのコードを修正する必要がある。
- 結果行に `--force-with-lease=refs/heads/<default>:<判定した先頭>` を追加し、R9 を閉じる。`lib/command-parsing.ts` の force push ルール（`--force\b`）と K5 が lease も force push として扱う。この形式のみ例外にするには、ルールの分岐とテスト、K5 の例外、K7 の拒否後手順をそれぞれ追加する必要がある。R9 の発生条件は狭く、再度の force push で戻せるため、ユーザーは採用しないと決めた。

**受け入れた限界**:

- **R1**: `direct` は merge 前に CI で検証できない（作業ブランチへの push では CI が起動しないためである）。質問文に明記し、規約で `land` の前にローカルのテストを通すと定めた。壊れた commit は force push ではなく revert で戻す。
- **R2**: `land` の判定から push までの間にルールが追加されても再判定しない。bypass 権限のあるユーザーでは push が通る。間隔は数秒であり、ルールを追加するのは owner 本人である。閉じるには CLI が push するしかなく確認機会を失うため、ユーザーが 2026-11-01 に限界として受け入れた。
- **R3**: auto mode の classifier が `git push` を拒否しうる。拒否された場合は回避せず人間へ戻す。
- **R5**: 保護パスに該当する変更を含む commit は、ルールのない repo でも `direct` では着地しない（K3 の 8）。`merge` の exit 31 と異なり、permission プロンプトの経路は用意しない。その種の変更は人間へ戻す。
- **R6**: agent が `land` を飛ばして `git push` を起動した場合、停止するのは permission 確認のみで、auto mode では classifier のみとなる。ask rule は追加しない。追加しても `HEAD:master` の形をすべては拾えず、規約どおりの push にも毎回プロンプトが出てしまう。

  この経路は今回増えたものではなく、従来から規約でしか止めていない。ユーザーが 2026-11-01 に限界として受け入れ、guard の判定は追加しないと決めた。

- **R7**: この機能を戻した際、台帳に `push` または `direct` の行が残っていると、古い CLI はその行を無効な行として読む。その結果、すべての repo の merge が exit 40 で停止する。`show` が無効な行番号と修正方法を出力するため、ユーザーが該当行を手動で削除する。
- **R8**: ラッパーは `env -i` で動作するため、agent の Bash 環境の `GIT_CONFIG_*` と `~/.ssh/config` の `HostName`・`ProxyCommand` は `land` から見えない。そのため、検証した URL とは別の宛先へ送られうる。

  これらを操作できるなら `land` を飛ばした push も可能なため、R6 と同じ範囲である。別 subagent の判定でも、戻せない・深刻・頻繁のいずれにも該当せず見送った。実害が出たら再判断する。

- **R9**: `land` の判定から push までの間に default branch が祖先へ巻き戻されると、判定した先頭より前の commit が、判定した差分に入らないまま fast-forward で再着地する。ルールのない owner の repo で、owner 自身が force push した直後の数秒に限られ、もう一度 ref を動かせば戻せる。

  reviewer は欠陥としたが、別 subagent の判定は 3 条件のいずれにも該当しないとした。判断が割れたためユーザーに確認し、2026-11-01 に限界として受け入れた。この限界は ADR にのみ記載し、`SKILL.md` には書かない。

### 2026-11-07: gh 認証が閉じたら exit 13 で返し、agent は通知して作業を続ける

**背景**: ghk のロック中、gh ラッパーの exit 111 を CLI が exit 40（人間に戻す）に変換していたため、agent は停止してユーザーを待っていた。`ghk unlock` は Claude Code 内から実行できない。
**決定**: gh を呼ぶすべてのサブコマンドは、exit 111 と `gh-auth: ` の行を受けたら、merge・台帳・Codex への依頼を書き換える前に exit 13 を返す。`merge` が失敗した後の再読のみ 40 のままとする。解除は `wait-unlock`（0 / 10 / 40）で待機し、agent は AskUserQuestion を使わず PushNotification を送って作業を続ける。手順の全文は `home/dot_claude/rules/developer-experience.md` にある。
**却下した案**: 規約だけを変えて 40 の理由を照合する案は、40 の意味が条件で変わり、agent が自前のループで待機することになる。13 を `merge` / `wait` / `land` に限定する案は、ほかのサブコマンドのロックで作業が停止する。
**受け入れた限界**: repo や head を読む前の最初の gh 呼び出しでロックすると、前回の実行の待機開始記録を消せず、解除後の再実行が 12 で人間に戻りうる。理由付きで見え、再実行で回復できる。記録は `docs/plans/delivery-policy-early-lock-stale-wait-budget.md` にある。

### 2026-11-07: 必須 check の失敗を exit 33 に分け、agent が CI のログから直す

**背景**: 必須 check の失敗も exit 30（人間に戻す）だったため、ログを読めば修正できる失敗でも agent が停止していた。ほかの 30 の理由（check 未設定、PR が閉じている、owner でない）は agent が修正できない。
**決定**: `merge` と `wait` は必須 check の失敗で exit 33 を返す。agent は CI ログから失敗を基盤・既存・この PR・原因未特定に分類し、分類を仮説として扱い、push 後の CI で検証する。修正するのは自身が作成した PR のみとし、push は 2 回までとする。手順の全文は `home/dot_claude/rules/developer-experience.md` にある。
**却下した案**: 30 のまま結果行の文字列を照合して分ける案は、30 の意味が理由文言次第になり、文言を変えるとエラーも出ずに規約手順が当てはまらなくなる。
**権限を追加しない理由**: 修正して push すれば CI は再実行されるため、GitHub App に `Actions: write`（rerun）を追加する必要はない。基盤失敗の rerun はユーザーに依頼する。
