# ADR-0079: unit テストの時間を、テストの書き方と pre-commit の選び方で予算に収める

unit テストと pre-commit を時間予算に収めるため、偽コマンドの初回実行やプロセス起動の固定費を減らし、pre-commit は関係するテストだけを流す。テストを heavy や perf へ移す案は、PR の検査から外れるので採らなかった。上限超過で流さない割合の下げ方は決めない。

## Status

accepted (2026-11-10)

## Context

2026-11-09 に macOS の手元で unit テストを直したとき、`docs/plans/macos-compat-followups.md` に次の問題が残った。

- unit 全体の実時間が上限の 1 分を超えていた（74〜96 秒）
- 1 本で 3 秒を超えるファイルがあった（adr-judge 7.7 秒など）
- ReDoS を防ぐテストの「100KB を 1 秒以内」が、load average 26 のときに 1.06 秒で落ちた
- macOS は、書いたばかりのスクリプトを初めて実行するときの検査に 0.1〜1.5 秒かかる

pre-commit は、hook のファイルを stage すると unit 全体を流していた。

新規にした理由: ADR-0058（独自コマンドの `--help` の契約）は、契約を heavy のテストで守ることを決めたが、テストの実時間や pre-commit で流す範囲は扱っていない。

時間の大半は、テストごとに偽のコマンドを書いて起動する固定費（プロセスの起動と初回の検査）だった。偽コマンドを共通の helper で作る形を、リポジトリのコピーで試した。repo-visibility は 12.1 秒から 1.15 秒に、install-chezmoi は 11.7 秒から 1.24 秒になった。

利用者の回答は次のとおり。

- pre-commit は関係するテストだけを流す
- 全体は中央値 40 秒以下・最大 60 秒以下、1 ファイルは 3 秒以下を到達点とする
- 選ぶテストの上限は 10 本とし、package.json の一覧だけの変更は例外にしない
- 「シンプルにしてくれ 細かすぎることは後回し」

## Decision

### K1: 偽の実行ファイルは共通の helper で作る

`writeFakeBin` は、中身が同じ実行ファイルを 1 回だけ書いて 1 回実行し、各テストには hardlink で置く。上書きの前に unlink し、共有の元ファイルが書き換わらないようにする。別の filesystem で `EXDEV` になったら、コピーして 1 回実行する。実行ファイルのハッシュや realpath を確かめるテストは、実ファイルを書く形のまま残す。

### K2: CLI は同じプロセスで呼び、プロセスで起動するテストを entrypoint ごとに残す

delegation の CLI は `cli.ts` の `runCli(args, io)` に移した。env、cwd、標準入出力は引数で受け取る。`main.ts` は `process` の値を渡すだけにした。`runCli` に注入した HOME だけが使われることと、import しても何も出力しないことをテストで固定した。

例外として、tailnet-ssh の import のテストは、プロセスで起動する形のまま残した。分けたファイルが 3 秒以下に収まったからである。

### K3: ReDoS のテストは unit に残し、CPU 時間で判定する

各入力を Worker で検査し、`process.threadCpuUsage()` で検査の前後の差を測る。上限は 1,000 ms のまま変えない。親の側に 5 秒のタイマーを置き、戻らない入力があれば Worker を終わらせて、そのテストだけを fail にする。

経過時間には、ほかのプロセスとの CPU の取り合いで待たされた時間が入る。CPU 時間には入らない。

### K4: 固定の待ちは、外から渡す値か準備の合図に置き換える

- 通知の起動の上限（2,000 ms）は引数で上書きできるようにした。既定値は変えず、既定値が 2,000 のままであることをテストで確かめる
- session-marker は、子が `ready` を出してから開始時刻を渡す形にした
- 置き換えても 3 秒を超えるファイルは分けた。分けた後の本数は次のとおり
  - delegation-offload は 7 本、delegation-cli は 3 本
  - shell-updates と tailnet-ssh は、それぞれ 3 本
  - tailnet-ssh-register-key は 2 本

### K5: pre-commit で流すテストは runner が選ぶ

`scripts/run-unit-tests.mjs` は、`package.json` の `test` の一覧から、stage したファイルに関係するテストを選ぶ。選ぶ規則は 3 つある。

- (a) テストファイル自身が stage されている
- (b) 相対 import の閉包に、stage したファイルがある
- (c) stage したファイルの basename が、テストの本文に出てくる

上限は 10 本である。上限を超えたとき、またはテスト全体の実行環境に効くファイルを変えたときは、流さずに CI と `bun run test` を案内する。`FORCE_HOOK_TESTS=1` を付けると全体を流す。

### 決定しないこと

- 上限を超えてテストを流さない commit の割合をどこまで下げるかは決めない。`docs/plans/unit-test-budget-followups.md` で決める
- テストの一覧を `package.json` から別のファイルへ移すかは決めない。同じ残件の文書で決める
- unit 全体を理想の 10 秒前後へ近づける手段は決めない

## 却下した代替案

- **差分最小案**: pre-commit から `bun run test` を外し、遅い 13 本を heavy へ移す。13 本を 1 本ずつ流した和は 113 秒あり、heavy の上限 2 分を超える。さらに heavy は PR では流れないので、秘密の検査（delegation-offload）と file-access-guard が PR の検査から外れる
- **実行環境の設定で直す案**: macOS の「デベロッパツール」の設定で、端末アプリを初回の検査から外す。効くのは手元の 1 台だけで、CI（Linux）には効かない。テストを起動するアプリごとに設定も要る
- **ReDoS のテストを perf へ移す案**: perf の段は PR では流れない。秘密の検査の防御が、PR の必須の検査から外れる
- **package.json の一覧だけの変更を例外にする案**: `scripts.test` の文字列から一覧だけの変更かを判定する字句解析は、レビューのたびに、誤って判定する新しい入力が見つかった。一覧を runner が読む別ファイルへ移す案とあわせて、残件にした

## Consequences

計測は 2026-11-10、macOS（8 論理 CPU）で行った。別の作業の負荷があり、load average は 4〜12 だった。

- `bun run test` を 3 回流した。中央値は 37.79 秒、最大は 41.19 秒だった
- 分けたファイルは、1 本ずつ流してどれも 2.8 秒以下だった
- adr-judge は 7.9 秒から 2.5 秒になった
- テスト名を変更前（eeba10d4）と比べた。消えたテストは無く、skip は 126 件のままだった
- pre-commit は、直近 200 commit を再生して測った。有効な 115 件で、実時間の p95 は 5.02 秒、中央値は 1.63 秒、最大は 12 秒だった
  - テストを流したのは 40 件、関係するテストが無かったのは 41 件だった
  - 上限を超えて流さなかったのは 34 件（29.6%）で、spec で決めた報告の線の 20% を超えた

負の面と残るリスクは次のとおり。

- 選び漏れ（R1）がありうる。動的に組み立てたパスで参照するテストは、(b) と (c) のどちらでも拾えない。CI の `Tests (unit)` は全体を流す。ただし CI は Linux なので、macOS だけで落ちる漏れは見つからない
- 共通の lib、runner、preload を変えた commit では、手元でテストが流れない。退行に気づくのは CI の後になる
- ReDoS のテストの CPU 時間は、負荷が高いと 1 ms 前後の入力で 2 倍を超えることがあった。上限の 1,000 ms に対する余裕は大きい
- 残件は `docs/plans/unit-test-budget-followups.md` にある

## References

- `scripts/run-unit-tests.mjs`、`scripts/select-related-tests.mjs`、`scripts/hooks/pre-commit`
- `home/dot_claude/hooks/tests/support/fake-bin.ts`
- `home/dot_local/share/delegation/cli.ts`
- `tests/delegation-offload.test.mjs`（ReDoS のテスト）
- `home/dot_claude/hooks/tests/unit/test-layout.test.ts`（テストの配置の検査）
