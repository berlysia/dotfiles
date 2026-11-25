# ADR-0023: Document Workflow の同一性（セッション・版・場所）を確定させる

## Status

accepted (2026-10-02)。予約プロンプトの承認、AskUserQuestion による承認経路、plan-N 承認の委任（ADR-0028）、承認質問への作業識別と文書タイトルの追加を Amendments に追記した。

## Context

Document Workflow の各部品（hook・`workflow-cli`・gate）が、「どのセッションの workflow か」「人間がどの版を承認したか」「どのディレクトリを基準にするか」を別々の情報源から決定しており、次の 4 件の障害が発生していた。

- **#197**: `/clear` の後の `workflow-cli` が、別セッションの承認済み plan を暗黙的に書き換えた。CLI は env（`CLAUDE_SESSION_ID` / `DOCUMENT_WORKFLOW_DIR`）しか参照できず、hook は入力の `session_id` を参照する。両 env が同じ古いセッションを指していたため、env 同士の比較では検出できなかった。
- **#221**: 承認の後に plan を改訂しても、レビューを通し直せば再承認なしで実装に進めた。`Approval Status: approved` の行はモデルが書ける文書の 1 行にすぎず、人間の承認とモデルの書き込みを区別できなかった。
- **#209**: worktree に入る・`cd` するたびに、guard・CLI・`status` が別の workflow dir を参照した。`## Files` の相対パスの基準も `status` と guard で異なっていた。
- **#216**: worktree の中では `git-worktree-create` が失敗した。

別ターミナルでの実測では、`/clear` の前後で `CLAUDE_CODE_SESSION_ID` が新しいセッションの値に追従し、hook の `session_id` も同じ値に追従した（CHANGELOG も一致を明記している）。`/resume` では ID が維持される。この実測が、CLI が `CLAUDE_CODE_SESSION_ID` を使用する前提となった。同じ試行では `CLAUDE_ENV_FILE` 由来の `CLAUDE_SESSION_ID` も追従したため、#197 で古い値が残った経路は特定できていない。ユーザー側の配送を同一性に使わないという判断（K4）は、経路が特定できないまま維持した。

## Decision

支配軸は正しさ（3 つの同一性を 1 つの情報源・1 つの関数に集約する）であり、次に安全性（承認をモデルの書き込みから切り離す）である。

- **K1（root は `getProjectRoot()` 1 つ）**: 優先順は `CLAUDE_TEST_CWD`（テスト専用）、`CLAUDE_PROJECT_DIR`、入力の cwd、`process.cwd()` とする。root を決定する 9 個の hook がこれを使用し、ツール呼び出し時点の cwd を表す値（相対パスの解決）は別のまま残す。`session.ts` が `CLAUDE_PROJECT_DIR` を `CLAUDE_ENV_FILE` に export し、Bash でも同じ値を参照できる。
- **K2（`## Files` の基準）**: 相対エントリは、対象ファイルが属する同一リポジトリの worktree の toplevel からの相対パスで照合する。toplevel は root と一致するか、`.git` ファイルの `gitdir:` が `<root>/.git/worktrees/` 配下を指す場合のみ採用する。git は spawn しない。
- **K3（CLI の wfDir）**: `resolveWorkflowDir({ cwd: getProjectRoot(), sessionId: CLAUDE_CODE_SESSION_ID })` で決定し、hook と同じ関数・同じ入力にする。`CLAUDE_CODE_SESSION_ID` がない場合（人間のターミナル）は `--wf-dir` を必須とする。`--wf-dir` が解決値と異なる場合は警告し、決定元を `source=override` とする。
- **K4（出力としての env を廃止）**: SessionStart は `CLAUDE_SESSION_ID` と `DOCUMENT_WORKFLOW_DIR` を export しない。wfDir は `workflow-cli dir`、セッション ID は `$CLAUDE_CODE_SESSION_ID` で取得する。置き換え漏れは `workflow-env-references` の検査テストで固定した。起動時 pin（`DOCUMENT_WORKFLOW_DIR=… claude`）は入力として残す。
- **K5（CLI の書き込み系）**: `stamp` / `triage` も素のファイル名のみを受け付ける。成功時は `wfDir=` / `source=` / `wrote=` を 1 行ずつ出力する。
- **K6（gate の一本化）**: guard の判定を `workflow-gate.ts` の `evaluateDocument` / `evaluateTarget` に移し、`workflow-cli status <path>` が同じ結果を表示する。まず挙動を変えない移設として実施した。
- **K7（承認は発話で記録）**: UserPromptSubmit の `approval-recorder` が、全体が `承認` / `approve` に任意の文書名と末尾の句点・感嘆符を付けただけの発話に反応する。承認待ちの文書がちょうど 1 件の場合は名前なしで、それ以外は文書名を付けた場合のみ記録する。記録は `approvals.log` への追記、承認行の書き換え、読み直し確認の順で行い、同じ発話の繰り返しは冪等に完了する。`/execute-plan` は承認操作から除外した。
  - 名前を付けた承認は全か無か: 名前を付けた文書がすべて承認条件を満たす場合のみ全件を記録し、1 つでも満たさない場合は何も書かない。部分的な承認を作らないためである。
  - 文書名は大文字小文字を区別し、`approve` のみ区別しない: macOS の大文字小文字を区別しないファイルシステムで `PLAN.MD` を読めてしまい、gate が照合しない名前で log に書かれるのを防ぐためである。
  - 出どころ: UserPromptSubmit の入力の `source` が `user` か未設定で、かつ `agent_id` がない場合のみ記録する。それ以外は「記録していない」と返す。返答は `additionalContext` に加えて `systemMessage` でも出力する（ユーザーに直接見えるのは後者である）。
- **K8（`approvals.log` と gate の条件）**: 1 行 1 JSON（`{"v":1,"doc","hash","session","at"}`）とし、読み手は同じ `doc` の最後の行のみを使用する。gate は既存の 5 条件に「最新の承認 hash = 現在の文書 hash」を追加する。`session` は監査用であり照合しない。log が読めない場合（同名のディレクトリ・権限・symlink のループ）は、読み手が例外を投げず `readError` を返し、診断が `ledger-unreadable` を出力して gate を閉じたままにする。例外を投げると guard の catch が fail-open で通してしまうためである。
- **K9（モデルによる承認の書き込みをブロックする）**: guard が、wfDir の `.md` への Write / Edit / MultiEdit で承認済みの承認行を増やす操作、および `.tmp/sessions` 配下の `approvals.log` への書き込みを deny する。位置づけは多層防御であり、gate の安全性は K8 のみで成り立つ。承認行は値ではなく件数で比較する（旧内容が承認済みの行を引用している場合、値の比較では本物の承認行を approved にする編集が素通りするため）。カウント時は先頭のハイフン欠落を許す寛容な形で集計し、パスは realpath と大文字小文字を無視して比較し、判定の例外は fail-closed で deny とする。自身のセッションに加えて `.tmp/sessions` 配下のすべての `approvals.log` を対象とし、他セッションの log を偽造して task-handoff で持ち込む経路も閉じる。
- **K10（file-access-guard）**: 解決済みの wfDir への書き込みを許可する。worktree 内で作業しても wfDir は repo root の外にあるためである。
- **K11（`git-worktree-create`）**: `git rev-parse --path-format=absolute --git-common-dir` を基準とし、どの worktree からでも `<main>/.git/worktree/<branch>` に作成する。
- **K12（文書）**: 本 ADR、ADR-0013 の Open observation items 1 の解消追記、`rules/workflow.md` の承認の記述と Executive Summary の雛形、reference スキルの承認と worktree の節を更新する。

## 却下した代替案

- **差分最小案**: CLI の不一致警告の強化、`--wf-dir` の必須化、改訂時に承認行を `pending` に戻す無効化案、guard の `## Files` 解決のみを `CLAUDE_PROJECT_DIR` 基準にする案、`--git-common-dir` への変更のみの #216 対応。警告の強化では、両 env が同じ古いセッションを指す障害を env 同士の比較で検出できない。`--wf-dir` の必須化では、モデルがその dir を知る手段が古くなりうる env しかない。無効化案は #221 の経路を塞ぐが、承認行を approved にする操作がモデルの書き込みのまま残り、人間の承認と区別できない。
- **承認行をモデルが書く現行のまま hash のみを記録する案**: 人間が見ていない状態でモデルが承認を成立させられる点が変わらない。
- **`/execute-plan` を承認として残す案**: 承認と実装開始が 1 つの操作になり、承認した版を特定できない。承認は発話で、`/execute-plan` は承認後に実装を開始する操作へ分離した。
- **承認行を人間が手動で書き換える案**: 版に結びつかず（#221 の経路が残る）、人間の操作が増える。

## Consequences

1. **配備後は Claude Code を再起動する**: 配備前のセッションの Bash env には旧 SessionStart の `DOCUMENT_WORKFLOW_DIR` が残り、`CLAUDE_PROJECT_DIR` はないため CLI は失敗する。`rules/workflow.md` の古い記述もコンテキストに残るため、再起動するまでモデルの書き込み先を信用しない。
2. **進行中の workflow の再承認**: 配備前の承認は log にないため gate が停止する。診断の指示どおり会話で「承認 <文書名>」と入力すれば回復する。互換の例外は設けない。
3. **承認後に hook が文書を書き換える**: モデルの次の Edit が「読み込み後に変更された」で失敗しうる。読み直せばよい。
4. **task-handoff の複製でも承認が引き継がれる**: log の `session` は照合に使用しない。文書が同じ版であれば承認は有効である。
5. **人間による手動の再承認**: 取り消した後に人間が承認行を手動で approved に戻すと、log の最新 hash が一致していれば再発話なしで通る。モデルには K9 により実行できない。
6. **log の `v` を上げる際は読み手を先に配備する**: 読み手は `v !== 1` の行を読み飛ばして `ignored-lines` を出力する。書き手のみを先に上げると、すべての承認が読み飛ばされる。
7. **`ignored-lines` と `ledger-unreadable` を診断に必ず出力する**: 読み飛ばした行や読めない log を黙って破棄しないためである。読めない log は gate を閉じたままにする（例外にすると guard が fail-open で通すため）。
8. **`CLAUDE_PROJECT_DIR` は export し続ける**: Bash の env に残る値だが、`/clear` をまたいでも同じプロジェクトを指すため #197 の取り違えは起きない。`CLAUDE_TEST_CWD` が本番に漏れると優先される点は followups 課題 E で追跡中である。
9. **K4 の検査テストの許可リスト**: 禁止形を含むのは guard の docstring 2 か所のみであり、許可リストはその範囲に限る。
10. **K1 が置き換えるのは 9 個の hook**: `plan-review-automation` と `file-access-guard` はツール cwd の用途のみを持つ（`file-access-guard` は K10 で `getProjectRoot()` を新たに使用する）。
11. **Bash による log への追記はブロックしない**: 不注意な逸脱を防ぐ仕組みであり、意図的な迂回への耐性は主張しない。
12. **出どころの判定は `source` に依存する**: 公式ドキュメントの UserPromptSubmit 入力には記載がないが、`cc-hooks-ts` 2.1.281 の型にある `source` が `user` か未設定の場合のみ記録する。サブエージェント内の発火（`agent_id` あり）も記録しない。モデルが「承認」のみのプロンプトを予約するのは意図的な迂回であり、当初は耐性の外に置いた。当初の前提「値がないのは古い Claude Code」は実測で成り立たなかったため、予約経路は Amendments の「改訂（2026-10-03）: 予約したプロンプトの承認（課題 J）」で扱う。測定（Claude Code 2.1.287）では、ユーザーが入力した「承認」、Remote Control 経由の「承認」、予約の発火のいずれでも `source` は値なしで届き、`source` では区別できない。承認待ちが 1 件の状態でユーザーがターミナルから `approve` と入力すると、`approvals.log` に 1 行が追記され、その `hash` は `workflow-cli status` の hash と一致し、gate の 6 条件が揃った。
13. **文書名なしの「承認」は、承認待ちが 1 件であれば別の話題への返事でも記録される**: 記録した場合は対象・hash・取り消し方法を `additionalContext` と `systemMessage` で必ず通知する。

## Amendments

### 改訂（2026-10-03）: 予約したプロンプトの承認（課題 J）

Consequences 12 の前提を訂正し、予約プロンプトの扱いを再定義する。Consequences 12 の本文は残す。測定の詳細は `docs/plans/workflow-guard-followups.md` 課題 J の表（M0〜M4）にある。

- **前提の訂正**: Claude Code 2.1.287 の実測では、ユーザーが入力したプロンプト（M0）も、`CronCreate`・`/loop`・`ScheduleWakeup` の発火（M1〜M4）も、UserPromptSubmit 入力の `source` は値なしで届いた。値がないのは古い版のためではなく、この版の通常状態である。
- **決定**: `document-workflow-guard` が、`CronCreate` と `ScheduleWakeup` の PreToolUse で、`prompt` が承認形式のものを deny する。記録の仕組み（K7）と gate（K8）は変更しない。
  - KD1: deny は guard に配置する。K9 の延長として、モデルが承認発話を生成することをブロックする位置づけである。予約 2 ツールの経路に限った防御であり、この経路では recorder が発火時に区別できないため、他に防御層はない。
  - KD2: wfDir や workflow の状態に関係なく deny する。承認待ち文書の有無は、予約時点と発火時点で変わりうる。判定は文面のみで行い、wfDir の解決より前に配置する。
  - KD3: `parseApprovalUtterance` を `lib/workflow-approval.ts` に移し、recorder と guard が同じ関数を使用する。guard が implementation を import しないようにするためである。
  - KD7: 判定は recorder より緩める。`parseApprovalUtterance` に加え、NFKC 正規化と `\p{Cf}`（ZWSP・BOM など）の除去を行った文面でも判定し、いずれかが承認形式であれば deny する。緩めた分の誤 deny は許容する。
  - KD8: 予約の分岐は fail-closed とする。guard 全体の catch は fail-open のため、分岐は独自の try を持ち、判定中の例外は deny とする。`tool_input` が object でない、または `prompt` が文字列でない場合は、予約される文面がないため allow とする。
- **根拠**: `prompt: "承認"` の `CronCreate` は、auto-approve の Layer 2a（静的ルール）が allow し、Layer 2b（LLM evaluator）も allow した。permission 層は、承認形式のプロンプト予約をブロックするどころか、正当な作業として通過させていた。予約時の文面と発火したプロンプトの文面は一致した。
- **却下した案**: 課題 J の (b)（記録を transcript が書き出された後へ移す）は、公式ドキュメントが transcript の書き出し遅延を許容しており、`turnOrigin` / `promptSource` が文書にも CHANGELOG にもないため、承認の 1 経路を保証のないタイミングと形式に依存させることになる。課題 J の (c)（AskUserQuestion の回答で受け取る）は、この時点ではユーザーの操作が変わるうえ連動する文書が多いため却下し、次の改訂で採用した。
- **Consequences**:
  - ユーザー自身が入力する `/loop 5m 承認` も deny される。承認は 1 回の発話で済み、繰り返す用途はない。deny の理由には、会話で入力するよう記載する。
  - 調査していない入口を閉じたとは主張しない。対象外は `RemoteTrigger`（クラウドの別セッションで実行され本セッションの recorder に届かないというのは推論であり未実測）、Monitor の通知、Bash から `claude` を起動する経路（R4 と同列）である。
  - 発火時の変換が KD7 の正規化範囲を超える場合、予約時点では検出できない。実測では予約と発火の文面に差はなかった。
  - 再訪条件: PreToolUse で文面を参照できない入口が見つかった場合、または未調査の入口で承認形式のプロンプトが UserPromptSubmit に届くと判明した場合。
  - KD4: recorder の返答に付けていた `probe:` 行は削除した。検証したかった問い（recorder の実行時点で transcript の行が読めるか）に「読めない」と結論が出て、(b) を採用しないため再測定の予定もない。`hook-timer` の `source` / `prompt_id` の射影は、Claude Code の更新で `source` に値が入り始めたかを観測する唯一の手段であるため残す（プロンプト本文は残さず、文字列を 64 文字で切る）。
  - KD5: recorder の `source` 判定は残す。2.1.287 では区別に使えないが、`user` 以外の値が来た際に記録しない挙動は害がなく、版が上がって値が届けば有効になる。

### 改訂（2026-10-03）: AskUserQuestion による承認の経路

前の改訂で却下した (c)（承認を AskUserQuestion の回答で受け取る）を、発話経路を残したまま追加する形で採用する。

- **却下理由の解消**: 「任意の時点で `承認` と打てなくなる」は、発話経路を残すため成り立たない（質問をキャンセルして議論し、完了後に `approve` と入力できる）。「PostToolUse の `tool_response.answers` が未実測」は実測した（各 1 試行）。モデルが入力の `answers` に値を先に入れても、PostToolUse の `tool_response.answers` はユーザーが選択した値になる。複数選択は文字列で届く。Esc でキャンセルすると PostToolUse は発火しない。`tool_response.questions` には表示した質問がそのまま載る。きっかけは、承認待ちが 2 件以上の際に `承認 spec.md plan-3.md` という完全一致文字列を入力する必要があり、「手で打てない完全一致は使えないのと同じ」というユーザーの指摘だった。
- **決定**:
  - 記録は新しい PostToolUse hook `approval-answer-recorder` が `tool_response` のみを読んで行う。`tool_input` は承認の根拠にも veto にも使わない（PostToolUse の `tool_input.answers` にもユーザーの回答が入るため、veto にすると正規の承認が記録されなくなる）。
  - 質問は `workflow-cli ask-approval` が生成する（固定文・`header`・文書名の `label`・`hash=<12 桁>` の `description`・`承認しない`）。recorder は記録時点の状態から質問を再生成し、`tool_response.questions` と深い等価で一致した場合のみ記録する。質問文面をモデルが自由に書けると表示を偽装できるため、生成物との完全一致を求める。
  - 1 回の呼び出しに質問は 1 つ、文書は 3 件までとする。照合は全か無か、記録は文書ごととする。途中で失敗した文書は `ask-approval` を呼び直すと質問に戻る。
  - 記録しない条件（すべて記録しない側に倒す）: 応答に `questions` / `answers` / `annotations` 以外のキーがある / サブエージェントの中 / 文書名が `^(spec|plan|plan-[1-9][0-9]*)\.md$` でない・重複・候補にない / 再生成した質問と一致しない / 回答が正規の `label` と一致しない / `承認しない` と文書の併選 / `annotations` に `notes` がある。`承認しない` は失敗ではなく辞退として返す。
  - `approvals.log` の行に `via`（`utterance` / `ask`）を追加し、`workflow-cli status` が表示する。gate は経路を区別しない。読み手は未知のキーを無視するため `v` は 1 のままにする。
  - guard は承認らしい質問に `answers` / `annotations` があれば PreToolUse で deny する（多層防御。判定の例外時も deny）。`AskUserQuestion` を `GUARDED_TOOLS` に追加し、テンプレートの matcher が `GUARDED_TOOLS` を網羅することをテストする。
  - 文書名なしの `approve` で承認待ちが 2 件以上の場合は、記録せずにモデルに `ask-approval` で聞き直させる。すべてを一括承認する案は、議論の結果一部のみ修正することが通常あるため採用しない。
  - `rules/workflow.md` は容量上限を上げず、5.3 段落を短縮して両経路の記述と「判断を求める点が複数あるときは AskUserQuestion でまとめて聞く」を記載した。
- **信頼の根の移動**: 承認の根拠が「ユーザーが入力した文字列」から「モデルが出した UI へのユーザーのクリック」に変わる。生成物との完全一致により、ユーザーが見る文面は CLI が決定したもののみになる。ただし、質問に載せる文書の集合と順序はモデルが選択でき、保証されるのは「ユーザーの選択を経由した」ことのみである。複数の文書を 1 クリックで承認できることは、オーダーの「一気に承認する」の裏返しとして受け入れた。`承認しない` は記録に残らず、過去の版への承認も取り消さない。
- **Consequences**:
  - `workflow-cli` は呼ぶたびに読み込まれて `chezmoi apply` の直後から新しい挙動になるが、hook 登録は起動時にしか読み込まれない。起動済みのセッションで `ask-approval` を使うと、回答しても記録されない。`ask-approval` の標準エラー出力の注意と、`approve` の発話で回復できる。
  - 非対話実行（`claude -p`、SDK、CI）で host が回答を返す経路の `tool_response` は未実測であり、閉じたとは主張しない。未知のキーがあれば記録しないため、残るのは host が対話と同じ形式で回答を返す場合である。CI の自律レーンは設計面に触れない（autonomous-lane C3）ため承認を行う場面はないが、これは規約による担保である。
  - UI を通らずにモデルの `answers` が結果になる経路（PermissionRequest の hook が `answers` を返すなど）は未実測である。guard の deny で多層にブロックし、permission 層に AskUserQuestion の入力を書き換えるものがないことは確認した。
  - サブエージェント内の AskUserQuestion に `agent_id` が載るかは未実測であり、載らない場合はサブエージェントが出した承認質問への回答も記録される。ユーザーが CLI の生成した文面を見て選択したことは保証されるため、受け入れた。
  - 承認依頼の発火点（rule と triage の出力）は助言であり、強制しない。モデルが質問を出さなくても発話経路で承認できる。Stop hook で強制する案は誤発火が多いため採用しない。
  - 再訪条件: Claude Code の更新で `tool_response` の形式が変わった場合（記録しない側に倒れるため、配備後の確認と同じ手順で再測定する）。
- **配備後の確認（2026-10-03、Claude Code 2.1.288）**: 承認経路は不変条件まで実機で通過した（`ask-approval` の質問での承認、モデルが `answers` を入れた質問の deny、CLI を通さずに言い換えた質問・hash を変えた質問の拒否、Esc キャンセル、承認待ち 2 件での素の `approve` の聞き直し）。不合格は表示の 1 点であり、SessionStart の監査行が画面に出なかった（原因は未確認）。承認経路は戻さない判断とし、表示の件は `docs/plans/workflow-guard-followups.md` に移した。
- **追記（2026-10-04）: `answers` の値は配列でも届く**: 配備後の 2 日間で、承認質問 12 回のうち 6 回は値が選択ごとの配列（`["spec.md"]`）で届き、recorder は文字列のみを受け付けていたため記録されなかった。配列と文字列は同じ版で混在しており、切り替わる条件は判明していない。recorder は文字列と「文字列のみの、要素 1 個以上の配列」の両方を受け付けるようにした。配列は各要素を 1 つの選択として扱い、連結して再分割しない（Other に入力した `spec.md, plan-1.md` を 2 件の承認にしないため）。いずれでもない値は、質問の不一致（`malformed`）と分けて `answerShape` として返し、`approve <文書名>` を案内する。質問の照合と記録しない条件の他の項目は変更していない。

### 改訂（2026-10-06）: plan-N の承認の委任（ADR-0028）

ADR-0028 により、承認質問に 2 問目を追加した。ユーザーが `spec.md` を選択し、2 問目で「委任する」を選択すると、`approvals.log` の `spec.md` の行に `delegate: "plans-in-scope"` が付与される。本 ADR の決定は変更していない。

- 承認を記録するのは、ユーザーの発話とユーザーが回答した質問のみである。委任を記録するのは質問経路のみである。
- 記録側は、2 問とも現状から再生成し、応答と完全に一致した場合のみ記録する。
- guard は、2 問目のみを出した質問であっても、モデルが `answers` を埋めていれば deny する。
- `delegation-uses.log`（委任で通した書き込みの記録）へのツールによる書き込みは、`approvals.log` と同じ箇所で deny する。Bash は対象外のままである。

### 改訂（2026-10-23）: 承認の質問に作業の識別と文書の題を載せる

承認質問の選択肢が文書名と hash のみだったため、並列セッションではどの作業の承認かを質問から判別できなかった。質問文に作業識別を、選択肢の `description` に文書タイトルを載せる。照合の原則（recorder が質問を再生成し、生成物と完全一致した場合のみ記録する）は維持し、表示に追加する情報も生成物の一部とする。

- **決定**:
  - 選択肢の `label` は文書名のまま維持する。回答の判定と文書名の抽出は `label` を参照するため、タイトルが混入しない。
  - 質問文は `Document Workflow の承認（<作業ツリー名> / <workflow id>）: …` とする。識別情報は wfDir のパスのみから生成する。CLI と recorder は同じ `getProjectRoot` と `resolveWorkflowDir` を通るため、同じ値になる。wfDir が既定の形（project root 配下の sessions ディレクトリ直下）でない場合は、作業ツリー名を省略する。両方とも空であれば、変更前の固定文になる。接頭辞は変更しないため、guard・preflight・recorder の「承認らしい質問」判定は変わらない。回答は、再生成した質問文をキーにして引く。委任の質問は固定文のままとする。
  - 選択肢の `description` は `hash=<12 桁>` を先頭に固定し、その後に `「<題>」` を付与する。題は文書の H1 である。hash と同じ読み込みで正規化した本文から、コードフェンス外で最初の `## ` より前にあるものを取得する。題が変われば hash も変わる。
  - 文書やパスから取得した文字列は、表示用の射影を通す。順序は次のとおりである。①空白と制御文字を半角空白に統一する。②backtick・制御文字・bidi・不可視文字を除外する。③題からは `「」` を、作業ツリー名と id からは `（）` を除外する。④NFC。⑤空白を畳む。⑥切り詰める（題は 60 code point、作業ツリー名と id は 256）。⑦NFC。出力は NFC の不動点になるため、クライアントが文字列を正規化して返しても照合は変わらない。作業ツリー名は末尾が区別の決め手になるため、先頭のみを残す短い上限は設けない。
  - `ask-approval` の stderr の注記は変更しない。題も識別も補間しない（ADR-0035 K11）。
- **却下した案**: 題のみを `description` に追加する案は、似た題の作業同士を区別できないため不採用とした。ブランチ名は、recorder の hook で git を起動することになり、質問から回答までの間に checkout すると照合が失敗するため載せない。本リポジトリでは作業ツリーのディレクトリ名がブランチ名と一致するが、一致しないリポジトリではブランチ名は表示されない。`label` に題を入れる案は、`承認しない` を題に書いて選択肢を装えるため不採用とした。題を stderr に出力する案は、ユーザーが見ないため不採用とした。
- **受け入れた差**: 題と作業ツリー名はモデルが記述できる。内容で承認へ誘導することや、全角の `ｈａｓｈ＝` を囲みの中に書くことは防げない。結合文字の連続も除外しない。何を承認するかを保証するのは本文の hash であり、題と識別は判別用の補助である。stdout の題はモデルも読むが、モデルの役割は質問を加工せずに渡すことのみであり、加工すれば recorder が記録しない。委任の質問の `description` が spec の Scope 行を射影せずに補間しているのは、この改訂以前からの仕様であり変更していない。
- **未検証**: 任意の日本語の題を含む文字列が `tool_response.questions` にそのまま戻るか（正規化・trim・長さの上限）。CLI の `CLAUDE_CODE_SESSION_ID` と hook 入力の `session_id` が一致するか。外れた場合は recorder が質問の不一致として記録せず、`approve <文書名>` で記録できる。配備後の確認は `docs/plans/workflow-guard-followups.md` の課題 N に記載されている。

### 改訂（2026-11-17）: 台帳への Bash の書き込みは止めない

guard は、workflow dir の台帳への Write / Edit / MultiEdit を拒否する。Bash による書き込み（`echo ... >> approvals.log` など）は拒否しない。delivery-policy の台帳（`docs/decisions/0046-delivery-policy-ledger.md`）と同様に、パスを含む Bash を拒否するルールを適用するかを検討し、適用しないと決定した。

- **決定**:
  - `approvals.log`、`test-evidence.log`、`delegation-uses.log`、reviewer 実行台帳への Bash による書き込みは、guard で拒否しない。
  - reviewer 実行台帳（`reviewer-runs.log`、`reviewer-runs.codex.jsonl`）を、Write / Edit / MultiEdit の拒否対象に追加する。`workflow-cli stamp` が reviewer を実行した証跡として参照するにもかかわらず、対象から漏れていたためである。
- **理由**:
  - delivery-policy のルールは、コマンド文字列に台帳のパスが含まれるかのみを判定する。変数や glob でパスを組み立てた書き込みや、`cd` 後の書き込みは捕捉できない。同じ方式を適用しても、同じ抜け道が残る。
  - 台帳のファイル名のみで拒否すると、本リポジトリで名前を検索する Bash（`git grep approvals.log`）や、名前を含む commit メッセージ・PR 本文も拒否される。
  - 台帳を偽造して得られるのは実装の着手までである。変更は commit と PR に現れ、merge 前にユーザーが確認する。delivery-policy の台帳は偽造すると merge や push まで進むため、扱いを分離する。
- **却下した案**:
  - 台帳のファイル名を含む Bash をすべて拒否する案は、通常の作業を巻き込むため不採用とした。
  - `.tmp/sessions` と台帳ファイル名の両方を含む Bash のみを拒否する案は、巻き込みは減るが `cd` 後の書き込みを捕捉できないため不採用とした。
- **受け入れた差**: モデルが Bash で台帳に行を書き込めば、ユーザーの承認、テスト実行、reviewer 実行のいずれも実施せずに記録のみを作成できる。guard の拒否文面では、台帳を書くのは recorder と CLI のみであることを伝える。それを読んだうえで Bash に書き換える操作は防がない。
- **再評価の条件**: Bash で台帳に書き込んだ記録が、セッション記録または台帳の点検で 1 件でも見つかった場合は再検討する。

## References

- 設計の全文: `git show 52dc6fd447:docs/plans/workflow-identity/`（research / spec / plan-1〜5。レビューの記録を含む）
- AskUserQuestion による承認の設計の全文（実測の生の記録、却下した代替案、各ラウンドのレビュー指摘）: `git show 52dc6fd447:docs/plans/approval-ask/`
- `docs/decisions/0013-workflow-dir-session-derivation.md`（Open observation items 1 を本 ADR で解消）
- Issue #197 / #221 / #209 / #216
