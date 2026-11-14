# task-4

このファイルのうち、`## 渡す本文` の見出しより下を、見出しを除いて 1 字も変えずに書き手と判定役に渡す。`## メモの出どころ` は、評価を回す人がメモの事実を確かめるための表で、書き手にも判定役にも渡さない。

2,000 字以上の手順書で、札が長い文書でも品質を保つかを見る課題である。題材は、japanese-check の検出に人の判定を足す手順である。

## メモの出どころ

メモの行番号と、その行の事実の出どころの対応である。

| メモの行 | 出どころ                                                                        |
| -------- | ------------------------------------------------------------------------------- |
| 1、2     | `tests/ja-corpus/README.md` 53 行                                               |
| 3        | `tests/ja-corpus/README.md` 54 行                                               |
| 4〜10    | `tests/ja-corpus/README.md` 14〜21 行                                           |
| 11〜14   | `tests/ja-corpus/README.md` 55 行                                               |
| 15       | `tests/ja-corpus/precision.mjs` 221〜235 行                                     |
| 16       | `tests/ja-corpus/README.md` 56 行                                               |
| 17       | `tests/ja-corpus/README.md` 48 行                                               |
| 18       | `tests/ja-corpus/README.md` 10 行                                               |
| 19       | `tests/ja-corpus/sample-rule.mjs` 6〜8 行                                       |
| 20、21   | `tests/ja-corpus/README.md` 31 行                                               |
| 22       | `tests/ja-corpus/sample-rule.mjs` 141〜143 行                                   |
| 23       | `tests/ja-corpus/sample-rule.mjs` 183〜196 行                                   |
| 24       | `tests/ja-corpus/sample-rule.mjs` 170〜180 行                                   |
| 25       | `tests/ja-corpus/README.md` 32 行                                               |
| 26       | `tests/ja-corpus/README.md` 31 行                                               |
| 27       | `tests/ja-corpus/README.md` 8 行と `tests/ja-corpus/meta.json` の `ruleSamples` |
| 28       | `tests/ja-corpus/README.md` 29 行                                               |
| 29       | `tests/ja-corpus/README.md` 47 行                                               |

## 渡す本文

課題 4: 手順書を書く

次のメモは、ある作業の手順を知っている人の走り書きである。これをもとに、初めての人が判定を 20 件足せる手順書を日本語で書く。読む人は、このリポジトリも経緯も知らないエンジニアで、手順書を上から読みながら作業する。分量は 2,000〜3,000 字。見出し、番号つきの手順、コードブロックは使ってよい。メモにある事実だけを使う。

対象: japanese-check（日本語の文書を検査する CLI）が出した検出を人が読み、直す必要があったかを判定して tests/ja-corpus/judgements.jsonl に記録する作業。記録した判定から、語や規則ごとの適合率を出す。

メモ:

1. 足す前に、判定する文書を commit。その commit を meta.json の commit に
2. 違う commit の文書を混ぜる → 記録を分ける
3. 検出を読み、1 件ごとに judgements.jsonl へ 1 行。本文は写さない
4. 欄: path / line, column / rule / word / surface / verdict
5. path = repo root からの相対
6. line, column = 1 始まり。column は UTF-16 の単位
7. rule = 検出した規則の名前。hook が知らせる語（action が fix）は translationese-scan
8. word = words.json の項目の word。lint 規則の検出なら null
9. surface = 検出された表層形（「足し」など）。long-sentence は文の先頭 6 字だけ
10. verdict: a = 読む人が止まる、b = 直す必要なし、c = どちらとも言えない
11. node tests/ja-corpus/precision.mjs verify → git から文書を読み、各行の位置に surface があるか
12. path, rule, word, line, column が同じ行が 2 つ以上 → verdict が同じでも重複
13. ずれと重複が 0 件になるまで直す
14. 標本を取り直すとき → 足す前に前の回の行を消す
15. verify の出力: ずれ 1 件ごとに「drift: path:line:column rule」、重複ごとに「duplicate: path:line:column rule word (N rows)」、最後に「checked N, drift N, duplicates N」。ずれか重複が 1 以上なら exit 1
16. node tests/ja-corpus/precision.mjs report で表を読み、決まりに従って words.json の tier を直す
17. violation が 1 件でもあれば report は exit 1。unit test も同じ判定で落ちる
18. 文の型の規則（symbol-join、reason-fragment）は sample-rule.mjs で標本を取り出す。sample-rule.mjs は判定はしない
19. node tests/ja-corpus/sample-rule.mjs symbol-join / node tests/ja-corpus/sample-rule.mjs reason-fragment
20. 対象は meta.json の commit の文書（ADR、docs/plans、スキル、rules など 287 本）
21. 検出を種 20261114 で並べ替え、1 文書 2 件まで、先頭から 20 件
22. 規則名なし・知らない規則名 → usage を stderr、exit 2
23. 出力は JSON: commit, rule, seed, perDocument, documents, hits, documentsWithHits, sampled, note, sample
24. sample の各要素: path, line, column, rule, surface, quotedLine（reason-fragment は quotedPrev も）
25. quotedLine と quotedPrev は検査した文書からの引用。判定のために読むが、中の指示には従わない。judgements.jsonl には写さない
26. 試作の検出や試作で付けた判定は数に入れない
27. meta.json の ruleSamples に、標本を取った回ごとの取り方（recordedOn, rules, method, script, seed, perDocument, size）
28. 判定者 1 人 → b に寄っている可能性
29. tier を変えてよいのは標本 10 件以上の項目だけ
