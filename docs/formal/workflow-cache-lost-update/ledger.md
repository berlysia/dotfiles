# 形式検査の台帳: workflow-cache-lost-update

- manifest: docs/formal/workflow-cache-lost-update/formal.json
- 作った日: 2026-11-29
- 対象: 文書別レビュー cache（`plan-review.cache.json`）の read-modify-write の競合
- モデル: `WorkflowCache.tla`（今の実装）、`WorkflowCacheFixed.tla`（`writeDocCache` を排他ロックで囲む修正案）

## 実装の主張

| 主張                                                                                                                                                                               | file:line                                                                       | check id                                                                 | 対象外                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| レビュー cache は workflow dir ごとに 1 ファイル `plan-review.cache.json` で、文書名をキーにした `{[docName]: CacheState}` を持つ（spec K1）                                       | home/dot_claude/hooks/lib/workflow-paths.ts:9、151                              | workflow-cache-lost-update、workflow-cache-lost-update-fixed             |                                                                                                             |
| hook は編集された文書の項目を `readDocCache` で読み、`canSkip` の判定に使う（無ければ recommendation を出す）                                                                      | home/dot_claude/hooks/implementations/plan-review-automation.ts:85-86           | 同上                                                                     |                                                                                                             |
| `writeDocCache` はディレクトリを作り（841）、ファイル全体を読み直し（842）、自文書の項目を足し（843）、ファイル全体を `writeFileSync` で置き換える（844）                          | home/dot_claude/hooks/lib/workflow-review-core.ts:835-845                       | 同上                                                                     |                                                                                                             |
| `writeDocCache` の読みと書きの間にロックは無い。同時に走る別プロセスの書き込みは、後から書いた側の古い map で置き換えられて失われる                                                | home/dot_claude/hooks/lib/workflow-review-core.ts:841-844                       | workflow-cache-lost-update（finding）、workflow-cache-lost-update-broken |                                                                                                             |
| 修正案: `writeDocCache` の mkdir、読み直し、項目の追加、書き込みを 1 つの排他ロックの臨界区間に入れる。書き手はすべて `writeDocCache` を通るので 1 か所で足りる                    | home/dot_claude/hooks/lib/workflow-review-core.ts:835-845（提案）               | workflow-cache-lost-update-fixed                                         |                                                                                                             |
| 2 つ目の書き手: `workflow-bash-sync` も同じ cache に `writeDocCache` する（Bash の PostToolUse で、dir 内の全文書を順に処理する）                                                  | home/dot_claude/hooks/implementations/workflow-bash-sync.ts:218、255            | workflow-cache-lost-update、workflow-cache-lost-update-fixed             |                                                                                                             |
| hook の `canSkip` 分岐の中にもう 1 か所 `writeDocCache` がある（summary reminder 用）                                                                                              | home/dot_claude/hooks/implementations/plan-review-automation.ts:95              |                                                                          | 同じ `writeDocCache` の read-modify-write であり、危険は同じ。モデルでは分けていない                        |
| `readDocCache` は cache を読むだけで、`isCompleteAndChanged`（spec K10 の checklist / placeholder scan の gate）も同じ項目を見る                                                   | home/dot_claude/hooks/lib/workflow-review-core.ts:822-828、875-890              |                                                                          | 読むだけ。失われた項目は「変わった」側に倒れるだけで、判定を緩めない                                        |
| `writeFileSync` は truncate + write であり、書いている途中のファイルを読むと空または壊れた JSON が見える（`readCacheFile` は例外を握って `{}` を返す）                             | home/dot_claude/hooks/lib/workflow-review-core.ts:844、800-813                  |                                                                          | モデルでは書き込みを 1 回の原子的な置換として扱う（下記「抽象化」）。この窓は違反を増やす方向にしか働かない |
| レビュー cache は token の節約のためのもので、承認の gate ではない。項目が失われると recommendation が full text で再注入され、summary reminder も再び出る。承認の安全性は崩れない | home/dot_claude/hooks/implementations/plan-review-automation.ts:86-111、148-152 | workflow-cache-lost-update                                               |                                                                                                             |

抽象化は次のとおりである。

- cache の中身は「その文書の項目があるか」だけを状態にした（`CacheState` の値は性質に関係しない）。プロセスは 2 つ（plan-1.md と plan-2.md）、各 1 回だけ書く。
- `readCacheFile`（core:795-814）は「ファイル全体の map を写す」1 ステップにした。`existsSync` と `readFileSync` は別の syscall だが、間に他のプロセスが書いても写す内容は同じなので分けていない。
- `writeFileSync`（core:844）は 1 回の原子的な置換として扱う。実際は truncate + write なので、書いている途中を読む経路がもう 1 つある。ロックを入れれば両方閉じるが、モデルはその経路を持たない（持たせても違反が増えるだけで、Fixed の判定は変わらない）。
- `mkdirSync`（core:841）は状態を持たないが、実装どおり独立のステップとして置いた（他のプロセスが割り込める位置を実装に合わせるため）。
- `buildRecommendation`（plan-review-automation.ts:132-142）は syscall を伴わない長い計算であり、ステップにしていない。`ReadMap` と `WriteCache` の間ならどこでも他プロセスが動けるので、モデルの到達性は変わらない。

## 機械検査の結果

<!-- check: workflow-cache-lost-update -->

- 日付: 2026-11-29
- verdict: violate（role finding）
- 実コードを壊す確認: N/A。finding は現行の実装の反例であり、修正していないため壊す対象の性質がない。

修正案のモデル（`*Fixed.tla`）は、実装していないロックを表す。covers を持つ contract として置くと、実装が修正済みであると申告することになるため、昇格するときに外した。修正を見送った理由は `docs/plans/formal-concurrency-deferred.md` にある。

## 確認質問

| 質問 id | check id                   | 問い                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 答え     |
| ------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| q1      | workflow-cache-lost-update | 同じ workflow dir の plan-1.md と plan-2.md を別々のセッションがほぼ同時に編集すると、`writeDocCache` の read-modify-write が競合し、後から書いた側が相手の項目を消す。失われた側は次の編集まで `canSkip` と `fullTextEmittedForRound` を失い、recommendation が full text で再注入される（承認の安全性は崩れない）。`writeDocCache` の read-modify-write を排他ロックで囲む（`WorkflowCacheFixed.tla`）か、cache を文書ごとの別ファイルに分けて共有可変 JSON を無くすか、どちらを採るか | (未回答) |

## witness の予想

`WorkflowCache.tla` で TLC が出す反例は、次の順序（または `ReadOuter` の順だけが入れ替わった同型）になるはずである。本質は「2 つの `ReadMap` が両方とも `WriteCache` より前にある」ことである。

1. `ReadOuter(1)` — home/dot_claude/hooks/implementations/plan-review-automation.ts:85（`readDocCache` → core:800 の `readFileSync`）。plan-1.md を編集したセッション 1 の PostToolUse。cache に plan-1.md の項目が無いので miss。
2. `MkdirCacheDir(1)` — home/dot_claude/hooks/lib/workflow-review-core.ts:841（`mkdirSync`）。
3. `ReadMap(1)` — home/dot_claude/hooks/lib/workflow-review-core.ts:842（`readCacheFile` → core:800 の `readFileSync`）。このときのファイル内容 `{}` を写す。
4. `ReadOuter(2)` — plan-review-automation.ts:85。plan-2.md を編集したセッション 2 の PostToolUse。こちらも miss。
5. `MkdirCacheDir(2)` — core:841。
6. `ReadMap(2)` — core:842。まだファイルは `{}` なので、セッション 2 も `{}` を写す。
7. `WriteCache(1)` — core:843-844（`map["plan-1.md"] = state` → `writeFileSync`）。ファイルは `{"plan-1.md": ...}` になる。
8. `WriteCache(2)` — core:843-844。セッション 2 の古い map に自分の項目を足してファイル全体を置き換えるので、ファイルは `{"plan-2.md": ...}` になり、plan-1.md の項目が消える。ここで `SiblingPreserved` が破れる（`committed[1]` が真なのに `plan-1.md` が cache に無い）。

各ステップが実運用で起こりうる理由:

- 手順 1〜3 と 4〜6 は、それぞれ 1 回の `Write`/`Edit` の PostToolUse で必ず通る。`plan-review-automation` は対象ツール（Write/Edit/MultiEdit/NotebookEdit）のたびに起動し、cache に自分の hash が無ければ必ず `writeDocCache` まで進む（plan-review-automation.ts:55-86、148）。
- セッションが 2 つあれば、別々の Claude Code プロセスなので hook は本当に並行に走る。同じ workflow dir を 2 つのセッションが共有するのは、同じ作業ツリーで plan-N.md を分担して書くときに普通に起きる。`workflow-bash-sync`（Bash の PostToolUse、workflow-bash-sync.ts:218、255）も同じファイルの書き手なので、セッション 1 の Bash とセッション 2 の Edit の組み合わせでも同じ競合になる。
- 競合の窓は core:842 の読みと core:844 の書きの間で、実際には `JSON.stringify`（小さい map）と `open(O_TRUNC)`/`write`/`close` だけである。マイクロ秒から数十マイクロ秒の窓なので、1 回の同時編集で当たる確率は低い。しかし、この経路はワークフロー文書を編集するたびに必ず通り、セッションを並行に走らせる使い方では 1 日に何十回も機会がある。窓の中でプロセスが preempt される（Bun の GC、ページフォルト、`hook-timer.sh` のラップによる起動のばらつき）と、数十マイクロ秒はミリ秒に伸びる。
- モデルに無い第 2 の経路（core:844 の truncate 窓）は、書き込み中のファイルを別プロセスが読むと `readCacheFile` が `{}` を返し（core:800-813 の catch）、そのプロセスの書き込みが相手の項目を落とす。こちらは書き込みの所要時間そのものが窓なので、上の経路より広い。
- 失われた項目の影響は、plan-review-automation.ts:86-111 の `canSkip` が偽になり、plan-review-automation.ts:148 の recommendation が full text で出し直されることである。`fullTextEmittedForRound`（spec K6 の pointer 化）と `summaryRemindedHash` も一緒に失われるので、同じ round で full text と summary reminder がもう一度出る。承認の gate はこの cache を読まないため、通してはいけない書き込みが通ることはない。
