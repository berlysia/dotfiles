# 日本語の文章スキルの、役割と入口の関係を見直す

ADR-0036 は、文章スキルをルールを持つ役割（`ja-*`）と、読み手・目的を持つ入口（koncise、tanteki、yomiyasu、japanese-tech-writing）の 2 層に分離した。入口は役割を読み込み、役割どうしは `ja-fact-preservation` のみを参照する。

## 今の状態

- `782b4366` で、CLAUDE.md の常時ルールが `ja-check/references/human-documents.md` を直接読み込ませるようになった。入口を経由せず役割を使う構造であり、ユーザーが言う「実質的に新しい入口」に該当するが、ADR には記載されていない
- 同じ commit で、`ja-structure/SKILL.md` が `../ja-check/references/human-documents.md` を参照するようになった。役割どうしの参照となるため、`check-skill-refs.sh` の検査で `skill-upstreams tests` が失敗していた（master の `45c2e786` 以降）
- 当面の対処として、`check-skill-refs.sh` の役割許可一覧にこの 1 ファイルのみを追加した（`ROLE_ALLOWED_EXACT`）
- ADR-0052 で、CLAUDE.md の常時ルールが役割 `ja-explain-first/SKILL.md` も直接読み込むようになった。入口を経由しない読み込みの 2 本目である。4 入口も `役割:` の行から常に読み込むため、入口経由と直接読み込みを合わせると、日本語文書を扱う作業ではこの役割がほぼ無条件に読み込まれる

## 決めること

- CLAUDE.md の常時ルールを ADR-0036 の 5 つ目の入口として扱うか。扱う場合、その入口が持つ要素（`human-documents.md` の必須手順）と読み込む役割を定義する
- `human-documents.md` を `ja-check` 配下の資料のまま配置するか、入口側へ移動するか。移動する場合、役割から参照可能な場所の一覧も同じ変更で修正し、上記の許可を外す
- 決定した構成を、ADR-0036 の改訂または新規 ADR として記録する
