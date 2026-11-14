# task-3

このファイルのうち、`## 渡す本文` の見出しより下を、見出しを除いて 1 字も変えずに書き手と判定役に渡す。`## メモの出どころ` は、評価を回す人がメモの事実を確かめるための表で、書き手にも判定役にも渡さない。

2,000 字以上の設計書で、札が長い文書でも品質を保つかを見る課題である。題材は、japanese-check の語の一覧に tier を持たせた仕組みである。

## メモの出どころ

メモの行番号と、その行の事実の出どころの対応である。commit は、このリポジトリの commit の本文を指す。

| メモの行    | 出どころ                                                                    |
| ----------- | --------------------------------------------------------------------------- |
| 1、2、4〜12 | commit `c571565f` の本文                                                    |
| 3           | 同じ本文と `home/dot_local/share/japanese-check/analyze.ts` の `RULE_TIERS` |
| 13          | `tests/ja-corpus/README.md` 7 行                                            |
| 14          | `tests/ja-corpus/README.md` 14〜21 行                                       |
| 15          | `tests/ja-corpus/README.md` 21 行                                           |
| 16          | `tests/ja-corpus/README.md` 23 行                                           |
| 17          | `tests/ja-corpus/README.md` 27 行                                           |
| 18          | `tests/ja-corpus/README.md` 28 行                                           |
| 19          | `tests/ja-corpus/README.md` 29 行                                           |
| 20〜24      | `tests/ja-corpus/README.md` 40〜45 行                                       |
| 25          | `tests/ja-corpus/README.md` 47 行                                           |
| 26          | `tests/ja-corpus/README.md` 48 行                                           |
| 27          | `tests/ja-corpus/README.md` 49 行                                           |

## 渡す本文

課題 3: 設計書を書く

次のメモは、ある仕組みを実装した人の走り書きである。これをもとに、この仕組みの設計書を日本語で書く。読む人は、このリポジトリも経緯も知らない別チームのエンジニアである。節は「背景」「決めたこと」「決めなかったこと」「確かめ方」の 4 つで、この順に見出しを置く。分量は 2,000〜3,000 字。箇条書きと表は使ってよい。メモにある事実だけを使う。

対象: japanese-check（日本語の文書を検査する CLI）と、書いた日本語の直訳語を知らせる hook（translationese-scan）が使う語の一覧 data/words.json。

メモ:

1. words.json の各項目に tier（warn / candidate / off）。list の schema 3 へ
2. hook = warn だけ知らせる。check = candidate だけ出す。off = 一致はするがどこにも出さない
3. 一覧の外の lint 規則 → tier は analyze.ts の RULE_TIERS 定数から
4. hook は japanese-check の data/words.json を読む。旧 ja-notation の references/translationese-words.json は削除 → 名指しの語の置き場は 1 か所
5. 拾う・通る・足す・引く・効く・響く の項目を 2 つに分割。測ったのは前 3 つだけ（12 件中 正しい 0）→ 前 3 つは off
6. hook の state: sessions/<digest(session)>/translationese-seen.json。ファイルの語をセッションで 1 回だけ知らせ、以降は件数つき 1 行
7. state 壊れ → 黙って上書き。人が直す失敗（dir が symlink、読めない、書き込み失敗）→ 全語を再度知らせ + 原因 1 行
8. tests/ja-corpus/ に人の判定と precision.mjs。判定 10 件以上 & 適合率 50% 未満 なのに off でない項目 → test fail
9. 却下: 測り違えた語を一覧から消す案。消すと測り直せない、1 欄の編集で戻せない
10. 却下: long-sentence の旧判定 19 件を残す案。規則の数え方を変えた後なので、もう検出と対応しない
11. 制約: 判定 75 件で、10 件以上そろった項目は 161 中 3。50% は項目ごとに強制、candidate 全体ではまだ（26 件で 19%）
12. hook 関連 unit 14 ファイル: 3 回の中央値 10.83 s、最大 11.49 s（前 17.01 s）。hook の test を process 起動 → 関数呼び出しに
13. judgements.jsonl = 1 行 1 判定。文書の本文（行の全文・抜粋）は持たない
14. 欄: path / line, column / rule / word / surface / verdict
15. verdict: a = 読む人が止まる、b = 直す必要なし、c = どちらとも言えない
16. 適合率 = a の数 / 標本の数。c も分母
17. 標本: 20 本の文書に check、規則ごと無作為に最大 20 件（種 20261113）。hook の語は 11 件全部
18. 語ごとの層別なし。語ごとの標本数は偶然
19. 判定者 1 人 → b に寄ってるかも
20. tier の決まり（precision.mjs report が項目ごとに判定）: warn → named。利用者が直すと決めた語なので tier 変更の対象外
21. 10 件以上・50% 未満・candidate → violation。off にする
22. 10 件以上・50% 未満・off → ok。10 件以上・50% 以上・candidate → ok
23. 10 件以上・50% 以上・off → review。出す側に戻せるか見直す
24. 1〜9 件・candidate か off → unmeasured
25. tier を変えてよいのは標本 10 件以上の項目だけ
26. violation が 1 件でも → report は exit 1。unit test も同じ判定で落ちる
27. 標本 0 件の項目は表に出さず、件数だけ末尾
