# ADR-0070: reviewer と実装の比較の結果で、Go の委譲先と追加の reviewer を決め直す

Go Luna を追加の reviewer にする仕組みを外し、route が勧める Go の委譲先を DeepSeek（effort high）だけにする。根拠は、2026-11 の reviewer と実装の比較である。

## Status

accepted (2026-11-05)

## Context

新規にした理由: Go Luna の追加の reviewer と、DeepSeek の登録と、PR #581 の並びには ADR が無かった。ADR-0065 と ADR-0067 の決定を部分的に置き換えるので、比較の結果と合わせて 1 本にまとめる。

2026-11-03 から 11-05 にかけて、Document Workflow の reviewer と実装の委譲先に、どのモデルをどう使うかを比べた。

それまでの経緯には ADR が無いものがある。

- Go Luna を追加の reviewer にする仕組みは、commit bbfe46e0 で入った。route の review の出力に `追加:` の 1 行を出し、メインループが Go Luna を 1 名足して起動する。
- DeepSeek 4.1 Flash の Go 版は、commit 308de4c3 で委譲先の表に足した。
- PR #581 で、route が勧める Go の委譲先を GLM 5.3 Flash と DeepSeek にした（GLM が先）。

比べた内容と結果は次のとおり。条件ごとに 1〜2 回しか流しておらず、揺れは測っていない。

- レビュー: 3 つの文書を各条件 2 回ずつレビューさせ、出どころを伏せて Opus に指摘の真偽を判定させた。本物の指摘のうち拾えた割合（3 文書の平均）は次のとおり。
  - sonnet: 50%
  - Codex Luna max: 25%
  - Go Luna max: 23%
  - Go DeepSeek high: 27%
  - Go GLM high: 22%
  - Codex Terra high: 13%
  - Codex Terra xhigh: 15%
- 欠陥を 3 つ仕込んだ plan のレビューでは、どの条件も 3 つとも見つけ、差が出なかった。
- 実装: 2 つの PR（#573、#572）の plan を、merge の前の commit から各条件に 1 回ずつ実装させ、merge 後のテストに差し替えて流した。手直しが要らなかったのは次の条件である。
  - sonnet
  - Codex Luna max
  - Codex Terra high
  - Go DeepSeek high
- 実装で手直しが要ったのは次の 2 つである。
  - Go Luna max: 2 題とも、自分で書いたテストの誤りか整形が残った。
  - Go GLM high: #572 で、plan のテストケースに反する欠陥が 1 件あった。
- Go の委譲先はシェルを持たないので、テストも formatter も流せない。Go Luna と GLM の手直しの多くは、この条件から来ている見込みが高い。

結果を見て、利用者は次のように決めた（2026-11-05）。

> 「Luna の追加、やめる」「DeepSeek high、使う」「GLM high、やめる」「effort、それで」

最後の「effort、それで」は、GLM と DeepSeek の effort を high にする、という提案への返事である。

## Decision

- **K1: Go Luna を追加の reviewer にしない。仕組みごと外す。**
  - Go Luna の行の `reviewOk` を false にし、route の `追加:` の行を出す処理を消す。
  - reviewer の入口から executor `opencode` を外す。`reviewer-opencode-run.ts` を消し、logic-validator は `executor:` の値が `codex` 以外の依頼をレビューせずに失敗として返す。
  - `reviewOk` の欄は、行の属性として残す。すべての行が false になり、ADR-0067 K7 の「review は常に closed」と表が一致する。
  - Go Luna の行そのものは残す。古い記録を表示し、offload を手で使えるようにするためである。
- **K2: route が勧める Go の委譲先は DeepSeek だけにする。**
  - GLM 5.3 Flash の行は表に残すが、route は勧めない。
  - `KNOWN_MODELS` は変えない（ADR-0068 と同じく、古い記録を表示するため）。
- **K3: DeepSeek は effort high で起動し、high の記録だけを数える。**
  - DeepSeek の行に offload の `--variant` に渡す値を持たせ、route が出す起動の行に `--variant high` を付ける。
  - 記録の照合に `match.effort: high` を使う（ADR-0064 と同じ仕組み）。これまでの DeepSeek の記録は effort が unknown なので、その行の集計に入らない。どれも比較のための行で、集計から外してある。

この ADR は、ADR-0065 K4（Go の委譲先を kimi と GLM から始める）と、ADR-0067 K7（review は常に closed）の今の扱いを置き換える。ADR-0067 K7 は、bbfe46e0 で Go Luna の追加を入れたときから実際と合っていなかった。

### 決定しないこと

Go のモデルを OpenCode 以外のハーネス（シェルを使えるもの）で動かすかは、ここでは決めない。Codex Terra の effort（high と medium）をどちらにするかも決めない。どちらも今回の比較では回数が足りない。

## 却下した代替案

- **値だけ変え、追加の reviewer の仕組みは残す。** 差分は数行で済む。しかし、受ける model が無いまま、入口、route の分岐、手順の文書、テストが残る。使う予定の無い経路を残さない方針に合わないので採らなかった。戻すときは bbfe46e0 とこの変更を revert すればよい。
- **Go Luna の reviewer を、別の effort で続ける。** 比べたのは max だけで、ほかの effort は試していない。続けるかどうかは、比較の数字を見た利用者が決めた。

## Consequences

- DeepSeek の high の記録はまだ無いので、当面 route は DeepSeek を記録の無い委譲先として扱い、`失敗時:` の行に次点を付ける。
- Go の実装の委譲では、テストと formatter をメインループが流す前提が続く。OpenCode 以外のハーネスで Go のモデルを動かせるかは、別に調べる。
- `--variant high` を渡したとき、DeepSeek の推論が実際に high の effort で動くかは確かめていない。DeepSeek が普段の委譲で崩れたら、`delegation review` の記録で決め直す。
