# agent-learnings 共有の運用と残件

学びの共有は、個人の宛先で 2 台（CITRINE と BIXBITE）の運用を始めた。この文書は、今の運用の決まりと、まだ決めていないこと、測り続けることを残す。初回運用の計測値は末尾の経緯の節にある。

## 今の運用

- 個人の宛先は `personal` で、学びと feedback の両方を `github.com/berlysia/dotfiles-feedback`（private）へ送る。認証は ghtkn の auth profile で、actor は `berlysia` である（ADR-0085）。
- 設定は端末ごとに `~/.config/agent-collection/config.json` と `no-sync.json` に置き、配布物には含めない。`no-sync.json` は今は空である。
- 送信・受信・中央処理は、どれも自動では動かない。hook や cron からは呼ばない。
  - 各端末: `agent-learnings share send` で自分の inbox branch へ送り、`share receive` で catalog を取得する。エージェントも実行できる。
  - 中央処理: CITRINE で、人が端末から `share process` を実行する。宛先 repo の inbox branch をすべて処理する。どちらかの端末で send した後に実行する。
- ghtkn agent が閉じている間は、send・receive・process が認証で止まる。復旧は `ghk unlock mine` である。

### 2 台目を足す手順

1. 本体の checkout の master を進め、`chezmoi diff` で確かめてから apply する。
2. `ghtkn get` が token を返すことを確かめる（値は出さない）。
3. 設定の 2 ファイルを置く。
4. 学びのある repo ごとに、その checkout で `share migrate`（dry-run）を見てから、人が `share migrate --apply` を実行する。`--apply` は journal・outbox・cursor を一度に書くので、続く `collect` は不要である。
5. `share send` を実行し、再実行で 0 件になることを確かめる。
6. CITRINE で `share process` を実行し、新しい端末が処理した端末の行に出ることを確かめる。続けて両端末で `share receive` する。

## 決めること

- [ ] 会社の学びと feedback の宛先: repo、private であること、書き込み権限を持つ actor、認証 profile。設定するまで、会社の学びは送らない。設定するときは、`share process` が push できる同僚の inbox もすべて処理することを踏まえ、`--machine` で絞るかを決める（ADR-0086）。
- [ ] 保存先を変更したときの扱い: destination ID を変えるか、同じ ID で repo を変えて旧状態を保留するか。
- [ ] origin の無い学び（BIXBITE の `local-llm-dashboard`、15 件）は保留のままである。送らない方針を続けるかを決める。

## 測り続けること

初回は件数が少なく、増え方の傾向はまだ分からない。次を測り、末尾の経緯に日付つきで足す。

- [ ] cache の鮮度: 送信から相手の端末の `show` に出るまでの遅れは、人が process と receive を実行する間隔で決まる。実際の間隔を記録し、遅れが困ったら頻度か担当を見直す。
- [ ] tombstone の増加: catalog の `state.json` にある tombstone の件数と、週あたりの増加。
- [ ] 再送の判定情報（`processedEvents`）の増加。初回で 172 件になり、event 1 件につき 1 件増える。
- [ ] 競合と保留の発生件数。どの trigger や source で起きやすいか。

## 運用で気をつけること

- 1 回の `process` で採用するのは 100 event までである（`MAX_EVENTS_PER_RUN`、設定で緩められない）。上限で止まったときは、出力に残りの件数と `next:` の行が出るので、process をもう一度実行する（`--machine` を付けたときは同じ指定で）。
- 人の操作（`migrate --apply`・`process`・`merge --apply`）は、stdin と stdout の両方が端末のときだけ受け付ける。`| head` などで出力をパイプに流すと、人が実行しても「人が明示して実行する」で拒否される。拒否の文言はどの条件で落ちたかを示さない。
- `share status` の「保留」には、宛先を設定する前に local-only で記録した journal が出続ける。移行で置き換わった分も含まれるので、件数だけで未送信と読まない。
- receive は catalog の世代を cache に残す。初回運用の後、CITRINE の cache には 2 世代（計 2.3 MiB）が残っていた。

## 見送った欠陥

次の 2 件は、直さずに記録だけにしている。実害が出たら判断し直す。見立ては、作業した側（自分）と、事実とコードの場所だけを渡した別の reviewer（判定役）が、それぞれ書いた。

### ghtkn が無いとき、gh を入れるよう案内する

ghtkn の auth profile を設定した端末で `ghtkn` が PATH に無いと、失敗は `gh-missing` に分類される（`lib/agent-collection/auth.ts` の `classifyGhtknFailure`）。この分類の案内は「gh をインストールする」である（`lib/dotfiles-feedback/constants.ts`）。

- 自分の見立て: 最悪の場合、gh はあるのに gh を入れるよう案内され、復旧が遅れる。起きるのは ghtkn を入れていない端末に設定を置いたときで、新しい端末の初回設定に限られるので、通常の使い方で 100 回に 1 回未満と見積もる。
- 判定役の見立て: 最悪の場合、誤った案内に従っても共有が止まったまま原因に気づけない。起きるのは mise を入れていない新しい端末や PATH が崩れたときで、通常の使い方で 200 回に 1 回未満と見積もる。
- 戻せない・気づけない: 非該当。共有が止まったことは案内の行で表に出て、ghtkn を入れれば直る。
- 深刻度: 非該当。データの損失や漏えいは無く、ほかの作業は進められる。
- 頻度: 非該当。両端末とも mise で ghtkn を入れてある。

### ロック中の ghtkn で SessionStart が遅れる

ghtkn agent がロックされていても、token の取得は `ghtkn get` を起動する。timeout は 2000 ms である（`lib/agent-collection/ghtkn.ts`）。feedback の経路は、送るものか取るものがあるときだけ token を取る。この遅れは測っていない。

- 自分の見立て: 最悪の場合、SessionStart が最大 2 秒遅れる。起きるのはロック中に未送の feedback があるときで、通常の使い方で 50 回に 1 回程度と見積もる。
- 判定役の見立て: 最悪の場合、毎回最大 2 秒遅れ、timeout で共有が見送られる。ロック中の開始は 20〜50 回に 1 回で、そのうち対象があるのは半分以下なので、100 回に 1 回程度と見積もる（観察 1 回からの粗い推定）。
- 戻せない・気づけない: 非該当。遅れは体感でき、共有は次の実行で再試行される。
- 深刻度: 非該当。遅れは最大 2 秒で、作業は止まらない。
- 頻度: 非該当。ロック中であることと、送るものがあることが重なる必要がある。

## 制限として残すこと

- VM から抽出した feedback の由来は現状では特定できず、保留のままである。会社の VM の feedback が自動で送られる、とは約束しない。由来を復元できない項目は個人宛にも送らない。
- 撤回しても remote の履歴から本文は消えない。tombstone と再送の判定情報は自動削除せず、増え続ける分は将来の形式移行で扱う。
- 元のローカル store は残るが、`.state`、transcript、無関係なローカル Git の履歴は送らない。過去の送信履歴を後から消す手段は無い。

## 経緯

### 2026-11-12 初回運用

個人の宛先で、2 台の初回移行・送信・中央処理・受信を行った。時間は `time` の real である。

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

- 採用は 172 件で、conflict・rejected・deferred はどれも 0 件だった。tombstone と alias も 0 件だった。
- 最新の catalog の世代は 346 ファイル、1.4 MiB で、`state.json` は 58 KiB だった。上限の 16 MiB には遠い。
- 両端末で、相手の端末で書いた学びが `show --destination=personal` と `show --grep` に出た。宛先のある repo の注入は、ローカルの repo 節の代わりに共有の有効ビューを出した。
- 両端末にある torifune の学び（各 6 件）は、見出しの重複なく 12 件になった。
- 2 回目の `migrate` の dry-run は、10 repo すべてで候補 0 件だった。

### 2026-11-13 cpk の追加移行

- 初回運用で見落とした BIXBITE の `~/workspace/CPK` で、cpk の 2 件を移行して送った。送信は 9.16 s、process は 2 件の採用で 12.5 s だった。
- 送信の前に、BIXBITE の ghtkn agent がロックされていた。send は `credentials-locked` と `next: ghk unlock mine` を出して止まり、解除の後に送れた。
- 共有の entry は 174 件になり、両端末の `show --destination=personal` に cpk の 2 件が出た。
