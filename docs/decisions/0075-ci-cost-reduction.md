# ADR-0075: CI の起動を PR の軽い検査と定期実行に分ける

PR では軽い検査のみを実行し、master の検査と macOS は定期実行へ回す。1 分程度で終わる lint 系 workflow は 1 本に統合し、status-check は PR から起動した run のときのみ job を実行する。

## Status

accepted (2026-11-08)

## Context

このリポジトリは private のため、GitHub Actions の実行時間が課金対象となる。macOS は Linux の 10 倍でカウントされ、2026-11 は月の途中で予算を使い切った。

2026-11-06 から 11-08 の約 1.7 日分の jobs を分単位に切り上げて集計したところ、Linux 1038 分に対し macOS は 83 分（Linux 換算 830 分）で総額の約 44% を占めた。また、status-check は `workflow_run` で workflow が 1 本完了するたびに 1 分ずつ課金され、計 283 分を消費していた。さらに master への push 時には、PR で検査済みの内容を全 workflow が再実行していた。

必須 check は ruleset の context `status-check` のみであり、`strict_required_status_checks_policy` は false である。

新規 ADR とした理由: ADR-0039 は Actions の lint に使うツールを決め、ADR-0011 は auto-fix-dependencies の権限境界を決めたが、いずれも「どの event で何を走らせるか」は扱っていない。

## Decision

- **K1: macOS は週次と手動のみで実行する。**
  PR と push の matrix から macOS を除外する。週次 cron（`17 18 * * 0`、月曜 03:17 JST）では macOS のみを実行し、`workflow_dispatch` の `macos=true` では Linux と macOS の双方を実行する。ユーザーは日次を希望していたが、日次でも月 3000〜3600 分相当になると見積もったため週次を採用した。

- **K2: master への push での検査を廃止し、日次 cron で補う。**
  10 本の workflow に日次 cron（`47 18 * * *`、03:47 JST）を設定する。push で実行するのは、統合した Lint の gitleaks job のみとする。秘密情報の混入は PR を経ずに入った commit でも検出したいためである。

- **K3: TypeScript CI の heavy と perf は日次と手動の `full=true` のみで実行する。**
  PR では lint、typecheck、unit のみを実行する。週次の `japanese-check (macOS)` は、その回に実行されない lint job を待たない。

- **K4: 1 分程度の lint 系 7 本を `ci-lint.yml`（name: Lint）へ統合する。**
  統合対象は shellcheck、format、gitleaks、shiori、validate-json、validate-codex-config、lint-actions の 7 本である。job ごとの 1 分丸めと status-check の起動回数を削減できる。各 job は元の job の実効権限を維持し、gitleaks は全履歴 checkout（`fetch-depth: 0`）を保持する。paths filter は設定しない（Format Check で列挙から漏れた拡張子が無検査で通過した経緯があるため）。

- **K5: status-check は PR から起動した run のときのみ job を実行する。**
  workflow 名「CI Status Check」と context `status-check` は変更しない（ruleset と auto-fix-dependencies が依存しているため）。2 つの必須 workflow 一覧と、`pull_request` で起動する workflow 名が一致することは `workflow-files.test.ts` で固定する。一覧にない workflow は「paths filter で未実行」として pass 扱いになり、名前がずれても気づけないためである。

- **K6: 定期実行は各 workflow の cron で起動し、実行同士がキャンセルし合わないようにする。**
  concurrency の group には workflow 名、event 名、cron 文字列、ref（push では sha）を含め、`cancel-in-progress` は PR のときのみ有効にする。scheduled run の失敗は、GitHub が cron を最後に編集したユーザーへ通知する。

### 決定しないこと

- status-check を集約 job へ作り直すかは決めない。[ci-single-workflow.md](../plans/ci-single-workflow.md) で扱う。
- 各 workflow の paths filter の範囲は変更せず、各 workflow のコメントに記載された理由のままとする。

## 却下した代替案

- **差分最小案**: push と macOS を除外し cron を追加するだけの案。status-check の起動回数と 1 分丸めがそのまま残る。
- **1 本の workflow と集約 job にまとめる白紙案**: paths 判定 job と、`needs` で全 job を待つ集約 job を 1 本の workflow にまとめ、`workflow_run` を廃止する案。上乗せの削減は約 30 分/日と見積もった。一方で 1500 行を超える workflow の移設、paths 判定用の第三者 action 導入、auto-fix-dependencies の起動条件の作り直しが必要になるため、ユーザーが採用しないことを決定した（2026-11-08）。残件は [ci-single-workflow.md](../plans/ci-single-workflow.md) に記載した。
- **HEAD に変化がない日をスキップする dispatcher**: 子 workflow が失敗しても dispatcher 自体は成功するため、同じ SHA が再検査されない。また `GITHUB_TOKEN` で起動した run の失敗を通知するには別の `workflow_run` 連鎖が必要になる。11 月は 8 日間で PR が 118 本あり、ほぼ毎日 master が動くため、スキップによる削減効果は小さい。

## Consequences

- master の破損に気づくのは最大 1 日後、macOS では最大 1 週間後になる。strict が false のため、個々に通過した PR の組み合わせによる破損も日次実行まで検出されない。
- 日次実行は paths に関係なく全件実行されるため、変化のない日も約 25 分を消費する。
- 統合により paths filter が外れた検査（shiori、validate-json、validate-codex-config、lint-actions）は全 PR で実行される。
- master の検査が日次で失敗すると、最大 10 本の失敗通知が同時に届く（ユーザーの Actions 通知が有効な場合に限る）。
- 消費量の見込みは 1 日あたり計測時の約 45%（Linux 換算 450〜500 分）である。目安は PR の 1 commit あたり 15 分、日次 1 回あたり 40 分、週次 1 回あたり 200 分以下とする。
