# Claude Code Hooks Testing

TypeScript Hook 実装のテストスイートである。`node:test` と `node:assert` を使い、リポジトリルートから実行する。このディレクトリ配下のパスは相対パス、リポジトリ直下のパスはルート相対で記載する。

## テストファイル構成

- `unit/` - 単体テスト（`*.test.ts`）
- `perf/` - 実時間・線形時間のテスト（`*.test.ts`）
- `heavy/` - `git` を起動するテストおよび負荷に弱いテスト（`*.test.ts`）
- `tests/heavy/` - リポジトリ直下の heavy 分類テスト（`*.test.mjs`）。`tests/lib/` は import 可、`tests/*.test.mjs` は import 不可
- `support/` - unit・perf・heavy で共有する helper（`*.test.ts` にしない）。トップレベルの `let` や `after`・`afterEach`・`beforeEach` は置かず、unit が使うものは `git` を起動しない
- `__fixtures__/` - テストが参照する固定データ
- `preload-test-env.mjs` - 全テスト前に読み込む環境初期化スクリプト。`CLAUDE_LOGS_DIR` と `TMPDIR` をテストごとの一時ディレクトリへ隔離し、`GIT_DIR` 等の環境変数を削除する。また `bash-parser` の解析予算を 10 秒へ緩和する（本番の 100 ms 計測は `perf/parse-budget.test.ts` で行う）

## スイートと置き場の規則

どのテストをどのスイートで実行するかは `scripts/test-suites.mjs` に定義する。対象ディレクトリ直下のファイルは自動収集されるため、規則から外すファイルだけを理由付きで記載する。

- `bun run test`（unit）: `unit/*.test.ts` とリポジトリ直下の `tests/*.test.mjs`・`tests/*.test.ts` を並列実行する。completion gate が実行するのはこのスイートのみである。pre-commit は `scripts/select-related-tests.mjs` で関連テストだけを実行する。既定の上限は 10 本で、全体入力変更時や対象なし時はスキップする（`FORCE_HOOK_TESTS=1` で全体実行）。配置と配線は `unit/test-layout.test.ts` が検査する。
- `bun run test:perf`: `perf/*.test.ts` を直列実行する。経過時間上限や ReDoS の線形時間ガードを置く。CI と `bun run check` で実行する。
- `bun run test:heavy`: `heavy/*.test.ts`、`tests/heavy/*.test.mjs`、個別指定ファイルを直列実行する。CI と `bun run check` で実行する。pre-commit は `.chezmoiremove` 周辺の変更時のみ `tests/heavy/chezmoiremove-coverage.test.mjs` を直接実行する。pre-commit 自体の起動は `tests/heavy/pre-commit-unit-tests.test.mjs` で検証する。
- hook を編集したセッションでは、`chezmoi apply` の前に `bun run test:heavy` も実行する。`heavy` には guard・permission・deny・fail-closed 系のテストも含まれ、completion gate では走らないためである。
- unit・perf・heavy は互いに import しない。

テストはまず `unit` に置き、次のいずれかに該当する場合は `heavy` へ置く。

- (g) `git` プロセスを起動する（setup やモジュール読み込み時も含む。setup の見直し案は `docs/plans/heavy-setup-only-git-tests.md` 参照）
- (a) 本番のタイムアウトを実時間で待ち、どちらが先に起きるかで結果が変わる（注入した時計や fake timer は対象外）
- (b) (g)・(a) に該当しないが、`yes` を `nproc` の 6 倍実行した負荷下で 1 件あたり 5 秒以上かかる

経過時間の上限のみを検証するテストは `perf` に置く。ロジックテストは `unit`（または `heavy`）に残し、`perf` には上限アサーションだけのテストを別名で置く。`unit` には `performance.now() -` 式と同一行の `Date.now() - ... <` 式を置けない（`test-layout.test.ts` が検査する）。

## 契約のテスト

契約を守るテストの題は `contract DW-1: 題` のように始め、[台帳](CONTRACTS.md) に参照を載せる。各契約は unit に印付きテストを 1 件以上持つ。git が必要な契約だけ、台帳の契約行に ` (heavy)` を付けて例外にできる。

heavy の例外: DW-19

台帳に領域があるテストでは、印の無いテストを理由を問わず消して書き直してよい。DW の領域は `workflow-*`、`document-workflow-*`、`approval*`、`plan-review*` のファイルと台帳が参照するファイルを合わせた範囲とする。契約を足す・変える・消すときは台帳とテストを同じ commit で変える。ずれは `unit/contract-ledger.test.ts` が検出する。

## git の shim

`bun run test` は `CLAUDE_TEST_FORBID_GIT=1` を設定する。`preload-test-env.mjs` は値が厳密に `1` のとき `support/git-shim.mjs` を PATH 先頭へ配置し、本物の `git` を呼ばず記録して終了コード 1 を返す。終了時に記録が 1 行でもあれば、フォールバックを持つ hook でもそのテストを失敗にする。`node --test` 直接実行、絶対パス `git`、PATH 差し替え（`support/fake-git.ts` の `createBlockingGit` や絞った PATH）は対象外である。無効化する場合は `CLAUDE_TEST_FORBID_GIT= node scripts/run-unit-tests.mjs <file>` を使う。強制終了で残った `os.tmpdir()` 配下の `claude-git-shim-*` は手動削除してよい。

## テスト実行方法

```bash
bun run test        # unit テスト
bun run test:perf   # perf テスト
bun run test:heavy  # heavy テスト
bun run typecheck   # 型チェック
bun run check       # unit・perf・heavy・型チェック・lint を一括実行

# 個別テストファイル（preload と safe-chain-fastpath を揃えて実行）
CLAUDE_TEST_FORBID_GIT=1 setsid -w node scripts/run-unit-tests.mjs <file> < /dev/null
```

## 再計測の基準

大規模変更後に `unit` の負荷耐性を再計測するときは、他セッションが重い処理をしていない状態で `uptime` と `nproc` を記録する。無負荷で 1 回、`yes > /dev/null` を `nproc` の 6 倍起動した負荷下で 3 回（各回後に `yes` を全停止）`bun run test` を計測する。同一負荷の junit レポートから 1 件 5 秒以上のテストも抽出する。3 回の最大値が 60 秒以下、かつ 5 秒以上の `unit` テストが 0 件なら合格とし、残るテストは規則 (b) で `heavy` へ移す。
