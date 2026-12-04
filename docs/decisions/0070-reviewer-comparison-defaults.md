# ADR-0070: reviewer と実装の比較の結果で、Go の委譲先と追加の reviewer を決め直す

Go Luna を追加の reviewer にする仕組みを削除し、route が勧める Go の委譲先を DeepSeek（effort high）だけにする。根拠は、2026-11 の reviewer と実装の比較である。

## Status

accepted (2026-11-05)

## Context

新規にした理由: Go Luna の追加の reviewer、DeepSeek の登録、PR berlysia/dotfiles-archive#581 の並びには ADR がなかった。ADR-0065 と ADR-0067 の決定を部分的に置き換えるため、比較の結果と合わせて 1 本にまとめる。

2026-11-03 から 11-05 にかけて、Document Workflow の reviewer と実装の委譲先に、どのモデルをどう使うかを比較した。それまでの経緯には ADR がないものがある。

- Go Luna を追加の reviewer にする仕組みは、commit bbfe46e0 で入った。route の review の出力に `追加:` の 1 行を出力し、メインループが Go Luna を 1 名追加して起動する。
- DeepSeek 4.1 Flash の Go 版は、commit 308de4c3 で委譲先テーブルに追加した。
- PR berlysia/dotfiles-archive#581 で、route が勧める Go の委譲先を GLM 5.3 Flash と DeepSeek にした（GLM が先）。

比較した内容と結果は次のとおりである。条件ごとに 1〜2 回しか実行しておらず、揺れは測っていない。

- レビュー: 3 つの文書を各条件 2 回ずつレビューさせ、出どころを伏せて Opus に指摘の真偽を判定させた。本物の指摘のうち拾えた割合（3 文書の平均）は次のとおり。
  - sonnet: 50%
  - Codex Luna max: 25%
  - Go Luna max: 23%
  - Go DeepSeek high: 27%
  - Go GLM high: 22%
  - Codex Terra high: 13%
  - Codex Terra xhigh: 15%
- 欠陥を 3 つ仕込んだ plan のレビューでは、どの条件も 3 つとも検出し、差が出なかった。
- 実装: 2 つの PR（berlysia/dotfiles-archive#573、berlysia/dotfiles-archive#572）の plan を、merge 前の commit から各条件に 1 回ずつ実装させ、merge 後のテストに差し替えて実行した。手直しが不要だったのは次の条件である。
  - sonnet
  - Codex Luna max
  - Codex Terra high
  - Go DeepSeek high
- 実装で手直しが必要だったのは次の 2 つである。
  - Go Luna max: 2 題とも、自身で書いたテストの誤りか整形が残った。
  - Go GLM high: berlysia/dotfiles-archive#572 で、plan のテストケースに反する欠陥が 1 件あった。
- Go の委譲先はシェルを持たないため、テストも formatter も実行できない。Go Luna と GLM の手直しの多くは、この条件に起因する見込みが高い。

結果を見て、ユーザーは次のように決めた（2026-11-05）。

> 「Luna の追加、やめる」「DeepSeek high、使う」「GLM high、やめる」「effort、それで」

最後の「effort、それで」は、GLM と DeepSeek の effort を high にするという提案への返答である。

## Decision

- **K1: Go Luna を追加の reviewer にしない。仕組みごと削除する。**
  - Go Luna の行の `reviewOk` を false にし、route の `追加:` の行を出力する処理を削除する。
  - reviewer の入口から executor `opencode` を除外する。`reviewer-opencode-run.ts` を削除し、logic-validator は `executor:` の値が `codex` 以外の依頼をレビューせずに失敗として返す。
  - `reviewOk` の欄は行の属性として残す。すべての行が false になり、ADR-0067 K7 の「review は常に closed」とテーブルが一致する。
  - Go Luna の行自体は残す。古い記録を表示し、offload を手動で使えるようにするためである。
- **K2: route が勧める Go の委譲先は DeepSeek だけにする。**
  - GLM 5.3 Flash の行はテーブルに残すが、route は勧めない。
  - `KNOWN_MODELS` は変更しない（ADR-0068 と同じく、古い記録を表示するため）。
- **K3: DeepSeek は effort high で起動し、high の記録だけを集計する。**
  - DeepSeek の行に offload の `--variant` に渡す値を持たせ、route が出力する起動行に `--variant high` を付ける。
  - 記録の照合に `match.effort: high` を使う（ADR-0064 と同じ仕組み）。これまでの DeepSeek の記録は effort が unknown であるため、その行の集計に入らない。いずれも比較のための行であり、集計から除外してある。

この ADR は、ADR-0065 K4（Go の委譲先を kimi と GLM から始める）と、ADR-0067 K7（review は常に closed）の現在の扱いを置き換える。ADR-0067 K7 は、bbfe46e0 で Go Luna の追加を入れた時点から実際と合っていなかった。

### 決定しないこと

Go のモデルを OpenCode 以外のハーネス（シェルを使えるもの）で動かすかは、ここでは決めない。Codex Terra の effort（high と medium）をどちらにするかも決めない。いずれも今回の比較では回数が足りない。

## 却下した代替案

- **値だけ変え、追加の reviewer の仕組みは残す。** 差分は数行で済むが、受ける model がないまま入口・route の分岐・手順文書・テストが残る。使う予定のない経路を残さない方針に合わないため採用しなかった。戻すときは bbfe46e0 とこの変更を revert すればよい。
- **Go Luna の reviewer を、別の effort で続ける。** 比較したのは max だけであり、ほかの effort は試していない。続けるかどうかは比較の数値を見たユーザーが決めた。

## Consequences

- DeepSeek の high の記録はまだないため、当面 route は DeepSeek を記録のない委譲先として扱い、`失敗時:` の行に次点を付ける。
- Go の実装の委譲では、テストと formatter をメインループが実行する前提が続く。OpenCode 以外のハーネスで Go のモデルを動かせるかは別に調査する。
- `--variant high` を渡したとき、DeepSeek の推論が実際に high の effort で動くかは検証していない。DeepSeek が普段の委譲で崩れたら、`delegation review` の記録で決め直す。
