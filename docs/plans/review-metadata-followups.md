# reviewer の metadata 行まわりの残件

`workflow-cli review-brief` と `home/dot_claude/hooks/lib/workflow-review-meta.ts` を入れたときに、範囲の外として残したもの。

## Codex・casm の metadata 行の生成を meta に寄せる

`workflow-review: ` の行を作る場所が meta の外に 3 つ残っている。

- `home/dot_claude/hooks/lib/workflow-codex.ts` の `META_PREFIX`
- `home/dot_claude/hooks/cli/workflow.ts` の `review-request` が返す `message_prefix`
- `home/dot_claude/hooks/lib/workflow-casm.ts` の `casmReviewHeader`（nonce 付き）

どれも起動前に登録した request を `sync` が nonce で照合するので、recorder の照合とずれても台帳は壊れない。寄せるのは、Codex・casm 側の書式を変える作業が次に来たときに始める。

## recorder が名簿のために core を import している

`reviewer-run-recorder.ts` は `isRecordedAgentSlug` のために `workflow-review-core.ts` を import する。Agent の起動ごとに core 全体を読む。名簿（`SPEC_REVIEWERS` / `PLAN_REVIEWERS` / `REVIEWER_CATALOG` の slug）を依存の無い場所へ移せば外せる。recorder の所要時間が問題になったら始める。

## heavy の ask-approval テスト 2 件が落ちる

`home/dot_claude/hooks/tests/heavy/workflow-cli-entry.test.ts` の「ask-approval prints the question JSON and the rule lines when started as a process」と「the recorder accepts the question the CLI process printed, for the same wfDir」は、master（636454ffa）を `git archive` で展開した木でも落ちる（2026-12-02 に確認）。review-brief の変更とは独立している。原因はまだ調べていない。

## round --extend 後に古い brief で起動した場合の表示

round 2 を開いた後に round 1 の brief で起動すると、台帳には round 1 の 5 列行が書かれ、stamp は「recorded for spec.md round 1」と表示する。理由コードは付かない。実際に取り違えが起きたら、recorder が文書の現 round と照らして `stale-round` のような理由を足すかを決める。
