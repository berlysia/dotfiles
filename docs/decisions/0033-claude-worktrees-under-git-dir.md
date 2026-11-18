# ADR-0033: Claude Code の worktree を hook で `.git/worktree/` に作り、変更が無ければ hook が片付ける

## Status

accepted (2026-10-15)

## Context

`claude remote-control --spawn worktree` が、このリポジトリに `.claude/worktrees/bridge-<session id>` を作った。

- 規約（`home/dot_claude/rules/developer-experience.md` の Git Worktree Convention）は worktree を `<repo>/.git/worktree/<branch>` に置き、`.claude/worktrees/` を禁じている。
- `git status` に `?? .claude/worktrees/` が出た。どこにも ignore されていなかった。
- pre-commit の oxlint は `.` を走査する。worktree の中の `custom-lint-plugin.mjs` を拾い、プラグインの二重登録で commit が失敗した。
- `.git/` の下に置けば、リポジトリを走査するツールにも `git status` にも見えない。

Claude Code は、`WorktreeCreate` hook を定義するとそれで既定の worktree 作成を置き換える（公式 docs の hooks / worktrees）。置き換わるのは作成だけではない。ブランチの作成、起点の選択、片付けの判断もまとめて hook の責任になる。

- `WorktreeCreate` だけを定義すると、remote-control の片付けは `worktree removal failed, kept` になり、worktree が残る（docs）。
- subagent の `isolation: "worktree"` は、hook 経由だと終了しても `WorktreeRemove` が呼ばれない（試した結果）。hook が無いときは、変更の無い subagent の worktree は自動で消えていた。
- matcher は無く、全リポジトリの、worktree を作るすべての場面（`--worktree`、`EnterWorktree`、subagent、workflow agent、background session、remote-control）で発火する。

## Decision

### D1. 置き場とブランチ

- 置き場は `<git-common-dir>/worktree/worktree-<name>`、ブランチは `worktree-<name>`。既定のブランチ名を保ち、ディレクトリ名とブランチ名を一致させる。
- `git-common-dir` を基準にするので、linked worktree の中から呼ばれてもメインの `.git` の下に作る。common dir に制御文字があれば作成を失敗にする（stdout のパスを 1 行に保つため）。
- name は英数字を基調にした限定的な文字種だけを受け付け、`..`、`.lock` の接尾、`git check-ref-format --branch` を通らない名前は拒否する。`/` を通すと置き場が入れ子になり、ref の D/F 衝突が起きるため。Claude Code が生成する名前（`agent-<16進>`、`bridge-cse_…`、`bold-oak-a3f2` 形式）はすべて通る。
- 起点は `origin/HEAD`（fetch しない）。無ければ `HEAD` から切り、stderr に警告を出す。

### D2. 作成は「ブランチを作る → worktree を付ける」の 2 段

- `git branch` は既存のブランチ名を原子的に拒否する。成功した呼び出しだけがそのブランチを作ったと確定する。
- `git worktree add` が失敗したら、自分が作ったブランチだけを消す。条件は、どの worktree にも checkout されていないこと、tip が起点の sha のままであること。削除は `update-ref -d <ref> <起点の sha>`（CAS）で行う。
- 並行する `add` は、別の呼び出しが作りかけの管理用ディレクトリを読んで失敗することがある。自分のブランチを巻き戻せたときに限り 1 回だけやり直す。エラー文言では絞らない。
- 再利用は「同じ置き場に、同じブランチで登録済み」のときだけ。ブランチだけがある場合は `branch-exists` で失敗し、人のブランチを奪わない。

### D3. 「新しい作業が無い」の判定

次の 3 つをすべて満たすときだけ「作業なし」とする。外れたら残す。

1. worktree の HEAD が `refs/heads/<ディレクトリ名>` を指す（detached や別ブランチは「作業あり」）。
2. ブランチの reflog がちょうど 1 件で、メッセージが `branch: Created from ` で始まる。
3. ブランチの tip がその 1 件の new-sha と等しい。

作成時の commit を別ファイルに記録しない。git の reflog はブランチと一緒に生き、ブランチが消えれば判定も要らない。条件 2 を「1 件ちょうど」にしたのは、reflog の切り詰めや reset による誤判定を「残す」側に倒すため。

### D4. 片付け

- `WorktreeRemove`: 管理下の場所（`<common-dir>/worktree/worktree-*` の直下）で登録済み、かつ HEAD が自分のブランチを指す worktree だけを `git worktree remove --force` で消す。ブランチは D3 を満たすときだけ CAS で消す。存在せず未登録のパスには何もせず exit 0（冪等）。
- `SubagentStop`: `agent_id` から `worktree-agent-<agent_id>` のブランチを持つ登録を完全一致で探す。D3 を満たし、`git status --porcelain` が空のときだけ、`--force` なしで消す。exit code は常に 0（exit 2 は subagent の停止を妨げる）。
- hook は `git worktree prune` を呼ばない。prune はリポジトリ全体の prunable な登録を消し、外付けドライブなどで一時的に見えないだけの worktree も巻き込むため。

### D5. 実装の形

- 依存は entry → handlers → core → git の一方向の 4 層にする。
- entry は cc-hooks-ts の `defineHook` を使わない素の bun script にする。`WorktreeCreate` は stdout の最後の非空行をパスとして読み、JSON を受けない。cc-hooks-ts の `runHook` は入力の検証失敗と例外を exit 1 にするので、`SubagentStop` を常に exit 0 にできない。cc-hooks-ts が stdout の生出力と exit code の制御を持てば、entry だけを defineHook に戻せる。
- git の実行は agent-learnings の `runGit` を使わない（stderr を捨てるため）。同じ防御（環境変数の許可リスト、`core.fsmonitor=false`、`core.hooksPath=/dev/null`、gpgsign 無効）を写し、stderr を捕捉する。
- 1 回の呼び出しは締め切りを持ち、各 git の timeout はその残り時間を超えない。
- install しない、lock しない（`git-worktree-cleanup` が常に残し、削除に `-f -f` が要るため）、`.worktreeinclude` に対応しない（使うリポジトリが無い）。

## 却下した代替案

- **`WorktreeCreate` だけを足して `git-worktree-create` を呼ぶ**: remote-control の worktree が `kept` で残り、subagent の worktree も溜まり続ける。`git-worktree-create` は現在の HEAD から切り、依存の install 進捗を stdout に出すので、起点も stdout の契約も合わない。
- **name ごとの lock（`mkdir`）と SIGTERM での巻き戻し**: 設計の途中で入れて外した。守る対象（同じ name の同時作成）は Claude Code が一意の名前を作るので稀なのに、残骸の判定、解放の競合、同期実行中にシグナルハンドラが動かない問題という新しい故障面が増えた。所有の確定は D2 のブランチ作成が担う。
- **hook で `git worktree prune` する**: D4 の理由。
- **hook 導入前の `.claude/worktrees/*` を hook で片付ける**: hook 無しで作られたものは `locked` が付いていて `--force` 1 回では消えず、作成時の reflog も未検証。手で消す（R4）。
- **lock 失敗だけを狙ったやり直し**: 計画では lock の競合を想定していたが、再現したのは D2 の別の競合だったので、やり直しの条件を文言で絞らない。

## Consequences

- **R2**: workflow agent の worktree に `SubagentStop` が来るかは未確認。展開後に試すと、name が `wf_<run id>-<n>` の形で `SubagentStop` が探すブランチ名に当たらず残り、`-p` の session が workflow の完了を待たずに終わったため、`SubagentStop` が来るか自体は分からなかった。来なければ worktree が残る。`SubagentStop` を逃した worktree（異常終了を含む）を後から回収する仕組みは無い。`git-worktree-cleanup` は「作ってから commit が無い」worktree を TTY 無しでは消さないので、手で `git worktree remove` と `git branch -D` を実行する。
- **R4**: hook 導入前に作られた `.claude/worktrees/*` は、`locked` が付いていて hook では片付けない。手で消す。
- **R6**: remote-control と対話 session が、hook で作った worktree について「変更なし」を判定して `WorktreeRemove` を呼ぶかは、展開後の確認に委ねた。対話 session では呼ばれて消えた。remote-control の session をアプリで終えても `WorktreeRemove` は呼ばれず、変更の無い worktree とブランチが残った。session がつながったままの停止は未確認である。次の手は `docs/plans/claude-worktree-hook-followups.md` にある。
- **R7**: hook の契約（stdout の最後の行がパス、`WorktreeRemove` が呼ばれる条件、`agent_id` と name の対応）は公式 docs と試した結果に依存する。Claude Code の更新で変わると、作成は目に見えて失敗するが、片付けは空振りして worktree が溜まる（目に見えにくい）。確認手順は `docs/commands/git-worktree-cleanup.md` の「Claude Code の worktree hook の確認手順」にある。
- **R9**: 撤去は、`home/dot_claude/.settings.hooks.json.tmpl` から `WorktreeCreate`・`WorktreeRemove`・`SubagentStop` の登録を消して `chezmoi apply` する。残った `.git/worktree/worktree-*` は remote-control の片付けで消えなくなるので手で消す。復旧の手順は上の文書にある。
- **R10**: `.gitattributes` の filter（smudge / process / clean）は checkout と `git status` で実行されうる。既定の Claude Code も同じ repo で同じ git を呼ぶので、既定より広げない。`core.hooksPath=/dev/null` により `post-checkout` hook は実行されない（既定とは違う）。人が `git-worktree-create worktree-foo` で作った worktree も管理下に入る（`WorktreeRemove` を呼ぶのは Claude Code だけで、自分が作ったパスでしか呼ばない）。
- 判別できない入力が cleanup の entry に来たら exit 0 にする。

## Amendments

### 2026-10-31: hook の経路でも依存を準備する

D5 の「install しない」を改める。理由は、`git-worktree-create` が新しいブランチに install するのに hook は install せず、作成の経路で依存の有無が食い違っていたためである。当時の却下理由「origin 起点では CLI も script を自動実行しない」は誤りで、CLI が止めるのは `origin/<branch>` の取り込みだけである。却下した代替案の「`git-worktree-create` は現在の HEAD から切る」も古く、今は origin の既定ブランチから切る。置き場は D1 の後に `~/worktrees/<repo>/` へ移った（`ed100512`）。

依存の準備は新しい CLI `git-worktree-deps` に移し、CLI と hook の両方が呼ぶ。作成処理は統合しない。stdout の契約、ブランチ名、fetch の有無、片付けの判定が違い、統合すると D1〜D4 の作り直しになるからである。

- **経路の分け方**: name が `agent-` か `wf_` で始まれば subagent 用として install しない。hook の入力に他の目印が無い。`claude --worktree agent-foo` のようなセッションも install せず、`SessionStart` の案内で伝える。`SubagentStart` で install する案は、subagent の開始を待たせるので採らなかった。
- **信頼の線**: hook の新規作成は CLI の新規ブランチと同じ扱いで install する。起点は fetch なしの `origin/HEAD` である。install の script は Claude Code の環境をそのまま受け取る。PM が private registry の資格情報を読むためで、手で install するのと同じ範囲である。信頼できない repo を開くと、worktree を作るだけでその repo の script が実行される。security reviewer はこれを High と評価し、信頼済みの repo に限るか opt-in にするよう求めたが、利用者が今の形を承認した。
- **失敗**: install の失敗や打ち切りでも、hook は worktree のパスを返す。
- **途中の `node_modules`**: 失敗したら、install の前に無いか空だった `node_modules` の中身を消す。案内は空の `node_modules` も未 install と扱う。消している間は `.git-worktree-deps-incomplete` を置く。install の前から置く案は、手で install して成功しても消えず、誤った案内が続くので採らなかった。回復は CLI の再実行である。`deny-node-modules` hook が agent の削除を拒否するからである。
- **期限**: hook が渡す `--timeout` は、150 秒と「240 秒 − 経過 − 40 秒」の小さいほうで、30 秒未満なら `--no-install` にする。CLI 全体の期限は「240 秒 − 経過 − 10 秒」で、hook が起動時に付けてプロセスグループごと SIGKILL で止める。10 秒未満なら呼ばない。`timeout` も `gtimeout` も無い環境では install せず案内に戻す。打ち切りと消去を保証できないからである。150 秒は仮の値である。
- **`--no-install`**: PM の実行だけを省く。VM の attach と host の sync は行う。再利用した worktree にも呼ぶ。attach は繰り返しても重ねて mount しない。
- **VM の削除**: helper があれば `agent-vm-node-modules remove <wt> -- git …` を通す。helper が拒否したら git を呼ばず worktree を残す。helper が無ければ mountinfo を読み、mount が無いと確かめられたときだけ git で消す。helper が無いときは常に残す案は、消せる worktree が subagent の数だけ溜まるので採らなかった。hook の経路で attach しない案は、install が host の `node_modules` に入るので採らなかった。
- **案内**: VM で `node_modules` が mount と確かめられなければ、install を勧めず attach を案内する。

確かめ直す条件: name の形は Claude Code 2.1.314 で 1 回ずつ観察したものである。Claude Code を更新して name の形が変わると、subagent でも install され、`origin/HEAD` の script も実行される。作成は失敗しない。更新後に片付けが空振りしているように見えたら、同時に name の形も確かめる。確認手順は `docs/commands/git-worktree-cleanup.md` にある。

2026-10-31 の実機確認（使い捨ての pnpm repo で `claude -p` を起動。1 回ずつ）:

- `--worktree agent-foo`: install されず、`[deps]` が session に入る。
- `--worktree probe`: `node_modules` が入り、`[deps]` は出ない。
- `isolation: "worktree"` の subagent: install されず、`[deps]` が subagent に入る。
- 150 秒の見直し: lockfile 10084 行の repo を新しく clone して `pnpm install --frozen-lockfile` を 3 回実行し、1.40〜1.75 秒だった。pnpm の store に中身がある場合の値で、store が空の場合は測っていない。超える実測が無いので 150 秒のままにする。
- `wf_` の worktree、Remote Control、VM の実機は未確認である。

### 2026-11-18: 一度の失敗で再開できなくならないようにする

D2 の「再利用は同じ置き場・同じブランチで登録済みのときだけ」と、D4 の「`WorktreeRemove` は `remove --force` で消す」を改める。

きっかけは、remote-control の `--spawn worktree` のセッションが再開できなくなったことである。WSL のハングで remote-control を再起動した後、アプリから開き直せなかった（awai、dotfiles-feedback `20261118T094733Z-8c322c7f1464`）。`WorktreeRemove` は作業がある worktree でもディレクトリを消してブランチだけを残し、次の `WorktreeCreate` はそのブランチで `branch-exists` になった。セッションが worktree の中で別ブランチへ switch していると、`path-occupied` になった。どちらも、hook が自分で作った状態のせいで、同じ name の作成が失敗し続ける。

**所有の印**: hook はブランチを作る直前に `git config branch.worktree-<name>.claudeWorktree true` を書く。印を先に書くので、間で止まっても印の無いブランチは残らない。worktree の無いブランチに付け直すのも、`WorktreeRemove` がブランチを消すのも、印のあるブランチだけである。ブランチを消すときは印も消す。印の無い同名のブランチは人のものとして扱い、作成は `branch-exists` で失敗して、採用のコマンドを出す。名前（`worktree-<name>`）で所有とみなす案は、R10 のとおり人も同じ名前を使えるので採らなかった（利用者の決定）。この変更より前に hook が作り、worktree を失ったブランチには印が無いので、一度だけこの失敗になる。

**作成の判定**: target（current root、無ければ legacy root）の状態ごとに、次のように扱う。

- 登録があれば、HEAD が何でも使い回す。HEAD が自分のブランチでなければ warning を出す。
- 登録があってディレクトリが無ければ、その 1 件の登録だけを `git worktree remove` で外して判定し直す。
- 印のあるブランチだけがあれば、`git worktree add` で付け直す。
- target に空のディレクトリがあれば、消して続ける。

`add -f` と `git worktree prune` は使わない。`add -f` は checkout 中のブランチの拒否まで外し、prune はリポジトリ全体の登録に及ぶ。

**中断した add**: `git worktree add` をプロセスグループごと kill すると（WSL のハング、hook 自身の締め切り）、target は登録済み・`locked initializing`・checkout の途中で残る。git 2.43.0 で 2〜200 ms の 7 回とも、この形になった。未登録で中身のあるディレクトリは残らなかった。lock が add の時間の上限より新しければ、並行する add とみなして締め切りまで待つ。古ければその場で直す。ディレクトリが `.git` だけか無ければ外して作り直す。ファイルがあれば、`read-tree HEAD` と `-f` なしの `checkout-index -a` で欠けたファイルだけを足す。どちらの場合もファイルは消さない。

**片付け**: worktree の状態ごとに、処遇を「消す」「退避して消す」「ほっとく」のどれか 1 つに決める。「作業なし」は、HEAD が自分のブランチで、D3 を満たし、`git status` に変更も未追跡のファイルも無く、ignored が `node_modules` と本体を指す `.tmp` の symlink だけであることを指す。

| worktree の状態                                                   | `WorktreeRemove`                 | `SubagentStop` |
| ----------------------------------------------------------------- | -------------------------------- | -------------- |
| ブランチに所有の印が無い                                          | ほっとく                         | ほっとく       |
| 作業なし                                                          | 消す。ブランチと印も消す         | 消す           |
| commit だけ                                                       | 消す。ブランチと印は残す         | ほっとく       |
| 未 commit の変更、未追跡のファイル、別ブランチか detached の HEAD | 退避して消す。ブランチと印は残す | ほっとく       |
| `.env` などの ignored のファイルだけ                              | 消す。退避しない                 | ほっとく       |
| 退避の作成に失敗した                                              | ほっとく                         | ―              |

`WorktreeRemove` は、対話の `claude --worktree` を終えるときに、利用者が「remove」を選んでも呼ばれる。初めの案は作業があれば残すものだったが、それでは利用者が自分で削除を選んでも worktree が消えず、利用者が認めなかった。hook の入力からは、利用者が選んだ削除か、聞かれない片付け（remote-control、ExitWorktree）かを区別できない。そこで、どちらでも消し、聞かれない片付けで作業を失わないよう、消す前に退避する。

退避は、HEAD を親にして、tracked の変更と未追跡のファイルを入れた commit で、`refs/claude-worktree/<ブランチ名>/<UTC の時刻>` に置く。HEAD が別ブランチや detached でも、その commit は退避の親から辿れる。ignored のファイルは、秘密を git の object に書かないよう退避しない。commit はブランチに残り、印もあるので、次の作成が付け直して再開できる。

印の無いブランチの worktree を消すと、ブランチだけが残り、次の作成が `branch-exists` で止まる。そこで作業の有無にかかわらず残す（実装の後に見つけ、利用者が選んだ）。この変更より前に作られた worktree は、利用者が「remove」を選んでも残り、`git-worktree-cleanup` で片付ける。

残すときは exit 1 にする。公式 docs は、exit 0 を「消えた」、0 以外を「残った」と扱い、remote-control の片付けでは端末に `worktree removal failed, kept: <path>` と出る。`SubagentStop` は利用者の選択ではないので、作業がある限り残す。

**失敗の出力**: 作成のすべての失敗は、stderr に 2 行を出す。1 行目は人が読む文で、shell 用に引用した戻し方のコマンドを付ける。2 行目は `worktree-create-failure: ` に続く JSON で、`{"v":1,"reason","message","recovery":{"argv":[…],"cwd":…}|null,"path"}` の形である。remote-control の側からは debug ログでしか見えないので、grep できる形にした。`recovery` を文字列でなく argv にしたのは、パスに shell の記号が入っても、写して実行したときに別の命令が動かないようにするためである。

報告された 2 経路だけを直す案は、prunable、旧置き場、中断した add に同じ種類の失敗が残るので採らなかった。

## References

- `home/dot_claude/rules/developer-experience.md` の Git Worktree Convention
- Claude Code 公式 docs: hooks（`WorktreeCreate` / `WorktreeRemove`）、worktrees、remote-control
