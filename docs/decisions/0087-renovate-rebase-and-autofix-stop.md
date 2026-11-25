# ADR-0087: Renovate の rebase 条件を変え、Auto-fix Dependencies を停止する

renovate の stale rebase を停止するため、dotfiles の rebase 条件を変更する。CI 失敗後に起動する Auto-fix Dependencies は停止する。

## Status

accepted (2026-11-13)

## Context

この repo は private であるため、GitHub Actions の実行時間が課金される。2026-11-13 に billing usage API を確認したところ、11 月の dotfiles は Linux 5,559 分、macOS 504 分だった（macOS は Linux の 10 倍でカウントされる）。他の repo は各 300 分以下であり、10 月の dotfiles は 13,412 分だった。

11/8〜10 は請求が 0 分、11/11 は 620 分、11/12 は 204 分だった。11/8 以降の失敗 run の多くは支払いまたは spending limit の注記が付き、job が起動していなかった。11/11 13Z から 11/12 03Z までに動いた job は、1 分単位に切り上げると推定 1,198 分だった。起動しなかった job も一部含むため、請求の 824 分とは一致しない。構成比は次のとおりだった。

- renovate PR の CI: 60%
- `workflow_run` の連鎖: 29%（CI Status Check 230 分、Auto-fix Dependencies 122 分）
- ユーザーの PR: 7%
- push と schedule: 4%

11/8 以降の renovate ブランチの Lint 463 run のうち、453 run は master への merge から 15 分以内に開始されており、merge のたびに開いている renovate ブランチが更新されていた。11 月の master への merge は 1 日 4〜30 回で、中央値はおよそ 20 回だった。2026-11-13 時点で renovate PR は 6 本開いていた。

ADR-0075 の見込みは Linux 換算で 1 日 450〜500 分だった。renovate PR の CI が全体の 60% を占めるため、これが減ると 1 日 180〜200 分になる。merge 回数の日ごとの振れに備えて約 25% の余裕を加え、確認基準を 250 分とする。有効な日の平均で判定し、上限で job が起動しなかった日はカウントしない。

`renovate.json` は `github>berlysia/renovate-config` を継承する。preset の `:rebaseStalePrs` は `rebaseWhen: behind-base-branch` を指定する。master の ruleset は必須 context `status-check` を使い、`strict_required_status_checks_policy` は false だった。

観察: Auto-fix Dependencies は `CI Status Check` の失敗を `workflow_run` で受けていた。2026-11-11〜12 に success で終わった run は 18 件あり、うち 16 件が renovate 由来だった。全 18 件が `Get PR information` で `No PR associated with this workflow run, skipping` を出し、修正 step に進んだ run はなかった。2026-10-22 の確認 run も同じ出力で終わった。

解釈: 起動元の run は master 上で動くため `pull_requests` が空になり、PR を特定できなかったと考えている。

新規にした理由: ADR-0075 は CI の起動条件を整理したが、Renovate の rebase と Auto-fix の起動条件は扱わなかった。今回の計測で費用と Auto-fix の空振りを確認したため、別の決定として記録する。

## Decision

- **K1: dotfiles の `renovate.json` に `rebaseWhen: "conflicted"` を指定する。** top-level に置いて preset の `:rebaseStalePrs` を上書きする。ruleset の strict は false のままであるため、ブランチが古いことだけでは automerge を停止しない。
- **K2: `.github/workflows/auto-fix-dependencies.yml` を削除する。** trigger を外して残す方法は採らない。停止した workflow を残すと、権限や charter の表、jactionlint の ignore が稼働中と誤読されるためである。GitHub environment `claude-autofix` とその secret は repo 外にあるため変更しない。再開する場合は削除変更を `git revert` で戻し、先に `docs/plans/ci-cost-followups.md` の項目 2 を完了する。
- **K3: 参照を停止後の状態に合わせる。** `.github/jactionlint.yaml` の auto-fix 用 ignore 2 件を削除する。autonomous-lane の charter では現在のメンバーを 0 件として示し、停止前の実装と再開条件を区別する。`status-check.yml` と ruleset の context `status-check` は変更しない。ADR-0011、ADR-0039、ADR-0075 は経緯の記録であるため変更しない。

### 却下した代替案

- **preset 側で `:rebaseStalePrs` を外す案**: 他の repo にも影響する。他の repo は public で課金されず、ruleset の strict も異なるため、費用問題がある dotfiles の repo 設定のみを変更する。
- **CI を 1 本の workflow と集約 job にまとめる案**: `workflow_run` と status-check の課金を削減できるが、移行には 1,500 行を超える workflow の組み替えが必要になる。ADR-0075 で採らなかった案だが、status-check の計測値は全体の約 19% で同計画の見直し条件 10% を超えた。今回は移行せず、残件に記録する。
- **Auto-fix を修正して使う案**: PR を `head_sha` から特定し、renovate 以外では job を起動しない方法があるが、ユーザーは停止を選んだ。修正すると Claude が実際に動き、Actions の分数と API 費用が増える可能性がある。

### 決定しないこと

- secret の扱いは [残件 3](../plans/ci-cost-followups.md#claude-autofix-の-secret-を決める) で決定する。
- CI を 1 本の workflow と集約 job にまとめる案は、見直し条件を満たしたが今回は実施しない。再検討は [ci-cost-followups.md の項目 4](../plans/ci-cost-followups.md#ci-single-workflow-の見直し) に残す。
- スキル資産にある Auto-fix workflow が同じ空振りをするかは未検証であり、項目 5 に残す。

## Consequences

### Risks

ruleset の strict は false のままである。古い base に対する CI が success の renovate PR は、head が変わらなければ古い status を保持する。その結果、そのまま automerge され、master の検査を失敗させる可能性がある。Actions の利用上限で run が起動しない間の stale automerge を受け入れる（ユーザーは 2026-11-13 に選択した）。strict を有効にすると master への merge ごとに PR 更新が必要になり、今回削減する費用が戻ってしまうため、strict は有効にしない。automerge の一時停止も加えない。

日次 cron の検査が失敗した場合は、まず原因 PR を特定し、その PR を revert または修正して master の検査が成功する状態に戻す。原因が renovate の automerge なら、続けて `renovate.json` の `rebaseWhen` 変更も revert する。

利用上限で日次 cron が起動しなかった場合は検出が遅れる。上限解除後に開始された run を確認し、少なくとも 1 つの job が step を 1 つ以上実行して完了していることを検証する。skip された job はカウントしない。利用上限の注記が消えただけでは解除の証拠にしない。

解除を確認した後、ADR-0075 K2 の日次 cron を持つ 10 workflow を `master` ref で `workflow_dispatch` する。

- `ci-lint.yml`
- `ci-typescript.yml`
- `ci-agent-vm.yml`
- `test-shell-compatibility.yml`
- `ci-skill-upstreams.yml`
- `ci-ask-grokbot.yml`
- `ci-smoke-chezmoi.yml`
- `ci-dotfiles-sync-doctor.yml`
- `ci-plamo-translate.yml`
- `ci-git-worktree-cleanup.yml`

`ci-typescript.yml` は `full=true` を指定し、日次と同じ perf と heavy の job も実行する。10 run すべてで日次に相当する job が skip されず成功することを確認する。skip、失敗、未起動が 1 つでもあれば回復確認は未完了とする。

`rebaseWhen` の効果は次の Renovate 実行後に確認する。費用と Renovate の挙動は `docs/plans/ci-cost-followups.md` の項目 1 で追跡する。GitHub environment の secret は同ファイルの項目 3 で判断し、スキル資産の workflow が同じ空振りをするかは項目 5 で調査する。
