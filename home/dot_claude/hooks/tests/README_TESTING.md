# Claude Code Hooks Testing

Claude Code の TypeScript Hook 実装のテストスイートである。`node:test` と `node:assert` を使用し、リポジトリルートから実行する。パスはリポジトリルート相対で記載する。

## テストファイル構成

- `home/dot_claude/hooks/tests/unit/` - 単体テスト（`*.test.ts`）
- `home/dot_claude/hooks/tests/perf/` - 実時間・線形時間のテスト（`*.test.ts`）
- `home/dot_claude/hooks/tests/heavy/` - `git` を起動するテストおよび負荷に弱いテスト（`*.test.ts`）
- `tests/heavy/` - リポジトリ直下の `tests/` のうち、同様の理由で heavy に分類する `*.test.mjs`。`tests/lib/` の helper は import してよいが、`tests/*.test.mjs` は import しない。
- `home/dot_claude/hooks/tests/support/` - unit・perf・heavy で共有する helper（`*.test.ts` にはしない）
- `home/dot_claude/hooks/tests/__fixtures__/` - テストが参照する固定データ
- `home/dot_claude/hooks/tests/preload-test-env.mjs` - 全テストプロセス起動前に読み込む環境初期化スクリプト

## node:test のスイート（unit / perf / heavy）

どのテストをどのスイートで実行するかは `scripts/test-suites.mjs` に定義する。スイートは対象ディレクトリ直下のテストをすべて含むため、テストの追加時に一覧を編集する必要はない。この規則から外すファイルだけを、理由とともに同ファイルへ記載する。

- `bun run test`: `home/dot_claude/hooks/tests/unit/*.test.ts` と、リポジトリ直下の `tests/*.test.mjs`・`tests/*.test.ts` を並列実行する。completion gate が実行するのはこのスイートのみである。pre-commit はステージ済みファイルに関連するものだけを `scripts/select-related-tests.mjs` で選んで実行する。関連テストがない、OS 条件ですべて除外される、上限（既定 10 本）を超える、`package.json` など全体入力が変更された、のいずれかに該当する場合は実行せず案内を出して終了コード 0 で終了する。全体は CI の `Tests (unit)` で実行し、`FORCE_HOOK_TESTS=1` を指定すれば pre-commit でも全体を実行できる。経過時間をアサートするテストと `git` を起動するテストはここには置かない。配置と配線は `home/dot_claude/hooks/tests/unit/test-layout.test.ts` が検査し、`git` 起動は git shim が監視する。
- `bun run test:perf`: `home/dot_claude/hooks/tests/perf/*.test.ts` をファイルごとに直列実行する。ReDoS などの線形時間ガードや経過時間上限のアサーションを配置する。CI（`ci-typescript.yml`）と `bun run check` で実行する。
- `bun run test:heavy`: `home/dot_claude/hooks/tests/heavy/*.test.ts` と `tests/heavy/*.test.mjs` に、`scripts/test-suites.mjs` で個別に指定したファイルを加えて直列実行する。CI と `bun run check` で実行する。pre-commit 自体の起動は `tests/heavy/pre-commit-unit-tests.test.mjs` で検証する。pre-commit は `.chezmoiremove` 周辺を変更した際のみ `tests/heavy/chezmoiremove-coverage.test.mjs` を直接実行する。
- hook を編集したセッションでは、`chezmoi apply` の前に `bun run test:heavy` も実行する。`apply` により `~/.claude/hooks/` へ配布され、CI を通る前に実環境で使われるためである。
- unit・perf・heavy は互いに import しない。共有 helper は `home/dot_claude/hooks/tests/support/`（リポジトリ直下の `tests/` では `tests/lib/`）に配置する。`support/` には helper 生成関数と定数のみを置き、トップレベルの `let` や `after`・`afterEach`・`beforeEach` 登録は置かない（`test-layout` が検査する）。unit が import する support は import 時・呼び出し時ともに `git` を起動しないこと。
- テストプロセスでは `bash-parser` の解析予算を 10 秒へ緩和している（`preload-test-env.mjs`）。本番の 100 ms で計測するテストは `home/dot_claude/hooks/tests/perf/parse-budget.test.ts` に配置する。

### 置き場の規則

テストはまず `unit` に配置し、以下のいずれかに該当する場合は `heavy` へ配置する。

- (g) `git` プロセスを起動する（`beforeEach` や `before` の setup、モジュール読み込み時の起動を含む。テスト本体が `git` の結果を使わない場合も `heavy` とする。setup を書き換えて unit に戻す案は `docs/plans/heavy-setup-only-git-tests.md` 参照）。
- (a) 本番のタイムアウトを実時間で待ち、どちらが先に起きるかで結果が変わる（注入した時計や fake timer を使うものは対象外）。
- (b) (g)・(a) のいずれにも該当しないが、`yes` を `nproc` の 6 倍実行した負荷下で 1 件あたり 5 秒以上かかる。

経過時間の上限のみを検証するテストは `perf` に配置する。ロジックテストは `unit`（`git` を要する場合は `heavy`）に残し、`perf` には上限アサーションのみを持つ同一シナリオのテストを別名で置く。`unit` には `performance.now() -` 式および同一行の `Date.now() - ... <` 式を置けない（`test-layout` が検査する）。複数行式、変数経由の式、`>` 比較、実時間タイムアウト待ちは静的に判別できないため、このルールとレビューで担保する。

### heavy に移した guard・permission・deny・fail-closed 系のテスト

以下のテストは `bun run test`（completion gate と pre-commit）から外れて `heavy` にある。失敗しても gate は停止しないため、CI や `bun run test:heavy` で失敗した場合は必ず原因を調査する。

- `write-protection`: `classifyWriteTarget` の 10 件（保護パスを hold にする判定。worktree 偽装、symlink 脱出、`..`、`lstat` 失敗）
- `bash-write-hold`: `assessBashCommand - verified worktrees` の 2 件
- `auto-approve`: `a /path rule read from a settings file anchors at its source` の 5 件（settings 由来の `/path` ルールが定義元を基準とする deny 分岐）
- `file-access-guard`: `no repository scenario > should allow operations when not in a repository`
- `run-guard`: `blocks with exit 2 when the hook exceeds the timeout, with only /usr/bin:/bin on PATH`、`returns within the timeout and kills descendants that hold stdout`（fail-closed ラッパーのタイムアウト）
- `workflow-bash-sync`: `tripwire (K2)` の 8 件と `doc hash dispatch (K1)` の 2 件（gate 閉鎖中のリポジトリ変更を監視する tripwire）
- `working-tree-fingerprint`: `fail-safe` の 12 件および検出・state file の各テスト（completion gate が「変化なし」と誤認して skip しない側へ倒す判定）
- `compaction-testament`: PreCompact の 7 件と `project dir anchoring > restores the testament after the session cwd drifts into a subdir`（ignore されていないディレクトリの発話を書かない側へ倒す判定）
- `claude-worktree`: `git hardening` の C06・C07・C08、`removeWorktree` の拒否（C31・C33〜C36・C40・C44）、ハンドラの C54 拒否
- `agent-learnings`（データ保護）: inbox 全件、store の symlink 拒否、worker の `rejects ...` 系、cli の `rejects human-only operations when an agent environment variable is present, even with a TTY`

`unit` に残る deny 分岐テストは `auto-approve` の `auto-approve.ts hook behavior`（Bash の deny）と `file-access-guard` の `block ...` 系であり、gate が実行する。

## 契約のテスト

契約を守るテストの題は `contract DW-1: 題` のように始め、[台帳](CONTRACTS.md) に参照を載せる。各契約は unit に印付きテストを 1 件以上持つ。git が必要な契約だけ、台帳の契約行に ` (heavy)` を付けて例外にできる。

heavy の例外: DW-19

台帳に領域があるテストでは、印の無いテストを理由を問わず消して書き直してよい。DW の領域は `workflow-*`、`document-workflow-*`、`approval*`、`plan-review*` のファイルと台帳が参照するファイルを合わせた範囲とする。契約を足す・変える・消すときは台帳とテストを同じ commit で変える。ずれは `unit/contract-ledger.test.ts` が検出する。

## git の shim

`bun run test` のみが `CLAUDE_TEST_FORBID_GIT=1` を設定する。preload（`preload-test-env.mjs`）は値が厳密に `1` のとき、テストファイルのプロセスごとに `git` shim（`home/dot_claude/hooks/tests/support/git-shim.mjs`）を PATH の先頭へ配置する。shim は本物の `git` を呼ばず、引数・cwd・テストファイルパスを記録して終了コード 1 で終了する。プロセス終了時に記録が 1 行でもあれば stderr へ出力してそのテストファイルを失敗にする。記録がない・読めない場合や shim を配置できなかった場合も失敗とする。`git` がない場合のフォールバックを持つ hook がテストを落とさず進行した場合も、記録によって検知できる。

shim がカバーしない範囲は以下のとおりである：

- `node --test <file>` を直接実行した場合（`CLAUDE_TEST_FORBID_GIT` が未設定）
- pre-commit が `tests/heavy/chezmoiremove-coverage.test.mjs` を直接実行する場合（`CLAUDE_TEST_FORBID_GIT=''` を付与して実行）
- 絶対パスの `git`、PATH を差し替えた `git`、絞った PATH の `git`。PATH を差し替える helper は `home/dot_claude/hooks/tests/support/fake-git.ts`（`createBlockingGit`、現在は `heavy` のみ使用）。絞った PATH で hook を起動する unit は `unit/run-guard.test.ts`（`/usr/bin:/bin`）。unit 内で絶対パスの `git` を起動する箇所は見つかっていない。

shim を無効化して実行する場合は、`CLAUDE_TEST_FORBID_GIT= node scripts/run-unit-tests.mjs <file>` のようにファイルを指定する。`bun run test` は、呼び出し元の値にかかわらず `1` を設定する。`perf` と `heavy` では、呼び出し元からの伝播を防ぐため `scripts/test-suites.mjs` が空値を設定する。プロセスが強制終了された場合、shim の一時ディレクトリ（`os.tmpdir()` 配下の 0700 の `claude-git-shim-*`）が残ることがあるが、手動削除して問題ない。

## 再計測の手順

`unit` に残るテストが再び重くなっていないかは、大規模な変更後に以下の手順で再計測する。

1. `uptime` と `nproc` を記録し、別セッションが重い処理（`bun run test` 等）を実行していないことを確認する。
2. 無負荷状態で `bun run test` の起動から終了までの実時間を計測する。
3. `yes > /dev/null` を `nproc` の 6 倍の本数バックグラウンド起動し、その負荷下で `bun run test` の実時間を 3 回計測する。各回ごとに `yes` を停止し、残存が 0 本であることを確認する。
4. 同一負荷・同一ファイル一覧・同一環境（`CLAUDE_TEST_FORBID_GIT=1`）で junit レポートを出力し、1 件あたり 5 秒以上のテストを抽出する（`bun run test --test-reporter=junit --test-reporter-destination=<file>` を実行し、`testcase` の `time` を確認）。
5. 3 回の最大値が 60 秒以下、かつ `unit` に 5 秒以上のテストが 0 件であれば合格とする。5 秒以上のテストが残る場合は上記の規則 (b) に従い `heavy` へ移動して再計測する。

## 計測の記録

2026-10-21、`nproc` = 8。

| 条件                | `bun run test` の実時間 |
| ------------------- | ----------------------- |
| 負荷なし            | 6.4 秒                  |
| `yes` 48 本・1 回目 | 32.1 秒                 |
| `yes` 48 本・2 回目 | 28.4 秒                 |
| `yes` 48 本・3 回目 | 37.8 秒                 |

- 負荷下の最大値は 37.8 秒（completion gate の上限 120 秒の半分未満）
- 5 秒以上のテストは無負荷・負荷下ともに 0 件
- `bun run test:heavy` は無負荷で 48.8 秒

`preload-test-env.mjs` はテストファイルごとに `CLAUDE_LOGS_DIR` を一時ディレクトリへ向ける（hook のログが開発者の `~/.claude/logs/` へ出力されるのを防ぐため）。`TMPDIR` もテストファイルごとの一時ディレクトリへ向けてプロセス終了時に削除する（`/tmp` 残存物が次回の systemd-tmpfiles 掃除まで WSL 起動を妨げるのを防ぐため）。また `git` が hook に渡す `GIT_DIR` 等の環境変数も削除する（pre-commit からの実行時に、テストが起動する `git` がコミット中のリポジトリを書き換えるのを防ぐため）。

## テスト実行方法

```bash
# unit テスト
bun run test

# perf テスト
bun run test:perf

# heavy テスト（git を起動するテストと負荷に弱いテスト）
bun run test:heavy

# 型チェック
bun run typecheck

# unit・perf・heavy・型チェック・lint を一括実行
bun run check

# 個別テストファイル
node --import ./home/dot_claude/hooks/tests/preload-test-env.mjs --test home/dot_claude/hooks/tests/unit/session.test.ts
```

### 個別 Hook の手動実行

```bash
echo '{"tool_name": "Bash", "tool_input": {"command": "git status"}}' | bun home/dot_claude/hooks/implementations/auto-approve.ts
```

## 新しいテストの追加

1. 既存の類似テストを探して構成を合わせる
2. `home/dot_claude/hooks/tests/unit/<対象>.test.ts` に作成する。経過時間計測は `home/dot_claude/hooks/tests/perf/`、`git` 起動を伴うものは `home/dot_claude/hooks/tests/heavy/` に配置する（上記の「置き場の規則」参照）
3. unit・perf・heavy で共有する helper は `home/dot_claude/hooks/tests/support/` に配置する
4. テスト構成の詳細は `home/dot_claude/hooks/tests/unit/README.md` を参照する
