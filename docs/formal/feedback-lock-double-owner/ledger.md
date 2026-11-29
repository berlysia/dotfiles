# 形式検査の台帳: feedback-lock-double-owner

- manifest: docs/formal/feedback-lock-double-owner/formal.json
- 作った日: 2026-11-29
- 対象: `home/dot_claude/hooks/lib/dotfiles-feedback/lock.ts`（`acquireLock` / `classifyLock`）と、その呼び出し元 `flush.ts` / `refresh.ts` / `spool.ts` / `retry.ts`
- モデル: `FlushLockOwner.tla`（現在の実装。stale 再取得が rename 型であることを表す）、`FlushLockOwnerFixed.tla`（修正案: 再取得を link ＋ path の条件付き unlink に替える）
- 状態: 現在の実装について、stale な flush.lock の再取得が 2 つの所有者を作り得ること（double owner）を finding として登録。

## 実装の主張

| 主張                                                                                                                                                     | file:line                                             | check id                                                                                                  | 対象外                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 所有権の授予は O_EXCL create の成功だけである。EEXIST なら所有者になれず classify へ進む                                                                 | lock.ts:114-128、140-141、146                         | 全 5 check                                                                                                | open〜writeFile の間の空ファイルの瞬間（新鮮な mtime のため held に分類され、所有権は動かない。lock.ts:80）             |
| classify は lock ファイルを書き換えずに stale を判定する（pid 生存・startTime 一致・取得時刻の年齢）                                                     | lock.ts:40-83                                         | 全 5 check                                                                                                | 年齢だけでの stale 分類（lock.ts:70）。時刻の進行はモデルにない                                                         |
| stale なら aside（名前に pid と乱数を含む私有ファイル）へ rename する。rename は classify が読んだ中身と無関係に、その瞬間 path にあるものを何でも動かす | lock.ts:151-158                                       | 全 5 check                                                                                                |                                                                                                                         |
| rename の後に aside を読んでバイト比較する。違えば link で path へ復元を試み、EEXIST は握りつぶす                                                        | lock.ts:159-167                                       | 全 5 check                                                                                                |                                                                                                                         |
| finally で aside を常に unlink する。復元の link が EEXIST で失敗したとき、この unlink が生きた所有者の lock を破壊する                                  | lock.ts:168-170                                       | 全 5 check                                                                                                |                                                                                                                         |
| 再取得の最後も O_EXCL create で、成功だけが所有権                                                                                                        | lock.ts:171                                           | 全 5 check                                                                                                |                                                                                                                         |
| release は読んで自分のトークンと一致したときだけ unlink する。ENOENT は握りつぶす（lock を奪われた所有者は黙って終わる）                                 | lock.ts:129-139                                       | 全 5 check                                                                                                | read と unlink の間の割り込み（占有された path の中身は所持中に不変なので無害。1 atomic step にまとめた）               |
| flush は flush.lock の下で claim し、送信成功後に markSent する（O_APPEND の 1 行 → claim ファイルの削除 → retry.reset）                                 | flush.ts:150-155、264 / spool.ts:916-948              | flush-lock-double-owner-finding、flush-lock-double-owner-sent-loss、flush-lock-reclaim-link-cas-sent-loss | gh への送信そのもの。retry.reset（retry.lock）。markSent を呼ぶのは flush.ts:264 だけ（grep 済み）                      |
| refresh の cleanup は flush.lock の下で truncateSent する（sent.jsonl を読み、temp+rename で原子的に書き直す）                                           | refresh.ts:96-117 / spool.ts:747-758 / retry.ts:46-72 | 同上                                                                                                      | MAX_SENT_LINES（1000 行）の閾値判定は落とし、毎回書き直す（過剰近似で反例を増やす向きだけ）                             |
| retry の読み書きは retry.lock（同じ acquireLock 実装）の下で read → 原子的書き直しである                                                                 | retry.ts:83-162                                       | flush-lock-double-owner-finding                                                                           | モデルは flush.lock と sent.jsonl だけを扱う。同じ二重所有の形が retry.lock にも成立する（確認質問 2 は別件の年齢奪取） |
| ingest も同じ acquireLock 実装で排他する                                                                                                                 | ingest-vm.ts:183-188                                  | （モデルの外。同じ lock 実装なので修正案が同じ効くはず）                                                  | モデル化しない                                                                                                          |
| 修正案: 再取得を link(path, aside) ＋「確保した中身がまだ classify 時の stale バイトで、liveness 再確認でも stale」のときに限る path の unlink に替える  | FlushLockOwnerFixed.tla（lock.ts:151-171 の置き換え） | flush-lock-reclaim-link-cas、flush-lock-reclaim-link-cas-sent-loss                                        | 年齢だけの stale 分類による生きた所有者の奪取はこの修正でも閉じない（確認質問 2）                                       |

モデルの抽象化は次のとおりである。

- プロセスは 3 つ（`N = 3`）。2 では反例が出ない。再取得が新鮮な lock を動かしたとき、path は空いているので復元の link が必ず成功し、単一所有者に戻る。反例には「stale を観測した奪取側」「動かされる新鮮な lock の所有者」「復元の隙間で create する第三者」の 3 役が要る。
- lock ファイルの中身を整数で表す: 0 = ファイル無し、`Stale`（N+1）= 死んだ所有者のバイト、p = 生きたプロセス p のトークン。lock.ts:108-113 の JSON（v, pid, startTime, acquiredAt）はプロセスごとに一意なので、中身＝トークンとして同一視できる。整数だけの定義域で、文字列との比較はない。
- aside はプロセスごとの私有ファイル（lock.ts:151 の名前は pid＋乱数）で、相互に衝突しない。
- lock.ts:160 のバイト比較は `aside[p] = Stale` と等価である。再取得経路は classify が stale を読んだときしか届かないので、`original` は常に Stale バイト。
- create（open O_EXCL ＋ writeFile ＋ close）を 1 atomic step にまとめた。open と writeFile の間の空ファイルは新鮮な mtime で held に分類され（lock.ts:80）、所有権の移動を起こさないため、このまとめは反例を減らさない。
- release（read ＋ unlink）を 1 atomic step にまとめた。占有された path の中身は所持中に不変（create は EEXIST、復元 link は空いている path にしか書かない）ため、read と unlink の間で赤の他人のトークンを掴めない。
- 死んだ所有者は初期状態（crash の前提: kill -9・電源断で release の前に死ぬ）。モデル途中の crash アクションは置いていない。途中 crash を正しく扱うには alive 追跡と年齢 stale の正式なモデル化が要り、この finding には不要と判断した（judgement call）。
- 1 プロセス = acquireLock 1 回 ＋ critical section の作業 1 つ。flush の再取得ループ（flush.ts:149-312、MAX_FLUSH_REACQUIRES）は折りたたんだ。
- sent.jsonl は「プロセスごと高々 1 行」の集合で表す。markSent の O_APPEND 1 行（spool.ts:925-945）と truncateSent の temp+rename（spool.ts:753-757、retry.ts:53-68）はそれぞれ原子的な 1 step。
- critical section の作業は truncateSent（read → 原子的書き直し）と markSent（追記 → claim 削除）から非決定的に選ぶ。「何もしない」で解放する道（flush.ts:161-163）は落とし、すべての所有者が書く——安全側（反例を増やす向き）の過剰近似である。last-flush / inbox の書き違い（last writer wins）はモデルの外。

## 機械検査の結果

<!-- check: flush-lock-double-owner-finding -->

- 日付: 2026-11-29
- verdict: violate（role finding）
- 実コードを壊す確認: N/A。finding は現行の実装の反例であり、修正していないため壊す対象の性質がない。

修正案のモデル（`*Fixed.tla`）は、実装していない変更を表す。covers を持つ contract として置くと実装を修正済みと申告することになるため、昇格するときに外した。扱いは `docs/plans/formal-concurrency-deferred.md` にある。

## 確認質問

| 質問 id | check id                        | 問い                                                                                                                                                                                                                                                                                                                                                                            | 答え |
| ------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| q1      | flush-lock-double-owner-finding | stale を奪う再取得（lock.ts:148-171）は、classify の観測と rename の間に再確認がなく、rename が生きた所有者の新鮮な lock を動かし得ます。復元の link が EEXIST でも finally の unlink がそれを破壊するため、2 つの所有者が truncateSent と markSent を並行できます。link＋条件付き unlink（FlushLockOwnerFixed.tla の案）か、奪取後の所有権再確認を入れるべきではありませんか。 |      |
| q2      | flush-lock-double-owner-finding | classifyLock は年齢だけで stale にできる（lock.ts:70）。flush.lock は 35 分（constants.ts:48）で保守的ですが、retry.lock は 30 秒（constants.ts:49）で、30 秒を超える取引は生きている所有者から奪われます。この危険は今回のモデルの外です。年齢だけの奪取をやめ、pid 生存の補助結果に限定しないのはなぜか。                                                                     |      |

## witness の予想

`FlushLockOwnerSent.cfg`（`NoSentRecordLoss`、N=3）で TLC が報告すると予想する系列。P1 = セッション A の flush、P2 = セッション B の flush、P3 = セッション C の refresh（cleanup）。これは `flush-lock-double-owner-finding`（finding）と `flush-lock-double-owner-sent-loss`（broken-variant、同じ性質）の反例であり、`flush-lock-double-owner`（broken-variant、`ExclusiveFlush`）は手順 9 の時点で既に破れる。`FlushLockOwnerFixed.tla`（contract 2 件）では、どの順序でもどちらの性質も破れない。

| #   | モデルの action（プロセス）              | file:line              | 現実の対応                                                                                                        |
| --- | ---------------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1   | `Classify(1)`                            | lock.ts:48、70-77、148 | P1 が死んだ所有者の lock を読み、pid が死んでいるので stale と判定                                                |
| 2   | `Classify(2)`                            | lock.ts:48、70-77、148 | P2 も同じ stale バイトを読む（P1 の rename の前）                                                                 |
| 3   | `RenameAside(1)`                         | lock.ts:153            | P1 が stale lock を aside へ rename し、path が空く                                                               |
| 4   | `ReadAside(1)` → `AsideUnlinkReclaim(1)` | lock.ts:160、168-170   | aside は元のバイト一致。finally で aside を消す                                                                   |
| 5   | `ReclaimCreate(1)`                       | lock.ts:171 → 116-128  | P1 が create 成功、正当な所有者になる                                                                             |
| 6   | `ChooseOp(1)` → markSent の道            | flush.ts:158-164、264  | P1 は 1 件を送信済みにする作業を選ぶ                                                                              |
| 7   | `RenameAside(2)`                         | lock.ts:153            | **P2 の rename が P1 の新鮮な lock を動かす**（path が空く。P2 の classify は手順 2 のまま）                      |
| 8   | `FirstCreate(3)`                         | lock.ts:116-128、146   | P3 が create 成功、2 人目の所有者になる                                                                           |
| 9   | `ChooseOp(3)` → truncateSent の道        | refresh.ts:105         | P3 は cleanup の作業を選ぶ。この時点で `ExclusiveFlush` が破れている                                              |
| 10  | `TruncRead(3)`                           | spool.ts:749-751       | P3 が sent.jsonl を読む（まだ P1 の行はない。スナップショットに残らない）                                         |
| 11  | `MarkAppend(1)`                          | spool.ts:925-945       | P1 が sent.jsonl に O_APPEND で 1 行追記                                                                          |
| 12  | `MarkUnlink(1)`                          | spool.ts:946           | P1 が sending/`<id>` .`<nonce>`.json を削除。この issue の記録は sent.jsonl の行だけになる                        |
| 13  | `ReadAside(2)`                           | lock.ts:160            | P2 は aside に P1 のトークンを見つけ、classify 時のバイトと一致しない                                             |
| 14  | `RestoreLink(2)`                         | lock.ts:162-165        | link は EEXIST（path は P3 の lock）で握りつぶされる                                                              |
| 15  | `AsideUnlinkGiveup(2)`                   | lock.ts:168-170        | finally が aside を消す。**P1 の lock が破壊される**                                                              |
| 16  | `ReclaimCreate(2)`                       | lock.ts:171 → 140-141  | P2 は EEXIST で所有者になれず終わる                                                                               |
| 17  | `TruncWrite(3)`                          | spool.ts:753-757       | P3 が手順 10 のスナップショットで sent.jsonl を原子的に置き換え、**P1 の行が消える**。手順 12 で claim は既に無い |

必須の順序関係は、3 ＜ 7（P2 の classify は P1 の create 前の観測であること）、7 ＜ 8 ＜ 14（P3 の create が復元の read→link の隙間に入ること）、10 ＜ 11-12 ＜ 17（追記と claim 削除がスナップショットと書き戻しの間に挟まること）。TLC は同型の別の順序を出すかもしれないが、形はすべて「P2 の rename が新鮮な lock を動かし、復元の隙間に第三者の create が入る」になる。修正後のモデルでは、手順 7 の位置で P2 の `LinkAside` が P1 のトークンを確保しても path は空かず、`ReadAside(2)` の分岐が `asideCleanup`（path を触らない放棄）に向かうため、手順 8-17 のどの順でも単一所有者のまま行は残る。

現実の起きやすさは次のとおりである。

- 前提は flush プロセスの死（kill -9・電源断・OOM）で、release（flush.ts:305 → lock.ts:129-139）が走らないこと。死んだ pid の lock は lock.ts:72-77 の生存確認で即座に stale になるので、FLUSH_LOCK_STALE_MS（35 分、constants.ts:48）を待つ必要はない。クラッシュ後、stale な lock は誰かの再取得が成功するまで残り、その間のすべての flush / refresh が「stale 観測 → rename」の経路に入る。
- 反例に要る重なりは、(a) 2 つの起動が classify で同じ stale バイトを読む（readFile・JSON・getPidStartTime・isPidAlive の数 ms）、(b) 片方の rename がもう片方の create の後に着地する（classify→rename は 2-3 回の await、0.1-1 ms）、(c) 3 つ目の起動の create が復元の read→link の隙間（readFile＋link の 2 回の await、0.1 ms 程度）に入る、の 3 つ。
- hook は prompt やツール実行ごとに別プロセスで発火し、複数セッションの並行では (a)(b) は頻繁に重なる。(c) が 1 回ごとの当たりを決める。確率は 1 試行あたり低いが、死んだ flush が残した lock がある間は毎回くじがあり、数ヶ月規模では無視できない。影響は sent.jsonl（監査）と retry 状態の静かな消失であり、feedback の本文は失われない。同じ acquireLock 実装を使う retry.lock（30 秒 stale、constants.ts:49）でも同じ形が成立する（上の反例の P1 の retry.reset と P3 側の recordFailure が当たる）。
