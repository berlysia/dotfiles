# ja-corpus: japanese-check の検出の判定記録

japanese-check が出した検出を人が読み、直す必要があったかを判定した記録である。対象は語の一覧（`home/dot_local/share/japanese-check/data/words.json`）の項目と lint の規則である。項目と規則ごとに適合率を出し、tier の決まりに合っているかを確かめる。

## ファイル

- `judgements.jsonl`: 1 行に 1 件の判定を書く。文書の本文（行の全文や抜粋）は持たない
- `meta.json`: 判定した文書を読む commit、記録した日、標本の取り方、判定者の数
- `precision.mjs`: 適合率の表を出す `report` と、記録の位置を確かめる `verify` を持つ

## 判定の欄

| 欄               | 意味                                                                                         |
| ---------------- | -------------------------------------------------------------------------------------------- |
| `path`           | 文書のパス。リポジトリの root からの相対で書く                                               |
| `line`、`column` | 検出の位置。どちらも 1 から数える。column は UTF-16 の単位で数える                           |
| `rule`           | 検出した規則の名前。hook が知らせる語（action が fix の項目）は `translationese-scan` と書く |
| `word`           | words.json の項目の `word`。lint の規則の検出では `null`                                     |
| `surface`        | 検出された表層形（「足し」など）。long-sentence では文の先頭 6 字だけを書く                  |
| `verdict`        | `a` は読む人が止まる、`b` は直す必要がない、`c` はどちらとも言えない                         |

適合率は a の数を標本の数で割った値である。c も分母に入る。

## 標本の取り方と限界

- 20 本の文書に japanese-check をかけ、規則ごとに無作為に最大 20 件を抜いた（種 20261113）。hook が知らせる語は 11 件をすべて判定した
- 語ごとには層別していない。語ごとの標本の数は偶然に決まった
- 判定者は 1 人である。判定が b に寄っている可能性がある
- long-sentence は、数え方を変えた後の japanese-check でも検出される 1 件だけを残した。変える前に判定した残りの 19 件は、今の規則の判定にならないので記録から外した

## tier を変えるときの決まり

`node tests/ja-corpus/precision.mjs report` が項目ごとに判定を出す。

| 標本      | 適合率   | tier             | 判定                                                             |
| --------- | -------- | ---------------- | ---------------------------------------------------------------- |
| 1 件以上  | —        | warn             | `named`。利用者が直すと決めた語なので、tier を変える対象にしない |
| 10 件以上 | 50% 未満 | candidate        | `violation`。off にする                                          |
| 10 件以上 | 50% 未満 | off              | `ok`                                                             |
| 10 件以上 | 50% 以上 | candidate        | `ok`                                                             |
| 10 件以上 | 50% 以上 | off              | `review`。出す側に戻せるかを見直す                               |
| 1〜9 件   | —        | candidate か off | `unmeasured`                                                     |

- tier を変えてよいのは、標本が 10 件以上の項目だけである
- `violation` が 1 件でもあれば、report は終了コード 1 で終わる。unit テストも同じ判定で落ちる
- 標本が 0 件の項目は表に出さず、件数だけを末尾に出す

## 判定を足す手順

1. 判定する文書を commit し、その commit を `meta.json` の `commit` にする。違う commit の文書を混ぜるときは、記録を分ける
2. 検出を読み、1 件ごとに `judgements.jsonl` へ 1 行を足す。本文は書き写さない
3. `node tests/ja-corpus/precision.mjs verify` を実行する。git から文書を読み、各行の位置に `surface` があるかを確かめる。ずれが 0 件になるまで直す
4. `node tests/ja-corpus/precision.mjs report` で表を読み、上の決まりに従って words.json の `tier` を直す
