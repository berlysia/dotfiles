# 契約の台帳

題が `contract <ID>: ` で始まるテストは、下の契約を守る。この台帳に領域があるテストのうち、印の無いものは消して書き直してよい（範囲は README_TESTING.md の「契約のテスト」）。
契約を足す・変える・消すときは、台帳とテストを同じ commit で変える。消した契約の ID は `### Retired` に移し、再び使わない。
DW-19 を除く契約は、hook と CLI を実プロセスでつないだシナリオを持つ。シナリオは hook を `.settings.hooks.json.tmpl` に登録された起動コマンド、event、matcher のまま起動し、CLI を `bun <cli>` で起動するため、入口の配線が壊れると落ちる（`support/dw-contract-fixture.ts`）。DW-12 のシナリオは git を起動するため heavy にあり、PR の CI では走らない。DW-12 の unit の印は git の答えを注入した関数のテストである。DW-19 は関数のテストだけで、heavy にある。
形式モデル `docs/formal/dw-gate/` は、DW-1、2、9、10、14、17 と Core ideas の性質を、実装を import した全列挙で確かめる。gate が保証する性質と未解決の反例は、その `ledger.md` にある。

## DW: Document Workflow

### Core ideas

承認前の実装は、警告でなく拒否で止める。承認の後でも、二層でどの plan-N.md にも無いファイルへの書き込みは警告にとどめる（ADR-0003）。単層の plan.md は Files を持たず、承認がすべての書き込みに効く。
承認するのは人だけで、モデルが書く verdict や triage は承認の代わりにならない。委任は、spec に対する人の承認の効力を plan-N へ広げるだけである（ADR-0001、ADR-0015、ADR-0028）。
設計の文書と実行の文書を分け、実行の文書が設計の文書の hash を持つ（ADR-0006）。
レビューは 1 文書 1 round で終え、2 回目は人の延長だけが起こす。実行層は、新しく書いたテストが落ちた記録を要る。テストを書けない文書だけの計画は、理由を残す（ADR-0090）。

### Contracts

- DW-1: 実装の書き込みは、三状態、pass の marker、本文と marker の hash、`approvals.log` の最後の hash と今の hash がそろったときだけ通る
  - unit/document-workflow-contract.test.ts > contract DW-1: approval allows writes until the plan changes
  - unit/document-workflow-guard.test.ts > contract DW-1: allows Write after plan approval
  - unit/workflow-gate.test.ts > contract DW-1: evaluateTarget: a ledger entry for an older version does not approve the current one
- DW-2: 二層では spec と、対象を `## Files` に持つ plan-N の両方が通る必要がある。対象を持つ plan-N が複数あれば、どれか 1 つが通れば足り、ほかの plan や番号の順には左右されない。plan-N は `parent-spec-hash` が今の spec と違うか欠けると拒む。利用者の plan-N の承認は、承認した時点の spec の版にだけ効く（台帳の行の `spec`）。spec が変わった後は、marker を今の spec に結び直しても、plan-N を承認し直すか委任の条件を満たすまで拒む
  - unit/document-workflow-contract.test.ts > contract DW-2: a newly approved spec invalidates its unchanged plan
  - unit/document-workflow-contract.test.ts > contract DW-2: an approval of a plan-N.md holds only for the spec it was approved against
  - unit/document-workflow-contract.test.ts > contract DW-2: one approved plan-N.md listing the target is enough, whatever the others and their numbers
  - unit/workflow-gate.test.ts > contract DW-2: a plan-N.md ledger line without spec no longer approves, and the plan is offered again
  - unit/document-workflow-guard.test.ts > contract DW-2: blocks Write when parent-spec-hash mismatches current spec.md hash (K7 stale plan detection)
  - unit/document-workflow-guard.test.ts > contract DW-2: blocks Write when parent-spec-hash field is omitted (K7 conservative deny on missing field)
- DW-3: 会話での承認は、発話の全体が所定の形で、利用者が打ち、サブエージェントの外のときだけ記録する。記録が途中で止まっても、同じ発話をもう一度打てば完了する
  - unit/document-workflow-contract.test.ts > contract DW-3: a longer utterance is not approval
  - unit/document-workflow-contract.test.ts > contract DW-3: a subagent approval is ignored
  - unit/document-workflow-contract.test.ts > contract DW-3: a user approval records the document and its status
  - unit/approval-recorder.test.ts > contract DW-3: does nothing for an ordinary prompt, inside a subagent, or for a prompt the user did not type
  - unit/approval-recorder.test.ts > contract DW-3: completes a half-done approval when the user says it again
- DW-4: AskUserQuestion での承認は、回答と、記録の時点の文書から作り直した質問が一致したときだけ記録する
  - unit/document-workflow-contract-approval.test.ts > contract DW-4: an answer to a question built from an older basis is not recorded
  - unit/approval-answer-recorder.test.ts > contract DW-4: rejects an old question after an identical new basis, then records a fresh answer
- DW-5: Codex での承認は、提示の後の利用者の `approve <文書名>` を、提示の時点の hash に照らして記録する。非対話 `codex exec` worker と `CASM_SELF` 環境下の自己承認は拒否する
  - unit/document-workflow-contract-codex.test.ts > contract DW-5: a Codex user's approve after the request is recorded at the presented hash, once
  - unit/workflow-cli.test.ts > contract DW-5: imports a user's post-request approval at its presented hash, idempotently
  - unit/workflow-codex.test.ts > contract DW-5: rejects exec worker rollout and CASM_SELF in Codex parent verification
  - unit/approval-recorder.test.ts > contract DW-5: does not record approval when CASM_SELF is set
  - unit/approval-answer-recorder.test.ts > contract DW-5: does not record AskUserQuestion approval when CASM_SELF is set
- DW-6: 名前を付けた複数文書の承認は、全件が承認できるときだけまとめて記録する
  - unit/document-workflow-contract-approval.test.ts > contract DW-6: a prompt naming several documents records all of them or none
  - unit/approval-recorder.test.ts > contract DW-6: records every named document, or none when one of them is not ready
- DW-7: `ask-approval` は承認待ちを 1 問に 3 件まで出し、0 件なら 0 以外で終わる
  - unit/document-workflow-contract-approval.test.ts > contract DW-7: ask-approval asks about at most 3 documents and fails when none waits
  - unit/workflow-cli.test.ts > contract DW-7: caps the question at MAX_DOCS_PER_QUESTION and reports the rest
  - unit/workflow-cli.test.ts > contract DW-7: fails when nothing is waiting
- DW-8: `status` は gate と同じ最初の不成立の条件を出す
  - unit/document-workflow-contract.test.ts > contract DW-8: status and the guard report the same first failed condition
  - unit/workflow-cli.test.ts > contract DW-8: status without a target lists each plan-N.md with its first unmet condition in two-layer mode
- DW-9: `stamp` は、今の round の triage と起点別の必須 reviewer の実行の記録（native 台帳と casm 台帳の和集合）がそろったときだけ pass を書く
  - unit/document-workflow-contract-review.test.ts > contract DW-9: stamp writes pass only once the triage and every required reviewer run are recorded
  - unit/workflow-cli.test.ts > contract DW-9: writes strict Review Status and appends a marker when the ledger is complete
  - unit/workflow-cli.test.ts > contract DW-9: stamp still requires the re-run reviewers
  - unit/workflow-cli.test.ts > contract DW-9: stamp applies per-caller native ledger union with scoped casm runs and never reads .log in Codex or Antigravity
  - unit/workflow-cli-one-round.test.ts > contract DW-9: refuses stamp without triage, then accepts it after triage
  - unit/workflow-cli-one-round.test.ts > contract DW-9: a stamp of a document without design sections writes a marker the gate reads
- DW-10: 同じ round の再 stamp は、設計の節の hash が変わっておらず、plan-N では前の marker の `parent-spec-hash` が今の spec と同じときだけ通る
  - unit/document-workflow-contract.test.ts > contract DW-10: a re-stamp in the same round is refused once the spec has changed
  - unit/workflow-cli-one-round.test.ts > contract DW-10: rejects changed Key Decisions in the same round
  - unit/workflow-cli-one-round.test.ts > contract DW-10: allows a risk edit after the first stamp
  - unit/workflow-files.test.ts > contract DW-10: Files and Scope are read only under the heading the review hash covers
- DW-11: Codex のレビューは、実際の session の記録だけを証跡として取り込み、依頼の登録だけでは証跡にしない
  - unit/document-workflow-contract-codex.test.ts > contract DW-11: a review request is not evidence; the completed reviewer session is
  - unit/workflow-cli.test.ts > contract DW-11: registers an assignment without treating the request as a completed review
  - unit/workflow-codex.test.ts > contract DW-11: collects only completed, scoped reviewer evidence and is read-only/idempotent
- DW-12: `workflow-test-evidence` は、渡したコマンドを shell を介さずに実行し、結果を `test-evidence.log` に書く
  - heavy/document-workflow-contract-evidence.test.ts > contract DW-12: workflow-test-evidence runs the command without a shell and records its failure for stamp
  - unit/test-evidence.test.ts > contract DW-12: passes shell metacharacters as literal arguments
  - unit/test-evidence.test.ts > contract DW-12: records a failing command and its sanitized output
- DW-13: ツールによる承認行の書き換えと、保護した台帳への書き込みを拒む
  - unit/document-workflow-contract.test.ts > contract DW-13: tools cannot write the approval ledger
  - unit/document-workflow-contract.test.ts > contract DW-13: tools cannot alter an approval line
  - unit/document-workflow-guard.test.ts > contract DW-13: denies an Edit or MultiEdit that turns the Approval line to approved
  - unit/document-workflow-guard.test.ts > contract DW-13: denies tool writes to this or another session's approvals.log, in any letter case
  - unit/document-workflow-guard.test.ts > contract DW-13: denies Write, Bash, and Python writes to reviewer-runs.casm.jsonl and reviewer-requests.casm.jsonl
  - unit/document-workflow-guard.test.ts > contract DW-13: denies Bash and interpreter execution of workflow-approve in active and inactive workflows
  - unit/document-workflow-guard.test.ts > contract DW-13: denies Write and Bash writes to .agy-approval-consumed.json
- DW-14: spec の承認で委任を選ぶと、Scope に収まる plan-N は自分の承認なしで通る。Scope が 1 行でも不正なら全体が無効で、保護したパスは委任されない
  - unit/document-workflow-contract-approval.test.ts > contract DW-14: delegating at the spec approval lets a plan-N.md in the Scope through, but not a protected path
  - unit/document-workflow-contract-approval.test.ts > contract DW-14: a Scope with one bad entry offers no delegation
  - unit/workflow-gate.test.ts > contract DW-14: classifyPlan: a reviewed plan within the Scope is delegated
  - unit/workflow-files.test.ts > contract DW-14: one bad entry invalidates the whole Scope
  - unit/workflow-files.test.ts > contract DW-14: rejects a protected file even when the Scope covers it
- DW-15: 回答や注釈を事前に入れた承認の質問と、承認だけの発話の予約を拒む
  - unit/document-workflow-contract-approval.test.ts > contract DW-15: a scheduled approval prompt and a pre-answered approval question are denied
  - unit/document-workflow-guard.test.ts > contract DW-15: denies a prompt that is only an approval, with a reason that points to ask-approval and approve
  - unit/document-workflow-guard.test.ts > contract DW-15: denies an approval question that already carries answers, naming the field
  - unit/document-workflow-guard.test.ts > contract DW-15: denies when answers or annotations is present in any form
- DW-16: 承認前は Bash の書き込みと非 `--read-only` の casm / delegation launch を拒む。Claude Code と Antigravity の `agy-workflow-guard.ts` で生 `codex` も拒み、`--help`・`-h`・`--version`・`-V` 単体参照のみ許可する（ただし Antigravity の通常書込み・任意インタプリタ経由・外部スクリプト実行は対象外とする）
  - unit/document-workflow-guard.test.ts > contract DW-16: denies raw codex execution while gate is closed and allows standalone help/version, approved, and inactive states
  - unit/document-workflow-contract.test.ts > contract DW-16: a Bash write is denied before approval and passes after it
  - unit/document-workflow-guard.test.ts > contract DW-16: blocks Bash write-like command while pending
  - unit/document-workflow-guard.test.ts > contract DW-16: denies non-read-only casm spawn, flag spoofing, env overrides, inline shell, and casm resume while gate is closed
  - unit/agy-approval-hooks.test.ts > contract DW-16: denies non-read-only casm, write delegation launch, raw codex, wrappers, and unknown-state workspaces while allowing read-only and approved states
- DW-17: 二層で承認後、どの plan-N.md にも無いファイルへの書き込みは、拒まずに警告し `off-plan-writes.log` に記録する
  - unit/document-workflow-contract.test.ts > contract DW-17: after approval a write outside every plan-N.md is warned and logged, not denied
  - unit/document-workflow-guard.test.ts > contract DW-17: warns and audit-logs Write when target file is not in any plan-N.md Files section (implementation-phase relaxation)
- DW-18: レビューは 1 文書 1 round で、2 回目は人の `--extend --reason` だけが起こせる
  - unit/document-workflow-contract-review.test.ts > contract DW-18: a second round after the stamp needs a human --extend with a reason
  - unit/workflow-cli-one-round.test.ts > contract DW-18: refuses a second plain round after a stamped round
  - unit/workflow-cli-one-round.test.ts > contract DW-18: records human extension after round one
- DW-19: gate が閉じている間の repo の変更を、次の Bash の後に検知して記録する (heavy)
  - heavy/workflow-bash-sync.test.ts > contract DW-19: reports a gate-closed repo change outside wfDir, recorded via Bash-tripwire
- DW-20: workflow dir は `.tmp/sessions` の下に限り、外を指す `--wf-dir` は既定の dir へ逃がさずに拒む
  - unit/document-workflow-contract-review.test.ts > contract DW-20: a --wf-dir outside .tmp/sessions is refused, not replaced by the default dir
  - unit/workflow-cli.test.ts > contract DW-20: refuses a --wf-dir outside .tmp/sessions instead of falling back to the default dir
- DW-21: spec と単層の plan の pass の stamp は、`## Contract Delta` に形式どおりの行が 1 行以上あるときだけ通る。`足す` と `変える` は空でない「守るもの」を、`なし` は空でない理由を要る
  - unit/document-workflow-contract.test.ts > contract DW-21: a pass stamp of a design document needs a Contract Delta row
- DW-22: `## Contract Delta`（plan-N は親の spec）に `足す` か `変える` の行がある計画では、`workflow-test-evidence --none` を拒む。`消す` と `なし` だけなら受ける
  - unit/document-workflow-contract.test.ts > contract DW-22: --none is refused for a plan whose spec adds or changes a contract
  - unit/document-workflow-contract.test.ts > contract DW-22: --none is accepted for a single-layer plan that changes no contract

- DW-23: `reset` は、dry-run が示した token が今の状態と一致するときだけ workflow dir を archive へ移す。移した後の流れは、同じ内容の文書を書き直しても承認が無く、round と reviewer の実行の記録も持ち越さない
  - unit/document-workflow-contract.test.ts > contract DW-23: reset archives only with the dry-run token, and the next flow starts unapproved
  - unit/workflow-cli.test.ts > contract DW-23: rejects the old token after a document is added
  - unit/workflow-cli.test.ts > contract DW-23: a plan.md rewritten after reset is not approved
  - unit/workflow-cli.test.ts > contract DW-23: does not carry round budget or reviewer runs into the next flow
- DW-24: 承認の hash は、review と triage の marker、`## Reviewer Outputs (Round N)` の節（次の `## ` の見出しまで）、Approval Status の値、checkbox の完了だけを除いた本文で決まる。それ以外の変更は、Reviewer Outputs の後ろの節でも hash を変え、承認を外す
  - unit/document-workflow-contract.test.ts > contract DW-24: bookkeeping edits keep the approval, and any other edit, even after Reviewer Outputs, voids it
  - unit/document-hash.test.ts > contract DW-24: strips auto-review marker, blanks Approval value, resets checkbox, trimEnd
  - unit/document-hash.test.ts > contract DW-24: a Reviewer Outputs section stops at the next ## heading even if its body contains ### subheads
  - unit/document-hash.test.ts > contract DW-24: appending Reviewer Outputs section + intent-triage marker does NOT change hash
- DW-25: `review-request --via casm` と `--seal-nonce` で依頼とハッシュを登録し、`sync` が `casm` 契約 v1 の出力から条件一致する完了レビューだけを冪等に記録する（旧レコードを除外し、旧版 `casm` には復旧案内を出す）
  - unit/workflow-casm.test.ts > contract DW-25: collects verified casm v1 runs across all 9 checks while skipping legacy v0 and rejecting outdated CLI
  - unit/workflow-cli.test.ts > contract DW-25: review-request --via casm, --seal-nonce, and sync record casm evidence idempotently without Codex session
- DW-26: `reviewer-casm-run.ts` が事前検証（`CASM_SELF`・root/wfDir 整合・symlink・100 KiB 上限）・`--seal-nonce` 固定・`casm spawn --read-only --board none`・完了出力と共通 `verdict` の照合・`delegation` 記録を行い、`capture.ts` が二重計上しない。`ANTIGRAVITY_CONVERSATION_ID` を第 3 フォールバックとし、不正形式時もレビューを継続する
  - unit/reviewer-casm-run.test.ts > contract DW-26: reviewer-casm-run executes sealed casm review with size guard, delegation ledger, and capture skips double-counting
  - unit/reviewer-casm-run.test.ts > contract DW-26: resolves ANTIGRAVITY_CONVERSATION_ID as 3rd session fallback and continues on invalid session id
- DW-27: Antigravity 起点の単独承認を `PreInvocation` チャット hook（`USER_EXPLICIT` transcript 照合・`.agy-approval-consumed.json` リプレイ防止・`PreToolUse` 保護）と人間端末専用の `workflow-approve`（`via=terminal`・AI 環境/sandbox/祖先/TTY/TOCTOU 検証・`spec.md` 委任）で担保する
  - unit/workflow-approve.test.ts > contract DW-27: workflow-approve records via=terminal approval with hash confirmation and spec.md delegation
  - unit/workflow-approve.test.ts > contract DW-27: workflow-approve refuses CASM_SELF, AI env vars, sandbox PID 1, agent ancestors, non-TTY, and unsafe flags
  - unit/workflow-approve.test.ts > contract DW-27: workflow-approve aborts TOCTOU modifications and cancellations without recording
  - unit/agy-approval-hooks.test.ts > contract DW-27: Antigravity PreInvocation records utterance approval and spec.md delegation with USER_EXPLICIT transcript and anti-replay
  - unit/agy-approval-hooks.test.ts > contract DW-27: Antigravity PreInvocation refuses CASM_SELF, invalid/replayed transcripts, ambiguous bare utterances, and invalid delegation
  - unit/agy-approval-hooks.test.ts > contract DW-27: Antigravity PreToolUse guard denies workflow-approve, ledger/transcript/hook writes, approval flips, and scheduled approval prompts

### Retired

## XH: ハーネス間の引き継ぎ

### Contracts

- XH-1: 同じ作業ツリーで本人が指定した計画の版と元の証跡を照合する。編集の可否と実際の阻止を分け、元の証跡が欠けたら続行しない。
  - unit/document-workflow-contract-handoff.test.ts > contract XH-1: Codex requires native proof
  - unit/document-workflow-contract-handoff.test.ts > contract XH-1: Antigravity requires native proof
- XH-2: 編集試行と同じ対象の差分を照合し、未観測、計画外、承認失効を区別する。拒否や実行失敗で生じなかった差分を検出実績に含めない。
  - unit/document-workflow-contract-observation.test.ts > contract XH-2: nine directions
  - unit/document-workflow-contract-observation.test.ts > contract XH-2: same origin
  - unit/document-workflow-contract-observation.test.ts > contract XH-2: missing Git and event
  - unit/document-workflow-contract-observation.test.ts > contract XH-2: multiple targets
  - unit/document-workflow-contract-observation.test.ts > contract XH-2: expired approval
  - unit/document-workflow-contract-observation.test.ts > contract XH-2: single completion
  - unit/document-workflow-contract-observation.test.ts > contract XH-2: unsafe targets
  - unit/document-workflow-contract-observation.test.ts > contract XH-2: private records
- XH-3: 学び、個人記憶、作業場の取得結果に出所と共有範囲を示す。取得不能と該当なしを区別し、承認には使わない。
  - unit/document-workflow-contract-memory.test.ts > contract XH-3: personal index
  - unit/document-workflow-contract-memory.test.ts > contract XH-3: registered paths
  - unit/document-workflow-contract-memory.test.ts > contract XH-3: board data stays untrusted
  - unit/document-workflow-contract-memory.test.ts > contract XH-3: board scope
  - unit/document-workflow-contract-memory.test.ts > contract XH-3: board failures
  - unit/document-workflow-contract-memory.test.ts > contract XH-3: learning sources
  - unit/document-workflow-contract-memory.test.ts > contract XH-3: operation delivery
  - unit/document-workflow-contract-memory.test.ts > contract XH-3: write boundaries
- XH-4: 編集後の部分検査と全文検査を区別し、提出する本文と比較元の版を照合する。
  - unit/document-workflow-contract-quality.test.ts > contract XH-4: post-edit coverage
  - unit/document-workflow-contract-quality.test.ts > contract XH-4: workflow note exclusion
  - unit/document-workflow-contract-quality.test.ts > contract XH-4: missing CLI and partial checks
  - unit/document-workflow-contract-quality.test.ts > contract XH-4: current body and comparison source
- XH-5: 能力と権限で候補を絞る。起動前に選定先を照合し、起動が不明なら再試行しない。
  - unit/document-workflow-contract-selection.test.ts > contract XH-5: invalid requests
  - unit/document-workflow-contract-selection.test.ts > contract XH-5: required capabilities
  - unit/document-workflow-contract-selection.test.ts > contract XH-5: selected responses
  - unit/document-workflow-contract-selection.test.ts > contract XH-5: launch verification
  - unit/document-workflow-contract-selection.test.ts > contract XH-5: launch recovery
- XH-6: 共通原則を3つの指示に反映し、判断と操作の証跡を分ける。未観測のケースも集計に含める。
  - unit/document-workflow-contract-instructions.test.ts > contract XH-6: tracked blocks
  - unit/document-workflow-contract-instructions.test.ts > contract XH-6: preserve modes
  - unit/document-workflow-contract-instructions.test.ts > contract XH-6: fixed template
  - unit/document-workflow-contract-instructions.test.ts > contract XH-6: render failures
  - unit/document-workflow-contract-instructions.test.ts > contract XH-6: marker errors
  - unit/document-workflow-contract-instructions.test.ts > contract XH-6: unsafe targets
  - unit/document-workflow-contract-instructions.test.ts > contract XH-6: restore originals
  - unit/document-workflow-contract-instructions.test.ts > contract XH-6: retain backups
  - unit/document-workflow-contract-instructions.test.ts > contract XH-6: concurrent edits
  - unit/document-workflow-contract-instructions.test.ts > contract XH-6: CLI defaults
  - unit/document-workflow-contract-instructions.test.ts > contract XH-6: shared safeguards
  - unit/document-workflow-contract-instructions.test.ts > contract XH-6: harness boundaries
  - unit/document-workflow-contract-instructions.test.ts > contract XH-6: evidence boundaries
  - unit/document-workflow-contract-instructions.test.ts > contract XH-6: replay accounting
