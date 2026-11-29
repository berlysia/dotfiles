# 形式検査の台帳: feedback-pending-cap

- manifest: docs/formal/feedback-pending-cap/formal.json
- 作った日: 2026-11-29

## 実装の主張

| 主張                                                                                                                                                                                            | file:line                                                                                                                                                    | check id                                                          | 対象外                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| pending の件数を readdir で数え、上限以上なら PendingFullError を投げ、未満なら書く                                                                                                             | home/dot_claude/hooks/lib/dotfiles-feedback/spool.ts:771-782                                                                                                 | feedback-pending-cap-current / feedback-pending-cap-broken        | —                                                                                                                   |
| 上限は origin（local / vm）ごとに 50 件                                                                                                                                                         | home/dot_claude/hooks/lib/dotfiles-feedback/constants.ts:54                                                                                                  | feedback-pending-cap-current                                      | 宛先（destination）ごとの領域分割は件数の単位を変えないため同一視した                                               |
| 1 件の書込は一時ファイル + rename で原子的（部分的な JSON は見えない）                                                                                                                          | home/dot_claude/hooks/lib/dotfiles-feedback/retry.ts:46-72, spool.ts:778-782                                                                                 | feedback-pending-cap-current                                      | 複数ファイルにまたがる原子性は対象外                                                                                |
| 件数取得から rename までを覆うロックは無い（writePending は acquireLock を呼ばない）                                                                                                            | home/dot_claude/hooks/lib/dotfiles-feedback/spool.ts:760-783                                                                                                 | feedback-pending-cap-current                                      | flush.lock (flush.ts:150-154)、retry.lock (retry.ts:87-92)、ingest.lock (ingest-vm.ts:183-188) はこの区間を覆わない |
| 呼び出し元は send / approve / ingest-vm / 宛先移送で、いずれも pending 用ロックを取らない                                                                                                       | home/dot_claude/hooks/cli/dotfiles-feedback.ts:459-466, 926 / home/dot_claude/hooks/lib/dotfiles-feedback/ingest-vm.ts:537-542, 700-705 / spool.ts:1092-1095 | feedback-pending-cap-current                                      | ingest-vm は自分自身とは ingest.lock で直列化されるが、send とは直列化されない                                      |
| 現行の遷移系は PendingCap を満たさない（2 プロセスが同じ件数を見て双方が書ける）                                                                                                                | 上記すべて                                                                                                                                                   | feedback-pending-cap-current (finding)                            | —                                                                                                                   |
| pending 用の排他ロック（state/pending.lock）で件数取得・判定・rename を囲めば PendingCap が成り立つ                                                                                             | spool.ts:760-783 への追加（lock.ts:102-172 を再利用）                                                                                                        | feedback-pending-cap-fixed (contract)                             | ロック取得失敗時の待ち・再試行の設計は対象外                                                                        |
| 上限は writePending の入口でのみ検査され、pending へ戻す他の経路は検査しない（stale claim の復帰 spool.ts:900-915、retryFailed spool.ts:961-970、sortPending の held→pending spool.ts:869-870） | spool.ts:900-915, 961-970, 869-870                                                                                                                           | （未登録。今回の finding は並行実行によるゲートのすり抜けに限定） | 単一プロセスでも 50 を超え得るため、「50 以下」を hard invariant とみなすかは確認質問 Q1 で問う                     |

モデルの抽象化: `N = 2`、`MaxPending = 1` とし、49/50 と同じ形だけを検査する。`atomicWrite` は一時ファイル名がプロセスごとに一意（retry.ts:53）で、可視の `pending/` を変えるのは rename だけ（retry.ts:68）なので 1 原子動作に畳んだ。flush の claim（spool.ts:884-896）による pending → sending の移動は件数を下げるだけで、既に成立した超過を打ち消せないため省略した（超過状態を過大評価するが、取りこぼしはしない）。pending を増やし得る reclaimStale / retryFailed / sortPending は上の表のとおり別経路なので、このモデルには入れていない。

## 機械検査の結果

<!-- check: feedback-pending-cap-current -->

- 日付: 2026-11-29
- verdict: violate（role finding）
- 実コードを壊す確認: N/A。finding は現行の実装の反例であり、修正していないため壊す対象の性質がない。

修正案のモデル（`*Fixed.tla`）は、実装していないロックを表す。covers を持つ contract として置くと、実装が修正済みであると申告することになるため、昇格するときに外した。修正を見送った理由は `docs/plans/formal-concurrency-deferred.md` にある。

## 確認質問

| 質問 id | check id                     | 問い                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 答え |
| ------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| Q1      | feedback-pending-cap-current | origin ごとの pending 50 件上限は hard invariant か。hard なら、writePending の readdir（spool.ts:771-774）から上限判定（spool.ts:775）・rename（spool.ts:778-782）までを領域ルート配下の state/pending.lock で排他し（既存の acquireLock（lock.ts:102-172）を再利用、取得できなければ PendingFullError 相当の一時失敗）、あわせて pending へ戻す reclaimStale（spool.ts:900-915）・retryFailed（spool.ts:961-970）・sortPending（spool.ts:869-870）も同じロック下で件数を検査してよいか。 |      |

## witness の予想

TLC が返すはずの反例（`N = 2`, `MaxPending = 1`）。実装の 50 件上限に読み替えると括弧内。

1. `Init`: `pending = {}`、両プロセスの `pc = "start"`。
2. p1 の `Read`: p1 が `fs.readdir(pending)` を実行し、0 件を読む（実装では 49 件）。spool.ts:771-774。
3. p2 の `Read`: p2 も同じ 0 件を読む（実装では 49 件）。spool.ts:771-774。p1 の rename より前に readdir が完了している。
4. p1 の `Guard`: 古いスナップショット 0 < 1 で通過（実装では 49 < 50）。spool.ts:775。
5. p2 の `Guard`: 同じく通過。spool.ts:775。
6. p1 の `Write`: `atomicWrite` の rename で `pending/<id1>.json` が現れ、`pending = {1}`（実装では 50 件）。spool.ts:778-782, retry.ts:68。
7. p2 の `Write`: 別 id の rename で `pending = {1, 2}` になり、`Cardinality = 2 > 1`。実装では 51 件。ここで `PendingCap` 違反。

各段が実運用で到達できる理由:

- `send` はエージェントがフィードバックを送るたびに起動する（home/dot_claude/CLAUDE.md:62、home/dot_codex/AGENTS.md:70）。複数セッションが並行に走っていれば、それぞれの `send` が別プロセスとして同時に `writePending` へ入る。
- 2 と 3 の間の窓は `readdir` から `write` + `close` + `rename` までで、数十 µs〜数 ms 程度。2 つの `send` が同じミリ秒窓に重なる確率は高くない。さらに直前の件数が 49（上限の 1 つ手前）である必要があり、通常は `send` の直後に flush が走って pending が減るため、この前提は gh の認証・ネットワーク失敗で flush が進まず pending が溜まっている間に限られる。それでも並列セッション運用では試行回数が多い。
- `ingest-vm` は agent-vm のポーリングから起動し（home/dot_local/bin/executable_agent-vm:803）、`send` と同時に走り得る。ingest.lock は ingest-vm 同士しか直列化しない（ingest-vm.ts:183-188）ので、local の `send` との競合は残る。
- `approve`（cli/dotfiles-feedback.ts:926）も同じ経路でロックを取らないため、人間の承認操作と `send` が重なっても同じ窓が開く。
- 超過は flush の claim（spool.ts:884-896）で遅かれ早かれ解消するため恒久的な破壊ではないが、上限判定が意図した「50 件で止める」契約は、その瞬間に満たされない。要求そのものが「origin ごとの pending は 50 件以下」である以上、これは不変条件違反として扱う。
