# 形式検査の台帳: central-log-rotation

- manifest: docs/formal/central-log-rotation/formal.json
- 作った日: 2026-11-29
- 対象: `home/dot_claude/hooks/lib/centralized-logging.ts`（`writeLog` / `rotateLogIfNeeded` / `cleanOldBackups`）
- モデル: `CentralLogRotation.tla`（修正前の壊れた実装、broken variant）、`CentralLogRotationFixed.tla`（この変更の修正、contract）
- 状態: 形式検査が見つけた finding（backup 名の秒解像度による上書き）は**この変更で修正済み**。

## 実装の主張

| 主張                                                                                                                                                                           | file:line                                                         | check id                                            | 対象外                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | --------------------------------------------------- | --------------------------------------------------------------- |
| 追記は `appendFileSync` の 1 回で、O_APPEND の 1 行として原子的に届く。他プロセスの rename と前後しても行は消えない                                                            | home/dot_claude/hooks/lib/centralized-logging.ts:75               | rotation-overwrite-fixed、rotation-overwrite-broken | 4KB を超える行の部分書きは扱わない（1 行は小さい）              |
| 回転判定は `existsSync` と `readFileSync` を別の syscall として行い、その後に `renameSync` する。判定と rename の間の割り込みはロックで防がない                                | home/dot_claude/hooks/lib/centralized-logging.ts:86、88、130      | rotation-overwrite-fixed、rotation-overwrite-broken |                                                                 |
| backup 名は timestamp に `-${process.pid}-${randomBytes(4).toString("hex")}` を付ける。同じ秒でも名前は毎回異なり、既存の backup と一致しない                                  | home/dot_claude/hooks/lib/centralized-logging.ts:121-128          | rotation-overwrite-fixed                            | 乱数の衝突確率はモデルの外（32 bit）                            |
| `renameSync` の対象は一意な新しい名前なので、POSIX の rename が既存の backup を置き換えることはない                                                                            | home/dot_claude/hooks/lib/centralized-logging.ts:130              | rotation-overwrite-fixed                            |                                                                 |
| rename が動かすのは read した内容ではなく、その時点の現行ログファイルである。古い判定でも、その間に作られた新しい現行ログを動かす。移動先が一意なので行は失われない            | home/dot_claude/hooks/lib/centralized-logging.ts:88、130          | rotation-overwrite-fixed、rotation-overwrite-broken |                                                                 |
| 回転の判定・rename・掃除を直列化するロックはない。singleton はプロセス内だけなので、別プロセスの hook は並列に回転する（この変更ではロックを追加せず、名前の一意性だけに頼る） | home/dot_claude/hooks/lib/centralized-logging.ts:283-293、120-131 | rotation-overwrite-fixed、rotation-overwrite-broken |                                                                 |
| 掃除は mtime の新しい `rotateBackups` 件を残し、それ以外を `unlinkSync` する。意図した世代削除だけが行の消滅を許される。backup 名は再利用されない                              | home/dot_claude/hooks/lib/centralized-logging.ts:144-151、156     | rotation-overwrite-fixed、rotation-overwrite-broken | 実装の `rotateBackups` は 5。モデルは Keep=1 にして削除を起こす |
| 1 回の `writeLog` は追記の直後に回転判定を呼ぶ。hook はイベントごとに別プロセスで起動し、複数セッションが並ぶ                                                                  | home/dot_claude/hooks/lib/centralized-logging.ts:70-76            | rotation-overwrite-fixed、rotation-overwrite-broken | hook の起動間隔と同時数はモデルの外                             |
| 修正は backup 名に pid と 8 hex の乱数を付けるだけである。使った名前は二度と使わないので、同じ秒の 2 回の rename でも先の backup を置き換えない                                | home/dot_claude/hooks/lib/centralized-logging.ts:121-130          | rotation-overwrite-fixed                            |                                                                 |

モデルの抽象化は次のとおりである。

- ログは 1 カテゴリ分だけを持つ。1 行をモデル値にし、内容は問わない。`cur = {}` は現行ログが存在しない状態を表す（空のファイルは作られない）。
- `appendFileSync` の 1 行は原子的に届くとみなす。`readFileSync` はその瞬間の `cur` 全体を見るとみなす。部分的な読みは判定を小さくするだけで、反例を増やさない。
- 2 プロセスがそれぞれ `writeLog` を 2 回呼ぶ。1 プロセスの 2 回目の追記が「回転後に作られる新しい現行ログ」になるため、3 プロセスは要らない。
- `written` は追記済みの行の集合である。`NoLostLines` は、`written` の各行が `cur`、いずれかの backup、`retired` のどれかにあることを言う。まだ追記していない未来の行は含めない。
- 回転の引き金は時間による判定（94-113 行）を具体化する。初期ファイルは `stale=TRUE`（最初の行が 3 日より古い）で、回転して現行ログが入れ替わると `stale=FALSE` になる。行数の判定（116-118 行）は `MaxLines=4` として同じ `big` に残すが、1 回の実行で回転後に積める行は最大 4 行なので発火しない。これにより、回転後の新しいファイルだけがモデル上で回転する偽の反例を防ぐ。実装の 1000 行の判定は、初期ファイルがすでに閾値を超えている場合と同じ形である。数日後に新しいファイルが再び古くなる長期の挙動はモデルの外である。
- `CentralLogRotation.tla`（broken variant）の backup 名は rename の時点で `Names` から非決定的に選ぶ。同じ番号を 2 回選ぶことが「同じ秒に 2 回 rename した」に対応する。壁時計は持たない。
- `CentralLogRotationFixed.tla`（contract）の backup 名は `freeNames` からのみ選び、選んだ名前を二度と戻さない。これは実装の `-<pid>-<8 hex random>` が回転ごとに新しい名前を作ることを表す。ロックや取得順序はモデルに存在しない。
- `readdirSync` と `statSync` と mtime の sort（144-151 行）は 1 つのスナップショット（`Scan`）にまとめ、`unlinkSync` は別 action にした。readdir と stat の間の変化は「どの backup が削除対象か」だけを変えるが、Keep=1 でも対象は readdir 時点より新しくならないため、このまとめは反例を増やさない。
- 掃除の削除は、unlink の時点で「新しい Keep 件より古い」ものだけを `retired`（意図した世代削除）として記録する。修正後は名前が再利用されないため、古いスナップショットが新しい backup を消すことはない。

## 機械検査の結果

<!-- check: rotation-overwrite-fixed -->

- 日付: 2026-11-29
- verdict: hold
- 壊したモデル: rotation-overwrite-broken、violate
- 実コードを壊す確認: worktree での手順は省略した。修正を戻した版で `log-rotation.test.ts` の同秒回転の検査が落ちることを確認した。モデルは書き取りのため、実装を変えると covers の hash の差で stale-model になる。

<!-- check: rotation-overwrite-broken -->

- 日付: 2026-11-29
- verdict: violate（修正前の実装の反例。13 手で、同じ秒の 2 回目の rename が 1 回目の backup を置き換える）

| check id                  | 期待                      | 理由                                                                             |
| ------------------------- | ------------------------- | -------------------------------------------------------------------------------- |
| rotation-overwrite-fixed  | hold（contract）          | backup 名が毎回一意なので、ロックなしでも rename が既存の backup を置き換えない  |
| rotation-overwrite-broken | violate（broken-variant） | 契約と同じモデル・性質で、秒解像度の名前を使っていた修正前実装の反例を再確認する |

## 確認質問

finding はこの変更で修正済みである。修正はロックを追加せず、`renameSync` の移動先に pid と 8 hex の乱数を付けて、同じ秒でも既存の backup を置き換えないようにした。回転の閾値と掃除の挙動は変えていない。

## witness の予想

`CentralLogRotation.cfg`（N=2、初期 2 行、MaxLines=4、stale=TRUE、Keep=1）で TLC が報告すると予想する系列である。A を process 1、B を process 2 とする。これは `rotation-overwrite-broken`（旧実装）の反例であり、修正後は同じ系列で `Rename(2)` が別の名前を選ぶため行は残る。

| #   | モデルの action                                | file:line                      | 現実の対応                                                                                                                                                                                                                    |
| --- | ---------------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `Append(1)`（a1）                              | centralized-logging.ts:75      | A の hook（例: PostToolUse の command-logger）が 1 行追記する                                                                                                                                                                 |
| 2   | `CheckExists(1)`                               | centralized-logging.ts:86      | 現行ログがあることを確認する                                                                                                                                                                                                  |
| 3   | `Read(1)`                                      | centralized-logging.ts:88      | 最初の行が古い（モデルでは `stale=TRUE`）ファイルを読み、`big[1]=TRUE` になる                                                                                                                                                 |
| 4   | `Decide(1)`                                    | centralized-logging.ts:89-120  | 回転すると決める。この時点ではまだ rename しない                                                                                                                                                                              |
| 5   | `Append(2)`（b1）                              | centralized-logging.ts:75      | 別セッション B の hook が同じファイルに追記する                                                                                                                                                                               |
| 6   | `CheckExists(2)` → `Read(2)`                   | centralized-logging.ts:86、88  | B も同じ大きいファイルを読み、回転すると決める                                                                                                                                                                                |
| 7   | `Decide(2)`                                    | centralized-logging.ts:89-120  | B の判定が固定される（この判定は以後古くなる）                                                                                                                                                                                |
| 8   | `Rename(1)`、名前 1                            | centralized-logging.ts:121-130 | A が現行ログ全体を `...jsonl.<秒>-<pid>-<乱数>` へ rename する                                                                                                                                                                |
| 9   | `Scan(1)` → `Unlink(1)`                        | centralized-logging.ts:144-156 | backup は 1 件なので何も消さない                                                                                                                                                                                              |
| 10  | `Append(1)`（a2）                              | centralized-logging.ts:75      | A の次の `writeLog` が新しい現行ログを作る（モデルでは 1 行）                                                                                                                                                                 |
| 11  | `Rename(2)`、名前 1（broken）/ 名前 2（fixed） | centralized-logging.ts:121-130 | broken variant では B の rename 先が A と同じ秒の名前になり、A の backup を置き換えて `NoLostLines` が破れる。修正後は B が未使用の名前（別の乱数）を選ぶので、手順 1 と 5 で追記した行および初期の 2 行は A の backup に残る |

実装では手順 5〜7 と 8〜11 の間に、B の `split("\n").filter(Boolean)`（約 1000 行）と `new Date()` の計算だけが入る。ミリ秒未満から数ミリ秒の窓であり、その間に A の rename と A の次の追記が収まれば再現する。

現実の起きやすさは次のとおりである。

- 実装の回転は「最初の行が 3 日より古い」か「1000 行を超えた」ときに、`writeLog` のたびに判定される。1000 行を超えた直後や 3 日を超えた直後は、同時に動く複数の hook（PostToolUse の command-logger、UserPromptSubmit、SessionStart など）が同じ大きいファイルを読み、そろって回転を決める。名前の衝突窓は 1 秒全体なので、同じ大きいファイルを 2 プロセスが読めば名前はほぼ確実に一致する。修正後はこの一致が乱数で分かれる。
- 狭いのは「A の rename の後、B の rename の前に、だれかが新しい現行ログを作る」窓だけである。A 自身の次の `writeLog` でもよい。負荷が高いときや複数セッションが同じ時刻にイベントを出すときは数ミリ秒のずれで起こりうるが、回転自体が 3 日に 1 回（カテゴリごと）なので、1 回の回転あたりの発生確率は低い。失うのは回転対象のログ全体（1000 行以上）で、影響は大きい。
- モデルは時間による判定を `stale` で表し、回転後の新しいファイルは `stale=FALSE` にする。実装の閾値が 1000 行や 3 日でも、判定と rename の間で別プロセスが回転できるという構造は変わらない。修正はその構造を残したまま、rename 先の一意性だけで行の消失を防ぐ。
