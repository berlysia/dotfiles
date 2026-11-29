# 形式検査の台帳: delegation pending の per-id ロックと record の追記

- manifest: docs/formal/delegation-pending-lock/formal.json
- 作った日: 2026-11-28
- 対象の実装: `home/dot_local/share/delegation/cli.ts`、`home/dot_local/share/delegation/store.ts`、`home/dot_local/share/delegation/constants.ts`
- モデル: `DelegationPendingLock.tla`（現行）、`DelegationPendingLockFixed.tla`（修正案）
- 実行: `formal-check docs/formal/delegation-pending-lock/formal.json`

## 実装の主張

| 主張                                                                                                                                                            | file:line                                      | check id                                                                              | 対象外                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delegation record <id>` は、ロックの前に ledger 全体を読み、既に delegation 行があれば書かずに pending を消すだけにする                                        | cli.ts:619-626                                 | delegation-record-double-row、delegation-record-contract                              | この高速路の unlink はモデルに含めない（行を書けないため NoDoubleRecord に影響しない）                                                                                           |
| 既存行の判定は `foldLedger(...).delegations` で行い、`--exclude` された delegation 行は落ちる                                                                   | cli.ts:619、store.ts:424-426                   | delegation-record-double-row、delegation-record-contract                              | モデルは生の delegation 行の有無（`rows >= 1`）で近似する。除外済み行 + lapse 行が同時にある場合だけ実装はモデルより多く append しうる（近似は違反を増やさない）                 |
| pending がある record は、ロックの中で pending を読み直し、行を 1 つ append して pending を消す                                                                 | cli.ts:628-634、store.ts:269-276               | delegation-record-contract                                                            | 行の内容（verdict など）はモデル化しない                                                                                                                                         |
| **lapse fallback の append は `withPendingLock` の外にあり、ロック前の fold（cli.ts:619）をそのまま使う**                                                       | cli.ts:635-639                                 | delegation-record-double-row                                                          | これが今回の finding。ロック内で ledger を読み直さない                                                                                                                           |
| ロックは id ごとの `mkdir <id>.lock`。EEXIST なら stat し、mtime が 10 秒より古ければ `rmdir` して奪い、そうでなければ 20ms 寝て最大 25 回試し、駄目なら `busy` | store.ts:213-237、constants.ts:61-63           | delegation-record-double-row、delegation-stale-lock-steal、delegation-record-contract | attempt 回数と sleep の長さは抽象化（待って再試行するか、諦めるか）                                                                                                              |
| stale 判定は mtime の年齢だけで、所有者が生きているかを見ない。奪う側の `rmdir` と、保持者の `finally` の `rmdir` はどちらも所有者を照合しない                  | store.ts:225-226、store.ts:239-245             | delegation-stale-lock-steal、delegation-record-contract                               | モデルでは `lockOld` と `pc[owner] = "crashed"` で表す                                                                                                                           |
| `bind` / `close` / `amend` / `lapse` / `discard` の read-modify-write はすべて per-id ロックの中にある                                                          | cli.ts:429-431、461-465、686-784、790、800-816 | delegation-record-contract                                                            | モデルでは EnvBind / EnvClose / EnvLapse の 1 アクションにまとめる（ロック保持中なので他と交差しない）                                                                           |
| `close` は `closedAt` が入っていれば上書きしない。`bind` は `agentId` が空なら入れる                                                                            | cli.ts:461-465、cli.ts:429-431                 | delegation-record-contract                                                            | closed の pending に遅れて bind が来ると `closedAt` を保ったまま `agentId` だけが付く。これは「closed へ戻る」ではないのでモデルの状態機械（none/open/bound/closed）には含めない |
| pending の更新は `writePendingFile` の temp file + rename。temp 名は `listPending` の正規表現に一致しないので読み手は部分ファイルを見ない                       | store.ts:248-258、store.ts:172-184             | delegation-record-contract                                                            | rename は原子的な置換としてモデル化する。値の更新はロック内なので、行の append と交差しない                                                                                      |
| ledger の append は `O_APPEND` の 1 回の write で、4 KB 以下の行は混ざらない                                                                                    | store.ts:288-307                               | delegation-record-contract                                                            | 部分 write と FS の原子性はモデル化しない（失敗時は StoreError）                                                                                                                 |
| `createPending` は `O_EXCL` で、既存 id には作れない                                                                                                            | store.ts:187-202、cli.ts:369                   | delegation-record-contract                                                            | EnvOpen は「まだ行も lapse も無い id」に限る                                                                                                                                     |
| 新しい id は ledger の id 集合と既存 pending を避けて作る                                                                                                       | store.ts:442-453                               | delegation-record-contract                                                            | 48 bit の衝突は無視する                                                                                                                                                          |

モデルの状態は 2 プロセス（`N = 2`）で、1 つの id だけを見る。初期状態は実在する 3 つ:

- (a) `delegation lapse <id>` の後: lapse 行があり、pending は無い（cli.ts:790、store.ts:476-483）。
- (b) `delegation open` の後: pending が open で、行はまだ無い（cli.ts:369、store.ts:187）。
- (c) `lapsePending` が lapse 行を書いた後、pending を消す前の crash（store.ts:480-481）。lapse 行と open の pending があり、stale lock は既に外れている。

`MutualExclusion`（ロック保持中のプロセスが同時に 2 つにならない）も定義してある。`NoDoubleRecord` と `MutualExclusion` の連言を `Safety` とし、契約は `Safety` を検査する。現行モデルは両方を満たさない（下の 2 つの witness）。修正案は両方を満たす。

## 機械検査の結果

<!-- check: delegation-record-double-row -->

- 日付: 2026-11-29
- verdict: violate（role finding）
- 実コードを壊す確認: N/A。finding は現行の実装の反例であり、修正していないため壊す対象の性質がない。

<!-- check: delegation-stale-lock-steal -->

- 日付: 2026-11-29
- verdict: violate（role finding）
- 実コードを壊す確認: N/A。finding は現行の実装の反例であり、修正していないため壊す対象の性質がない。

修正案のモデル（`*Fixed.tla`）は、実装していないロックを表す。covers を持つ contract として置くと、実装が修正済みであると申告することになるため、昇格するときに外した。修正を見送った理由は `docs/plans/formal-concurrency-deferred.md` にある。

## 確認質問

| 質問 id | check id                     | 問い                                                                                                                                                                                                                                                                                                                                                                                              | 答え |
| ------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| q1      | delegation-record-double-row | lapse 済み id への `record` が cli.ts:635-639 でロックの外に出て append するため、2 つの `record` がどちらもロック前の fold で「delegation 行なし」を見ると、同じ id に delegation 行が 2 行できます（`foldLedger` は最初の 1 行しか使わないので 2 行目は黙って捨てられます）。lapse fallback も `withPendingLock` の中で ledger を読み直し、行が無いときだけ 1 行書くべきではありませんか。      |      |
| q2      | delegation-stale-lock-steal  | stale lock を mtime の年齢だけで奪う store.ts:225-228 は、critical section が 10 秒（constants.ts:63）を超えると、生きている保持者からロックを奪い、2 つのプロセスを同時に read-modify-write させます。保持者の `finally` の `rmdir`（store.ts:240-244）は奪った側のロックも消せます。年齢だけの奪取をやめ、所有者の生存確認（pid か flock）と token 照合付きの解放に変えるべきではありませんか。 |      |

## witness の予想

### 主 witness: lapse 済み id への同時 record（delegation-record-double-row、`NoDoubleRecord`、深さ 14）

初期状態 (a)。`delegation lapse d-X` の後で、`d-X` に lapse 行が 1 行あり、pending は無い（cli.ts:790 → store.ts:476-483）。

1. P1 `ReadPre` — cli.ts:619。`readLedger` + `foldLedger` で delegation 行 0、lapse 行 1 を見る（`sawRow[P1] = FALSE`、`sawLapse[P1] = TRUE`）。
2. P2 `ReadPre` — cli.ts:619。同じく delegation 行 0 を見る。**このステップが P1 の append より前**であることが、2 行目を許す条件である。
3. P1 `Decide` — cli.ts:621-626。`recorded` が無いのでロック経路へ。
4. P1 `MkdirOk` — store.ts:219。`<id>.lock` を作る。
5. P1 `CritNone` — store.ts:270 / cli.ts:629。`readPending` が null（lapse のときに消えている）。
6. P1 `ReleaseAfterNone` — store.ts:241。`finally` の `rmdir` でロックを離す。この時点で P1 はロックを持っていない。
7. P1 `CheckLapse` — cli.ts:636-637。ロック前の fold（ステップ 1）から lapse を見つける。
8. P1 `AppendFromLapse` — cli.ts:638。ロックの外で delegation 行を 1 行 append する（`rows = 1`）。
9. P2 `Decide` — cli.ts:621-626。
10. P2 `MkdirOk` — store.ts:219。ロックは空いている。
11. P2 `CritNone` — store.ts:270 / cli.ts:629。pending は無い。
12. P2 `ReleaseAfterNone` — store.ts:241。
13. P2 `CheckLapse` — cli.ts:636-637。P2 の fold はステップ 2 のままで、delegation 行を見ていない。
14. P2 `AppendFromLapse` — cli.ts:638。2 行目を append する（`rows = 2`）。ここで `NoDoubleRecord` が破れる。

両方の `record` は append に成功して exit 0 で `recorded <id>` を出力し、2 行目は `foldLedger` に無視される。そのため「どちらかが目に見えて失敗する」ことはなく、後から verdict が食い違っても気づけない。

初期状態 (c)（lapse 行 + open の pending）からも同じ深さ 14 で、pending 経路の `AppendFromPending`（cli.ts:631）と lapse fallback の `AppendFromLapse`（cli.ts:638）が重なる変種が出る。TLC はどちらを報告してもよいが、深さと本質は同じである。

現実の到達性:

- `delegation record` はメインループが 1 回ずつ実行するが、Claude Code は 1 つの assistant message の中で複数の Bash ツール呼び出しを並列に実行できる。同じ id を含む record が 2 つ並ぶと、2 つのプロセスが同時に走る。ツール呼び出しのタイムアウト後の再実行や、別セッションからの同じ id の record も同じ形になる。フックは record を呼ばない（`mods/delegation-budget` は open / bind / close / discard / lapse だけ）ので、2 つの record はモデル自身か利用者の CLI 呼び出しである。
- 2 つのプロセスの開始が「record 1 回の実行時間」以内に収まればよい。P2 のロック前 fold が P1 の append より前に終わる必要があり、P1 の append は P1 の fold の後なので、開始が数 ms〜数十 ms 以内なら成立する。ledger が大きい（5 MB 警告の水準）と `readLedger` + `foldLedger` が遅くなり、窓は数百 ms まで広がる。
- 窓は「ロックを離してから append するまで」だけではない。P2 の fold は先頭で 1 回だけなので、P2 が P1 の append より前に fold を終えさえすれば、その後の P2 の append はどれだけ遅れてもよい。そのため、ロックの解放から append までの 2 syscall の窓よりも広い。
- lapse 行は失敗した起動を閉じたときに普通にできる（`delegation lapse` は model-offloading の手順にある）。その id を後から record する経路は cli.ts:635-639 が用意している（テスト `tests/delegation-cli-process-state.test.mjs:471` もこの経路を固定している）。

### 代替 witness: 生存中の保持者から stale lock を奪う（delegation-stale-lock-steal、`MutualExclusion`、深さ 11）

初期状態 (b)。pending が open。

1. P1 `ReadPre`（cli.ts:619）、`Decide`（cli.ts:621）、`MkdirOk`（store.ts:219）でロックを取る。P1 は `crit`、すなわち `fn` の中にいる。
2. `TimePasses` — store.ts:225。critical section が 10 秒（constants.ts:63）を超える。ハートビートが無いので mtime は古いまま。
3. P2 `ReadPre`、`Decide`、`MkdirExists`（store.ts:222）、`StatLock`（store.ts:225）、`AgeStale`、`BreakLock`（store.ts:226）で、生きている P1 のロックを `rmdir` する。
4. P2 `MkdirOk`（store.ts:219）で lock を取り、`pc = crit` になる。P1 はまだ `crit` なので、2 プロセスが同時に `fn` の中にいる（`MutualExclusion` が破れる、深さ 11）。
5. 続けて P1 `CritPending`（store.ts:270）、P2 `CritPending` がどちらも pending を open と読み、P1 の `AppendFromPending`（cli.ts:631）と P2 の `AppendFromPending` が 2 行を書く（`NoDoubleRecord` も破れる、深さ 15）。P1 の `finally` の `rmdir`（store.ts:241）は P2 のロックを消すので、3 人目も入れる。

現実の到達性: critical section は `readLedger`（ledger 全体の read + JSON.parse）と `foldLedger` を含む。ledger が数 MB でも通常は 10 秒に届かないが、ラップトップの suspend、SIGSTOP、スワップ、NTP の時計の前方修正では 10 秒を超えうる。確率は主 witness より低い。修正案は「所有者が死んでいる（`pc = "crashed"`）ときだけ奪う」に変えるので、この witness は消える。

フックとの同時実行は普通にある。`finishBackground` は `close` を await せずに投げる（mods/delegation-budget/hooks/register.ts:348-354）ので、ユーザーやメインループの `delegation record` と同じ id で同時に `withPendingLock` に入りうる。`delegation open` の容量あふれの `lapsePending`（cli.ts:333）や `delegation discard`（cli.ts:800）も同じロックを使う。2 行の record には 2 つの record が要るが、`MutualExclusion` の違反自体は close + record でも起きる。

`delegation-record-broken` は現行モデルで `Safety` を検査するため、TLC がこの check で最初に見つける違反もこの深さ 11 の steal である（`NoDoubleRecord` の違反は深さ 14）。
