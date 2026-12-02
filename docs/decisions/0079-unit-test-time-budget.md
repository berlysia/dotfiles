# ADR-0079: unit テストの時間を、テストの書き方と pre-commit の選び方で予算に収める

unit テストと pre-commit を時間予算に収めるため、偽コマンドの初回実行やプロセス起動の固定費を削減し、pre-commit では関連するテストのみを実行する。テストを heavy や perf へ移行する案は、PR の検査から外れるため採用しない。上限超過で実行をスキップする割合の低減方法は決定しない。

## Status

accepted (2026-11-10)

## Context

2026-11-09 に macOS のローカル環境で unit テストを修正した際、`docs/plans/macos-compat-followups.md` に次の課題が残った。

- unit 全体の実時間が上限の 1 分を超えていた（74〜96 秒）
- 1 本で 3 秒を超えるファイルがあった（`adr-judge` 7.7 秒など）
- ReDoS を防ぐテストの「100KB を 1 秒以内」が、load average 26 の状態で 1.06 秒となり失敗した
- macOS では、新規作成したスクリプトを初回実行する際の検査に 0.1〜1.5 秒かかる

pre-commit は、hook ファイルを stage すると unit 全体を実行していた。

新規にした理由: ADR-0058（独自コマンドの `--help` 契約）は契約を heavy テストで守ることを決定したが、テストの実時間や pre-commit で実行する範囲は扱っていない。

時間の大半は、テストごとに偽コマンドを作成して起動する固定費（プロセス起動と初回検査）だった。偽コマンドを共通 helper で作成する方式をリポジトリのコピーで試したところ、`repo-visibility` は 12.1 秒から 1.15 秒に、`install-chezmoi` は 11.7 秒から 1.24 秒に短縮された。

ユーザーの回答は次のとおりである。

- pre-commit は関連するテストのみを実行する
- 全体は中央値 40 秒以下・最大 60 秒以下、1 ファイルは 3 秒以下を目標とする
- 選択するテストの上限は 10 本とし、`package.json` の一覧のみの変更は例外にしない
- 「シンプルにしてくれ 細かすぎることは後回し」

## Decision

### K1: 偽の実行ファイルは共通の helper で作る

`writeFakeBin` は、内容が同一の実行ファイルを 1 回のみ書き出して 1 回実行し、各テストには hardlink で配置する。上書き前に unlink し、共有元ファイルが書き換わらないようにする。別の filesystem で `EXDEV` が発生した場合は、コピーして 1 回実行する。実行ファイルのハッシュや realpath を検証するテストは、実ファイルを書き出す方式のまま残す。

### K2: CLI は同じプロセスで呼び、プロセスで起動するテストを entrypoint ごとに残す

delegation の CLI は `cli.ts` の `runCli(args, io)` に移した。env、cwd、標準入出力は引数で受け取る。`main.ts` は `process` の値を渡すのみとした。`runCli` に注入した HOME のみが使用されることと、import しても何も出力しないことをテストで固定した。

例外として、`tailnet-ssh` の import テストはプロセス起動方式のまま残した。分割後のファイルが 3 秒以下に収まったためである。

### K3: ReDoS のテストは unit に残し、CPU 時間で判定する

各入力を Worker で検査し、`process.threadCpuUsage()` で検査前後の差を測定する。上限は 1,000 ms のまま変更しない。親プロセス側に 5 秒のタイマーを設け、戻らない入力があれば Worker を終了させてそのテストのみを fail にする。

経過時間には他プロセスとの CPU 競合による待ち時間が含まれるが、CPU 時間には含まれない。

### K4: 固定の待ちは、外から渡す値か準備の合図に置き換える

- 通知起動の上限（2,000 ms）は引数で上書き可能にした。既定値は変更せず、既定値が 2,000 のままであることをテストで検証する
- `session-marker` は、子プロセスが `ready` を出力してから開始時刻を渡す方式にした
- 置き換えても 3 秒を超えるファイルは分割した。分割後の本数は次のとおりである
  - `delegation-offload` は 7 本、`delegation-cli` は 3 本
  - `shell-updates` と `tailnet-ssh` はそれぞれ 3 本
  - `tailnet-ssh-register-key` は 2 本

### K5: pre-commit で流すテストは runner が選ぶ

`scripts/run-unit-tests.mjs` は、`package.json` の `test` 一覧から stage されたファイルに関連するテストを選択する。選択ルールは次の 3 つである。

- (a) テストファイル自身が stage されている
- (b) 相対 import の閉包に stage されたファイルが含まれる
- (c) stage されたファイルの basename がテスト本文に出現する

上限は 10 本とする。上限を超えた場合、またはテスト全体の実行環境に影響するファイルを変更した場合は、実行せずに CI と `bun run test` を案内する。`FORCE_HOOK_TESTS=1` を指定すると全体を実行する。

### 決定しないこと

- 上限を超えてテストを実行しない commit の割合をどこまで下げるかは決定しない。`docs/plans/unit-test-budget-followups.md` で検討する
- テスト一覧を `package.json` から別ファイルへ移行するかは決定しない。同じ残件文書で検討する
- unit 全体を理想の 10 秒前後へ近づける手段は決定しない

## 却下した代替案

- **差分最小案**: pre-commit から `bun run test` を外し、遅い 13 本を heavy へ移行する。13 本を 1 本ずつ実行した合計は 113 秒あり、heavy の上限 2 分を超える。さらに heavy は PR で実行されないため、秘密情報検査（`delegation-offload`）と `file-access-guard` が PR の検査から外れてしまう
- **実行環境の設定で修正する案**: macOS の「デベロッパツール」設定で端末アプリを初回検査から除外する。効果があるのは手元の 1 台のみであり、CI（Linux）には効かない。テストを起動するアプリごとに設定も必要になる
- **ReDoS のテストを perf へ移行する案**: perf フェーズは PR で実行されない。秘密情報検査の防御が PR の必須検査から外れてしまう
- **`package.json` の一覧のみの変更を例外にする案**: `scripts.test` の文字列から一覧のみの変更かを判定する字句解析は、レビューのたびに誤判定する新規入力が見つかった。一覧を runner が読む別ファイルへ移行する案とあわせて残件とした

## Consequences

計測は 2026-11-10、macOS（8 論理 CPU）で実施した。別作業の負荷があり、load average は 4〜12 だった。

- `bun run test` を 3 回実行した。中央値は 37.79 秒、最大は 41.19 秒だった
- 分割したファイルは、1 本ずつ実行していずれも 2.8 秒以下だった
- `adr-judge` は 7.9 秒から 2.5 秒に短縮された
- テスト名を変更前（eeba10d4）と比較した。消えたテストはなく、skip は 126 件のままだった
- pre-commit は直近 200 commit を再生して測定した。有効な 115 件で、実時間の p95 は 5.02 秒、中央値は 1.63 秒、最大は 12 秒だった
  - テストを実行したのは 40 件、関連テストがなかったのは 41 件だった
  - 上限を超えてスキップしたのは 34 件（29.6%）であり、spec で定めた報告基準の 20% を超えた

負の面と残るリスクは次のとおりである。

- 選択漏れ（R1）が発生しうる。動的に組み立てたパスで参照するテストは、(b) と (c) のいずれでも拾えない。CI の `Tests (unit)` は全体を実行するが、CI は Linux のため macOS のみで失敗する漏れは検出できない
- 共通の lib、runner、preload を変更した commit ではローカルでテストが実行されない。退行に気づくのは CI 実行後になる
- ReDoS テストの CPU 時間は、高負荷時に 1 ms 前後の入力で 2 倍を超えることがあった。上限の 1,000 ms に対する余裕は大きい
- 残件は `docs/plans/unit-test-budget-followups.md` に記載されている

## References

- `scripts/run-unit-tests.mjs`、`scripts/select-related-tests.mjs`、`scripts/hooks/pre-commit`
- `home/dot_claude/hooks/tests/support/fake-bin.ts`
- `home/dot_local/share/delegation/cli.ts`
- `git show 636454ffa:tests/delegation-offload.test.mjs`（ReDoS のテスト）
- `home/dot_claude/hooks/tests/unit/test-layout.test.ts`（テストの配置の検査）
