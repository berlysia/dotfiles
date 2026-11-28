# 形式検査の台帳: delegation-review-checkpoint

- manifest: docs/formal/delegation-review-checkpoint/formal.json
- 作った日: 2026-11-28
- 対象: `delegation review` の review 行が、実際に表示した ledger の範囲だけを「確認済み」の境目にするか

## 実装の主張

| 主張                                                                                                   | file:line                                      | check id                 | 対象外                                                                                             |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------------------------- |
| review は ledger を 1 回読み、その内容から表示を作る                                                   | cli.ts:940-947                                 | review-checkpoint-hazard |                                                                                                    |
| 表示は `now` で切る（`foldedAsOf`）。`now` はプロセスの起動時に 1 回だけ取る                           | cli.ts:1094、review.ts:183、aggregate.ts:44-48 | review-checkpoint-hazard |                                                                                                    |
| `now` を取ってから読むまでの間に `lapseStalePendings` が入る（pending の数だけ間が空く）               | cli.ts:939                                     | review-checkpoint-hazard | lapse 行自体は reviewDue が数えない（`type === "delegation"` だけを数える）ので対象外              |
| 表示を stdout に出した後で review 行を追記する                                                         | cli.ts:948-949                                 | review-checkpoint-hazard |                                                                                                    |
| reviewDue は最後の review 行より後ろの delegation 行だけを数える（行の位置で決め、表示の有無を見ない） | store.ts:510-542、とくに 516-519 と 522-531    | review-checkpoint-hazard | 日数の判定（review 行の `at` からの経過）は数え方の性質に含めない                                  |
| ledger への追記は O_APPEND の 1 write で、4 KB 未満の行は混ざらない                                    | store.ts:288-307                               |                          | 行の混在は既存の前提。モデルは行を原子的な 1 要素として扱う                                        |
| review と ledger 全体の追記を囲むロックは無い                                                          | cli.ts:940-949                                 | review-checkpoint-hazard |                                                                                                    |
| pending の read-modify-write は ID ごとの mkdir lock が囲むが、ledger 全体は囲まない                   | store.ts:213-277                               |                          | pending の遷移は別の性質（このモデルの外）                                                         |
| `record <id>` の行の `at` は pending の `openedAt`（過去）であり、`record --manual` は自分の起動時刻   | cli.ts:544-558、cli.ts:591-606                 | review-checkpoint-hazard | `at` が過去であるほど表示から落ちにくいので、モデルは `record --manual` 型（自分の起動時刻）を取る |
| amend 行は reviewDue の件数に入らない                                                                  | store.ts:522-531、schema.ts:107                |                          | 対象外                                                                                             |

抽象化:

- actor は 2 つ。A は `delegation review` 1 回、B は別セッションの追記 1 回（`MaxDelegations = 2`）。
- ledger の行は `kind`/`id`/`at` を持つレコード 1 個。`clock` は論理時計で、各プロセスは起動時に 1 回だけ読む（`nowFromEnv`、cli.ts:1094）。
- A の read と buildReview は同じ 1 ステップにした。どちらも書き込みをせず、B はその前後どちらにも割り込めるため、危険な区間は「read の前」と「read から review 行の追記まで」の 2 つで表せる。
- `lapseStalePendings` が出す lapse 行は、read より前に追記されるので read に含まれる。reviewDue の件数にも入らない。よって状態に持たない。
- モデルは「review 行より前の delegation 行は、その review が表示した」という安全性質だけを見る。表示の内容（集計値）は見ない。

## 機械検査の結果

<!-- check: review-checkpoint-hazard -->

- 日付: 2026-11-29
- verdict: violate（role finding）
- 実コードを壊す確認: N/A。finding は現行の実装の反例であり、修正していないため壊す対象の性質がない。

修正案のモデル（`*Fixed.tla`）は、実装していないロックを表す。covers を持つ contract として置くと、実装が修正済みであると申告することになるため、昇格するときに外した。修正を見送った理由は `docs/plans/formal-concurrency-deferred.md` にある。

## 確認質問

| 質問 id | check id                 | 問い                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 答え |
| ------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| q1      | review-checkpoint-hazard | `delegation review` が ledger を読んでから review 行を追記するまでの間に、別セッションの `delegation record` が追記すると、その行は表示に載らないまま review 行より前に入り、次の `reviewDue` の件数から抜けます（review 行より前は確認済み扱い）。記録自体は次回の表示には出るので、実害は「振り返りの件数が実際より少なく数えられ、cadence が遅れる」だけです。この取りこぼしを許容しますか。許容しないなら、ledger 全体のロックで `now` の取得から review 行の追記までを囲み、`appendLedger` の全呼び出し元も同じロックを取る形にします。 |      |

## witness の予想

TLC が返す最短反例は 6 ステップ（A の 4 手 + B の 2 手）。B の追記が A の read より後に入る形を主に書く。

1. **A 起動**: `delegation review` が `now = nowFromEnv(env)` を取る（cli.ts:1094）。`cmdReview` に入る（cli.ts:1098-1099 → 931）。
2. **A read**: `readLedger(store)`（cli.ts:940、store.ts:317-330）。ledger は `[d1]`。`snapshot = {d1}`。
3. **A 表示**: `buildReview`（cli.ts:941-947、review.ts:181-217）が d1 だけを畳み、`io.stdout.write`（cli.ts:948）で出す。
4. **B 追記**: 別セッションの `delegation record` が `appendLedger`（store.ts:288-307）で d2 を追記。ledger は `[d1, d2]`。これは A の read の後なので、A の snapshot には入らない。
5. **A review 行**: `appendLedger(store, {type:"review", at: now})`（cli.ts:949）。ledger は `[d1, d2, R]`。ここで不変条件が破れる（d2 は R より前なのに snapshot に無い）。
6. **次回の reviewDue**: `reviewDue`（store.ts:510-542）は `lastReview = index(R) = 3` を取り（516-519）、d2 の index 2 は `i > lastReview` を満たさないので count に入らない（522-531）。d2 は review の件数に一度も数えられない。

別経路（同じ 6 ステップ、`record --manual` のときだけ）:

1. **A 起動**: `now_A` を取る（cli.ts:1094）。
2. **B 起動 → 追記**: `now_B > now_A`。`record --manual` は行の `at` に `now`（自分の起動時刻）を書く（cli.ts:591-606、とくに 595）。追記は A の read より前でもよい。
3. **A read + 表示**: `readLedger`（cli.ts:940）は d2 を読むが、`buildReview` の `foldedAsOf(folded, now_A)`（review.ts:183、aggregate.ts:44-48）が `at > now_A` の行を落とす。d2 は表示されない。
4. **A review 行**: cli.ts:949。同じく d2 が R より前に残り、件数から抜ける。

通常の `record <id>` は行の `at` に pending の `openedAt`（過去）を書く（cli.ts:544-558）ため、2 番目の経路は起きにくい。1 番目の経路（read から review 行の追記まで）は `at` に依らないので、通常の `record <id>` でも起きる。

現実の起きやすさ:

- どちらも hook ではなく、エージェントが実行する CLI である。`delegation record` はサブエージェントの採否を決めた直後（`rules/model-offloading.md:27`）、`delegation review` は `reviewPromptLine`（store.ts:544-547）が促したとき（`REVIEW_AFTER_RECORDS = 10` 件 / `REVIEW_AFTER_DAYS = 14` 日、constants.ts:41-42）に round の区切りで実行される。複数セッションを並行に走らせると、両者が同時に動く。
- 危険な区間は「`readLedger`（cli.ts:940）から `appendLedger`（cli.ts:949）まで」。この間に `buildReview` の全文組み立てと stdout への書き出しが入る。台帳が大きい（`LEDGER_LARGE_BYTES` 超で「台帳が大きい」と出る規模）と数十 ms 規模になりうる。`record --manual` の経路では、区間の始まりが `now` の取得（cli.ts:1094）まで広がり、その間の `lapseStalePendings`（cli.ts:939）も含む。
- 1 日数十件の record に対して区間が数十 ms なら、1 回の review で重なる確率は 1e-5 程度。めったに起きないが、起きたときは静かに件数が減るだけで、警告は出ない。
- 影響は「振り返りの件数が実際より少なく数えられる」ことに限られる。記録は次回の表示には出るので、データは失われない。ただし review 行の `at` が基準の日数判定も同時にリセットされるため、件数と日数の両方が甘くなる。

修正案（`ReviewCheckpointFixed.tla`）:

- ledger 全体の mkdir lock（`withPendingLock`、store.ts:213-246 と同じ形）を `cmdReview` が `now` の取得から review 行の追記まで保持する。`appendLedger`（store.ts:288-307）の全呼び出し元も同じ lock を取る。`cmdReview` 自身が append するときは二重取得にならないよう、lock 無しの内部関数に分ける。
- lock の中では `now` を取り直す。cli.ts:1094 の `now` のままだと、lock を取る前に追記された行が `at > now` で表示から落ち、不変条件はまだ破れる（`ReviewCheckpointFixed.tla` の ARead がこの取り直しを表す）。
- lock の順序に注意: `cmdRecord` は pending の lock（store.ts:213-246）を持ったまま ledger の lock を取ることになる。逆向き（ledger → pending）の経路を作らないこと。
