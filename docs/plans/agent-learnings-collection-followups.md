# agent-learnings 共有の運用と残件

学びの共有は、個人用の宛先で 2 台（CITRINE と BIXBITE）の運用を開始した。この文書では、現在の運用ルール、未決事項、および継続的に計測する項目を記録する。初回運用の計測値は末尾の「経緯」節に記載している。

## 今の運用

- 個人用の宛先は `personal` とし、学びと feedback の両方を `github.com/berlysia/dotfiles-feedback`（private）へ送信する。認証は ghtkn の auth profile を使用し、actor は `berlysia` である（ADR-0085）。
- 設定は端末ごとに `~/.config/agent-collection/config.json` と `no-sync.json` に配置し、配布物には含めない。現在 `no-sync.json` は空である。
- 送信・受信・中央処理は SessionStart（30 分間隔）と SessionEnd の hook が `share sync` として detached で起動する。cron や常駐ワーカーは使わない。sync 中の `process` は人の判定を外す（2026-12-06 の利用者の判断）。
  - 各端末: `agent-learnings share send` で自身の inbox branch へ送信し、`share receive` で catalog を取得する。エージェントからも実行できる。
  - 中央処理: CITRINE で、人間が端末から `share process` を実行する。宛先 repo の inbox branch をすべて処理する。いずれかの端末で send した後に実行する。
- ghtkn agent がロックされている間は、send・receive・process が認証エラーで停止する。復旧手順は `keys gh unlock mine` である。

### 2 台目を足す手順

1. 本体の checkout の master を更新し、`chezmoi diff` で差分を確認してから apply する。
2. `ghtkn get` が token を返すことを確認する（値は出力しない）。
3. 設定ファイル 2 つを配置する。
4. 学びのある repo ごとに、その checkout で `share migrate`（dry-run）の結果を確認してから、人間が `share migrate --apply` を実行する。`--apply` は journal・outbox・cursor を一度に書き込むため、続く `collect` は不要である。
5. `share send` を実行し、再実行時に 0 件になることを確認する。
6. CITRINE で `share process` を実行し、新しい端末が処理済み端末の行に出力されることを確認する。続けて両端末で `share receive` を実行する。

## 決めること

- [ ] 会社の学びと feedback の宛先: 対象 repo、private 設定、書き込み権限を持つ actor、認証 profile を決定する。設定が完了するまで会社の学びは送信しない。設定時には、`share process` が push 可能な同僚の inbox もすべて処理する仕様を踏まえ、`--machine` で絞り込むかを決める（ADR-0086）。
- [ ] 保存先を変更したときの扱い: destination ID を変更するか、同じ ID のまま repo を変更して旧状態を保留するかを決める。
- [ ] origin のない学び（BIXBITE の `local-llm-dashboard`、15 件）は保留のままである。送信しない方針を継続するかを決める。

## 測り続けること

初回は件数が少なく、増加傾向はまだ把握できない。次の項目を計測し、末尾の「経緯」に日付つきで追記する。

- [ ] cache の鮮度: 送信から相手端末の `show` に反映されるまでの遅延は、人間が process と receive を実行する間隔に依存する。実際の間隔を記録し、遅延が問題になれば頻度や担当を見直す。
- [ ] tombstone の増加: catalog の `state.json` に含まれる tombstone の件数と、週あたりの増加数。
- [ ] 再送の判定情報（`processedEvents`）の増加: 初回で 172 件となり、event 1 件につき 1 件増加する。
- [ ] 競合と保留の発生件数: どの trigger や source で発生しやすいかを記録する。

## 運用で気をつけること

- 1 回の `process` で採用する上限は 100 event である（`MAX_EVENTS_PER_RUN`、設定で緩和できない）。上限で停止した場合は、出力に残りの件数と `next:` 行が表示されるため、`process` を再実行する（`--machine` を指定した場合は同じ指定で実行する）。
- 人間向けの操作（`migrate --apply`・`process`・`merge --apply`）は、stdin と stdout の両方が端末である場合のみ受け付ける。`| head` などで出力をパイプに渡すと、人間が実行しても「人が明示して実行する」として拒否される。拒否時のメッセージは、どの条件で落ちたかを示さない。
- `share status` の「保留」には、宛先を設定する前に local-only で記録した journal が表示され続ける。移行で置き換わった分も含まれるため、件数だけで未送信と判断しない。
- receive は catalog の世代を cache に保持する。初回運用後、CITRINE の cache には 2 世代（計 2.3 MiB）が残っていた。

## 見送った欠陥

次の 2 件は修正を見送り、記録のみ残している。実害が発生した時点で再判断する。見立ては、作業担当者（自身）と、事実とコード箇所のみを渡した別の reviewer（判定役）がそれぞれ記述した。

### ghtkn が無いとき、gh を入れるよう案内する

ghtkn の auth profile を設定した端末で `ghtkn` が PATH に存在しないと、失敗は `gh-missing` に分類される（`lib/agent-collection/auth.ts` の `classifyGhtknFailure`）。この分類の案内は「gh をインストールする」である（`lib/dotfiles-feedback/constants.ts`）。

- 自身の見立て: 最悪の場合、gh が存在するにもかかわらず gh のインストールを案内され、復旧が遅れる。発生するのは ghtkn 未導入の端末に設定を配置した場合であり、新しい端末の初回設定に限られるため、通常の利用で 100 回に 1 回未満と見積もる。
- 判定役の見立て: 最悪の場合、誤った案内に従っても共有が停止したまま原因に気づけない。発生するのは mise 未導入の新しい端末や PATH が破損した場合であり、通常の利用で 200 回に 1 回未満と見積もる。
- 戻せない・気づけない: 非該当。共有が停止したことは案内行として出力され、ghtkn を導入すれば解消する。
- 深刻度: 非該当。データの損失や漏えいはなく、ほかの作業は継続できる。
- 頻度: 非該当。両端末とも mise で ghtkn を導入済みである。

### ロック中の ghtkn で SessionStart が遅れる

ghtkn agent がロックされていても、token 取得時に `ghtkn get` が起動される。timeout は 2000 ms である（`lib/agent-collection/ghtkn.ts`）。feedback 経路では、送信対象または取得対象がある場合のみ token を取得する。この遅延は実測していない。

- 自身の見立て: 最悪の場合、SessionStart が最大 2 秒遅延する。発生するのはロック中に未送信の feedback がある場合であり、通常の利用で 50 回に 1 回程度と見積もる。
- 判定役の見立て: 最悪の場合、毎回最大 2 秒遅延し、timeout で共有が見送られる。ロック中の起動は 20〜50 回に 1 回で、そのうち対象があるのは半分以下のため、100 回に 1 回程度と見積もる（観察 1 回からの粗い推定）。
- 戻せない・気づけない: 非該当。遅延は体感でき、共有は次回実行時に再試行される。
- 深刻度: 非該当。遅延は最大 2 秒にとどまり、作業は停止しない。
- 頻度: 非該当。ロック中であることと送信対象があることが重なる必要がある。

## 制限として残すこと

- VM から抽出した feedback の由来は現状では特定できないため、保留のままにする。会社の VM の feedback が自動送信されることは保証しない。由来を復元できない項目は個人宛にも送信しない。
- 撤回しても remote の履歴から本文は削除されない。tombstone と再送の判定情報は自動削除せず、増加し続ける分は将来の形式移行で対応する。
- 元のローカル store は残るが、`.state`、transcript、無関係なローカル Git 履歴は送信しない。過去の送信履歴を後から削除する手段はない。

## 経緯

### 2026-11-12 初回運用

個人用の宛先で、2 台の初回移行・送信・中央処理・受信を実施した。所要時間は `time` の real 値である。

| 操作                  | 端末    | 件数           | 所要時間     |
| --------------------- | ------- | -------------- | ------------ |
| `migrate --apply`     | CITRINE | 3 repo、32 件  | 未計測       |
| `migrate --apply`     | BIXBITE | 7 repo、140 件 | 未計測       |
| `send`                | CITRINE | 32 件          | 6.48 s       |
| `send`                | BIXBITE | 140 件         | 5.84 s       |
| `send` の再実行       | 両方    | 0 件           | 0.03〜0.07 s |
| `process`（1 回目）   | CITRINE | 100 件採用     | 12.3 s       |
| `process`（2 回目）   | CITRINE | 72 件採用      | 13.3 s       |
| `receive`（初回）     | BIXBITE | 172 件         | 3.62 s       |
| `receive`（変更なし） | 両方    | 0 件           | 2.6〜3.1 s   |

- 採用は 172 件であり、conflict・rejected・deferred はいずれも 0 件だった。tombstone と alias も 0 件だった。
- 最新の catalog 世代は 346 ファイル・1.4 MiB で、`state.json` は 58 KiB だった。上限の 16 MiB に対して十分な余裕がある。
- 両端末で、相手端末が記録した学びが `show --destination=personal` と `show --grep` に表示された。宛先のある repo への注入では、ローカルの repo 節の代わりに共有の有効ビューが出力された。
- 両端末に存在した torifune の学び（各 6 件）は、見出しが重複することなく 12 件に統合された。
- 2 回目の `migrate` の dry-run では、10 repo すべてで候補が 0 件だった。

### 2026-11-13 cpk の追加移行

- 初回運用で見落としていた BIXBITE の `~/workspace/CPK` について、cpk の 2 件を移行して送信した。送信は 9.16 s、process は 2 件採用で 12.5 s だった。
- 送信前、BIXBITE の ghtkn agent がロックされていた。send は `credentials-locked` と `next: keys gh unlock mine` を出力して停止し、ロック解除後に送信できた。
- 共有の entry は 174 件となり、両端末の `show --destination=personal` に cpk の 2 件が表示された。
