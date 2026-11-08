# ADR-0075: CI の起動を PR の軽い検査と定期実行に分ける

PR では軽い検査だけを走らせ、master の検査と macOS は定期実行に回す。1 分程度で終わる lint 系の workflow は 1 本にまとめ、status-check は PR から起動した run のときだけ job を走らせる。

## Status

accepted (2026-11-08)

## Context

この repo は private なので、GitHub Actions の実行時間が課金される。macOS は Linux の 10 倍で数えられ、2026-11 は月の途中で予算を使い切った。

2026-11-06 から 11-08 の約 1.7 日の jobs を、分単位に切り上げて集計した。
Linux 1038 分に対し、macOS は 83 分（Linux 換算で 830 分）で、総額の約 44% を占めた。
status-check は `workflow_run` で workflow が 1 本完了するたびに 1 分ずつ課金され、計 283 分だった。
master への push では、PR で検査済みの内容を全 workflow がもう一度検査していた。

必須 check は ruleset の context `status-check` だけで、`strict_required_status_checks_policy` は false である。

新規にした理由: ADR-0039 は Actions の lint に使う道具を決めたが、どの event で何を走らせるかは扱っていない。ADR-0011 は auto-fix-dependencies の権限の境界を決めたが、CI の起動条件は扱っていない。

## Decision

- **K1: macOS は週次と手動だけで走らせる。**
  PR と push の matrix からは macOS を外す。
  週次の cron（`17 18 * * 0`、月曜 03:17 JST）では macOS だけを走らせる。`workflow_dispatch` の `macos=true` では Linux と macOS の両方を走らせる。
  利用者は日次を求めていたが、日次でも月 3000〜3600 分相当になると見積もり、週次を選んだ。

- **K2: master への push での検査をやめ、日次の cron で補う。**
  10 本の workflow に日次の cron（`47 18 * * *`、03:47 JST）を書く。push で走らせるのは、統合した Lint の gitleaks の job だけである。秘密の混入は、PR を経ずに入った commit でも検出したいため。

- **K3: TypeScript CI の heavy と perf は日次と手動の `full=true` だけで走らせる。**
  PR では lint、typecheck、unit だけを走らせる。週次の `japanese-check (macOS)` は、その回に走らない lint の job を待たない。

- **K4: 1 分程度の lint 系 7 本を `ci-lint.yml`（name: Lint）に統合する。**
  統合したのは shellcheck、format、gitleaks、shiori、validate-json、validate-codex-config、lint-actions の 7 本である。job ごとの 1 分の丸めと、status-check の起動回数が減る。
  各 job は元の job の実効の権限をそのまま持ち、gitleaks は全履歴の checkout（`fetch-depth: 0`）を保つ。
  paths filter は付けない。Format Check で列挙から漏れた拡張子が無検査で通った経緯があるためである。

- **K5: status-check は PR から起動した run のときだけ job を走らせる。**
  workflow 名「CI Status Check」と context `status-check` は変えない。ruleset と auto-fix-dependencies が依存しているためである。
  二つの必須 workflow の一覧と、`pull_request` で起動する workflow の名前が一致することは、`workflow-files.test.ts` で固定する。一覧に無い workflow は「paths filter で未実行」として pass になるので、名前がずれても誰も気づけないためである。

- **K6: 定期実行は各 workflow の cron で起動し、実行どうしが取り消し合わないようにする。**
  concurrency の group には、workflow 名、event 名、cron の文字列、ref（push では sha）を含める。`cancel-in-progress` は PR のときだけ有効にする。
  scheduled run の失敗は、GitHub が cron を最後に編集した利用者へ通知する。

### 決定しないこと

- status-check を集約 job に作り直すかは決めない。[ci-single-workflow.md](../plans/ci-single-workflow.md) で扱う。
- 各 workflow の paths filter の範囲は変えない。各 workflow のコメントにある理由のままとする。

## 却下した代替案

- **差分最小案**: push と macOS を外し、cron を足すだけにする案。status-check の起動回数と 1 分の丸めがそのまま残る。
- **1 本の workflow と集約 job にまとめる白紙案**: paths の判定の job と、`needs` で全 job を待つ集約 job を 1 本の workflow に置く。`workflow_run` はやめる。上乗せの削減は約 30 分/日と見積もった。一方で、1500 行を超える workflow の移設が要る。paths の判定のために第三者の action も入れることになる。auto-fix-dependencies の起動条件も作り直すことになる。利用者が採らないと決めた（2026-11-08）。残件は [ci-single-workflow.md](../plans/ci-single-workflow.md) に書いた。
- **HEAD に変化が無い日を飛ばす dispatcher**: 子の workflow が失敗しても dispatcher は成功するので、同じ SHA が再検査されない。GITHUB_TOKEN で起動した run の失敗を通知するには、別の `workflow_run` の連鎖も要る。11 月は 8 日間で PR が 118 本あり、ほぼ毎日 master が動くので、飛ばしても浮く額は小さい。

## Consequences

- master の破損に気づくのは最大 1 日後、macOS では最大 1 週間後になる。strict が false なので、個々に通った PR の組み合わせによる破損も日次まで出ない。
- 日次は paths に関係なく全部走り、変化の無い日も約 25 分かかる。
- 統合で paths filter が外れた検査（shiori、validate-json、validate-codex-config、lint-actions）は、全 PR で走る。
- master の検査が日次で失敗すると、最大 10 本の失敗通知が同時に届く。通知が届くのは、利用者の Actions 通知が有効なときに限る。
- 見込みは、1 日あたり計測時の約 45%（Linux 換算 450〜500 分）である。目安は、PR の 1 commit あたり 15 分、日次の 1 回あたり 40 分、週次の 1 回あたり 200 分以下とする。
