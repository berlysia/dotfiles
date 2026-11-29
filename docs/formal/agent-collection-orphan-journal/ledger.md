# 形式検査の台帳: agent-collection-orphan-journal

- manifest: docs/formal/agent-collection-orphan-journal/formal.json
- 作った日: 2026-11-29

## 実装の主張

| 主張                                                                                                                                                    | file:line                                                                                                                                | check id                      | 対象外                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------ |
| repo の学び変更は、body を書く前に journal を work tree へ durable に置く（temp + fsync + rename）                                                      | home/dot_claude/hooks/lib/agent-collection/journal.ts:683-710, 707、186-241, 206-224                                                     | orphan-journal-commit-finding | rename 前の中途状態（`.tmp.<pid>.<rand>` が残る crash）は別 topic。下の「対象外」を参照                      |
| 呼出側は journal → body → commit の順で進む（worker）                                                                                                   | home/dot_claude/scripts/learnings-worker.ts:637-664、490-506                                                                             | orphan-journal-commit-finding | commit 失敗時の戻り値は worker では見ていない（501）。body と journal は揃っているので本件の対象外           |
| 呼出側は journal → body → commit の順で進む（CLI add / remove）                                                                                         | home/dot_claude/hooks/cli/learnings.ts:1532-1559、2123-2154                                                                              | orphan-journal-commit-finding | 他のサブコマンド（update / promote / rekey 等）も同型                                                        |
| 呼出側は journal → body → commit の順で進む（inbox apply）                                                                                              | home/dot_claude/hooks/lib/agent-learnings/core/inbox.ts:513-552                                                                          | orphan-journal-commit-finding | `applied > 0` のときだけ commit する（546）                                                                  |
| journal を捨てるのは body 書き込みが **catch された** ときだけ。SIGKILL では catch が走らない                                                           | journal.ts:712-728、home/dot_claude/hooks/lib/agent-learnings/core/store.ts:592-603、learnings.ts:1555-1557、learnings-worker.ts:651-660 | orphan-journal-commit-finding | body 書き込み前の crash は `discardJournalTransactions` の対象にならない                                     |
| commit は `git add -A -- .` で work tree の全ファイルを stage する。`collection-journal/` は ignore されない（store の `.gitignore` は `.state/` だけ） | store.ts:149-168, 156、215-224                                                                                                           | orphan-journal-commit-finding | `initStore` の初回 commit（225-233）は新規 store なので orphan を持たない。git の index と HEAD の差は対象外 |
| 未確定 journal の回収 sweep は無い。`uncommitted` を計算しているが使っていない（grep で 1021 行のみ）                                                   | journal.ts:1021-1023、1154-1189                                                                                                          | orphan-journal-commit-finding | 同一 identity の retry だけは reuse する（1154-1189）。別 localId の次の変更は reuse しない                  |
| store の変更は PID lock file で直列化される。crash した PID は ESRCH で stale になり、次のプロセスが奪える                                              | home/dot_claude/hooks/lib/agent-learnings/core/lock.ts:28-43、46-77、100-149                                                             | orphan-journal-commit-finding | 10 分を超えて生きている holder の stale 判定（34）は対象外。下の「対象外」を参照                             |
| collect は journal の commit を `git log -- collection-journal` で列挙し、payload を **その commit の** `repos/<repo>.md` から読む                      | home/dot_claude/hooks/lib/agent-collection/collect-local.ts:146-224、737-753                                                             | orphan-journal-commit-finding | merge 履歴（165-174）は対象外                                                                                |
| payload が無い / hash が違う journal は `hold` になり、destination+machine+repo の barrier が以後の event を止める。cursor は配送時だけ進む             | collect-local.ts:598-609、516-527、724、234-252                                                                                          | orphan-journal-commit-finding | `held` の報告（352-360 の `scan.held`）は別経路。ここで問題にするのは payload 由来の保留                     |
| 修正案: lock の内側で、body に一致する未確定 journal はその body で先に commit し、一致しないものは `discardJournalEntry` で消す                        | journal.ts:713-728、946-976、628-670、store.ts:149-168                                                                                   | orphan-journal-commit-fixed   | commit 失敗時の再試行は対象外。sweep は変更の冒頭で 1 回だけ行う前提                                         |

## 機械検査の結果

<!-- check: orphan-journal-commit-finding -->

- 日付: 2026-11-29
- verdict: violate（role finding）
- 実コードを壊す確認: N/A。finding は現行の実装の反例であり、修正していないため壊す対象の性質がない。

修正案のモデル（`*Fixed.tla`）は、実装していない変更を表す。covers を持つ contract として置くと実装を修正済みと申告することになるため、昇格するときに外した。扱いは `docs/plans/formal-concurrency-deferred.md` にある。

## 確認質問

| 質問 id           | check id                      | 問い                                                                                                                                                                                                                                    | 答え   |
| ----------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| q-orphan-recovery | orphan-journal-commit-finding | crash で work tree に残った journal を、次の変更の冒頭（lock の内側）で「body と一致するものは先に commit、一致しないものは discard」してよいか。それとも commit の stage 対象をその transaction が書いた path に限定する方向で解くか。 | 未回答 |
| q-sweep-tradeoff  | orphan-journal-commit-fixed   | 一致しない orphan を捨てると、crash した add/update の共有 event は失われる（ローカル本文だけが進む）。恒久的な保留よりはましという判断でよいか。                                                                                       | 未回答 |

## 対象外

- **temp file の残骸**: `writeFileDurable` の rename 前に crash すると `collection-journal/<uuid>.json.tmp.<pid>.<rand>` が残る。`scanJournal` は名前が `JOURNAL_FILE_PATTERN` に合わないファイルを `invalid` に入れ（journal.ts:652-656）、`captureJournalChanges` は `invalid.length > 0` で fail closed する（1018-1019）。さらに次の commit が `git add -A` でそれを commit すると、collect は `scan.held` により全体を `journal-unreadable` にする（collect-local.ts:352-360）。本 topic の不変条件とは別なので、別 topic の候補として残す。
- **remove の phantom withdraw**: crash した journal が remove（`ver = 0`）だと、commit の body には entry が残る。collect は remove では payload を読まず（592-598）、`expected.kind === "revision"` なら withdraw を作る（594）。本モデルは add だけを実行するが、不変条件 `body[j.id] = j.ver` は `ver = 0` で同じ形になる。実害の向き（保留ではなく誤った撤回）が違うので、finding の witness には使っていない。
- **stale lock の奪取**: `isStale` は mtime が 10 分を超えると PID の生死を見ずに stale とする（lock.ts:34）。10 分を超える変更と、その間の別プロセスの sweep が重なると、生きている transaction の journal を消し得る。修正案は変更が 10 分未満で終わる前提（または `touchLock` を呼ぶ前提）に立つ。
- **`writeFileSyncAtomic` の truncate 窓**: body と archive は temp+rename なので atomic replace として扱った（store.ts:121-129、381-388）。読み手が rename 前のファイルを見る窓は対象外。
- **common の変更**: common は journal を作らない（store.ts:549）。common だけの変更でも `wroteFiles` で commit が走り（learnings-worker.ts:497-505）、orphan を巻き込む経路は同じだが、モデルは repo の journal を持つ変更で代表させた。
- **複数マシン / merge**: collect は merge を持ち込まれた journal を `history-forked` で拒否する（collect-local.ts:165-174）。単一マシン・線形履歴だけを模型化した。
- **update の hash**: モデルは payload を `localId -> version` の関数で表す。実装は `payloadHashOf`（journal.ts:1047-1050）で、commit の body から作った payload の hash と比較する（collect-local.ts:603-609）。version の一致は hash の一致の抽象。

## witness の予想

### 現行モデル（`orphan-journal-commit-finding` / `orphan-journal-commit-broken`、expect: violate）

TLC が見つけると予想する反例（各段は 1 アクション。`N = 2`、w1 が E1 を add、w2 が E2 を add）:

1. `Acquire(1)` — w1 が store lock を取る（lock.ts:105-117 の `openSync(lock, "wx")`。呼出は learnings.ts:1338、learnings-worker.ts:468-470、inbox.ts:564-568）。
2. `ReadBody(1)` — w1 が `repos/<repo>.md` を読む（store.ts:274-312）。E1 も E2 も無い。
3. `ReadHeadJournals(1)` — `git ls-tree -r --name-only HEAD -- collection-journal`（journal.ts:946-976、store.ts:553 から）。HEAD に journal は無い。
4. `ScanWorkJournals(1)` — `collection-journal/` を readdir して読む（journal.ts:628-670、1015 から）。空。
5. `WriteJournal(1)` — E1 の journal を temp + fsync + rename で置く（journal.ts:1109-1117 → 683-710 → 707 → 206-224）。この時点で journal は durable、body はまだ E1 を持たない。
6. `Crash(1)` — SIGKILL / OOM / 停電。catch は走らないので `discardJournalEntry`（journal.ts:712-728）も `discardJournalTransactions`（store.ts:592-603）も呼ばれない。lock file は残るが PID は死んでいる。
7. `Acquire(2)` — w2 が lock を取る。死んだ PID は `process.kill(pid, 0)` が ESRCH を返すので stale と判定され、`stealIfStale` で奪える（lock.ts:28-43、46-77）。
8. `ReadBody(2)` — w2 が body を読む。E1 は無いまま。
9. `ReadHeadJournals(2)` — HEAD に E1 の journal は無い（commit されていない）。
10. `ScanWorkJournals(2)` — work tree の E1 journal は見えるが、`captureJournalChanges` は同一 identity（machine・repoKey・localId・operation・payloadHash・move・route）の retry しか reuse しない（journal.ts:1154-1189）。E2 は別 localId なので reuse せず、捨てもしない。
11. `WriteJournal(2)` — E2 の journal を置く（同じ経路）。
12. `WriteBody(2)` — archive を先に書き（store.ts:401-410、377-389）、body を temp + rename で置く（314-336、121-129）。body は E2 だけを持ち、E1 を持たない。
13. `Commit(2)` — `git add -A -- .`（store.ts:156）が E1 と E2 の両 journal を stage し、`git commit`（161-163）が「E1 を持たない body」と一緒に記録する。この commit で `CommittedJournalMatchesBody` が偽になる: E1 の journal は `ver = 1` を主張するが、同じ commit の body では `body[E1] = 0`。

モデルはここで止まる。実装ではこの後 collect が走る:

14. `collectLocal` は `git log --reverse --format=%H -- collection-journal` でその commit を見つけ（collect-local.ts:146-163）、journal を取り出す（178-221）。
15. `readPayload` は `git show <commit>:repos/<repo>.md` を読み（737-753）、E1 が無いので `payload === null`。`hold("payload-missing")` になり（598-602）、`barriers.add(destination, machine, repo)` が立つ（516-527）。
16. この entry では cursor を進めない（724 は配送後にだけ呼ばれる）。次の run も同じ commit を先頭から走査し、同じ barrier を立て直す。bad commit は履歴から消えないので、その destination+machine+repo の以後の event は永久に `blocked-by-earlier-held` になる（517-522）。

update が crash した場合は 15 が `payload-hash-mismatch`（603-609）になるだけで、同じ barrier に落ちる。remove が crash した場合は 15 が withdraw を作る側になる（592-598、594）。

### 修正モデル（`orphan-journal-commit-fixed`、expect: hold）

`Recover(p)` が `ReadBody` / `ReadHeadJournals` / `ScanWorkJournals` の後、`WriteJournal` の前に走る。`recovered = {j ∈ journal : body[j.id] = j.ver}` だけを残し、残りを捨てる。残した journal はその body と一致するので、その body で先に commit したことにして `headJournal` へ移す。上の trace では:

- 6 の後、w2 の `Recover(2)` で body は E1 を持たないので `recovered = {}`。E1 の orphan は `journal` から消える。
- 11 で w2 が E2 の journal を置き、12 で body を E2 にする。13 の `newJournals = {E2}` は body と一致する。`bad` は立たない。

crash が body の rename 後（pc = "body"）なら、`Recover` は E1 の journal を `recovered` に入れ、現在の body（E1 = 1）で先に commit する。その後の w2 の変更は E2 だけなので、この commit は一致したまま。同じ entry を続けて update する場合も、回収した journal は「その時点の body」で commit 済みなので、後の update の journal とは別の commit になり、それぞれの commit の body と一致する。`Commit` が stage するのは `journal \ headJournal` だけになり、`Recover` の後はそれが現在の transaction の journal だけになる。

### 現実の interleaving の起きやすさ

- **窓**: journal の durable rename（journal.ts:707。file と directory を fsync する 206-224）から body の rename（store.ts:127-128）まで。間に `appendToArchive` の archive 読み・mkdir・temp+rename+fsync（store.ts:377-389、407）が入る。通常は数 ms、ディスクが混んでいれば数十 ms。journal は fsync 済みなのに body の `writeFileSyncAtomic` は fsync しない（store.ts:121-129）ので、停電では body の rename が済んでいても body だけが失われ、journal が残り得る。窓は rename の瞬間よりさらに広い。
- **引き金**: SIGKILL / OOM / 電源断 / スリープ中の強制終了。CLI の Ctrl-C も既定の SIGINT 終了で catch されないので同じ。worker は detached なので hook の timeout では死なないが、OOM killer や再起動では死ぬ。1 操作あたりの確率は窓の短さから低い（桁で 1e-4 以下）が、1 日に何度も add/update/remove が走り、再起動も重なるので、数か月単位では無視できない。
- **次の commit までの時間**: 次にどのセッションかで成功する learnings 変更（add/update/remove、inbox drain、worker）が走れば、その `commitStore` の `git add -A` が orphan を拾う。learnings の hook は頻繁に走るので、数分以内のことが多い。加えて、変更そのものが無くても照合（reconcile）が変われば `commitStore` が走る（learnings.ts:1392-1410）し、inbox の適用も commit する（inbox.ts:546-552）。lock は助けない: crash した holder の PID は死んでいて stale なので、次のプロセスは普通に lock を取れる。commit するのは別プロセスであり、そのプロセスは orphan の存在を知らない。
- **一度 commit されると永続**: 悪い commit は `git log` に残る。work tree の journal ファイルを後から手で消しても、collect は `git show <commit>:repos/<repo>.md` を読むので保留は消えない。履歴の書き換えかコード修正が要る。commit 前に work tree の orphan を消せば防げるが、その機会は次の変更まで数分しかない。
- **影響範囲**: barrier の key は destination + machine + repo（collect-local.ts:452-453、516-527）。その repo の共有だけが止まり、他の repo は進む。`learnings-share status` を見るまで「保留」としか出ず、静かに止まる。
- **観測される頻度**: crash 自体は稀でも、起きた後のコストが「その repo の共有が永久に止まる」なので、期待損失は大きい。とくに停電や OOM は一度に複数の store 変更を巻き込む可能性がある。
