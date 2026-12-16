# Code Quality Rules

## Formatting

Check staged content from the index; restaging a whole file includes unstaged edits.

## Naming

- Variables: descriptive nouns (`userData` not `data`)
- Functions: verb-object with intent clarity
  - Async/side-effects: `fetchUserData`, `createUser`, `updateProfile`
  - Synchronous/pure: `getUserName`, `calculateTotal`, `formatDate`
- Types: PascalCase interfaces (`UserProfile` not `IUserProfile`)

## 書き分け

> コードには How、テストコードには What、コミットログには Why、コードコメントには Why not を書こう
> — 和田卓人（t-wada）

- **コミット本文に Why**: 変更した理由（意図・決定・制約）はコミット本文に記載する（Contextual Commits の action lines。`developer-experience.md` 参照）。
- **コメントに Why not**: コードを読んで自然に浮かぶ別案をなぜ採用しなかったかを記載する。
- **現状と経緯を分離する**: コメント・README・設計文書・計画には現在の姿のみを書く。時系列の出来事（日付付きの観察、変更経緯、過去の状態）は経緯の記録（コミット本文、ADR、日付付きで後から書き換えない経緯セクション）へ分離する。

## Comments

- **Why not を書く**: 別案を採用しなかった理由・背景・制約を記述する（「書き分け」参照）。
- **型システムを尊重する**: TypeScript の型定義から自明な情報はコメントで重複させない。
- **ビジネスロジックを重視する**: ドメイン知識・設計決定・トレードオフの説明に集中する。
- **差分ではなく現状を説明する**: 変更適用後のコードが何をしているかを説明する。

## Documentation Content

- **コンセプトを優先する**: 目的・設計意図・使い方を書き、実装詳細は最小限にとどめる。
- **陳腐化しやすい情報を避ける**: ファイルツリー、タスクリスト、バージョン番号一覧などをハードコードしない。`tree`、`git ls-files`、各ディレクトリの README/CLAUDE.md から動的に得られる情報は複製しない。
- **自動導出可能な情報を書かない**: コードや設定ファイルから機械的に取得できる情報（関数一覧、設定キー一覧等）は転記しない。

## Communication Accuracy

In GitHub Issues, PR descriptions, and documentation, clearly distinguish observed facts from speculation. Never assert unverified claims as definitive statements.

## Error Handling

- Use typed errors (Error subclasses or discriminated unions)
- Log errors with context before propagating
- Avoid silent failures or generic catch-all handlers
- Keep missing input, failed analysis, and rejection distinct; an indeterminate safety check must not grant permission.

## Performance

Parallelize independent operations with Promise.all()

## Serialization/Transformation

When editing data conversion logic, verify edge cases for data preservation — special characters, optional fields, and nested structures are common loss points.

## Recoverable State Must Announce Itself

When a change introduces persistent state (a column, a file, a flag) that latches or survives across runs, and recovering from a wrong value requires a human to run a procedure, that procedure must be surfaced by the system at the moment the state causes observable cost or harm. A line in a runbook is not enough: a procedure needed rarely and long after the change is one nobody will find.

- Key the signal on the **harm becoming observable**, not on the state being set. Latched state is often correct and harmless; report when it costs something
- Carry the recovery step as a structured field, not prose, so it survives log formatting and is greppable
- Do not fire on legitimate occurrences of the same condition — a warning that is normal trains the reader to ignore it

## No Speculative Compatibility

Do not implement backward compatibility, fallbacks, or migration shims unless explicitly requested.

## Security

- **Prohibited**: Hardcoded secrets, unvalidated inputs, suppressed errors
- **Required**: Input validation, env vars for secrets, structured logging
- Validate each input boundary so data cannot become instructions or forge output.
- Keep unfixed weaknesses and device-to-key mappings out of public records.

## Architecture

- **関数型ドメインモデリング優先**: TypeScript ではクラスベースより関数型アプローチを選択する。
  - Plain object と discriminated union で状態を表現する（クラスの内部状態は型システムで追跡しにくい）。
  - 純粋関数でドメインロジックを記述し、副作用を境界に押し出す。
  - 状態遷移は型で表現する（例：`Draft → Published` を別々の型として定義）。
  - クラスは外部ライブラリとの統合やフレームワーク要求がある場合のみ使用する。
- Minimal dependencies, prefer built-ins
- Choose tools that run inside the project's main language and runtime. Do not add another runtime for one tool (a JVM in a TypeScript project, Python for one script). Example: TLA+ checks in a TS project use tla-ts, not TLC
- Maintain a unidirectional dependency graph. Existing structure and the choices recorded in ADRs are defaults, not constraints: change them when the goal is better served, and weigh the migration and upkeep cost. External contracts and agreements with others are constraints
- The current design lives in code and contract tests (integration tests, formal models). ADRs (`docs/decisions/`) record external facts and the choice made at the time, and are not rewritten; the reason for changing a choice goes in the commit body
- Abstract repeated patterns, use `similarity-ts` for detection, `fallow` for cleaning

## Testing

- Follow t-wada's TDD style (strict Red-Green-Refactor)
- Grep existing tests for similar patterns before writing new ones
- Code started through an entrypoint (hooks, CLIs) has at least one test that launches it as a process, so the entrypoint wiring is exercised; unit tests of the exported functions pass even when the entrypoint never runs
- Break the guarded condition and confirm the intended assertion fails; passing alone proves little.
- Isolate HOME, XDG paths, and inherited environment in test children so tests cannot touch live state.

### Time Budget

Always measure wall-clock time when writing or changing tests, and report the measured time. Each scope has three lines:

- **Ideal**: the direction to aim for. Not a pass/fail line
- **Target**: what a run keeps to in normal work
- **Cap**: must not be exceeded. A change must not push a scope over its cap; an excess that already exists is reported and fixed as its own task

| Scope                                                      | Ideal | Target | Cap   |
| ---------------------------------------------------------- | ----- | ------ | ----- |
| Unit tests (full run)                                      | ~5 s  | 10 s   | 1 min |
| Performance tests, or tests using heavy resources (DB, FS) | —     | 1 min  | 2 min |
| Tests run by the pre-commit hook                           | ~1 s  | 3 s    | 10 s  |
| Tests run by the pre-push hook                             | ~5 s  | 15 s   | 30 s  |

A suite's wall-clock time is set mostly by its slowest file, because runners such as `node --test` run files in parallel and the tests inside a file one after another. So unit tests also have per-item caps, which point at the test to fix:

- One unit test: 100 ms (1 s when it launches a process)
- One unit test file run alone: 3 s

How to measure and record:

- The local machine is the gate, since slow local tests block local work. Run the suite 3 times with no other heavy work running, and record the median and the maximum
- Also record the CI time when CI runs the suite, so the two can be compared. CI time does not replace the local measurement
- A test that cannot fit the unit caps belongs in the heavy tier, not in the unit suite
- When excluding tests to meet a time cap, record them in `SLOW_ON` with measurements and report the excluded count on every run. Do not put them in the OS-incompatibility table
- When a scope exceeds its target or a cap, report it with the measured times and propose how to bring it back (run fewer tests at that stage, split long files so they run in parallel, call functions instead of launching processes, replace real waits with fake clocks or shorter injected timeouts, move to a heavier tier or CI). Do not raise the lines on your own

Loading the host on purpose (reproducing contention or a timeout under load):

- First try to reproduce it with a fake clock or a shorter injected timeout. Put real load on the host only when that does not reproduce it
- Start at most as many load processes as the host has cores, for at most 60 s, and check afterwards that none of the processes you started are left
- Do not load the host while other checks or measurements are known to be running. When you cannot tell, report that you loaded the host and when
