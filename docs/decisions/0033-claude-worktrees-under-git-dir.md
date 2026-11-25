# ADR-0033: Claude Code の worktree を hook で `.git/worktree/` に作り、変更が無ければ hook が片付ける

## Status

accepted (2026-10-15)

## Context

`claude remote-control --spawn worktree` が、このリポジトリに `.claude/worktrees/bridge-<session id>` を作成した。

- 規約（`home/dot_claude/rules/developer-experience.md` の Git Worktree Convention）は worktree を `<repo>/.git/worktree/<branch>` に配置し、`.claude/worktrees/` を禁止している。
- `git status` に `?? .claude/worktrees/` が現れたが、どこにも ignore されていなかった。
- pre-commit の oxlint は `.` を走査するため、worktree 内の `custom-lint-plugin.mjs` を拾い、プラグインの二重登録で commit が失敗した。
- `.git/` 配下に置けば、リポジトリを走査するツールにも `git status` にも見えない。

Claude Code は `WorktreeCreate` hook を定義すると、既定の worktree 作成をそれで置き換える（公式 docs の hooks / worktrees）。置き換わるのは作成だけではなく、ブランチ作成、起点の選択、片付けの判断もまとめて hook の責務になる。

- `WorktreeCreate` のみを定義すると、remote-control の片付けが `worktree removal failed, kept` となり、worktree が残存する（docs）。
- subagent の `isolation: "worktree"` は、hook 経由だと終了しても `WorktreeRemove` が呼ばれない（検証結果）。hook がない場合は、変更のない subagent の worktree は自動で削除されていた。
- matcher は存在せず、全リポジトリにおいて worktree を作成するすべての場面（`--worktree`、`EnterWorktree`、subagent、workflow agent、background session、remote-control）で発火する。

## Decision

### D1. 置き場とブランチ

- 置き場は `<git-common-dir>/worktree/worktree-<name>`、ブランチは `worktree-<name>` とする。既定のブランチ名を保ち、ディレクトリ名とブランチ名を一致させる。
- `git-common-dir` を基準にするため、linked worktree 内から呼ばれてもメインの `.git` 配下に作成される。common dir に制御文字が含まれる場合は作成を失敗させる（stdout のパスを 1 行に保つため）。
- name は英数字を基調とした限定的な文字種のみを受け付け、`..`、`.lock` 接尾辞、`git check-ref-format --branch` を通らない名前は拒否する。`/` を許可すると置き場が入れ子になり、ref の D/F 衝突が起きるためである。Claude Code が生成する名前（`agent-<16進>`、`bridge-cse_…`、`bold-oak-a3f2` 形式）はすべて通過する。
- 起点は `origin/HEAD`（fetch しない）とする。存在しない場合は `HEAD` から分岐し、stderr に警告を出力する。

### D2. 作成は「ブランチを作る → worktree を付ける」の 2 段

- `git branch` は既存のブランチ名を原子的に拒否するため、成功した呼び出しのみがそのブランチを作成したと確定する。
- `git worktree add` が失敗した場合、自身が作成したブランチのみを削除する。条件は、いずれの worktree にも checkout されていないこと、および tip が起点の sha のままであることとする。削除は `update-ref -d <ref> <起点の sha>`（CAS）で行う。
- 並行する `add` は、別の呼び出しが作成途中の管理用ディレクトリを読んで失敗することがある。`add` が失敗した場合は登録とブランチを読み直して再判定し、エラー文言では絞り込まない。`git branch` と `git worktree add` の失敗は 1 回の呼び出しで合計 3 回までとする。連続失敗で締め切りの 200 秒まで繰り返さないためである。
- 所有の印: hook はブランチを作成する直前に `git config branch.worktree-<name>.claudeWorktree true` を書き込む。印を先に書くため、途中で停止しても印のないブランチは残らない。worktree のないブランチに付け直すのは印のあるブランチのみとする。印のない同名ブランチは人のものとして扱い、`branch-exists` で失敗して採用コマンドを出力する。
- 再利用: target（current root、なければ legacy root）に登録があれば、HEAD の状態にかかわらず再利用する。登録があってディレクトリが存在しない場合は、その 1 件の登録のみを `git worktree remove` で外して再判定する。target に空ディレクトリがあれば削除して続行する。`add -f` は checkout 中ブランチの拒否まで解除するため使わない。
- 中断した `add`: プロセスグループごと kill された `add` は、登録済み・`locked initializing`・checkout 途中という状態を残す。lock が `add` の時間上限より新しければ並行する `add` とみなして締め切りまで待つ。古ければファイルを削除せず、`read-tree HEAD` と `-f` なしの `checkout-index -a` で欠落ファイルのみを補って再利用する。ディレクトリが `.git` のみ、または存在しない場合は外して再作成する。
- 失敗の出力: stderr に 2 行を出力する。1 行目は人間向けの文面で、shell 用にクォートした復旧コマンドを添える。2 行目は `worktree-create-failure: ` に続く JSON（`v`、`reason`、`message`、`recovery`、`path`）である。remote-control 側からは debug ログでしか見えないため、grep できる形式にした。`recovery` は argv の配列とし、パスに shell の記号が含まれても意図しない命令が実行されないようにした。

### D3. 「新しい作業が無い」の判定

次の 3 つをすべて満たす場合のみ「作業なし」と判定し、1 つでも外れれば残す。

1. worktree の HEAD が `refs/heads/<ディレクトリ名>` を指している（detached や別ブランチは「作業あり」）。
2. ブランチの reflog がちょうど 1 件で、メッセージが `branch: Created from ` で始まっている。
3. ブランチの tip がその 1 件の new-sha と等しい。

作成時の commit を別ファイルには記録しない。git の reflog はブランチと寿命を共にするため、ブランチが削除されれば判定も不要になる。条件 2 を「ちょうど 1 件」としたのは、reflog の切り詰めや reset による誤判定を「残す」側に倒すためである。

### D4. 片付け

管理下の場所で登録済みの worktree について、状態ごとの処遇を「削除する」「退避して削除する」「そのまま残す」のいずれか 1 つに定める。「作業なし」は、HEAD が自身のブランチで D3 を満たし、`git status` に変更も未追跡ファイルもなく、ignored が `node_modules` と本体を指す `.tmp` の symlink のみであることを指す。

| worktree の状態                                                 | `WorktreeRemove`                                        | `SubagentStop` |
| --------------------------------------------------------------- | ------------------------------------------------------- | -------------- |
| ブランチに所有の印がない                                        | そのまま残す                                            | そのまま残す   |
| 作業なし                                                        | `--force` なしで削除する。ブランチと印も CAS で削除する | 削除する       |
| commit のみ                                                     | 削除する。ブランチと印は残す                            | そのまま残す   |
| 未 commit の変更、未追跡ファイル、別ブランチか detached の HEAD | 退避して削除する。ブランチと印は残す                    | そのまま残す   |
| `.env` などの ignored ファイルのみ                              | 削除する。退避しない                                    | そのまま残す   |
| 退避の作成に失敗した                                            | そのまま残す                                            | ―              |

- `WorktreeRemove` は、対話の `claude --worktree` を終了する際にユーザーが「remove」を選んでも呼ばれる。hook の入力からは、ユーザーが選んだ削除か、確認のない片付け（remote-control、ExitWorktree）かを区別できない。そのためいずれの場合も削除し、確認のない片付けで作業を失わないよう削除前に退避する。
- 退避は、HEAD を親にして tracked の変更と未追跡ファイルを含めた commit とし、`refs/claude-worktree/<ブランチ名>/<UTC の時刻>` に保存する。ignored ファイルは秘密情報を git オブジェクトに書き込まないよう退避しない。残したブランチには所有の印があるため、次回作成時に付け直して再開できる。
- 印のないブランチの worktree を削除すると、ブランチだけが残って次回作成が `branch-exists` で停止する。そのため作業の有無にかかわらずそのまま残す。
- 残す場合は exit 1 を返す。公式 docs は exit 0 を「削除された」、0 以外を「残った」と扱う。存在せず未登録のパスには何もせず exit 0 を返す（冪等）。
- `SubagentStop`: `agent_id` から `worktree-agent-<agent_id>` のブランチを持つ登録を完全一致で探す。ユーザーの選択ではないため、作業がある限り残す。exit code は常に 0 とする（exit 2 は subagent の停止を妨げるため）。
- hook は `git worktree prune` を呼ばない。prune はリポジトリ全体の prunable な登録を削除し、外付けドライブなどで一時的に見えないだけの worktree まで巻き込むためである。

### D5. 実装の形

- 依存方向は entry → handlers → core → git の一方向 4 層とする。
- entry は cc-hooks-ts の `defineHook` を使わない素の bun script とする。`WorktreeCreate` は stdout の最後の非空行をパスとして読み、JSON を受け付けない。また、cc-hooks-ts の `runHook` は入力検証失敗や例外で exit 1 を返すため、`SubagentStop` を常に exit 0 にできない。cc-hooks-ts が stdout の生出力と exit code 制御を持てば、entry のみを defineHook に戻せる。
- git の実行には agent-learnings の `runGit` を使わない（stderr を破棄するため）。同じ防御（環境変数の許可リスト、`core.fsmonitor=false`、`core.hooksPath=/dev/null`、gpgsign 無効）を移植し、stderr を捕捉する。
- 1 回の呼び出しに締め切りを設け、各 git コマンドの timeout はその残り時間を超えないようにする。
- install しない、lock しない（`git-worktree-cleanup` が常に残し、削除に `-f -f` が必要になるため）、`.worktreeinclude` に対応しない（使用するリポジトリがないため）。

## 却下した代替案

- **`WorktreeCreate` だけを追加して `git-worktree-create` を呼ぶ**: remote-control の worktree が `kept` で残り、subagent の worktree も溜まり続ける。また、`git-worktree-create` は現在の HEAD から分岐し、依存 install の進捗を stdout に出力するため、起点も stdout の契約も合わない。
- **name ごとの lock（`mkdir`）と SIGTERM での巻き戻し**: 設計途中で導入したが除外した。守る対象（同一 name の同時作成）は Claude Code が一意な名前を生成するため稀であるにもかかわらず、残骸判定、解放競合、同期実行中にシグナルハンドラが動かない問題といった新たな故障面が増えた。所有の確定は D2 のブランチ作成が担う。
- **hook で `git worktree prune` を実行する**: D4 に記した理由により却下した。
- **hook 導入前の `.claude/worktrees/*` を hook で片付ける**: hook なしで作成されたものは `locked` が付いており `--force` 1 回では削除できず、作成時の reflog も未検証である。手動で削除する（R4）。
- **lock 失敗だけを狙ったリトライ**: 計画では lock 競合を想定していたが、再現したのは D2 の別競合だったため、リトライ条件をエラー文言で絞らない。
- **名前（`worktree-<name>`）で所有とみなす**: R10 のとおり、人間も `git-worktree-create` で同名ブランチを作成できるため、人のブランチにセッションが commit を積んでしまう可能性がある。
- **作業がある worktree は `WorktreeRemove` でも丸ごと残す**: ユーザーが対話終了時に自ら削除を選んでも消えないため、ユーザーが認めなかった。
- **報告された 2 経路（ブランチのみ、別ブランチの HEAD）だけを修正する**: prunable、旧置き場、中断した `add` に同種の失敗が残る。

## Consequences

- **R2**: workflow agent の worktree に `SubagentStop` が届くかは未確認である。展開後に試したところ、name が `wf_<run id>-<n>` 形式で `SubagentStop` が探すブランチ名に一致せず残存し、`-p` セッションが workflow 完了を待たずに終了したため、`SubagentStop` 自体が来るかは判別できなかった。届かなければ worktree が残る。`SubagentStop` を逃した worktree（異常終了を含む）を後から回収する仕組みはない。`git-worktree-cleanup` は「作成後に commit がない」worktree を TTY なしでは削除しないため、手動で `git worktree remove` と `git branch -D` を実行する。
- **R4**: hook 導入前に作成された `.claude/worktrees/*` は `locked` が付いており hook では片付けない。手動で削除する。
- **R6**: remote-control と対話 session が、hook で作成した worktree について「変更なし」を判定して `WorktreeRemove` を呼ぶかは展開後の確認に委ねた。対話 session では呼ばれて削除された。一方、remote-control の session をアプリで終了しても `WorktreeRemove` は呼ばれず、変更のない worktree とブランチが残った。session が接続されたままの停止は未確認である。次の対応は `docs/plans/claude-worktree-hook-followups.md` にある。
- **R7**: hook の契約（stdout の最終行がパス、`WorktreeRemove` が呼ばれる条件、`agent_id` と name の対応）は公式 docs と実測結果に依存する。Claude Code の更新で変わると、作成は目に見えて失敗するが、片付けは空振りして worktree が溜まるため気づきにくい。確認手順は `docs/commands/git-worktree-cleanup.md` の「Claude Code の worktree hook の確認手順」にある。
- **R9**: 撤去する場合は、`home/dot_claude/.settings.hooks.json.tmpl` から `WorktreeCreate`・`WorktreeRemove`・`SubagentStop` の登録を削除して `chezmoi apply` を実行する。残った `.git/worktree/worktree-*` は remote-control の片付けでは削除されなくなるため手動で削除する。復旧手順も上の文書にある。
- **R10**: `.gitattributes` の filter（smudge / process / clean）は checkout と `git status` で実行されうる。既定の Claude Code も同じ repo で同じ git を呼ぶため、攻撃面は既定より広げない。`core.hooksPath=/dev/null` により `post-checkout` hook は実行されない（既定とは異なる）。人間が `git-worktree-create worktree-foo` で作成した worktree も管理下に入るが、`WorktreeRemove` を呼ぶのは Claude Code だけであり、自身が作成したパスに対してしか呼ばない。
- 判別できない入力が cleanup の entry に渡された場合は exit 0 を返す。
- **R11**: 所有の印が入る前に作成された worktree は、ユーザーが削除を選んでも残る。片付けは `git-worktree-cleanup` で行う。その前に worktree を失ったブランチは、再開時に一度だけ `branch-exists` で停止する。退避の ref は自動では削除されない。

## Amendments

### 2026-10-31: hook の経路でも依存を準備する

D5 の「install しない」を改訂する。`git-worktree-create` は新しいブランチに install するのに hook は install せず、作成経路によって依存の有無が食い違っていたためである。当時の却下理由「origin 起点では CLI も script を自動実行しない」は誤りで、CLI が停止するのは `origin/<branch>` の取り込みのみである。却下した代替案の「`git-worktree-create` は現在の HEAD から切る」も古く、現在は origin の既定ブランチから分岐する。置き場は D1 の後に `~/worktrees/<repo>/` へ移った（`ed100512`）。

依存の準備は新しい CLI `git-worktree-deps` に移し、CLI と hook の双方から呼び出す。作成処理自体は統合しない。stdout の契約、ブランチ名、fetch の有無、片付けの判定が異なり、統合すると D1〜D4 の作り直しになるためである。

- **経路の分け方**: name が `agent-` または `wf_` で始まれば subagent 用として install しない（hook の入力に他の目印がないため）。`claude --worktree agent-foo` のようなセッションも install せず、`SessionStart` の案内で伝える。`SubagentStart` で install する案は subagent の開始を待たせるため不採用とした。
- **信頼の線**: hook の新規作成は CLI の新規ブランチと同じ扱いで install する。起点は fetch なしの `origin/HEAD` である。install の script は Claude Code の環境をそのまま受け取る。パッケージマネージャが private registry の資格情報を読むためであり、手動 install と同じ範囲である。信頼できない repo を開くと、worktree を作成するだけでその repo の script が実行される。security reviewer はこれを High と評価し、信頼済み repo に限定するか opt-in とするよう求めたが、ユーザーが現行の形を承認した。
- **失敗**: install の失敗や打ち切りが発生しても、hook は worktree のパスを返す。
- **途中の `node_modules`**: 失敗した場合は、install 前に存在しないか空だった `node_modules` の中身を削除する。案内は空の `node_modules` も未 install として扱う。削除中は `.git-worktree-deps-incomplete` を配置する。install 前から配置する案は、手動 install で成功しても消えず誤った案内が続くため不採用とした。回復は CLI の再実行とする（`deny-node-modules` hook がエージェントによる削除を拒否するため）。
- **期限**: hook が渡す `--timeout` は、150 秒と「240 秒 − 経過 − 40 秒」の小さいほうとし、30 秒未満なら `--no-install` にする。CLI 全体の期限は「240 秒 − 経過 − 10 秒」で、hook が起動時に設定してプロセスグループごと SIGKILL で停止させる。10 秒未満なら呼び出さない。`timeout` も `gtimeout` もない環境では、打ち切りと消去を保証できないため install せず案内に戻す。150 秒は仮の値である。
- **`--no-install`**: パッケージマネージャの実行のみを省略する。VM の attach と host の sync は実行し、再利用した worktree にも呼び出す。attach は繰り返しても二重 mount しない。
- **VM の削除**: helper があれば `agent-vm-node-modules remove <wt> -- git …` を通す。helper が拒否した場合は git を呼ばず worktree を残す。helper がなければ mountinfo を読み、mount がないと確認できた場合のみ git で削除する。helper がないときに常に残す案は削除可能な worktree が subagent 分だけ溜まるため不採用とした。hook 経路で attach しない案は install が host の `node_modules` に入るため不採用とした。
- **案内**: VM で `node_modules` が mount されていると確認できなければ、install を勧めず attach を案内する。

再確認の条件: name の形式は Claude Code 2.1.314 で 1 回ずつ観察したものである。Claude Code の更新で name の形式が変わると、subagent でも install され、`origin/HEAD` の script も実行される（作成自体は失敗しない）。更新後に片付けが空振りしているように見えたら、同時に name の形式も確認する。確認手順は `docs/commands/git-worktree-cleanup.md` にある。

2026-10-31 の実機確認（使い捨ての pnpm repo で `claude -p` を各 1 回起動）:

- `--worktree agent-foo`: install されず、`[deps]` が session に入る。
- `--worktree probe`: `node_modules` が入り、`[deps]` は出ない。
- `isolation: "worktree"` の subagent: install されず、`[deps]` が subagent に入る。
- 150 秒の見直し: lockfile 10084 行の repo を新しく clone して `pnpm install --frozen-lockfile` を 3 回実行したところ 1.40〜1.75 秒だった。pnpm の store に中身がある場合の値であり、store が空の場合は未計測である。上限を超える実測がないため 150 秒のままにする。
- `wf_` の worktree、Remote Control、VM の実機は未確認である。

### 2026-11-18: 一度の失敗で再開できなくならないようにする

D2 と D4 を改訂し、改訂後の決定を D2 と D4 に反映した。きっかけは、WSL のハングで remote-control を再起動した後、`--spawn worktree` のセッションをアプリから開き直せなくなった事象である（awai、dotfiles-feedback `20261118T094733Z-8c322c7f1464`）。
`WorktreeRemove` が作業のある worktree を削除してブランチだけを残したため、次回作成が `branch-exists` で停止した。別ブランチへ switch した worktree では `path-occupied` で停止した。いずれも hook が自ら作った状態によって同じ name の作成が失敗し続けた。
所有の印、状態ごとの再利用と修復、削除の処遇と退避はユーザーが決定した。中断した `add` の跡については、git 2.43.0 で 2〜200 ms の kill を 7 回試し、7 回とも登録済み・`locked initializing` で残ることを確認した。

### 2026-11-24: 共有の一時ファイルの置き場

「作業なし」の定義にある `.tmp` は、本体を指す symlink に代えて、checkout の外の共有の置き場を指す symlink とする。

## References

- `home/dot_claude/rules/developer-experience.md` の Git Worktree Convention
- Claude Code 公式 docs: hooks（`WorktreeCreate` / `WorktreeRemove`）、worktrees、remote-control
