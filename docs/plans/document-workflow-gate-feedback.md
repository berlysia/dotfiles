# Document Workflow の gate と rules への持ち越し

cpk-events のセッション（2026-10-29）から届いたフィードバックのうち、未着手の項目である。
受け口は dotfiles-feedback の private repo の 20261029T063524Z-5f77d01329df である。
完了した項目は削除し、空になったらこのファイルを削除する。

## 生成物の書き込みが Scope の外として止まる

- 観察: gitignore 済みの生成物（fixture のコピー）への書き込みを、委任中の gate が spec の Scope 外としてブロックした。
  同じコピーをユーザーが `!` で実行すると通った。
- cpk-events セッションの見立て: gate が守るのは Claude の書き込みのみのため、承認を経ずに人へ作業を代行させる抜け道になる。
- 対応方針: gitignore 済みの生成物を別扱いできるか決定する。
  ブロックし続ける場合は、ユーザーが代行実行した事実も記録に残す。

## 実装中に見つかった Scope の漏れを足す手段が無い

- 観察: spec の Scope から 1 ファイル漏れていると、plan または spec の承認をやり直すしかない。
- 対応方針: 「このファイルを Scope に追加する」にユーザーが一言で同意できる経路を検討する。
  実現すれば、上記の抜け道が不要になる。

## Scope のディレクトリの項目が前方一致で照合されていないらしい

- 観察: Scope に記載したディレクトリ（末尾が `/`）配下のファイルへ書き込むたびに、`off-plan-writes.log` に Scope 外の書き込みとして記録が残った。
- 対応方針: 末尾が `/` の項目の照合処理を確認し、誤りがあれば修正する。
  誤検知がログに混入すると、本当に Scope 外の書き込みが埋もれる。

## 完了の gate が、計画した途中の失敗を読めない

- 観察: 承認済みの plan に「ある task までは typecheck が通らない」と明記していたにもかかわらず、Stop の completion-gate が typecheck を実行して 3 回停止させた。
- 対応方針: 承認済みの plan が途中の失敗を宣言している間は、gate がその宣言を参照する仕組みを検討する。

## Bash の書き込み先の判定で手数が増える

- 観察: 書き込み先を変数で記述するとブロックされたため、リテラルの絶対パスに書き直した。
  また、japanese-check の gate は同一コマンド内で review を記録するより前に判定し、commit をブロックした。
- 対応方針: 安全側に倒れているため実害はない。
  手数を減らせるか、他の改修のついでに確認する。

## テストを走らせる実装を Codex に渡す前提

- 観察: Codex の sandbox では、Python のテストが `listen EPERM 127.0.0.1` で動作しなかった。
- 対応方針: 「テストを実行して検証する実装は Codex に向かない場合がある」旨を model-offloading のルールに追加するか決定する。

## spec の改訂後、済んだ plan-N が新しい plan の書き込みを拒む

提案・未決。出どころ: dotfiles-feedback 20261029T092651Z-3e3e0951e7db。

- **観察**（2026-10-29、session 5b0ab66e、二層モード）: plan-1〜plan-4 は承認・実装・merge まで完了していた。
- その後 spec.md を改訂して再承認したため、plan-1〜plan-4 の `parent-spec-hash` が現在の spec の hash と一致しなくなった。
- 新たに承認した plan-5 の Files に、plan-1〜plan-4 と共通するファイル（テストファイル等）が含まれていた。
- `lib/workflow-gate.ts` の `evaluateTarget`（570-592 行付近）は、書き込み先を Files に含む plan を番号順に評価し、最初の 1 件で判定する。そのため blocked の plan が先に見つかると即座に deny を返す。
- 結果として、承認済みの plan-5 があっても完了済みの plan-1〜plan-4 が先に blocked と判定され、共有ファイルへの書き込みが拒否された。
- ユーザーの判断で plan-1〜plan-4.md を workflow dir の `archive/` へ移動した。gate は workflow dir 直下のみを参照するため、これで通過した。
- 問題点: 実装完了済みの plan を退役させる仕組み上の手順がなく、手動で移動するしかない。
- **報告者の提案**（いずれか）:
  - 最初の 1 件で決めず、承認済みのいずれかの plan が書き込み先を列挙していれば許可する
  - 実装済みの plan を退役させる workflow-cli のコマンドを追加する
- **未決**: 前者は gate の判定を緩めるため、blocked の plan と承認済みの plan が同じファイルを挙げたときの優先順位を決める必要がある。後者は、退役した plan の記録を `archive/` のどこに残すかを決める必要がある。

## インタプリタの heredoc の書き込みが Document Workflow の gate を通る

提案・未決。出どころ: dotfiles-feedback 20261029T092651Z-37cb7225efe0。

- **観察**（2026-10-29、session 5b0ab66e）: 実装を委譲した sonnet の subagent が、worktree のテストファイルを Python の heredoc（`python3 - <<...`）で書き換えたところ、gate に拒否されなかった。
- 同じファイルを Edit ツールで書き換えようとすると gate に拒否された。subagent 自身がこの差異に気づき、作業を中断して報告した。
- 書き込み先はいずれも承認済み plan の Files に含まれており、承認範囲外の書き込みは発生していない。
- `workflow.md` には「インタプリタの heredoc は guard が書き込みと判定しうる」と記載されているが、今回は判定されずに通過した。
- **報告者の提案**: インタプリタの heredoc や `-c` による書き込み経路を Bash guard で書き込みとして扱い、判定できない場合は拒否側に倒す。
- 対象: Bash guard、document-workflow-guard。
- **未決**: 通過した理由（判定対象外だったのか、書き込み先を読み取れなかったのか）は未確認である。現行 guard の判定ロジックを読み、通過したコマンド形式を再現するところから着手する。

## Claude Code の worktree セッションで wfDir が本体の checkout を指す

提案・未決。出どころ: dotfiles-feedback 20261125T032715Z-6dd1c05ec7fd。

- **観察**: セッションの cwd は、Claude Code が作成した worktree の `<repo>/.claude/worktrees/<name>` だった。
  `CLAUDE_PROJECT_DIR` は本体の `<repo>` を指していた。
- `workflow-cli dir` は `<repo>/.tmp/sessions/<id8>`（source=derived）を返した。
  この wfDir への Write と Edit は、worktree の外への書き込みとして PreToolUse で拒否された。
  拒否したのが dotfiles の hook か Claude Code 本体かは未確認である。
- worktree 側の `.tmp` を本体の `.tmp` への symlink にすると、research.md は書けた。
  一方、spec.md と testament.md は Document Workflow の gate が wfDir の成果物と認めず拒否した。
- 報告者は scratchpad で書いてから Bash の `cp` で置いた。これは「成果物は Edit と Write で書く」という rules/workflow.md の規則に反する経路である。
- **コードの現状**（2026-12-04 に確認）: `cli/workflow.ts` は `getProjectRoot()`（`lib/project-root.ts`）を基点に wfDir を導く。この関数は `CLAUDE_PROJECT_DIR` を hook 入力の cwd より優先する。
  `resolveWorkflowDir`（`lib/workflow-resolve.ts`）は、包含を realpath で判定するが、返す `dir` は字句のパスである。利用側は `startsWith(wfDir + "/")` で照合するため、symlink を経由したパスは一致しない。
- **報告者の提案**: cwd が `CLAUDE_PROJECT_DIR` 配下の worktree のときは、wfDir をその worktree の `.tmp/sessions/<id8>` に解決する。あるいは gate のパス照合を realpath に揃える。
- **判断すること**: worktree セッションの wfDir を本体と worktree のどちらに置くかを決める。
  worktree に置くと、worktree の片付けで成果物が消える。本体に置くと、Claude Code の worktree 隔離と衝突する。
  realpath での照合に切り替える場合は、同じ project の別名（`~/proj` と `/mnt/data/proj` など）の扱いも合わせて決める。
  `resolveWorkflowDir` のコメントは、この別名を字句のパスを返す理由に挙げている。
