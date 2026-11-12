# agent-learnings 共有の配備前確認と残件

この文書は、学びの共有を実運用へ移す前に決めること、測ることを残す。実装の検証は合成データで終えており、実データの送信・本番配備・実際の会社の保存先は未実施である。数値はまだ測っていない。未記入の項目は、対象を決めた人が埋める。

## 実装メモの残件を担当へ移す

`plan-7` などの実装メモに残った確認は、合成テストで確認できたものと、配備でしか確認できないものに分かれる。次の表で担当を決める。

| 実装メモの確認                                                         | 仮の決定                                                     | 現在の担当                                                                  |
| ---------------------------------------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------- |
| merge 後の検索・alias 解決・会社と個人の分離                           | 2 端末の merge→receive→`show --grep` で確認する              | 合成 e2e（`agent-collection-e2e.test.ts`）で確認済み。実データでの確認は未  |
| `show --grep` が会社・個人・tombstone を含む有効ビューを使う           | 既存の `show` と同じ有効ビューを使う                         | 合成 e2e で tombstone の非表示と alias 解決を確認済み。配備後の検索は未確認 |
| deferred の再評価と tombstone を含む統合の拒否                         | 共通契約の状態遷移に従う                                     | 既存の unit（reducer・merge）が担当。全体検査で確認済み                     |
| 通常の update から journal と outbox を作る                            | 本文の更新は put、common は対象外                            | 既存の unit（store・collect-local）が担当                                   |
| 未設定の personal の互換と、明示 profile の token 不在                 | 契約どおり 2 経路                                            | 既存の unit（auth）が担当                                                   |
| sourceOwner の一致と `learningsEnabled` 未設定                         | 未設定は学びの通信無効                                       | 既存の unit（routes）が担当                                                 |
| `learningsEnabled` の初期値と表示                                      | 未設定は通信無効。個人分類とは別                             | 既存の unit（routes・status）が担当。状態表示まで検査済み                   |
| 同じ personal 名でも、設定の有無で認証源を区別する                     | 明示 profile は token-env、組み込みの feedback だけ legacy   | 既存の unit（auth）が担当                                                   |
| collector の頻度・担当端末、cache の鮮度、tombstone の増加、会社の設定 | 本実装では合成データによる検証まで。実運用の設定は推定しない | この文書の配備項目（下記）                                                  |

## 決めること

次は実装では決めていない。宛先の repo 名・認証 profile・対象データを具体的に示すまで、実データは送らない。

- [ ] 個人の学びの宛先: repo（host/owner/repo）、その repo が private であること、書き込み権限を持つ actor
- [ ] 会社の学びの宛先: repo、private であること、書き込み権限を持つ actor。owner と actor が違ってよい
- [ ] 会社の feedback の宛先: `feedbackRepo` を設定するか、学びだけ共有するか。公開 repo へは昇格しない
- [ ] 宛先ごとの認証: `authProfile` の `tokenEnv` に置く環境変数名と、その値を配る方法。値を設定やログへ残さない
- [ ] `no-sync.json` に載せる source の一覧。端末ごとに置き、配布物には含めない
- [ ] collector（`process`）の担当端末と実行頻度。人が明示して実行する操作で、cron や常駐 worker は追加していない。頻度を決めるなら、その起動方法も別に決める
- [ ] 2 台目の配備手順: 設定を置く順、`migrate` と `collect --initial-import` の実行順、B の `receive` と `show` の確認
- [ ] 保存先を変更したときの扱い: destination ID を変えるか、同じ ID で repo を変えて旧状態を保留するか

## 測ること

合成テストでは、件数・転送量・所要時間・実データの傾向を測っていない。配備後に次を測り、値と測り方を残す。

- [ ] cache の鮮度: `share status` の catalog の世代と、最後に `receive` した時刻の差。何日古い cache が残りうるか
- [ ] tombstone の増加: catalog の `state.json` にある tombstone の件数と、週あたりの増加。容量上限（catalog 16MiB）に達する見込み
- [ ] 再送の判定情報（receipt と処理済み event）の増加と、1 回の `process` で扱う件数（上限 100 event）
- [ ] inbox と catalog の転送量、`send` と `process` の所要時間
- [ ] 競合と保留の発生件数。どの trigger や source で起きやすいか
- [ ] 2 台目で `show` と注入に出るまでの遅れ

## 制限として残すこと

- VM から抽出した feedback の由来は現状では特定できず、保留のままである。現在の VM の抽出は host の source を推測する resolver を作っていない。会社の VM の feedback が自動で送られる、とは約束しない。由来を復元できない項目は個人宛にも送らない。
- 撤回しても remote の履歴から本文は消えない。tombstone と再送の判定情報は自動削除せず、増え続ける分は将来の形式移行で扱う。
- 元のローカル store は残るが、`.state`、transcript、無関係なローカル Git の履歴は送らない。過去の送信履歴を後から消す手段は無い。
- 合成テストの成功は、実データの送信・本番配備・実際の 2 台での運用確認を意味しない。
