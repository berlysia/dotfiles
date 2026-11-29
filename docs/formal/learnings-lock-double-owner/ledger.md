# 形式検査の台帳: learnings-lock-double-owner

- manifest: docs/formal/learnings-lock-double-owner/formal.json
- 作った日: 2026-11-29

この台帳の前半（「追加」の節より前）は、10 分より古い lock を持ち主が生きていても奪う挙動を扱う。これは `agent-learnings-lock.test.ts` が固定している意図した挙動なので、その検査は manifest に登録していない。登録しているのは「追加」の節の finding（`lock-reclaim-double-owner`）だけである。

## 実装の主張

| 主張                                                                                   | file:line                                                                                                                                                                                                                                                | check id                                                                     | 対象外                                                                                                                                                       |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 既定 lock の取得は `openSync(lock, "wx", 0o600)` の O_EXCL で、同時に 1 本しか作れない | home/dot_claude/hooks/lib/agent-learnings/core/lock.ts:111-117                                                                                                                                                                                           | lock-stale-live-lease, lock-stale-liveness-fix, lock-stale-live-lease-broken | `open` と `writeSync` の間でクラッシュして空 lock が残る窓。空 lock は所有者ではないため所有権の不変条件には影響しない                                       |
| lock の内容は `<pid> <Date.now()>`、解放は内容が一致したときだけ `unlinkSync` する CAS | home/dot_claude/hooks/lib/agent-learnings/core/lock.ts:108, 124-133, 129                                                                                                                                                                                 | 同上                                                                         | 同一 pid・同一ミリ秒で内容が衝突する場合（モデルは世代番号で一意化している）                                                                                 |
| stale 判定は mtime を先に見て、10 分を超えていれば pid が生きていても stale とする     | home/dot_claude/hooks/lib/agent-learnings/core/lock.ts:34-42                                                                                                                                                                                             | lock-stale-live-lease, lock-stale-live-lease-broken                          | pid 再利用で `kill(pid, 0)` が誤って成功するケース                                                                                                           |
| stale 回収は rename → side を読み直し → 内容一致なら削除、不一致なら `linkSync` で戻す | home/dot_claude/hooks/lib/agent-learnings/core/lock.ts:46-77, 54, 61, 65, 71                                                                                                                                                                             | 同上                                                                         | 3 プロセス時に `linkSync` が EEXIST になり、`:75` の無条件 unlink が生きた保持者の inode を消す経路（本モデルは 2 プロセスなので未到達。下の「対象外」参照） |
| 既定 store lock は保持中に touch されない。`touchLock` は `worker.lock` にだけ使われる | home/dot_claude/scripts/learnings-worker.ts:170, 850, 912, 995, 1029                                                                                                                                                                                     | lock-stale-live-lease                                                        | `worker.lock` 自身の 30 分 lease（`staleMs: 30 * 60_000`）は別の lock なので対象外                                                                           |
| 共有 state の read-modify-write はすべて同じ既定 lock の下で行われる                   | home/dot_claude/scripts/learnings-worker.ts:468-471, 920-923; home/dot_claude/hooks/lib/agent-learnings/core/inbox.ts:564-568; home/dot_claude/hooks/implementations/session.ts:571-584; home/dot_claude/hooks/lib/agent-learnings/core/store.ts:314-336 | 同上                                                                         | active と archive が 2 ファイルで、片方だけ書けたときの分岐（store.ts:357-410）は別の危険として対象外                                                        |
| 生きた保持者を 10 分超で奪うのは現行の意図された挙動で、テストがそれを固定している     | home/dot_claude/hooks/tests/unit/agent-learnings-lock.test.ts:45-53                                                                                                                                                                                      | lock-stale-live-lease                                                        | テストの意図そのものは問わない。問うのは「10 分を超える保持が実運用で起こり得るか」                                                                          |
| 保持中に `commitStore` が git を実行するため、lock 内の滞在時間は git の応答に依存する | home/dot_claude/scripts/learnings-worker.ts:974（apply 側は 501）; home/dot_claude/hooks/cli/learnings.ts:1338-1355                                                                                                                                      | lock-stale-live-lease                                                        | git 自体のハング原因（fsmonitor、network filesystem、credential helper）の再現                                                                               |

## 機械検査の結果

<!-- check: lock-reclaim-double-owner -->

- 日付: 2026-11-30
- verdict: violate（role finding）
- 実コードを壊す確認: N/A。finding は現行の実装の反例であり、修正していないため壊す対象の性質がない。

修正案のモデル（`LearningsLockReclaimFixed.tla`）は実装していない変更を表すので、昇格するときに外した。

## 確認質問

| 質問 id      | check id              | 問い                                                                                                                                                                                                                                                           | 答え |
| ------------ | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| q-live-lease | lock-stale-live-lease | 既定 store lock を保持したまま 10 分を超える処理（`commitStore` の git ハング、network filesystem、fsmonitor 等）は起こり得ますか。起こり得るなら、mtime 優先の stale 判定（lock.ts:34）をやめて pid の生存確認（lock.ts:37-42）を先にすべきではありませんか。 |      |

## witness の予想

### 現行モデル（`lock-stale-live-lease`、expect: violate）

TLC が見つけると予想する反例。各段は 1 アクションで、`lock.ts` の該当 syscall に対応する。

1. `Init` — lock なし。p1・p2 は idle。
2. `Acquire(p1)` — p1 が `openSync(lock, "wx")` で lock を作り、`<pid> <Date.now()>` を書いて body に入る（lock.ts:111-117, 126）。実運用では worker の apply/review（learnings-worker.ts:468-471, 920-923）や CLI の reconcile（learnings.ts:1338-1355）。
3. `Age` — p1 が body の中で 10 分を超えて停止する（lock.ts:34 の mtime 判定）。モデルでは「lock の mtime が staleMs を超えた」ことを非決定的に表す。実運用では `commitStore` の git がハングする（learnings-worker.ts:974）。
4. `Observe(p2)` — p2 が `readFileSync(lock)` と `statSync(lock)` で内容と mtime を読み、`isStale` を真と記録する（lock.ts:136-138）。実運用では別セッションの SessionStart（session.ts:571-584）や inbox drain（inbox.ts:564-568）。
5. `DecideSteal(p2)` — `isStale(...) && stealIfStale(...)` の左辺が真なので回収に入る（lock.ts:138-139）。
6. `RenameAside(p2)` — `renameSync(lock, lock.stale.<rand>)`（lock.ts:54）。lock のパスが一時的に消える。
7. `ReadSide(p2)` — 退避ファイルを読む（lock.ts:61）。
8. `CompareSide(p2)` — 内容は観測したものと一致する（lock.ts:65）。p1 はまだ body なので内容は変わっていない。
9. `UnlinkStolen(p2)` — 退避ファイルを unlink し、`stealIfStale` は true を返す（lock.ts:66）。
10. `Acquire(p2)` — p2 が新しい lock を作り、body に入る（lock.ts:111-117, 126）。
11. この状態で `pc[p1] = "body"` かつ `pc[p2] = "body"`。`AtMostOneOwner` は偽。

実害: p1 と p2 はどちらも lock の下で `readLearnings` → 変更 → `writeLearnings`（store.ts:314-336）を行う。後から書いた側が先の追加・更新を丸ごと置き換える（lost update）。p1 の解放は内容一致 CAS（lock.ts:129）なので p2 の lock を消さず、両者は最後まで自分が所有者だと思う。`commitStore` の git commit も競合する。

### 固定モデル（`lock-stale-liveness-fix`、expect: hold）

`isStale` を pid 生存優先に変える（内容が読めるときは `kill(pid, 0)` の結果だけを使い、mtime は内容が読めないときだけ使う）。モデルでは `sawStale` を `DeadHolder` だけで計算する。上の trace は手順 4 で `DecideNoSteal` に分岐し、p2 は rename しない。p1 が生きている限り lock は奪われないので、`AtMostOneOwner` が成り立つ。p1 がクラッシュした場合は `DeadHolder` が真になり、従来どおり回収できる（クラッシュしたプロセスは body に数えない）。

### 3 プロセスの link EEXIST 経路（本モデルの対象外）

`stealIfStale` は rename した side の内容が観測値と違うとき、`linkSync(side, lock)` で戻そうとする（lock.ts:71）。ここで別プロセスが `openSync(..., "wx")` に成功していると `EEXIST` を握りつぶし（:73）、`:75` で side を無条件に unlink する。side は「観測した stale lock」ではなく、直前に別プロセスが取得した生きた lock の唯一の inode である可能性がある。その場合、その保持者は lock を失ったまま body を続け、新たに取得したプロセスと二重所有者になる。これは 3 プロセス必要なので 2 プロセスの本モデルでは到達しない。固定案（pid 生存優先）でも、この rename→link の窓は別プロセスが lock を作れるため残る。完全に閉じるには取得と回収を同じ mutex で直列化するか、取得後の fencing 検査が要る。別 topic の候補として残す。

### 現実の interleaving の起きやすさ

- 既定 lock の競合は日常的: セッション開始ごとの SessionStart hook（session.ts:571-584）、worker の apply/review（learnings-worker.ts:468-471, 920-923）、inbox drain（inbox.ts:564-568）、CLI（learnings.ts:1338）。別セッションの hook と worker は普通に重なる。
- ただし反例の手順 3（body が 10 分超）は稀。lock 内の処理は通常はミリ秒〜秒で、10 分を超えるには `commitStore` の git が network filesystem・fsmonitor・credential helper などでハングする必要がある。頻度は低いが、起きたときは「片方の学びが静かに消える」ため検知しにくい。
- 3 プロセスの link EEXIST 経路は、10 分待ちを必要としない点では現実的だが、rename から link までのマイクロ秒の窓に 3 人目の取得が入る必要がある。クラッシュで残った stale lock と、複数セッションの同時開始が重なるときに限られる。
- いずれも「起きたら負け」ではなく、所有権が壊れた後に両者が書き込むことで初めてデータが失われる。モデルはその最初の瞬間（二重 body）を検査している。

## 追加: reclaim 経路の二重所有（死亡保持者の残した lock に競合者 3 人）

- 追記: 2026-11-29
- model: `LearningsLockReclaim.tla`（現行実装）／`LearningsLockReclaimFixed.tla`（修正案）
- 上の「3 プロセスの link EEXIST 経路（本モデルの対象外）」として残しておいた要件を独立した check にしたもの。初期状態を死亡保持者の残した lock（pid が死んでいるため pid 分岐で本当に stale、lock.ts:37-42）とし、生きた競合者 3 人（N = 3）が取得ループ（lock.ts:100-148）を回す。既存の `LearningsLock.tla` が検査する mtime 優先の stale 判定による生き保持者の奪われとは別の経路で、2 プロセスでは復旧 link が必ず成功するため到達しない。

### 実装の主張

| 主張                                                                                                                                            | file:line                                                             | check id                                                                            | 対象外                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stealIfStale` は rename する対象を再確認しない。観測（:136-138）の後に別プロセスが作り直した生きた lock も、その場のファイルをそのまま退避する | home/dot_claude/hooks/lib/agent-learnings/core/lock.ts:54             | lock-reclaim-double-owner, lock-reclaim-guard-fix, lock-reclaim-double-owner-broken | 退避ファイルが読めない場合の扱い（:62-64）。side 名（:52）は本人しか知らないため、この不変条件には影響しない                                                                                      |
| 内容不一致の復旧は `linkSync(stale, lock)`。戻し先が埋まると EEXIST を握りつぶし（:73）、退避ファイルを無条件に unlink する（:75）              | home/dot_claude/hooks/lib/agent-learnings/core/lock.ts:70-75          | 同上                                                                                | EEXIST 以外の link 失敗                                                                                                                                                                           |
| 取得は `openSync(lock, "wx")` の成否で分岐し、成功時は writeSync・closeSync を挟んで body に入る                                                | home/dot_claude/hooks/lib/agent-learnings/core/lock.ts:110-126        | 同上                                                                                | open と write の間に空の lock が見える窓（:111-116 を 1 ステップ化）。空 lock は stale にならず（:35 の正規表現に不一致）所有者でもないため、この不変条件には影響しない。同じ根因で起き得る別の窓 |
| pid 分岐の stale 判定は、観測した内容の pid に対する `kill(pid, 0)` で決まる。観測後に lock が差し替わっても、その判定のまま rename を実行する  | home/dot_claude/hooks/lib/agent-learnings/core/lock.ts:35-42, 136-139 | 同上                                                                                | mtime 分岐（:34）。本モデルでは時間が進まないため不活性。mtime の危険は既存の lock-stale-live-lease の対象                                                                                        |
| 解放は内容が一致したときだけ unlink する CAS                                                                                                    | home/dot_claude/hooks/lib/agent-learnings/core/lock.ts:128-133        | 同上                                                                                | read と unlink の間の窓。内容が一致している間は取得が割り込めず、rename が介入しても unlink は ENOENT を握りつぶす（:130-132）ため、1 ステップに統一した                                          |
| 初期状態の lock は死亡保持者のもの。pid が死んでいるため pid 分岐で本当に stale                                                                 | home/dot_claude/hooks/lib/agent-learnings/core/lock.ts:37-42          | 同上                                                                                | pid 再利用で `kill(pid, 0)` が誤って成功するケース。死亡保持者は過程ではなく初期状態（内容値 gen 1）として表現する                                                                                |

### 機械検査の結果

<!-- check: lock-reclaim-double-owner -->

- 日付: (main loop fills)
- verdict: (main loop fills)

<!-- check: lock-reclaim-guard-fix -->

- 日付: (main loop fills)
- verdict: (main loop fills)

<!-- check: lock-reclaim-double-owner-broken -->

- 日付: (main loop fills)
- verdict: (main loop fills)

### 確認質問

| 質問 id                  | check id                  | 問い                                                                                                                                                                                                                                                                                                                                                                                                                 | 答え |
| ------------------------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| q-reclaim-restore-eexist | lock-reclaim-double-owner | 死亡保持者の残した stale lock を 3 つのプロセスが同時に回収しようとしたとき、`stealIfStale` は観測（lock.ts:136-138）の後に作り直された生きた lock も rename で退避し（:54）、復旧の `linkSync` が EEXIST になると退避ファイルを無条件に unlink します（:71-75）。その結果 2 つの body が並行して走ります。取得と回収を直列化するガード lock、または EEXIST 時の unlink 中止と内容再検査を入れるべきではないですか。 |      |

### witness の予想

TLC が見つけると予想する反例（`lock-reclaim-double-owner`、expect: violate）。各段が 1 アクションで、対応する syscall を付記する。

1. `Init` — lock = gen1（死亡保持者の `<pid> <ms>`）。p1〜p3 は idle。実運用では hook／CLI が lock 保持中にクラッシュ（SIGKILL、OOM、電源断）して残した lock。誰かが回収に成功するまで残り続ける。
2. `AcquireBusy(p1)` — `openSync(lock, "wx")` が EEXIST（lock.ts:110-122）。実運用では別セッションの SessionStart（session.ts:571-584）や inbox drain（inbox.ts:564-568）、worker の apply／review（learnings-worker.ts:468-471, 920-923）、CLI の reconcile（learnings.ts:1338-1355）。
3. `ReadLock(p1)` — `readFileSync(lock)` で gen1 を観測（lock.ts:136）。
4. `StaleCheck(p1)` — `isStale` の pid 分岐で `kill(pid, 0)` が ESRCH、stale と判定（lock.ts:138, 37-42）。
5. `AcquireBusy(p2)`（lock.ts:110-122）→ 6. `ReadLock(p2)`（:136）→ 7. `StaleCheck(p2)`（:138, 37-42） — p2 も gen1 を観測して stale と判定する。
6. `RenameAside(p2)` — p2 が gen1 を退避する（lock.ts:54）。lock のパスが一時的に消える。
7. `ReadSide(p2)`（:61）→ 10. `CompareSide(p2)`（:65）→ 11. `UnlinkStolen(p2)`（:66） — 内容は観測どおり gen1 なので退避ファイルを unlink し、回収成功。
8. `Acquire(p2)` — p2 が `openSync(lock, "wx")` に成功し gen2 を書いて body に入る（lock.ts:111-117, 126）。p2 が生きた保持者。
9. `RenameAside(p1)` — p1 は手順 4 の判定のまま rename を実行する。パスにあるのは p2 の生きた gen2 で、それを内容の再確認なしに退避する（lock.ts:54）。
10. `Acquire(p3)` — lock のパスは空いているので p3 が gen3 を書いて body に入る（lock.ts:111-117）。この時点で p2 と p3 が同時に body になり、`AtMostOneOwner` は偽。TLC はここで停止させるはず。
11. （その後）`ReadSide(p1)`（:61）／`CompareSide(p1)`（:65） — side1 = gen2 は観測した gen1 と不一致。
12. （その後）`RestoreLink(p1)` — `linkSync(side1, lock)` が EEXIST、握りつぶす（lock.ts:71-73）。
13. （その後）`UnlinkSide(p1)` — side1 を unlink し、gen2 の唯一の inode が消える（lock.ts:75）。p2 の解放 CAS（:129）は gen3 を読んで何も消せず、p2 と p3 は最後まで並行して fn() を走らせる。

手順 14 で不変条件は既に破れる。手順 15-17 は、その後の損失が回復不能になること（p2 の lock ファイルが消え、解放時の CAS も p2 の所有権を取り戻せない）を示すための続き。手順 13-14 の役割（触媒と 3 人目）は p1 と p2 を入れ替えても成立する。

#### なぜ 3 プロセスが必要か

2 プロセスでは、rename（:54）から link（:71）の窓に取得者を入れられない。競合するのは観測者と保持者だけで、復旧 link は必ず成功し、生きた lock は元のパスに戻る。3 人目の取得が初めて窓を埋め、EEXIST と無条件 unlink（:73-75）を到達させる。

#### 修正案（`lock-reclaim-guard-fix`、expect: hold）

取得の `open("wx")` 試行から回収の unlink までを同じガードで直列化する（例: `<lock>.guard` を `openSync(..., "wx")` で取得し、sleep 前（:147）と fn() 開始時（:126）に解放）。ガード下では観測（:136-138）と rename（:54）の間に誰も lock を作り直せないため、rename が動かすのは常に観測した stale lock そのものになり、不一致復旧経路（:70-75）に到達しなくなる。ガードは回収だけでなく取得もカバーする必要がある（回収だけだと取得の窓が残る）。ガード自身の crash 復旧（pid 生存確認）は別途必要だが、保持時間は syscall 数個分なので mtime による誤回収は事実上起こらない。

#### 現実の interleaving の起きやすさ

- 前提として crash 残りの stale lock が必要。これ自体は稀だが、一度残ると誰かが回収に成功するまで残り続ける。
- その間に 3 つのプロセスが同時に当たる必要がある。poll は 50ms 間隔（lock.ts:19, 147）なので、複数セッションの起動（session.ts:571-584）や worker の apply（learnings-worker.ts:468-471, 920-923）が同じ tick に重なれば成立する。
- さらに、p1 が `isStale`（:138）と `renameSync`（:54）の間（連続する数 µs の同期コード）で deschedule され、その間に p2 が回収と取得を完了し、p1 の rename から link までの窓（:54→:71 の 3 syscall 分）に p3 の取得が入ること。3 つ以上の runnable なプロセスがあれば ms 単位のスケジューリング遅延は日常的だが、3 つの狭い窓が直列に重なる必要があるため発生頻度は低い。ただし発生すると「学びが静かに消える」だけで検知は困難で、ガード 1 つの修正で閉じられる。
