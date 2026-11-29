# 形式検査の台帳: 宛先 lock の stale 回収が生きている保持者を奪う

- manifest: docs/formal/destination-lock-reclaim-steal/formal.json
- 作った日: 2026-11-29
- 対象の実装: `home/dot_claude/hooks/lib/agent-collection/outbox.ts`、`home/dot_claude/hooks/cli/learnings-share.ts`、`home/dot_claude/hooks/lib/agent-collection/journal.ts`
- モデル: `DestinationLockReclaim.tla`（現行）、`DestinationLockReclaimFixed.tla`（修正案）
- 実行: `formal-check docs/formal/destination-lock-reclaim-steal/formal.json`

## 実装の主張

| 主張                                                                                                                                                                                                            | file:line                             | check id                                                                                                    | 対象外                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `learnings-share` は宛先 lock を「回収 → 取得 → 本体 → finally で解放」の順で使う。回収の結果 `unknown` のときだけ中断し、`free` / `held` / `recovered` はそのまま取得に進む                                    | learnings-share.ts:1258-1275          | destination-lock-reclaim-steal、destination-lock-reclaim-steal-fixed、destination-lock-reclaim-steal-broken | `outboxPaths` の宛先 ID 検査（learnings-share.ts:1263-1264）は対象外（常に成功とする）                                                                                                                          |
| 回収は `paths.lock` の lstat → owner.json の読み取り（読めなければ `unknown`）→ 同 host かつ PID 消滅のときだけ `paths.lock` を `lock.stale.<nonce>` に rename して rm する                                     | outbox.ts:553-579                     | 同上                                                                                                        | `checkPathContainment`（outbox.ts:557）は常に成功とする。staging 名の一意性は、同じ owner を読んだ 2 プロセスが同じ staging 名を計算しても 2 回目の rename が ENOENT になることで成立するとする                 |
| **rename の後、移動したディレクトリの owner を再読して rename 前の値と照合しない**。file lock は `dotfiles-feedback/lock.ts:160-167` で同じ照合をやっている                                                     | outbox.ts:571-577                     | destination-lock-reclaim-steal                                                                              | —（これが今回の finding）                                                                                                                                                                                       |
| 取得は `ensureDir(root)` → `mkdir(paths.lock)` → `writeFileDurable(owner.json)`。EEXIST なら回収を挟んで最大 2 回 mkdir を試す。`free` / `held` / `unknown` は失敗、`recovered` だけ再試行する                  | outbox.ts:581-619                     | 同上                                                                                                        | attempt 回数は pc の `acqMkdir1` / `acqMkdir2` で符号化（3 回目はない）。`ensureDir` は無競合の mkdir -p として mkdir に折りたたむ                                                                              |
| owner.json の書き込みは temp+fsync+rename の原子的置換で、既存の通常ファイルを**置き換える**                                                                                                                    | outbox.ts:599-609、journal.ts:186-224 | 同上                                                                                                        | `writeFileDurable` は 1 回の原子的置換としてモデル化する。書き込み失敗時の `rmSync(paths.lock)`（outbox.ts:606）は対象外: 失敗した側は取得できず保持者にならないため、2 プロセスのモデルで保持者 2 人に至らない |
| 解放は owner.json を読んで nonce が一致するときだけ `rmSync(paths.lock)`。read と rm の間の窓は、生きている保持者を奪える相手が存在しない（alive 判定で `held` になる）ため 2 プロセスでは保持者 2 人に至らない | outbox.ts:621-634                     | 同上                                                                                                        | nonce 照合の TOCTOU 自体はモデル化する（rm は「その瞬間の paths.lock」を消す）が、2 プロセスでは違反に至らない。3 プロセス以上では再検討                                                                        |
| lock が壊れたときの被害は、lock の下で動く `writeOutboxEvent`（read/lstat → durable rename が既存 eventId を置換し得る）と重複 push・矛盾する status                                                            | outbox.ts:132-160                     | destination-lock-reclaim-steal                                                                              | eventId の内容差し替えは変数化しない（被害の説明に留める）。git transport は expected-tip CAS で守られているため遠隔の破壊には至らない                                                                          |

モデルの状態は 2 プロセス（`Procs = {"p1","p2"}`）で、1 つの宛先 lock だけを見る。ID はすべて文字列で表す（pid は算術に使わないため int/string 比較を避ける）。初期状態は実在する 2 つ:

- (a) 以前の保持者が保持中に crash した後: lock ディレクトリと owner.json（outbox.ts:598-604）が残り、PID は消滅している（learnings-share.ts:1270-1274 の finally が走らなかった）。2 つの `learnings-share` がこの状態から同時に走る。
- (b) lock 無し（宛先が空いている）。この初期状態だけでは違反は見つからない（crash で作られる dead lock の回収は正当）。

pidAlive（outbox.ts:538-545）は pc から導出する: モデル内プロセスの PID は crash または終了するまで生きている。`fn`（learnings-share.ts:1271）は 1 つの制御状態で、保持者はその間に他プロセスのステップを「座って」受ける。crash は任意の 2 syscall 間の非決定的停止として、どのステップ間でも発生でき、以降のステップは実行されない（ロックはディスクに残る）。

`MutualExclusion` は「生きている保持者は高々 1 人」: 保持者とは mkdir（outbox.ts:598）に成功してから解放の rmSync（outbox.ts:629）を終えるまでのプロセス（pc ∈ {"acqWrite","fn","relRead","relRm"}）である。

## 機械検査の結果

<!-- check: destination-lock-reclaim-steal -->

- 日付: 2026-11-29
- verdict: violate（role finding）
- 実コードを壊す確認: N/A。finding は現行の実装の反例であり、修正していないため壊す対象の性質がない。

修正案のモデル（`*Fixed.tla`）は、実装していない変更を表す。covers を持つ contract として置くと実装を修正済みと申告することになるため、昇格するときに外した。扱いは `docs/plans/formal-concurrency-deferred.md` にある。

## 確認質問

| 質問 id | check id                       | 問い                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 答え |
| ------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| q1      | destination-lock-reclaim-steal | `recoverDestinationLock` は owner.json を読み（outbox.ts:566）、同 host で PID の消滅を確認して（outbox.ts:569-570）stale と判断した後、`renameSync(paths.lock, staging)`（outbox.ts:573）で「その瞬間に `paths.lock` にあるディレクトリ」を移動し、中身を一切再検証しないで `rmSync` します（outbox.ts:577）。この read→rename の間に別プロセスが同じ stale lock を回収して mkdir+owner.json 書き込みで再取得すると（outbox.ts:598-609）、先の rename は生きている保持者のロックを移動し、`rmSync` がそれを消し、リトライの mkdir が成功して 2 つのプロセスが同時にロックを保持します。`writeOutboxEvent`（outbox.ts:132-160）は read/lstat の後に durable rename で既存 eventId ファイルを原子的に置き換えるので、2 つの保持者が同じ eventId に異なる内容を書くと一方が黙って勝ち、矛盾する status や重複 push が発生します。`dotfiles-feedback/lock.ts:160-167` が既にやっている「rename 後に中身を再読して元の値と照合、違えば返却して諦める」を `recoverDestinationLock` に入れるべきではありませんか。 |      |

## witness の予想

### 主 witness: 生きている保持者のロックを stale 回収が奪う（destination-lock-reclaim-steal / destination-lock-reclaim-steal-broken、`MutualExclusion`、深さ約 15）

初期状態 (a)。以前の保持者 O（モデル外の crash 済みプロセス）の lock ディレクトリと owner.json が残り、PID は消滅している。p1 と p2 は `withDestinationLock` の入口（learnings-share.ts:1263-1265）にいる。

1. p1 `RLstat` — outbox.ts:561。`lstatSync(paths.lock)` でディレクトリあり。
2. p1 `RRead` — outbox.ts:566。`readOwner` が owner O（消滅 PID）を返す。
3. p1 `RAlive` — outbox.ts:569-570。同 host、`pidAlive(O.pid) = false` → stale と判断して rename へ。
4. p2 `RLstat` → `RRead` → `RAlive` — outbox.ts:561, 566, 570。p2 も同じ O を読んで stale と判断する。**このステップが p1 の rename より前**であることが奪取の条件である。
5. p2 `RRename` — outbox.ts:573。O のロックを staging へ rename。`paths.lock` が無くなる。
6. p2 `RRm` — outbox.ts:577。staging を rm して "recovered"。
7. p2 `AcqMkdir1` — outbox.ts:594, 598。`mkdirSync` 成功（owner.json は未書き）。
8. p2 `AcqWrite` — outbox.ts:599-609。owner.json = p2 を原子的に書いて `fn` へ（learnings-share.ts:1271）。p2 は保持者で生存中。
9. p1 `RRename` — outbox.ts:573。p1 は O を見て stale と判断したままだったが、rename の対象は**この瞬間の `paths.lock`**、すなわち p2 の生きているロックである。owner.json は再読・照合しない。
10. p1 `RRm` — outbox.ts:577。p2 のロックを staging ごと消して "recovered"。
11. p1 `AcqMkdir1` — outbox.ts:594, 598。`mkdirSync` 成功。
12. p1 `AcqWrite` — outbox.ts:599-609。owner.json = p1 を書いて `fn` へ。p1 と p2 が同時に保持者（`MutualExclusion` 違反）。

その後も両者は `fn` で並行動作し、解放は p2 の側が outbox.ts:626-627 の nonce 照合で "not-owner" になるだけで、どちらの `learnings-share` も本体の処理を完走して exit する。

代替 witness（同じ深さ付近、同じ根因）: p1 が `AcqMkdir1`（outbox.ts:598）と `AcqWrite`（outbox.ts:599-609）の間で止まっている間に p2 が p1 の空ディレクトリを奪って再取得し（outbox.ts:573, 577, 598, 599-609）、p1 の `AcqWrite` が `writeFileDurable` の原子的置換（journal.ts:195-205, 218）で p2 の owner.json を上書きする経路。どちらも「rename / 書き込みの前に今の `paths.lock` を再検証しない」という同一の欠陥に由来する。TLC が報告するのはこの 2 つのどちらか（または `relRead`〜`relRm` の解放窓に p2 が割り込む変種）で、いずれも根因は同じである。

修正案（`DestinationLockReclaimFixed.tla`）では、ステップ 9 の `RCheck` が移動したディレクトリの owner（p2）を rename 前に読んだ owner（O）と照合して食い違いを検出し、ディレクトリを `paths.lock` に戻して "held" を返すので、p1 は取得に失敗し p2 は被害を受けない。`MutualExclusion` は保持する。

現実の到達性:

- 前提は「同じ宛先 ID への 2 つの `learnings-share` が同時に走る」ことと「dead-owner lock が残っている」こと。後者は以前の share が SIGKILL・ターミナル閉鎖・スリープ中の強制終了などで finally を逃れたときに普通に残る。前者は 2 セッションの並行作業や、hook と手動 CLI の同時起動で起こる（1 つの assistant message の並列 Bash 呼び出しでも起こり得る）。
- 鍵になる窓は p1 の outbox.ts:566（`readOwner`）〜 outbox.ts:573（`renameSync`）の間で、実コードでは hostname 比較（569）と `process.kill(pid, 0)`（570）という 1 syscall を挟むだけの数十 µs。ただし違反の成立には、その窓に p2 の回収+取得一式（rename、rm、mkdir、`writeFileDurable` — ファイル fsync とディレクトリ fsync を含むので実ディスク上では 1〜10 ms、journal.ts:215-222）と `fn` への突入が全部入る必要があり、p1 が数 ms〜十数 ms スケジューラから外される（GC、並列 hook との CPU 競合、スワップ）必要がある。
- つまり「2 つの share が数 ms 以内に開始する」+「p1 がちょうどその窓で休止する」の両方が要る。頻度は低い（topic の記述どおり）。ただし被害は宛先単位の相互排除の完全な喪失であり、outbox / cursor / sent の状態に矛盾と重複を作る。`writeOutboxEvent` の同 eventId 置き換え（outbox.ts:132-160 → journal.ts:186-224）は原子的なので破損ファイルは残らないが、内容の勝ち負けがサイレントに決まる。git 側の expected-tip CAS により遠隔 branch の破壊には至らない。

### 判別（topic が指定しなかった判断）

- 3 プロセスではなく「dead-owner lock を含む初期状態」から始める。dead lock は crash 済みの以前の保持者の残留物として到達可能で、これで状態空間を 2 プロセスに保てる。モデル内の `Crash` アクションは残してあり、モデル内で作られる dead lock（保持者が保持中に死ぬ）の正当な回収も検査される。
- 保持者の定義を「mkdir 成功〜解放の rmSync 完了」にした。owner.json を書く前（outbox.ts:598 と 599-609 の間）も他プロセスの mkdir は EEXIST で阻むので保持とみなす。
- `writeFileDurable` を 1 回の原子的置換としてモデル化する（temp+rename なので許容される）。書き込み失敗時の `rmSync`（outbox.ts:606）はモデル化しない: 失敗した取得者は保持者にならず、その rmSync が 2 プロセスで保持者 2 人を作れない（3 プロセス以上では別途検討）。
- Fixed の返却はディレクトリなので `dotfiles-feedback/lock.ts:162` の hard link ではなく rename で戻す（ディレクトリは hard link できない）。
- 現行モデルでは、取得者が mkdir したディレクトリが奪われた直後などに `acqWrite` の前提（`lockDir`）が一時的に偽になりアクションが無効になる状態がある。相手プロセスが再 mkdir すれば解消し、相手が失敗して終わる場合は後続が無い行き止まりになるが、それ以上探索すべき状態はない（deadlock 検査は manifest で無効）。
