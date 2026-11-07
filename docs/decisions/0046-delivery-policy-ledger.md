# ADR-0046: 済んだ作業の範囲を利用者の回答から台帳に記録し、merge はラッパーが条件を確かめて行う

作業の完了範囲は、検証した利用者の回答だけを共有の台帳へ記録する。Claude と Codex で回答の取得方法を分け、エージェントの自己申告を merge の根拠にしない。

## Status

accepted (2026-10-23)

D5 のうち必須の context の条件の一文は、2026-10-25 の Amendments で改めた（Bot が付けた commit status も数える）。

## Context

Claude Code の Bash ツールの説明文には `Commit or push only when the user asks.` があり、オーダーの「片付いたら」を「PR は頼まれていない」と読んで commit で止まることが多かった。PR #367 で、済んだ作業をどこまで進めるか（`commit` / `pr` / `merge`）を repo ごとに `.tmp/docs/CONTEXT.md` に記録する Delivery Policy を入れた。

残った問題は 2 つある。

- auto mode の classifier は `gh pr merge` を拒否することがあり、そのたびに利用者が `!` で打ち直していた。拒否されるかどうかは会話の内容で揺れた。
- 記録は agent が Edit 1 回で書き換えられるファイルにあった。

公式 docs（permission-modes、auto-mode-config）によると、`Bash(npm test)` のような狭い allow rule に一致した操作は classifier より前に決まり、classifier を通らない。つまり merge のラッパーを allow に入れると、classifier が見ていた判断をラッパーが自分で持つことになる。その判断の根拠になる記録を agent が書けるなら、無条件の merge の許可と変わらない。

既存の Document Workflow の承認は、同じ脅威にすでに対処している。`tool_response` だけを読む、`answers` を先に埋めた質問を拒否する、台帳への Write/Edit を guard が拒否する、の 3 つである。

Codex の回答は AskUserQuestion の hook を通らず、利用者が範囲を答えても台帳に記録できなかった。Codex でも、実際の利用者発言とエージェントの自己申告を区別する記録方法が必要になった。

## Decision

- **D1 台帳**: 範囲の記録は `~/.claude/state/delivery-policy/ledger.jsonl` の 1 か所に置き、CONTEXT.md の Delivery policy 区分は廃止する。1 行は `{v:1, repo, scope, at}` で、repo ごとに最後の有効な行が効く。順序は追記の順だけで決め、`at` は表示にだけ使う。無効な行が 1 行でもあれば merge は止まる。範囲を狭めた記録が壊れていたときに、古い `merge` が生き返らないようにするためである。無効な行は利用者が手で消す。出力に出す行番号は、エディタで見える物理行とする。
- **D2 利用者の回答だけを記録する**: Claude では、PostToolUse(AskUserQuestion) の hook が `tool_response` を自分で作り直した質問と比べ、一致したときだけ追記する。subagent、afk の時間切れ、自由記述、notes 付きの回答は記録しない。Codex では、質問の repo・親セッション・発行時刻・識別値・台帳の状態を保存し、その後の実ユーザー発言を実セッションの記録から確認する。指定した repo・範囲・識別値の完全な1行が一致した場合だけ、`sync` が一度追記する。依頼は repo と親セッションの組で管理し、再発行は同じ組だけを失効させる。台帳が変わった依頼と消費済みの回答は再適用しない。Claude の hook と Codex の CLI は、依頼の発行・消費・追記を排他する。
- **D3 書き込みの拒否**: guard と permissions の deny で、台帳の dir、配布先の hooks、ラッパー、`settings.json` への Write/Edit を拒否する。ラッパーの bun と CLI が読む設定と依存（global の bunfig、mise の設定と配置先、`node_modules`、`package.json`、`tsconfig.json`）も拒否する。Bash は、台帳の dir かラッパーのパスを含むコマンドを、許可した単独の show・ask・sync・land・merge・wait の形でなければ拒否する。
- **D4 ラッパーの起動環境**: allow rule は classifier を飛ばすので、ラッパーは実行時の cwd と PATH を固定し、環境変数を許可リストで渡す。shebang は `/bin/bash` で、最初に PATH を固定する。home は passwd から取り、`~/.claude/hooks` に `cd` してから `env -i` で bun を起動する。Codex のセッション識別値だけを引き継ぎ、passwd home 配下の実記録と照合する。呼び出し元の HOME や CODEX_HOME で証跡の場所を替えない。bun の `os.userInfo().homedir` は `HOME` を読むので、CLI・recorder・guard も passwd（linux は `getent`、darwin は `dscl`）から home を取る。
- **D5 merge の条件**: 次がすべてそろったときだけ、`gh pr merge <N> -R <repo> --merge --match-head-commit <sha>` を実行する。
  - 台帳でその repo が `merge`
  - 実行者が repo の owner（個人アカウント）で、PR の author も実行者
  - PR が OPEN、base が default branch、head が default branch でなく、fork からでない
  - PR の files が保護パスに当たらない
  - 必須の context（ruleset と classic protection を合わせたもの）が 1 件以上あり、全部が head の sha の check-run で SUCCESS・NEUTRAL・SKIPPED のどれか。commit status は gh の token で書けるので数えない
  - `mergeStateStatus` が `CLEAN`

  判定は 10 行の表で順序を決め、失敗は待つより先に判定する。

- **D6 待ち方**: 1 回の呼び出しは開始から 100 秒で打ち切り、gh の各呼び出しの timeout は 10 秒と残り時間の短い方にする。Bash ツールの既定のタイムアウトが 2 分で、打ち切られると終了コードも理由も出ないためである。(repo, PR, head sha) ごとに最初に待った時刻を記録し、20 分以上たったら止める。待つ間に head の sha が変わったら止める。
- **D7 保護パス**: guard と delivery-policy の実行、またはその登録に入るファイルに触れる PR は、merge せず人間に戻す。対象は `.github/`、delivery-policy の lib・hook・CLI・ラッパー、guard と run-guard、settings と permissions の断片と統合の script、hook の依存、hook を配置する設定とスクリプト（`.chezmoiscripts/`、`.chezmoiignore`、`.chezmoitemplates/`、`.chezmoiexternal*`、`mods/`）である。guard・recorder・CLI から import でたどれる証跡の読み取り処理などの依存も含める。

## 却下した代替案

- **CONTEXT.md の記録をそのまま根拠にし、GitHub 側の条件だけを確かめるラッパー**: 作るのは早いが、merge してよいかを決める行が agent に書き換えられるファイルに残る。利用者は hook が記録した承認を選んだ。
- **PreToolUse の hook が `gh pr merge` を allow/deny する**: ラッパーも allow rule も増えない。しかし、hook の allow が auto mode の classifier を飛ばせるかは公式 docs で確かめられなかった。
- **`merge` だけを台帳に置き、`commit` / `pr` は CONTEXT.md に残す**: 範囲の読み方が 2 段になり、食い違ったときの優先順を決める規則が増える。
- **PR ごとの承認**: 強いが、merge のたびに質問が出る。利用者は repo ごとの永続の許可を選んだ。
- **`--admin` / `--auto`**: 前者は保護を回避し、後者は無人の merge を予約する。
- **任意の範囲を書ける record コマンド**: 回答の出所を確認できず、エージェントの自己申告を台帳にできてしまう。

## Consequences

- 受け入れた限界:
  - hook と agent は同じ OS ユーザーで動き、sandbox が無い。変数・符号化・`cd` の後の相対パスで台帳のパスを隠した Bash は防げない。
  - bun の shim、`/usr/bin/gh`、global の bunfig、mise の設定、`node_modules` を Bash で書き換える経路も防げない。こうした経路を通っても transcript には残る。
  - repo の同一性は cwd で `gh repo view` した結果で決まるので、remote を差し替えた clone では照合が偽れる。merge の対象は `-R` と `baseRepository` の照合で、記録の repo と同じ repo に限られる。
  - `integration_id` の無い必須の context（dotfiles の `status-check`）は、別の GitHub App が同じ名前の check-run を出せる状態になると、それで満たされる。
  - 必須の check が実行するテストや script は、保護パスの外なら PR 自身が書き換えられる。
- 台帳のパスかラッパーのパスを文字列に含む Bash は、`git commit -m` の本文であっても guard に拒否される。commit の本文にはこれらのパスを書かない。
- 台帳は手元の machine にあるので、別の環境では未記録になり、環境ごとに 1 回聞かれる。
- Codex の実セッションを読めない場合と、sandbox が状態への書き込みを拒否した場合は記録しない。任意の CODEX_HOME の利用や書き込み範囲の拡大は扱わない。操作と復旧は delivery-policy スキルで案内する。
- 記録処理が異常終了してロックが残った場合は、自動で奪わず記録を止める。競合した処理を古いものと誤認しないためであり、稼働中の処理が無いと確認してから利用者が復旧する。
- 台帳の `v` を上げるときは、新しい版を読める CLI を先に配り、書く hook を後に配る。古い CLI は未知の `v` を無効な行として扱い、merge を止める。
- 他の project の `.tmp/docs/CONTEXT.md` に PR #367 の `## Delivery policy` が残っていても、読まれない。
- delivery-policy 自身を変える PR は保護パスに当たるので、このラッパーでは merge できない。人間か従来の `gh pr merge` で merge する。

## Amendments

### 2026-11-05: Codex の実ユーザー発言を回答として記録する

Claude 専用の質問 hook では Codex の回答を記録できないため、検証済みの実セッションから記録する方法を追加した。

### 2026-10-25: Bot が付けた commit status を必須の context として数える

D5 の「check-run で SUCCESS・NEUTRAL・SKIPPED のどれか。commit status は gh の token で書けるので数えない」という一文を、次のように改めた。判定の表の順序、ほかの条件、終了コードは変えていない。

- `integration_id` の無い必須の context は、check run に加えて、creator の型が `Bot` と完全一致する commit status でも満たせる。creator が `User` などの Bot 以外の型か null の commit status は、判定に数えない（pass、fail、pending のどれにもしない）。
- `integration_id` の付いた必須の context は、commit status では満たさない。commit status からは投稿した App の ID を読めないためである。一致する check run が来るまで待つ。
- commit status の state は大文字に揃えて比べる。`SUCCESS` は pass、`PENDING` と `EXPECTED` は pending、`FAILURE` と `ERROR` は fail、それ以外は pending とする。
- 1 つの context について、一致する check run と数える commit status を合わせる。どれかが fail なら fail、どれかが pending なら pending、1 件も無ければ pending とする。GraphQL の `status.contexts` は context ごとに最新の 1 件だけを返す。
- 待つときの理由は次の 4 種類に分けた。
  - まだ終わっていない
  - App に固定されている
  - Bot 以外の commit status しか無い
  - 報告が無い

**きっかけ**: dotfiles の唯一の必須 context `status-check` は commit status だった。`status-check.yml` が `statuses: write` で付けている。この ADR は Consequences で `status-check` を check-run として書いていたが、実際とは違った。そのためラッパーは一度も merge できず、待ちの exit 10 を繰り返した。

**creator の型を数える根拠**: agent が使う gh の token は OAuth App の token（`gho_`）である。2026-10-25 にこの token で、status を 1 件付けた（id 57195279968）。context は `delivery-policy-creator-probe` である。付けた先は merge 済みの commit `1e358b674d16260634f85bf383b14bf021873b0d` である。REST の `creator.type` も GraphQL の `creator.__typename` も `User`（login `berlysia`）だった。同じ commit の `status-check` は `Bot`（`github-actions`）だった。gh の token で付けた status は、Bot として数えられない。そのため D5 が commit status を外した理由は、creator が Bot のものには当たらない。

**却下した案**:

- すべての commit status を数える。agent の gh の token で `success` を付ければ、merge の条件を満たせてしまう。
- creator を github-actions の Bot に限る。限れば、status を付けるほかの App の経路は閉じる。しかし最も手軽な経路（下の受け入れた限界の 1 つ目）は github-actions 名義なので閉じない。外部の CI の App が付ける status も数えられなくなる。
- `status-check.yml` が check run を出すように変え、ラッパーは変えない。dotfiles の症状は消えるが、commit status を必須にするほかの repo では同じ症状が残る。

**受け入れた限界**:

- agent は SSH の push で、別の branch に `statuses: write` の workflow を置ける。その workflow は github-actions 名義で、任意の sha に任意の context の status を付けられる。PR の diff の保護パス（`.github/`）は、別の branch への push を見ない。この経路は `checks: write` で同名の check run を作れるので、改める前の判定でも開いていた。閉じる手段は ruleset で workflow の変更を人間に限ることで、未実施である（`docs/plans/workflow-push-restriction.md`）。
- 保証の強さに差がある。check run は `integration_id` で投稿した App を固定できるが、commit status は creator の型しか見られない。そのため、commit status で満たす必須の context の保証は、App に固定した check run より弱い。弱さの内訳は 2 つある。投稿元の App を特定できないこと、repo に入った任意の Bot と GITHUB_TOKEN の workflow が数えられることである。status だけを付けられる App（`checks: write` を持たないもの）は、偽れる主体として新しく加わった。
- `integration_id` の付いた必須の context に commit status しか付かない repo では、20 分待って exit 12 で止まる。待ちの理由の文言で原因は分かる。
- Bot の `SUCCESS` の後に User が同名の status を付けると、最新の 1 件が User になる。ラッパーは待ち続け、20 分後に exit 12 で止まる。
- `mergeStateStatus` が `CLEAN` かどうかは、GitHub が User の status でも必須の context を満たしたと見るので、偽りへの備えにならない。偽りを防ぐのは、ラッパーの creator の判定だけである。
- 前提として、agent が手にする token は `gho_` である。GitHub App の user-to-server の token（`ghu_`）で付けた status の creator は Bot になりうる。

**拡張点**: 数える creator を login か `databaseId` の allowlist で絞る。今は入れていない。

### 2026-10-29: merge は背景の 1 回の呼び出しで check の完了まで待つ

D6 の「1 回の呼び出しは開始から 100 秒で打ち切る」を、次のように改めた。D3 の Bash の判定にも 1 つ条件を足した。判定の表の順序、ほかの条件、終了コードの意味は変えていない。

- 1 回の呼び出しは、(repo, PR, head sha) ごとの予算の 20 分まで待つ。呼び出しの締切は、開始から 23 分（予算 + 3 分）にした。
- guard は、Bash の `run_in_background` が JSON の `true` のときだけ `merge <PR>` を通す。前景で呼ぶと拒否し、背景で起動し直すよう理由文に書く。`show` と `ask` はすぐ終わるので、前景のまま通す。
- 待っている間も、台帳を 1 周ごとに読み直す。待っている間に範囲を狭めると、次の周で止まる。
- gh の読み込みが失敗した周は、4 周続くまで再試行する。失敗した周は、待ちの記録を書かない。
- 待っている間に、同じ head のまま PR が merge されたら exit 0 にする。理由文は `already merged at <sha>; merger not determined` で、誰が merge したかは判定しない。
- signal を受けたら、終わりの行を 1 行出して exit 10 で終わる。

**きっかけ**: 2026-10-25 に、直近に merge した PR 39 件を測った。最初の check run が始まってから `status-check` が success になるまでに、中央値 143 秒、上位 10% で 234 秒、最大 513 秒かかった。100 秒では多くの PR が exit 10 になり、agent は merge の前に `gh pr checks` を繰り返す監視のループを Bash で自分で書いていた。

**背景で起動する根拠**: 2026-10-29 に、この環境の Claude Code で `sleep 200` と `sleep 1260`（21 分）を起動した。`run_in_background` は `true` にした。どちらも打ち切られずに exit 0 で終わり、完了の通知も来た。21 分の方は、終わるまでに sleep の長さより 41 秒長くかかった。原因は調べていないが、締切の余裕 3 分より短い。同じ日に headless の Claude Code を起動し、PreToolUse の hook の入力を記録した。`"run_in_background": true` は JSON の真偽値だった。

**黙って打ち切られないことの保証**: D6 が防いでいたのは、Bash の打ち切りで終了コードと理由が出なくなることである。この保証は guard の拒否が支え、背景で打ち切られないという実測はその前提である。保証の範囲は guard を通る Claude Code の Bash だけである。利用者が端末で直接起動する場合は対象外で、2 分の制約もない。

**却下した案**:

- 1 回の待ちを 240 秒（上位 10% の値）にし、規則で前景の Bash の `timeout` を 300 秒にする。上位 10% の PR では、呼び直しがまだ要る。前景の Bash の上限は 600 秒なので、予算の 20 分にも届かない。`timeout` を付け忘れると、D6 の問題がまた起きる。
- GitHub の auto-merge（`gh pr merge --auto`）。この ADR が無人の merge の予約として却下した案である。予約した後に台帳の範囲を狭めても、merge は止まらない。
- check がすでに success なら、前景の呼び出しも通す。guard が判定する時点では、待ちが何秒になるかが分からない。check が success のときは、背景の呼び出しもすぐ終わって通知が来る。

**受け入れた差**:

- 締切（呼び出しの開始から）と予算（最初に待った時刻から）の 2 つの時計を残した。gh の各呼び出しの timeout を残り時間で抑える仕組み（DeadlineError）が締切を前提にしているためである。この仕組みを予算の残り時間に合わせれば、時計は 1 つにできる。
- 台帳の読み直しは `gh pr merge` の直前までである。読み直してから merge を起動するまでの間に狭めた範囲と、その間に来た signal は反映しない。
- 台帳の判定を待ちのループの中に移したので、開始時から範囲を狭めてある場合も、止まるのは、repo、viewer、最初の head を読んだ後になる。その間に gh が失敗すると、exit 20 でなく 40 になる。どちらでも merge はしない。
- 待ちの記録のファイルは、読んでから書き戻す作りである。同時に書くと、片方の記録は消えうる。消えると予算が少し延びるが、merge の条件は緩まない（`docs/plans/delivery-policy-waits-concurrency.md`）。

### 2026-10-31: 保護パスの PR は CI の後に権限プロンプトで merge する

保護パスに触れる PR の扱いを、次のように改めた。保護パス以外の PR の自動 merge、保護パスの一覧、台帳の形式は変えていない。

- 保護パスの判定を、判定の表の最後に移した。check の完了まで待ち、全部の条件を満たすと終了コード 31 で終わる。CLI は保護パスの PR に `gh pr merge` を起動しない。必須 check の失敗と、必須 check が 0 件の repo は、今までどおり 30 である。
- 31 の結果行の形は次のとおりである。結果行は 500 文字で切れるので、コマンドを先頭に書く。ファイル名は PR が決めるデータなので、エージェントは最初の `;` より前だけを起動する。

  ```text
  delivery-policy: 31: gh pr merge <N> -R <repo> --merge --match-head-commit <sha>; base <base>; touches <保護パス>
  ```

- `permissions.ask` に次の 5 つを足した。利用者の回答は、その head に対する 1 回限りの判断である。31 の後に台帳の範囲が狭まっても、回答が優先する。
  - `Bash(gh pr merge *)`
  - `Bash(gh api */merge*)`
  - `Bash(gh api *mutation*)`
  - `Bash(gh api *--input*)`
  - `Bash(gh api *=@*)`
- `delivery-policy wait <PR>` を足した。`merge` と同じループで必須 check の完了を待ち、台帳を読まず、merge しない。guard は背景の起動だけを通す。
- 同じ周の読み直しで、PR が MERGED で head が待っていた sha と同じなら、30 でなく 0 で終わる。head が違えば 11 である。

**きっかけ**: 保護パスの PR は 30 で止まり、利用者の `!` が要った。`!` は Remote Control から使えない。PR #528 では、CI を待つためにエージェントが `gh run watch` を自分で起動した。

**却下した案**:

- ask ルールだけを足し、30 の後に `gh pr merge` を起動する。30 は CI を待たないので、未完了や失敗の head に確認が出る。
- AskUserQuestion の回答を hook が (repo, PR, sha) で記録し、CLI が merge する。この ADR の「agent が書けない記録を根拠にする」設計にそろい、CLI の中で条件を確かめ直せる。ただし recorder の拡張、記録の失効、guard の拒否とそれぞれのテストが要る。ask ルールなら、承認の記録を harness に任せられ、head の固定は `--match-head-commit` で済むので、新しい永続状態が要らない。
- 事前のオートマージ（`gh pr merge --auto`）。CI の失敗を直して push すると予約が残り、修正の中身を見ずに merge されうる。利用者は CI が落ちたときの直し方に意見を言いたい。

**受け入れた差**:

- エージェントが規約を破って `gh pr merge` を起動しても、止めるのはプロンプトだけである。
- ask は文字列の形で判定する。シェル変数やコマンド置換に隠した merge（`G=gh; "$G" pr merge 5`、`gh api graphql -f query="$(cat m.graphql)"`）は一致しない。API の形は `Bash(gh api *)` の allow でプロンプトなしに通る。エージェントが規約を破って隠す場合に限るので、allow を読み取りに絞ることはしなかった。
- ファイルで渡す読み取りと `GET .../pulls/N/merge` にも、プロンプトが出る。
- CLI が PR を読んだ後から merge までの間に base が変わると、head が同じなら新しい base へ merge される。新しい base の必須 check は判定していないことがある。`--match-head-commit` は head だけを固定する。変更できるのは書き込み権限を持つ人で、この短い間に変える理由が無い。
- Remote Control の実機での表示は、この変更の時点で確かめていない。

### 2026-11-01: 範囲に `push` と `direct` を足し、PR なしの着地は `land` が判定する

D1 の範囲を 3 値から 5 値にし、D2 の質問を 2 問にした。`land` を足し、禁止の項に例外を 1 つ足した。D5 の merge の条件、D3 の台帳の書き込みの拒否、保護パスの一覧は変えていない。

- **K1 台帳は 1 値のまま 5 値にする**: 値は `commit | push | pr | merge | direct` で、行の形と `v: 1` は変えない。古い CLI は未知の値を無効な行として扱い、merge を止める。止まる側に倒れるので、`v` は上げない。
- **K2 質問は 2 問にして、recorder が 1 つの範囲にまとめる**: 1 問目は到達点（`commit` / `push` / `pr` / `merge`）、2 問目は merge の方法（`via-pr` / `no-pr`）である。`merge` と `no-pr` の組だけが `direct` になり、`merge` と `via-pr` は `merge`、ほかの到達点は 1 問目の値になる。2 問目は到達点が `merge` でなくても答えを検査する。

  AskUserQuestion の `options` は最大 4 件で、1 問に 5 択は出せない。2 問の質問文は別の文字列にして、どちらも同じ接頭辞を持たせる。`answers` のキーが質問文なので、同じ文だと片方が消える。接頭辞が共通なので、手書きの質問は guard が拒否する。記録するのは、全体が作り直した質問と一致し、キーが 2 つで、両方の答えが選択肢の中にあるときだけである。旧形式の 1 問の回答は記録しない。記録後の返答に範囲の値を出す。

- **K3 `land <sha>` は判定だけをする**: fetch も push もしない。次の順で判定し、最初に該当した行で終わる。
  1. 台帳が読めない、または無効な行がある（40）。範囲が `direct` でない（20）
  2. 実行者が owner でない、または organization の repo（30）。D5 と同じ条件である
  3. `rules/branches/<default>` を全ページ読む。許す種類は `deletion`、`non_fast_forward`、`required_linear_history` だけで、未知の種類も含めてほかは 30。`required_signatures` は満たすかを確かめられないので 30 である。種類を限定して止める形にしないのは、`merge_queue` などを bypass で越えないためである
  4. classic の `branches/<default>/protection` が 200 なら、`required_pull_request_reviews`、`required_status_checks`、`restrictions` のどれかがあるか、`required_signatures`、`required_conversation_resolution`、`lock_branch` の `enabled` が真なら 30。本文が object でない、知らないキーがある、形が読めないときは 40。404 は本文が `Branch not protected` のときだけ規則なしと読み、ほかの 404 や 403 は 40
  5. `git remote get-url --push origin` が 1 行でない、または読めなければ 40。形は `https://github.com/<o>/<n>`、`git@github.com:<o>/<n>`、`ssh://git@github.com/<o>/<n>`（どれも `.git` 付きでもよい）の完全一致だけを許し、ほかは 40。owner と name が判定した repo と違えば 30
  6. `<sha>` が cwd の `HEAD` でなければ 30。`HEAD` が branch を指さない、または default branch なら 30
  7. default branch の名前が `^[A-Za-z0-9._/-]+$` に一致しなければ 40
  8. default branch の先頭の sha だけを `branches/<default>` から読み、残りは手元の git で判定する。未 push の `<sha>` は GitHub に無く、compare API が使えないためである。先頭の commit が手元に無ければ 40。`<sha>` が先頭の子孫でない、または同じなら 30（理由に fetch と rebase を書く）。linear history の規則があり、先頭から `<sha>` までに親が 2 つ以上の commit があれば 30。rename を分けない差分が保護パスに該当すれば 30。D7 を `direct` でも守る
  9. `git config --get-regexp` の `url.*.insteadof` と `pushinsteadof` の値のどれかが確かめた URL の先頭に一致するか、読めなければ 40。git は push の時に URL をもう一度書き換えるので、判定した repo と別の宛先へ送りうる

  通ると exit 32 で `delivery-policy: 32: git push --no-follow-tags --recurse-submodules=no <確かめた URL> <sha>:refs/heads/<default>` を出す。2 つの flag は、設定に関わらず default branch の ref だけを更新するためである。remote 名でなく URL を書くので、判定の後に `origin` を差し替えても、判定した repo へ送る。exit 0 は `merge` で「merge した」を意味するので、まだ push していないこの結果には使わない。bypass 権限の有無は見ない。bypass があっても止めるのが利用者の決定である。GitHub の読み取りが途中で失敗したら 40 で、push の行は出さない。

- **K4 guard は `land <40 桁の sha>` を前景で通す**: check を待たないので、背景を求めず、背景の起動も拒否しない。シェルのメタ文字、余分な引数、短い sha、大文字の sha は拒否する。`merge` と `wait` の判定は変えない。拒否メッセージの許す形に `land <40 桁の sha>` を足した。
- **K5 禁止の項に、`land` が 32 を返した場合だけの例外を足す**: 例外は、32 の結果行の `git push` を変えずに起動することだけである。force push、`--admin`、保護の回避の禁止は変えない。`direct` でも branch protection の回避は認めない。更新先は developer-experience.md、delivery-policy の SKILL.md、hooks の README である。
- **K6 `push` は作業ブランチだけを送る**: 今の branch を `origin` の同名の branch へ送り、PR を作らない。今の branch が default branch なら push しない。force は使わない。自分の repo でなければ `commit` で止める。CLI の判定は入れず、規約で書く。
- **K7 `land` が止まったら、別の経路に切り替えない**: 20 は `ask`、30 と 40 は理由を報告して人間に戻す。理由が古い先頭（K3 の 8）なら、fetch、rebase、テスト、`land` からやり直す。commit は手元の作業ブランチに残し、`pr` や `merge` へ自動で切り替えない。push が non-fast-forward で拒否されたら、rebase、テスト、`land` からやり直す。ほかの理由で拒否されたら、報告して人間に戻し、別の経路も保護の回避も試さない。接続の切断などで成否が分からなければ、`git ls-remote` で default branch の sha を読み、`<sha>` なら完了、違えば人間に戻す。

**きっかけ**: PR を作らずに remote へ出す範囲が無く、default branch への push は規約で常に禁止だった。利用者は、個人の repo で PR を経由しない着地を選べるようにし、PR 必須か必須 check の規則を持つ branch では push せず人間に戻すと決めた。対象は利用者本人が owner の個人 repo に限る。組織の repo で直接 push してよいかを判断する材料が無く、merge の D5 と同じ条件にそろえたためである。

**却下した案**:

- 1 問に 5 択を出す。`options` が最大 4 件なので出せない。規則の判定を agent の読み取りに任せると、条件が実行のたびに揺れる。
- CLI が `git push` まで実行する。ラッパーは `env -i` で動き、SSH の環境が無い。allow rule は classifier とプロンプトの両方を飛ばす。exit 31 で採った「CLI は判定、起動は agent」の分担にそろえた。
- bypass 権限で規則を越えて push する。規則を満たせない push を権限で通すと、K5 の「保護の回避は認めない」に反する。
- 台帳を到達点と取り込み方の 2 列にする。2 列の組み合わせには、commit と PR なしのような意味の無い組が含まれる。また、`v` を上げて、台帳を読むすべてのコードを直すことになる。
- 結果行に `--force-with-lease=refs/heads/<default>:<判定した先頭>` を足し、R9 を閉じる。`lib/command-parsing.ts` の force push の規則（`--force\b`）と K5 が lease も force push として扱う。この形だけを例外にするには、その規則の分岐とテスト、K5 の例外、K7 の拒否後の手順をそれぞれ足すことになる。R9 の起きる条件は狭く、再度の force push で戻せるため、利用者は採らないと決めた。

**受け入れた限界**:

- **R1**: `direct` は merge の前に CI で確かめられない。作業ブランチへの push では CI が起動しないためである。質問文に明記し、規約で `land` の前に手元のテストを通すと決めた。壊れた commit は force push でなく revert で戻す。
- **R2**: `land` の判定から push までの間に規則が足されても、再判定しない。bypass のある利用者では push が通る。間は数秒で、規則を足すのは owner 本人である。閉じるには CLI が push するしかなく、確認の機会を失う。利用者が 2026-11-01 に限界として受け入れた。
- **R3**: auto mode の classifier が `git push` を拒否しうる。拒否されたら回避せず人間に戻す。
- **R5**: 保護パスに該当する変更を含む commit は、規則の無い repo でも `direct` では着地しない（K3 の 8）。`merge` の exit 31 と違い、permission プロンプトの経路は用意しない。その種の変更は人間に戻す。
- **R6**: agent が `land` を飛ばして `git push` を起動すると、止めるのは permission の確認だけで、auto mode では classifier だけになる。ask rule は足さない。足しても、 `HEAD:master` の形をすべては拾えず、規約どおりの push にも毎回プロンプトが出る。

  この経路は今回増えたものではなく、これまでも規約でしか止めていない。利用者が 2026-11-01 に限界として受け入れ、guard の判定は足さないと決めた。

- **R7**: この機能を戻すと、台帳に `push` か `direct` の行が残っていると、古い CLI はその行を無効な行として読む。その結果、どの repo の merge も exit 40 で止まる。`show` が無効な行の番号と直し方を出すので、利用者がその行を手で消す。
- **R8**: ラッパーは `env -i` で動くので、agent の Bash 環境の `GIT_CONFIG_*` と `~/.ssh/config` の `HostName`、`ProxyCommand` は `land` から見えない。そのため、確かめた URL と別の宛先へ送られうる。

  これらを操れるなら `land` を飛ばした push もできるので、R6 と同じ範囲である。別の subagent の判定でも、戻せない・深刻・頻繁のどれにも該当せず、見送った。実害が出たら判断し直す。

- **R9**: `land` の判定から push までの間に default branch が祖先へ巻き戻されると、判定した先頭より前の commit が、判定した差分に入らないまま fast-forward で再着地する。規則の無い owner の repo で、owner 自身が force push した直後の数秒に限られ、もう一度 ref を動かせば戻せる。

  reviewer は欠陥としたが、別の subagent の判定は 3 条件のどれにも該当しないとした。判断が割れたので利用者に聞き、2026-11-01 に限界として受け入れた。この限界は ADR にだけ書き、SKILL.md には書かない。

### 2026-11-07: gh 認証が閉じたら exit 13 で返し、agent は通知して作業を続ける

**背景**: ghk のエージェントがロックされていると、gh ラッパーは exit 111 と `gh-auth: ...` の行を返す。CLI はこれをほかの失敗と区別せず exit 40（人に戻す）にしていたので、agent は作業を止めて利用者の操作を待っていた。`ghk unlock` は Claude Code の中から実行できず、利用者が外の端末で打つしかない。

**決定**:

- 対象は gh を呼ぶすべてのサブコマンド（`show`、`ask`、`sync`、`land`、`merge`、`wait`）である。gh が exit 111 で `gh-auth: ` で始まる行を出したら、exit 13 を返す。結果行にはその行をそのまま載せ、利用者が打つコマンドを伝える。判別は 1 つの関数で行う。
- `merge` が失敗した後の再読（merge できたかを確かめる読み）だけは判別しない。そこで 13 を返すと、merge できたか分からないまま再実行されうるため、今までどおり 40 を返す。
- 13 は、merge・台帳・Codex への依頼のどれも書き換える前にだけ返す。`ask` と `sync` は repo を特定してから書き換えるので、この順序が条件になる。CI を待つ途中で 13 になったら、その (repo, PR, head) の待ち始めの記録を消し、解除後の再実行が新しく 20 分を使えるようにする。
- 解除を待つ `wait-unlock` を足す。gh が成功したら 0、期限（60 分）なら 10、中断・起動失敗・ほかの失敗なら 40 を返す。gh を 1 回呼ぶ時間は、残り時間と 10 秒の短いほうに抑える。guard は `merge` / `wait` と同じく background での起動だけを通す。
- agent は 13 を受けても AskUserQuestion を使わない。PushNotification を 1 回送り、`wait-unlock` を background で起動して作業を続ける。0 なら元の作業ディレクトリで元のコマンドを再実行する。通知は 1 つの元コマンドにつき、送ろうとした回数で 3 回までとする。手順の全文は `rules/developer-experience.md` と `.skills/delivery-policy/SKILL.md` にある。

**却下した案**:

- CLI を変えず、規約に「40 の理由に `agent is locked` があれば通知して続ける」と書く。40 の意味が条件で変わり、200 字に切った stderr の文字列照合に頼る。解除を待つには agent が状態を繰り返し確かめるループを書くことになり、規約に反する。
- 13 を `merge` / `wait` / `land` に限る。`show` / `ask` / `sync` でロックすると作業が止まり、依頼を満たさない。
- 中断と期限切れを同じ 10 にする。10 で待ちをやり直す規約と組み合わさり、利用者が止めた待ちが再開する。

**受け入れた限界**:

- 前の実行が待ち始めの記録を残しているときに、repo や head を読む前の最初の gh 呼び出しでロックすると、どの記録を消すか決まらない。解除後の再実行は 12 で人に戻りうる。12 は理由つきで見え、再実行で戻せる。頻度は低いと見積もった。別の subagent の判定でも、戻せない・深刻・頻繁のどれにも該当しなかった。
- 同じ head で `wait` と `merge` を並行に動かすと、片方の 13 がもう片方の待ちの予算も戻す。待ちの上限が延びるだけで、merge は毎回判定し直す。並行の書き込みで別の記録が失われうることは `docs/plans/delivery-policy-waits-concurrency.md` の既存の課題である。
