---
name: document-workflow-reference
description: Document Workflow の機構リファレンス。operator guide (`~/.claude/rules/workflow.md`) から分離した、hash・承認・gate・review round・workflow-cli の仕組みを扱う。deny の原因が分からない・hash が動いた・モード判定や mechanical-lane の可否に迷う・ラウンド予算を超えて延長する・誤って workflow に入って抜けたいとき、または `/document-workflow-reference` と指示されたときに読む。
---

# Document Workflow — Mechanism Reference

operator guide（`~/.claude/rules/workflow.md`）は「何をどの順で実行するか」を扱う。本スキルは「機構がどう動くか」を扱う。

CLI の三状態・hash・承認台帳は両 harness で使用する。`Agent`、`AskUserQuestion`、`UserPromptSubmit`、guard/tripwire の hook による自動実行は Claude Code の経路である。Codex では `workflow-cli sync` で実行証跡と承認を取り込み、`status` を確認して同じ着手条件を守る。CLI の照合を通さず、台帳や承認行を自己申告で補わない。

- ほかの進め方と比較する場合は、人間の確認が実行前の条件なのか、実行後の修正なのかを区別する。
- ルールを文章で伝えることと、hook で実行条件として検査することを分けて説明する。同じ指示の反復を機構に変える考え方は、承認の条件にも適用できる。

## 三状態承認と hash 3 種

各成果物は次の 3 つの状態を満たすと実装可能になる:

- **Plan Status**: `draft` → `complete`（モデルが書く）
- **Review Status**: `pass`（`workflow-cli stamp` が厳密形で書く。手動で転記しない。stamp が受け付ける verdict は pass だけである）
- **Approval Status**: `pending` → `approved`（**人間のみ**。Claude は質問または発話を hook が記録する。Codex は提示後のユーザーの明示承認を `sync` が照合して記録する。下記「承認の記録」を参照）

hash は次のとおりであり、いずれも `workflow-cli` が計算して marker に書く（モデルは転記しない）:

- **auto-review hash**: 成果物全体の正規化 hash である。marker の `hash=` と実ファイルの照合に使う。正規化は marker / intent-triage marker / Reviewer Outputs セクション / Approval Status 値 / チェックボックス状態を除外するため、これらの編集では hash は変化しない。**Review Status の値は除外しない**ため、needs-work → pass で hash が変化する（stamp は Review Status を書いた後の内容で hash を計算するので整合する）。
- **design-hash**: Key Decisions / Files / Scope / Tasks セクションだけの hash である。marker に記録する。
- **review-hash**: Contract Delta / Key Decisions / Alternative Approaches / Files / Scope / Tasks の hash である。同じ round の再 stamp を通すかの判定に使う（「レビューは 1 round」を参照）。
- **parent-spec-hash**: plan-N.md が指す spec.md の hash である。K7 連鎖検証に使う。

## 契約の差分（Contract Delta）

設計層（spec.md、単層の plan.md）の中心は `## Contract Delta` である。承認はこの差分に対して行い、他の節の文章は作業が終われば消えてよい。

- **行の形**: `- 足す|変える|消す: <契約の ID または名前> — <観測できる振る舞い>（守るもの: <テストの題または check id>）`。契約を変えない作業は `- なし: <理由>` の 1 行にする。見出しは `## Contract Delta` に完全一致する行だけを読み、コードブロックの中の行と、ほかの文は数えない。
- **stamp**: pass の stamp は、形式どおりの行が 1 行以上あるときだけ通る。`足す` / `変える` は空でない「守るもの」を、`なし` は空でない理由を要る。plan-N.md には求めない（親の spec の行を実現する側である。テンプレートの「実現する親の行」に書く）。
- **証跡**: `足す` / `変える` の行があると `workflow-test-evidence --none` は拒否される（「テストの証跡」）。
- **機械が見ないこと**: 行が本当か（`なし` が正しいか、守るものが実在するか、plan-N.md が名指しした行を実現するか）はレビューで見る。推奨文がレビュアーにこの観点を渡す。
- **記録**: 作業の終わりに移さない。契約はテストと、作業中のプロジェクトの契約台帳が持つ。

## 承認の記録

承認経路を変更するときは、ユーザーの確定した回答から文書 hash への記録までを追う。model の入力や自己申告は同意の根拠にならない。

質問の生成と再生成では、関数だけでなく引数・root の導出・読み込んだ本文までそろえ、質問全体の一致を検査する。識別表示も生成物に含め、題は hash 対象の本文から取る。表示の正規化順序（空白へ置換 → 不可視文字の除去 → NFC → 空白の畳み込み）と文字数上限を固定し、委任の除外も表示へ反映する。

要約の各項目は層ごとの出典を定め、元の依頼は会話の原文を使う。確認トークンや digest を使う操作では、表示した値を実行引数に渡して機構で照合する。ただし、確認トークン自体は同意の証明ではない。

- **Claude の AskUserQuestion の経路**: `workflow-cli ask-approval` が質問の JSON を出力する（承認待ちの先頭 3 件。残りは記録の後にもう一度呼ぶと出る。注意は標準エラーに出力される）。model はその出力をそのまま AskUserQuestion に渡す。`approval-answer-recorder`（PostToolUse）は `tool_response` だけを読み、記録時点の文書の状態から作り直した質問と深い等価で一致したときだけ記録する。`tool_input` は model が書けるため判定に使わない
- **Codex の発話経路**: `workflow-cli ask-approval` が文書名・hash を提示用に出力し、その版を記録する。model は Executive Summary とともに出力をチャットへ提示する。ユーザーが全文を `approve <文書名>` として返した後、`workflow-cli sync <doc>` が同じ親 session の rollout からその発話を読み、提示後の時刻・文書名・現 hash・readiness を照合して既存の承認処理へ渡す。assistant、子 session、依頼本文や tool output に含まれる approve は承認にしない。提示後の本文変更、条件付きの発言、提示前の承認は記録しない。`sync` → `status` で記録を確認する。ユーザーの返答をモデルが代筆しない
- 記録しない場合: 承認らしい質問でない（一般の質問は黙って通す）/ subagent の中の呼び出し / workflow dir を解決できない / 質問の形が違う / 候補でなくなった文書がある（版が変わった、既に承認済み）/ ユーザーが離席していた / 自由入力 / 「承認しない」の選択 / 指摘（notes）が付いた。いずれも recorder が理由を返す。「承認しない」は過去の承認を取り消さない
- 照合は全か無か（1 つでも合わなければ何も記録しない）。記録は文書ごとに行われ、一部が失敗した場合は失敗した文書だけ `ask-approval` を再実行すると質問に出る。ユーザーが `approve <文書名>` と打つ回復も使える
- ledger の行には記録した経路 `via`（`utterance` / `ask`）が入る。gate は読まず、`workflow-cli status` が `approval via:` で表示する。spec.md の行には `delegate` が付くことがある（下記「委任」）。gate はこれを読む
- guard は承認らしい質問の `answers` / `annotations` を model が埋めた AskUserQuestion を deny する
- Claude では人間が会話で `承認`（複数が承認待ちなら `承認 plan-2.md`）と書くと、`approval-recorder`（UserPromptSubmit）が `<wfDir>/approvals.log` に `{"v":1,"doc","hash","session","at"}`（plan-N.md は `spec` も）を 1 行追記し、承認行を approved に書き換える。発話の全体がこの形で、`source` が `user` または未設定であり、サブエージェントの外のときだけ記録する
- gate の条件は、3 status 行・marker verdict・hash 一致に加えて「log の同じ `doc` の最後の行の hash = 現在の文書 hash」である。plan-N.md ではさらに、その行の `spec`（記録の時点の spec.md の hash。記録の処理が自分で読み、経路から受け取らない）が今の spec.md の hash と等しいことを要る。`spec` の無い古い行は不一致と同じに扱い、plan-N.md は承認待ちの候補に戻る（承認し直せば通る。委任の条件を満たせば委任で通る）。marker の `parent-spec-hash` はツールで書き換えられるため、人がどの spec に対して承認したかを示せるのはこの行だけである。`session` は照合に使わないため、wfDir を複製しても同じ版の承認は引き継がれる
- 診断には `approval: recorded=<12 桁 | none> current=<12 桁>` が出る（plan-N.md は `; spec=<12 桁 | none> current-spec=<12 桁>` も）。読み飛ばした行があれば `; ignored-lines=<N>`、log が読めなければ `; ledger-unreadable`（gate は閉じたまま）と表示される
- 名前付きの承認（`承認 spec.md plan-1.md`）は全か無かである。1 つでも承認以外の条件を満たさなければ何も記録しない。名前なしは、承認待ちがちょうど 1 件のときだけ記録する。2 件以上なら記録せず、model に `ask-approval` で聞き直させる
- 承認後に hash が変化する改訂を行うと再承認が必要である（Reviewer Outputs・marker・チェックボックスは hash に含まれない。承認後の stamp は Review Status 行を書くため再承認が必要である）。取り消しは承認行を pending に戻す
- model の承認行書換（`Write` / `Edit` / `MultiEdit`）と保護台帳への書込は guard が deny する。保護台帳は `approvals.log`・`test-evidence.log`・`delegation-uses.log`・`reviewer-runs.log` である。`reviewer-runs.codex.jsonl`・`reviewer-runs.casm.jsonl`・`reviewer-requests.casm.jsonl` も保護対象に含まれる。Bash 検査は台帳への書込指標を拒否する。未承認時は単独 `--read-only` を `--` より前に持たない `casm spawn` と `casm resume` も deny する。同一 OS ユーザー権限下の外部状態書換は防げないため、「偽造不能」とはみなさない。
- `casm` worker による自己承認は防がれる。`CASM_SELF` 設定時は Codex 親検証と Claude 承認 hook（`approval-recorder` / `approval-answer-recorder`）が記録しない。Codex 親検証は `exec` / `codex_exec` も拒否する。
- `review-request --via casm --seal-nonce` は nonce と最終プロンプト SHA-256 の対応だけを固定する。役割定義や対象文書全文の中身自体の妥当性は検査しない。正規経路は `reviewer-casm-run.ts` であり、素の `casm spawn` による手動レビューは監査対象になる。
- 承認の形のプロンプト（`承認` / `approve` だけなど）を `CronCreate` / `ScheduleWakeup`（`/loop` を含む）で予約することも guard が deny する。予約したプロンプトは UserPromptSubmit でユーザーの入力と区別できないためである

## K7 連鎖検証（二層）

`document-workflow-guard` は実装系書き込み時に read-snapshot で以下を検証する:

1. spec.md の三状態 + marker verdict=pass + hash 一致
2. 対象ファイルが属する plan-N.md（Files セクションに列挙）の三状態 + hash 一致
3. その plan-N.md の `parent-spec-hash` = 現 spec.md hash

`parent-spec-hash` が欠落した plan-N.md は不一致と同じく deny する。
対象を Files に持つ plan-N.md が複数あるときは、どれか 1 つが 2 と 3（または委任の条件）を満たせば通る。ほかの plan の状態や番号の順には左右されない（plan の番号は着手の順と一致しない）。
spec の hash が変わると、配下の全 plan は以前の承認だけでは通らない。現 spec に対するレビューと再承認が必要なため、spec には方針と境界を置き、実行の細部は plan に置く。

## 委任

人間が spec の承認時に委任を選ぶと、条件を満たす plan-N.md は自身の承認なしで gate を通る。
plan-N.md の承認行は `pending` のまま残り、model は委任のために何も書かない。

委任の条件を変更するときは、承認済みという状態を参照する箇所を全件列挙し、gate・guard・tripwire・記録経路・status の許可と診断を突き合わせる。状態の意味を広げると、同じ値に依存する別の検査まで緩むためである。範囲を判定する機構自身は固定の保護対象とし、委任では変更しない。

**通る条件**（すべて満たす）:

- spec.md が gate の条件を満たし、`approvals.log` の spec.md の最終行に `delegate` があり、spec の `## Scope` が有効である。spec の hash が変化すると、委任も無効になる。
- plan-N.md が、承認以外の条件（Plan Status、Review Status、marker の verdict と hash、`parent-spec-hash`）を満たす。
- plan-N.md の `## Files` が 1 件以上あり、全件が spec の `## Scope` に収まる。
- plan-N.md の `## Files` に、保護対象のパスがない。

**`## Scope` の書き方**: `## Files` と同じく、コードブロックに 1 行 1 パスで書く。末尾が `/` の行は dir、それ以外はファイルを表す。`#` で始まる行はコメントである。空白を含む行があるコードブロックは、ブロックごと無視される。次の制限に合わない行が 1 つでもあると、Scope 全体が無効になる。

- 行は 16 行まで、1 行は 120 文字まで。
- 使える文字は、ASCII の英数字と `._/@+-` のみ。
- `/` で区切った要素は、空の要素、`.`、`..` であってはならない（`/` で始まる行、`./src/`、`a//b/` は無効）。

symlink を経由する行は無効にはならないが、どの対象にも該当しない。照合は大文字と小文字を区別する。

**保護対象**（Scope に書いても委任されない）:

- `docs/decisions`、`.skills`、`.github/workflows`、`.git`、`.tmp/sessions` の配下（先頭からの要素が一致するもの）
- `.claude` または `dot_claude` という名前の dir の配下
- `CLAUDE.md`、`AGENTS.md`、`CONTEXT.md`（末尾の `.tmpl` を外して比較する）

保護対象の判定は大文字と小文字を区別しない。checkout の外へ解決されるパスも委任されない。

**選び方**: Claude Code の `workflow-cli ask-approval` は、質問に出す 3 件の中に spec.md があり、委任できる Scope の行が 1 つ以上あるとき、2 問目（「委任しない」「委任する」）を出す。「委任する」の説明文には Scope の全行が出て、委任されない行には「委任の対象外」と付く。model は 2 問とも出力のまま AskUserQuestion に渡す。記録されるのは、1 問目で spec.md を選び、2 問目で「委任する」を選んだときだけである。Antigravity では `PreInvocation` チャット返信（`承認 spec.md 委任` / `approve spec.md --delegate`）および人間端末の `workflow-approve spec.md --delegate` でも同じ委任を記録でき、どちらも対象に `spec.md` を含み有効な `## Scope` がある場合だけ通る。Claude の素の発話（`承認 spec.md`）と Codex の発話経路は委任を記録しない。

**委任だけで実装フェーズに入った場合**（人間が承認した plan-N.md が 1 つもない）:

- いずれの plan にも含まれないファイルへの書き込みは、Scope の内側で保護対象でないときだけ警告付きで通る。それ以外は deny される。
- インタプリタの inline-script の書き込みは、承認前と同じく検査される。
- tripwire は動き続け、Scope の内側で保護対象でない変更だけを報告から除外する。

**知らせ方**: guard は、委任で通した最初の書き込みで、plan-N.md の名前、hash の先頭 12 桁、取り消し方法をユーザーに通知する。単位は plan-N.md の版と spec.md の版の組である。委任だけの実装フェーズで通した、いずれの plan にも含まれないファイルへの書き込みも、ファイルごとに 1 回通知する。記録は `<wfDir>/delegation-uses.log` に残る。このファイルへの Write / Edit / MultiEdit は deny される。

**取り消し**: spec.md の承認行を `pending` に戻す。spec が未承認になり、委任も無効になる。その後の承認の質問で「委任しない」を選べば、plan-N.md は 1 つずつの承認に戻る。

**同じファイルを複数の plan-N.md が挙げた場合**: 対象を挙げる最初の plan-N.md で結果が決まる。最初が委任で通る plan のときだけ、後ろに人間が承認した plan があればそちらが採用される。

## deny の診断

guard の deny は診断を返す。内容は、どの条件（Plan/Review/Approval/marker verdict/hash）が不成立か、実際に見つかった status 行（ハイフン欠落や行末注記もそのまま表示）、期待する厳密形、次に実行することである。`workflow-cli status` で同じ診断を出せる。

**よくある固着**: `Review Status: pass` をハイフンなしで書くと判定 regex（`^- Review Status:\s*pass\s*$`）に一致せず deny される。`workflow-cli stamp` を使えば厳密形で書かれる。

## Bash 経路と tripwire

- 文書を Bash（`python3 - <<'PY'` 等のインタプリタ heredoc）で書き換えても、`workflow-bash-sync`（PostToolUse Bash）が wfDir 内文書の内容 hash 差分を検知してレビュー推奨を出す。subagent 由来の Bash（`agent_id` あり）は対象外である。
- 承認前のインタプリタ inline-script 書き込み（`python|node|bun|deno` の `-c`/`-e`/heredoc に書込指標があり、書込先が scratch root 外 or 証明不能）は deny される。scratch root は `/tmp` / `$CLAUDE_JOB_DIR` / `.tmp/` / 起動時に pin した `DOCUMENT_WORKFLOW_DIR` である。読み取りのみの解析スクリプトは許可される。
- gate 閉（承認前）に repo 内ファイルが書き換わると、tripwire が次の Bash 後に検知して `off-plan-writes.log` に記録し告知する。`git` 不在・200ms 超過では `.tripwire-disabled` を作り、一度だけ告知して skip する。委任だけで実装フェーズに入った場合も動く（上記「委任」を参照）。

## 誤って入った場合の脱出

同じセッションのまま承認を経ずに抜ける経路は、wfDir 直下の research.md と plan.md の**両方**を外すことだけである（一方が残ると armed のままになる。Claude の `/clear` は会話文脈を失う代わりに新しい wfDir になる）。

`workflow-cli reset` が直下を `archive/<日時>/` へ退避する。モデルは dry-run の出力（承認状態・対象・7 日の注記）を Claude Code では AskUserQuestion、Codex ではチャットで示し、ユーザーの承諾後に出力どおりの `workflow-cli reset --confirm <トークン>` を実行する。守りの主は退避による可逆性であり、トークンは確認の質問と一覧を結びつけるだけで同意の証明ではない。

`followups/` にファイルがあると拒否される。`DOCUMENT_WORKFLOW_WARN_ONLY=1` は脱出ではなく guard 全体の無効化であるため使わない。手順と機構メモは [references/escape.md](references/escape.md) を参照する。

## mechanical-lane（4 条件 AND）

以下 **4 条件すべて（AND）** が成立する変更のみ mechanical-lane として plan.md-only 単層に routing する。1 条件でも非該当なら二層 row に fallback する（no-fallback 例外なし）。

- (i) スコープ内の全設計判断が「ユーザーがセッション内で明示確定済の、既存の規則や決定の特定の箇所の改訂」で、net-new な設計空間がゼロ
- (ii) 残差が決定論的変換（rename / move / 文字列置換）で、新規 control flow / data model / API shape を導入しない
- (iii) 既存テスト + typecheck が当該変換を被覆する
- (iv) 変更の理由を commit の本文に書き、spec を設計記録として要しない

mechanical-lane を選んだ場合は、4 条件それぞれの判定根拠を plan.md に明記する（曖昧語のみの根拠は不可）。

## ISO 25010 特性選択ガイド

- 状態を変更する CLI を計画に使う前に、書き込み経路を通して読み、上限超過時の削除と重複時の更新を確認する。
- 元に戻す手順が CLI による再生成に依存する場合は、元の状態を再現できるか確認する。再現できなければ、元に戻す必要のある操作自体を避ける案を検討する。

計画では入出力の契約、不変条件、境界入力への期待結果を定める。設計を左右する未確認事項は計画を書く前に実測し、コマンド・スキーマ・fixture は実物に通して終了コードと出力先、既存の lint との整合まで確認する。前例を使う場合も、その前提が今回成り立つかを調べる。

検査と記録の移管をタスクに含め、委譲先に未解決の設計判断を残さない。実装で生じた計画との差と plan にない判断は報告させ、具体化・制約の強化・新しい決定に分けて採否を判断し、設計が変わるものは承認へ戻す。

| 変更の種類            | 優先的に検討する品質特性             |
| --------------------- | ------------------------------------ |
| 新機能追加            | 機能適合性、使用性、信頼性           |
| バグ修正              | 機能適合性（正確性）、信頼性         |
| パフォーマンス改善    | 性能効率性                           |
| リファクタリング      | 保守性、機能適合性（リグレッション） |
| インフラ/デプロイ変更 | 移植性、互換性、信頼性               |
| セキュリティ対応      | セキュリティ、信頼性                 |
| API/データモデル変更  | 互換性、機能適合性、セキュリティ     |

## workflow dir の引き継ぎ

継続利用する文書は 7 日で消えるセッション領域から分ける。`.tmp/docs/` は GC 対象外だが clone 後の復元は保証されないため、正本と再作成できる参照を区別する。引き継ぎには確認済みの事実、決定、未決事項、読む順と最初の作業を残し、推測を事実と混ぜない。

Claude の hook は wfDir を `session_id` と cwd から導出する。`/clear` 後は成果物を新 wfDir へ `cp -a` し（宛先は `workflow-cli dir` の値をリテラルで貼り、シェル変数は使わない）、再起動なら `DOCUMENT_WORKFLOW_DIR` で pin する。コマンドは [references/session-handoff.md](references/session-handoff.md) を参照する。

Codex は実 thread の識別を維持し、再開対象を `--wf-dir` で指定して `sync <doc>` → `status` を確認する。別 thread のレビューや承認発話を現 thread の証跡として流用しない。

### 承認済み計画の照会

同じ物理 worktree のルートで使う。対象は通常の可逆な編集である。Claude Code の親セッションで native Agent のレビュー完了と AskUserQuestion の回答を確認できる計画に限る。承認発話だけの記録や、起動だけで完了を確認できないレビューは使えない。引き継ぎ先に元の記録を読む権限がなければ、元の環境に戻る。

1. 発行元で `workflow-cli handoff-reference plan-1.md src/app.ts` を実行する。単層では `plan.md` を指定する。複数ファイルは空白で区切り、作業ツリーからの相対パスで全件を渡す。`--wf-dir` と `DOCUMENT_WORKFLOW_DIR` による上書きはできない。
2. 本人が発行元で内容を確認し、出力の一行をそのまま引き継ぎ先へ送る。他の説明を加えない。`handoff ` に続く JSON には元の session、記録の照合値、文書名、版、対象が入る。二層の場合は親の版も入る。`sourceProof` は発行元の記録を照合する値である。引き継ぎ先のモデルが生成した値を使わない。
3. Codex は本人の直近の入力を使う。編集直前に `workflow-cli handoff-check src/app.ts` へ同じ対象を全件渡す。終了 0 かつ JSON の `proceed` が true のときだけ続行する。
4. Antigravity は本人の入力に対する PreInvocation の結果を確認する。編集直前に `workflow-cli handoff-recheck` へ、先頭の `handoff ` を除いた JSON を改変せず一引数で渡す。シェルに文字列を展開させない。前者の `proceed` と後者の `sourceValid` がともに true で、`conversationId` と `requestDigest` がそれぞれ一致したときだけ続行する。

照会結果の `enforced: false` は、照会自体に操作を止める機能がないことを示す。hook の参照先が違っても判定結果だけで既存の拒否を覆せない。計画外の警告と記録が必要なら、記録できる元の経路に戻る。編集後に差分を確認する。照会は変更を検出せず、台帳を更新しない。

版の変更、証跡不足、照合失敗、応答なしの場合は編集を止める。先に発行元で対象、承認、レビューの完了記録を確認する。復元できなければ旧参照を閉じ、引き継ぎ先の新規 workflow でレビューと正式承認を経てから実装に進む。旧台帳や承認行は転記しない。

### 編集試行の観測

Linux で `/proc/self/fd` が使える場合に、作業ツリーのルートから実行する。受け手の `workflow-cli dir` で準備したディレクトリを使う。観測は承認を発行せず、編集も行わない。

1. 編集前に `workflow-cli observe-start <操作> <対象>... --base <基点>` を実行する。操作名は Claude Code の `Write`、Codex の `patch`、Antigravity の `write_file` から選ぶ。`shell` は診断に限る。操作や全対象を特定できないときは編集を止める。
2. 同じセッションでの通常作業はそのまま使う。Claude Code からの引き継ぎには `--handoff claude` を付ける。Codex は最新の本人入力を照合する。Antigravity はさらに `--reference` に本人指定の JSON を一引数で渡す。観測だけでは本人入力を確認できないため、前節の通知と再照合を必ず確認する。未対応の方向は元の環境に戻る。
3. 開始結果の `id` を控える。既存の照会で認められた操作だけを行い、拒否や失敗も含めて直後に `workflow-cli observe-end <id>` を実行する。開始と終了はそれぞれ単独のコマンドで呼ぶ。別のセッションからの終了や同じ試行の二重終了はできない。
4. 対象ごとに `change` で作業ツリーの変化、`coverage` で計画との関係、`diff` で基点から HEAD までの差分に含まれるかを読む。未コミットの計画外変更は作業ツリーでは計画外でも、コミット差分の対象外になり得る。

拒否応答と内容の不変を確認した場合に阻止と数える。実行失敗や変更なしは検出件数に含めない。親記録で試行に対応する操作を確認できなければ未観測とし、変更の帰属は不明とする。ガードのログだけで帰属を決めない。Git や履歴が使えない場合は作業ツリーの変化だけを報告し、比較できなかった範囲を明記する。

実イベントの確認には、開始結果、編集要求と応答、終了要求が同じ親記録に必要である。Claude Code の Write は全文を照合する。Codex の patch は追加と削除の結果を照合する。既存ファイルの更新で結果の全文を確認できない場合や、Antigravity で完了記録を確認できない場合は、成功をその操作に帰属させない。

## worktree で Document Workflow を使う

wfDir は開始時の root の `.tmp/sessions/<id 先頭8桁>` にあり、worktree に `cd` しても動かない。Claude は `CLAUDE_PROJECT_DIR`、Codex は `CODEX_THREAD_ID` と一致する rollout の `session_meta.cwd` を root に使う。`## Files` は repo 相対で書けば、worktree の中のファイルにもその worktree の toplevel 基準で一致する。共有 `.tmp` の実体は checkout の外にあり、worktree を削除しても残る。

worktree に入ったセッションでは、`workflow-cli dir` の `wfDirInWorktree` または EnterWorktree の案内に出る worktree のパスで成果物を書く。本体 checkout のパスへの Write は Claude Code の隔離によって拒否される。案内されたパスは本体側の wfDir と同じファイルを指し、approvals.log と承認行の保護も同じように適用される。

## S3 デプロイ移行手順（hash normalizer 変更時）

hash 正規化を変更すると承認済みの進行中成果物が deny される。現行設計では正規化を変更しない。変更する場合は移行手順を終えるまで実装を再開しない。手順は [references/s3-migration.md](references/s3-migration.md) を参照する。

## workflow-cli サブコマンド

`workflow-cli` は marker / Review Status / Reviewer Outputs 骨格 / intent-triage marker を書く。

- `workflow-cli status [<path>] [--wf-dir <dir>]`: 引数なしは主文書（plan.md / spec.md）の gate 診断と tripwire 状態を表示する。二層モードでは plan-N.md ごとに `plan: plan-N.md ✓`、委任で通っていれば `plan: plan-N.md ✓ (delegated)`、または最初に満たしていない条件を添えた `plan: plan-N.md ✗ <条件>` の行も出力する（`parent-spec-hash` の不一致を含む）。委任の条件から外れた plan は `✗ Approval Status (delegation: <理由>)` になる。`delegation: active` / `delegation: none` の行で、委任が有効かどうかも表示する。`<path>` を渡すと、そのファイルへの Write / Edit に guard が下す判定（近道で対象外、許可している文書名、off-plan、停止する場合は診断）を表示する。`<path>` は CLI を実行した dir 基準である。Bash のように対象が複数あるときの集合の扱いは表示しない。承認の記録がある文書ごとに `approval via: <doc> via=<utterance|ask|terminal|unknown>` の行も出力する。
- `workflow-cli round <doc> [--extend --reason "<text>" [--full]]`: `## Reviewer Outputs (Round N)` 骨格を marker 直前に挿入し、`.round-baseline` に round 番号と時刻を記録する。文書に round が 1 つでもあれば、`--extend --reason` が必要である（「レビューは 1 round」を参照）。
- `workflow-cli stamp <doc> --verdict pass --reviewers a+b`: 現 round の triage 記録と起点別 reviewer 証跡を確認する。Claude は `reviewer-runs.log ∪ reviewer-runs.casm.jsonl` を使う。Codex は `reviewer-runs.codex.jsonl ∪ reviewer-runs.casm.jsonl` を使う。Antigravity 等は `reviewer-runs.casm.jsonl` だけを使う。Codex と Antigravity は `reviewer-runs.log` を読まない。`review-hash` と実行層のテスト証跡が揃えば、厳密形の Review Status と marker を書く。marker には `hash`・`design-hash`・`review-hash`・`round=N` が入る（plan-N は `parent-spec-hash` も含む）。
- `workflow-cli triage <doc> --adopted N --excluded M --plan P --impl I`: round 番号つきの intent-triage marker を書く。stamp の前に実行する。`--plan` には計画で決める指摘と、実行層のテストケースに追加した指摘を、`--impl` には `impl-notes.md` に書いた指摘をカウントする。
- `workflow-cli review-request <doc> --reviewer <slug> --via <codex|casm>`: 起動前登録である。既定 `--via codex` は `--target <既存 agent>` に対応し、`task_name` / `target` と `message_prefix` を返す。`--via casm` は `reviewer-requests.casm.jsonl` へ nonce を登録し、`message_prefix` を返す。任意で `--seal-nonce <32hex> --prompt-sha256 <64hex>` を渡すと、確定プロンプト SHA-256 を 1 回限り固定できる。各登録は順次行う。
- `workflow-cli sync <doc> [--wf-dir <dir>]`: Codex rollout と `casm` 契約 v1 出力を照合する。`casm` は `schemaVersion >= 1`・`cwd === projectRoot`・1 ターン完了を照合する。併せて `mode === "read-only"`・`board.access === "none"`・時刻・nonce・seal SHA・厳密 `verdict` も検証する。一致した完了レビューと提示後の明示承認を冪等に取り込む。Codex セッション不要で `casm` 分を同期できる。`schemaVersion` 欠落の旧版は `chezmoi apply --refresh-externals` を案内して止め、履歴の v0 は読み飛ばす。任意の transcript や自己申告は通さない。
- `workflow-test-evidence <doc> [--wf-dir <dir>] (-- <command> | --none --reason "<text>")`: `workflow-cli` とは別の実行ファイルである。テストの実行、またはテストなしの理由を `test-evidence.log` に記録する（「テストの証跡」を参照）。
- `workflow-cli ask-approval [--wf-dir <dir>]`: 承認待ち（Plan complete・Review pass・hash 一致・未承認）の文書を先頭 3 件まで選ぶ。Claude は `{"questions":[...]}` を標準出力に出すため、そのまま AskUserQuestion に渡す。Codex は文書名・hash と明示承認の説明を出し、提示する版を記録する。ユーザーの返答後に `sync <doc>` で取り込む。Antigravity（`ANTIGRAVITY_CONVERSATION_ID` 設定時）と人間端末（`--wf-dir` のみ）では、`documents`・`delegation`・`chat_replies`・`terminal_command` を含む JSON を出す。承認待ちが 0 件なら非 0 を返す。Claude の候補に spec.md があり、委任できる Scope の行があるときは質問が 2 つになる（上記「委任」を参照）。委任で通っている plan-N.md は候補に出ない。

Approval 行をモデルが直接変える操作は拒否し、`sync` の照合済み承認だけが記録処理を通じて更新する。wfDir は `--wf-dir`（`isStrictlyUnderProjectSubdir` で検証し、`.tmp/sessions` の外なら既定 dir に切り替えず非 0）か、harness ごとの開始 root と実 session から導出する（起動時 pin があればそれを使う）。`--wf-dir` が session の dir と違えば警告する。`workflow-cli dir` は wfDir と決定元を出す。Codex の識別に失敗したときに Claude の環境変数を代入して代用しない。

## レビューは 1 round

1 つの文書のレビューは 1 round で終える。round を重ねると、前の round の修正で追記した文が次の round の指摘の対象になり、指摘が減らなかったためである。

- レビュー依頼には、ユーザーが決めた採否と反映先を黙って変更していないかの確認を含める。
- 指摘の採否は元の依頼と決定範囲で判断し、依頼を縮める提案も範囲外へ広げる提案もそのまま採らない。plan のレビューは spec の決定を前提に実物との整合を確認する。
- reviewer が報告する指摘は 3 種類である。後で痛みが大きいもの（戻せない決定、セキュリティの問題）、実装へ進むのに足りないもの、通常の使い方で起きる欠陥（入力と期待結果を添えたテストとして受ける）。

**round の数え方**: 文書にある `## Reviewer Outputs (Round N)` の見出しの総数でカウントする。見出しがなければ素の `round` が Round 1 を挿入する。1 つでもあれば、素の `round` は拒否される。

**もう一度レビューが必要なとき**: ユーザーに理由を添えて依頼する。ユーザーが認めたら `workflow-cli round <doc> --extend --reason "<理由>"` を使う。このときの reviewer は前の round の verdict から決まり、`logic-validator`、verdict が `pass` で始まらない reviewer、前の round に現れない必須の reviewer を再実行し、残りは引き継ぐ。`--full` を付けると全員を再実行する。延長は `round-extensions.log` に記録され、`status` と `ask-approval` が回数を出力する。

**stamp は反映の後に 1 回**: 計画で決める指摘を文書に反映してから、`stamp --verdict pass` を実行する。stamp は設計を書く節（Contract Delta、Key Decisions、Alternative Approaches、Files、Scope、Tasks）の hash を marker の `review-hash` に書く。plan-N.md では、前の marker の `parent-spec-hash` が今の spec.md の hash と違う再 stamp も拒否する（spec が変わった後のレビューは新しい round である）。同じ round の 2 回目以降の stamp は、現在の文書から計算した値が `review-hash` と同じときだけ通る。設計の節を修正した後の再 stamp と、`review-hash` のない古い marker の後の再 stamp は拒否され、`--extend` の round が必要である。設計の節以外（Risks、テストケースの追記など）を修正しただけなら、再 stamp できる。

## テストの証跡

実行層の文書（plan-N.md、単層の plan.md）の stamp は、テストを実際に実行した記録を求める。設計層の spec.md には求めない。

- **記録する**: `workflow-test-evidence <doc> -- <command>` を実行する。渡したコマンドを shell を介さずに実行し、終了コードと出力の末尾を `<wfDir>/test-evidence.log` に書く。記録を書いたら、コマンドが失敗していても、この実行ファイルの終了コードは 0 である。
- **テストの置き場**: 承認前のテストは scratchpad に書く。承認前にリポジトリへ書くことは guard が拒否する。
- **証跡として認められる記録**: git 管理下にない、テストらしい名前のファイル（`*.test.*`、`*.spec.*`、`test_*`、`*_test.*`、`*_spec.*`、`_` を `-` に替えた `test-*`・`*-test.*`・`*-spec.*`、または `test`・`tests`・`__tests__`・`spec` のディレクトリ配下）を引数に持つ実行が、0 でない終了コードで終わった記録である。追跡されているテストファイルや、作業ツリー内のディレクトリが引数に含まれる実行は認められない。元から失敗しているテストや不安定なテストは証跡にならない。
- **`bun test` のパス指定**: `bun test` は先頭に `/` や `./` がない相対パスをテスト名フィルタとして解釈する。そのため scratchpad のファイルは `<wfDir>/scratchpad/<name>.test.ts` のリテラル絶対パスで渡す。
- **テストを書けない計画**: 文書だけを修正する計画などは、`workflow-test-evidence <doc> --none --reason "<理由>"` で記録する。Contract Delta（plan-N.md は親の spec.md の節、単層は自分の節）に `足す` か `変える` の行があれば `--none` は拒否される。契約を足す・変える計画は、その契約を守るテストの失敗を記録する。
- **本文を修正したら流し直す**: 記録は本文の hash に結び付くため、指摘を反映し終えてから記録する。
- **承認の質問に出る**: `ask-approval` は、選択肢の説明文に記録の要約（`test: exit=<n> <コマンド>` か `NO TEST: <理由>`）を入れる。コマンド、終了コード、出力の末尾の全体は標準エラーに出るため、Executive Summary に写す。
- **保護**: `test-evidence.log` への Write、Edit、MultiEdit は guard が拒否する。このログを書くのは `workflow-test-evidence` だけである。

## 記録の移し方

移す前に、原本の見出し一覧と移管先の本文を突き合わせる。完了計画を削除する前は、パスだけでなく隣のファイル名・節名・間接参照も検索し、決定や却下理由を読むために必要な内容が失われないか確認する。現行値を載せる文書はコードの定数と照合し、過去の記録には測定時点を明記する。

作業の終わりに、決まった節を恒久の文書へ移し、spec・research・plan は残さない。移す作業は計画の最後のタスクにする。移して commit した後、次のフローを同じセッションで始めるときは `workflow-cli reset` で直下を退避する（`followups/` が残っていると拒否される）。節と行き先のテーブル、最後のタスクの書き方、残件を書く時点、`docs/plans/` に置くもの、作業ツリーにない記録の指し方は [references/record-migration.md](references/record-migration.md) にある。計画の最後のタスクを書くとき、作業を終えるとき、応答に残件が出たときに読む。

## prose だけの変更での追加レビュアー

`## Files`（`~/.claude/hooks/lib/workflow-files.ts` の `parseFilesPaths`、guard と同じパーサ）のパスが 1 件以上あり、全件の拡張子（末尾の `.tmpl` は外して判定）が `.md` / `.mdx` / `.markdown` / `.txt` / `.rst` / `.adoc` なら、full round の推奨にキーワード選定の追加レビュアーを付けず、推奨文に skip の理由を 1 行出力する。必須 reviewer は変わらない。Files がないか空ならキーワード選定に戻る。spec.md は Files を持たないため常にキーワード選定になる。コードを触るのに Files に書き漏れがあると prose と判定されるため、推奨文は Files の補正を促す。

## reviewer 実行台帳（reviewer-runs.log）

Claude Code は `reviewer-run-recorder`（PostToolUse Agent）が reviewer subagent の起動を `<sessionId>\t<subagent_type>\t<ISO>` で記録する（`O_APPEND` で並列起動でも行を落とさない。上限なし）。`stamp` は現 round の要求集合が baseline 以降に起動されたかを検証する。既存 Claude 台帳は session 単位で文書単位ではない（同 session で spec と plan-N を同 round で見る場合は両層の必須 reviewer が揃えば通る）。

Codex は起動前の `review-request` と、`sync <doc>` が読む実起動・親子関係・完了結果を照合する。依頼本文が暗号化保存されて metadata を読めない場合も、登録時の文書・round・親 session・nonce 付き起動名から結び付ける。登録だけでは実行済みにならない。両経路とも、台帳の手書きや検査の省略を復旧手順にしない。

## reviewer の委譲先を route で決める

operator guide の共通フロー 5.4 と 6 の詳細である。

選定と独立性の確認は別に行う。読み取り専用の強制や送信先の固定が必要な場合は、model-offloading の「権限や費用を指定して選ぶ場合」に従う。制約付きの結果には下記の通常経路の代替先や試行 effort を適用しない。casm-route v1 はプロジェクトの別候補に切り替わる場合がある。選定した相手に固定できなければ起動しない。

起動結果が不明なら再起動を保留し、登録済みの依頼と実行記録を照合する。同じモデルでも別の実行であることを確認する。自己レビュー、未完了、別の役割や round の記録で不足を埋めない。正式な引き継ぎは既存の round の手順で確認する。必要な証跡が揃わなければ stamp の前で停止する。

- round ごとに、reviewer を起動する前に `delegation route --harness <claude|codex> --kind review --size <S|M|L>` を 1 回引く。規模は文書の最初の `## Reviewer Outputs` より前の行数で、150 行以下が S、400 行以下が M、それより長ければ L である。round を重ねても規模が変わらないように、Reviewer Outputs はカウントしない。
- **Claude Code**: 推奨が codex なら `reviewer-casm-run.ts` で起動する。
  手順は「casm 経由の独立レビュー（3 起点共通）」に従う。
  Sonnet の推奨または route 自体の失敗では native Agent を使う。
- **Codex**: 比較基準は codex-luna-max である。下記「Codex の native reviewer」の経路を使う。route 自体が失敗したらメインループで継続する。委譲先の失敗は `model-offloading` スキルの再 route 手順に従う。必須の独立レビューをメインループの自己申告で代替しない。独立 reviewer を起動できなければその制約を報告し、pass にしない。
- 同じ round の全 reviewer に同じ推奨を使う。Claude Code では Codex が失敗して Sonnet でやり直す場合がある。
- 例外は、route が `試す effort:` の行を出したときである。その round に起動する reviewer が 2 名以上いて `scope-justification-reviewer` がその中にいれば、その 1 名だけ effort を下げる。`--model` は `推奨:` の行から、`--effort` は `試す effort:` の行から取る。前の round から引き継いだ reviewer はカウントしない。条件の理由は `~/.claude/rules/model-offloading.md` の手順 4 にある。
- 試した effort を Codex が拒んだら、拒否された起動の行を `delegation lapse <id>` で閉じる。同じ reviewer は `推奨:` の行の effort で起動し直す。値を削除する PR の扱いは、同じ rule の手順 3 の例外にある。
- 結果を確認して triage が済んだら、各 reviewer を `delegation record <id> --kind review --size <S|M|L> --verdict <adopted|patched|discarded> --triage-excluded <N>` で記録する。指摘をそのまま反映したら adopted、修正して反映したら patched、全部除外したら discarded とする。`redone` は使わない。
- Claude の Sonnet の reviewer の id は `[delegation]` の行から取る。casm reviewer の id は返答の `delegation: <id>` 行から取る。Codex native reviewer に pending がない場合も、実際の model/effort を `record --manual --harness codex-cli` で記録する。manual では `--triage-excluded` を付けない。Workflow の `sync` は採否台帳の record の代わりにはならない。

## Codex の native reviewer

Codex の親 session から `collaboration.spawn_agent` を使う。
Claude の reviewer 定義を使う場合は役割の指示本文を読む。

1. `workflow-cli round <doc>` を実行し、文書の絶対パス・現 round・必要な reviewer を確認する。
2. reviewer ごとに `workflow-cli review-request <doc> --reviewer <slug>` を順次実行する。書き込みを伴う登録を並行させない。返却された nonce 付き `task_name` をそのまま新規起動に使う。返却の `message_prefix` は、可能なら依頼の先頭に置く。形式は次の 1 行 JSON である。

   ```text
   workflow-review: {"doc":"/absolute/project/.tmp/sessions/01234567/plan.md","round":1,"reviewer":"logic-validator"}
   ```

3. 続けて役割・元オーダー・読む範囲を書き、編集せず独立レビューするよう依頼する。`collaboration.spawn_agent` の `task_name` は登録の返却値を変えず、`model` と `reasoning_effort` は route の推奨から指定する。モデルを指定するときは `fork_turns: "none"` とし、依頼だけで実行できる情報を渡す。返答の最後は `verdict: pass|needs-work|blocker` のいずれか 1 行にする。
4. 差分レビューの前も `workflow-cli review-request <doc> --reviewer <slug> --target <既存 agent>` を順次実行する。返却の `target` を `collaboration.followup_task` に渡し、`message_prefix` を可能なら依頼の先頭に置く。現 round と文書で登録し直し、前の登録を流用しない。完了を待ち、Reviewer Outputs に結果を記す。
5. `workflow-cli sync <doc>` → `stamp <doc> --verdict <…> --reviewers a+b` を実行する。sync は登録と親の call・成功 output、子の parent ID・agent path・完了結果を照合する。起動中・失敗・別 session/文書/round の証跡は使わない。新たに記録する実行には起動前登録が必要である。平文の metadata だけでは登録の代わりにならない。過去の台帳と承認は書き換えない。rollout の形式が未知なら診断に従い、手書きで台帳を補わない。

## Claude Code の native reviewer と記録

Claude Code の native reviewer は Agent で起動する。
reviewer ごとに `workflow-cli review-brief <doc> <reviewer>` を実行し、出力をそのまま Agent の prompt に渡す。
補足は出力の後ろに足す（前に置くと 1 行目の `workflow-review:` の行が先頭でなくなる）。
`round` が先で、round がない文書では `review-brief` は失敗する。
1 行目に行がない起動は `stamp` にカウントされず、recorder が理由と `review-brief` のコマンドを警告する。
不足時は `stamp` が reviewer ごとに出す理由と `review-brief` のコマンドで起動し直し、戻せなければ `workflow-cli reset` で退避する。

`Reviewer Outputs` の見出しは reviewer 名だけにする。
各 reviewer には実行経路に応じ、次のどちらかの行を記す。

- `- executor: casm (<agent> <model>/<effort>)`
- `- executor: claude (<model>)`

結果を確認して triage を終えた後、メインループが `delegation record` で採否を記録する。
casm runner は起動時に行を開き、終了時に所要時間と終了理由を書いて閉じる。

- id は casm の返答の `delegation: <id>` 行、native Agent は `[delegation]` 行から取る。
- id がなければ `delegation pending --session <自身の session 先頭 8 桁>` を使う。
  invocation が `reviewer:<slug>` または `subagent:<slug>` の行を選ぶ。
- reviewer ごとに次を実行する。同じ round の reviewer は同じ `--size` にそろえる。
  `delegation record <id> --kind review --size <S|M|L> --verdict <…> --reworks <回数>`
- 起動失敗で結果が得られなかった行は、record せず `delegation lapse <id>` で閉じる。
  引数検査で止まり行が作られなかった場合は lapse しない。
- 行が見つからなければ、実際の harness・model・effort で manual 記録する。
  `delegation record --manual --harness <h> --model <m> --effort <e> --kind review --size <S|M|L> --verdict <…>`
  manual では `--triage-excluded` を付けない。
- record と lapse のどちらも行わないまま 7 日過ぎた行は lapse となり、route のルール 1 から外れうる。
  Workflow の `sync` は採否の record の代わりにはならない。

## casm 経由の独立レビュー（3 起点共通）

3 起点のいずれからも `~/.claude/scripts/reviewer-casm-run.ts` で孤立レビューを実行できる。

Claude Code では `stamp` が casm の実行を取り込むため、別途 `sync` を実行する必要はない。
起動コマンドの雛形は plan-review-automation の推奨文と route の `推奨:` 行にある。

- **起動前検査と環境隔離**: `CASM_SELF`・symlink 文書・root 不一致・非 git root・100 KiB 超は事前拒否する。`casm` 子環境から `CASM_SRC`・`XDG_STATE_HOME`・親セッション ID・`DOCUMENT_WORKFLOW_DIR` を除く。起動は固定パス `~/.local/bin/casm` を使い、`--read-only --board none --cwd <root> -- -`（stdin）に固定する。
- **完了照合・旧版対処・タイムアウト**: runner と `sync` は共通の `validateReviewAnswer` で `verdict:` を判定する。`cwd`・`mode`・`board`・1 ターン完了・nonce・SHA-256 の不一致は失敗にする。旧版 `casm` 検知時は `chezmoi apply --refresh-externals` を案内して止め、Claude・Codex では native 経路へ戻せる。`casm wait` が終了コード 10 なら再 spawn せず同じ handle を再 `wait` する。Claude の長時間実行は `run_in_background` を使い、中断時は `casm ls --json` 後に `sync <doc>` で回収する。
- **delegation 記録と承認移管**: ID は `CODEX_THREAD_ID`・`CLAUDE_CODE_SESSION_ID`・`ANTIGRAVITY_CONVERSATION_ID` の順で解決する。有効時は `delegation open/close` を記録し、`capture.ts` は重複除外する。未設定は `no session id`、不正形式は `invalid session id` を stderr に出して完走し、`session === ""` の行を残す。移管先の Claude（`DOCUMENT_WORKFLOW_DIR=<wfDir>`）や Codex（`--wf-dir` + `sync`）では `stamp` が `""` 行を取り込む。

## 段の役割と環境ごとの割り当て

DW の段は 4 つの役割に分かれる。草稿（調査と計画の初版）、仕上げ（注釈反復・トリアージ・承認の準備）、実装、検証（独立レビューと納品前の `verify-diff`）である。役割は環境によらず同じで、担うモデルは環境ごとに決める。計画は `docs/plans/dw-role-assignment.md` にある。

- **casm の外、casm を使える**: 草稿・仕上げ・実装は今どおりメインループと `model-offloading` の規則で担う。検証は「casm 経由の独立レビュー」で別ベンダーへ回す。
- **casm の外、casm を使えない**: 検証は別モデルの subagent で担う。Claude Code では Agent にメインループと別の `model` を指定し、Codex では `spawn_agent` に別の `model` と `fork_turns: "none"` を指定する。同じモデルしか使えなければ、文脈を渡さない subagent で担う。
- **casm の worker の中**: 承認を記録できないので、DW が要る作業は受けない。casm 側の割り当ては `~/.config/casm/routing.md` の「Document Workflow を伴う作業」にある。
- 検証の独立性は、実装者と比べて `vendor`（別ベンダー）、`model`（同じベンダーの別モデル）、`context`（同じモデルで文脈だけ別）のどれかになる。`Reviewer Outputs` には、`executor:` 行の次に `- independence: <vendor|model|context>` を記す。

## Antigravity 単独承認経路（PreInvocation / workflow-approve）

Antigravity 起点では、`~/.gemini/config/hooks.json` のライフサイクル hook と人間端末用バイナリ `~/.local/bin/workflow-approve` の 2 経路で単独承認できる。

- **チャット承認（`PreInvocation` + `PreToolUse`）**: `agy-approval-recorder.ts` が `承認` / `approve`（任意で末尾に `委任` / `--delegate` / `delegate`）を検知すると、`CASM_SELF` を拒否し、`transcriptPath` がユーザー所有・非 symlink・上限 32 MiB 以内かつ最新 `USER_INPUT` が `source === "USER_EXPLICIT"` であることを照合する。同一ステップの再利用を防ぐため `<wfDir>/.agy-approval-consumed.json`（`0o600`・atomic 更新）へ `<conversationId>:<stepIndex>` を先行記録してから `approvals.log`（`via: "utterance"`）を更新する。`agy remote-control` を含むチャット表面から利用できる。
- **端末承認（`workflow-approve`、`via=terminal`）**: Claude 権限の `Bash(workflow-cli *)` 許可と分離した独立コマンド `workflow-approve [doc...] --wf-dir <dir> [--delegate] [--hash <12+hex>]` を人間端末専用に設ける。`CASM_SELF`・AI 環境変数・sandbox PID 1（`exe` 等）・エージェント祖先プロセス・非 TTY を拒否し、`/dev/tty` で文書 hash 先頭 4 文字の一致確認と TOCTOU 再検証を通過した場合のみ `via: "terminal"` を記録する。
- **対称ガード（DW-13 / DW-15 / DW-27）**: `agy-workflow-guard.ts`・`document-workflow-guard.ts`・`.settings.permissions.json` が `workflow-approve` 実行、`.agy-approval-consumed.json` や各種台帳・`transcript*.jsonl`・`hooks.json` への書き込み、承認行の勝手な `approved` 化、およびタイマー・subagent への承認発話予約を遮断する。
