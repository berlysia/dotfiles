# ADR-0098: yomiyasu は上流をそのまま入れ、日本語の検査は quipu の lint と drift で行う

dotfiles は手元で書き換えた yomiyasu のコピーを持たず、上流 nanaism/yomiyasu を APM で commit を固定して入れる。japanese-check は yomiyasu の検査を呼ばず、quipu の lint と drift を走らせる。利用者が、道具としての yomiyasu は原典を参照し、検査の判断は quipu に組み込むと決めたためである。上流のバージョンを上げる時期は決めない。

## Status

accepted (2026-11-28)

## Context

ADR-0082 は、上流をマージせずに発想を取り込み、scripts を手元のバージョンで固定すると決めた。その結果、dotfiles は上流と構造の違う SKILL.md と、上流 2.4.0 に手を入れた scripts を持っていた。japanese-check は、その scripts の run と verify を呼んで、原文と最終稿を照合していた。

利用者は 2026-11-27 に次のように述べた。

- 「版を固定みたいな話も過去の遺物のはず。」
- 「それを残す必要もないくらいエッセンスに抜き出し再構成をしてほしいのに。」
- 「道具のyomiyasuはdotfilesが原典を参照すればよい。検査用にはquipuに完全に解体して溶かし込む。」
- 「quipuは完全にquipuにしたい、のがまず大前提なんだよね」

同じ日の質問に、利用者は次のように答えた。原典は APM で commit を固定して入れる。上流の scripts は動かす。辞書の訳語で置いた名詞は words.json に足さない。入口のスキルが読む yomiyasu の文書は、すべて quipu で持つ。

入れる上流は、`nanaism/yomiyasu` の `skills/yomiyasu`、commit `3979c750b5e1fe9892bd47bb354f0fb51d534ff2`（v3.4.1、2026-11-27 の先頭）である。この commit について、次のことを読んで確かめた。

- 上流の SKILL.md の `allowed-tools` は、yomiyasu の lint と check の Python を、利用者に確認せずに実行させる。
- 上流の check は、状態フォルダを `--state-dir`、環境変数 `YOMIYASU_STATE_DIR`、最寄りの `.git` のあるディレクトリ、cwd の順に決める。
- 上流の check は、状態フォルダの `inputs/` に原文と最終稿の全文を残す。
- リポジトリの `.yomiyasu` が symlink だと、上流の check は `.gitignore` を置かずに `inputs/` を書く。既にある状態フォルダについて、symlink かどうかも権限も確かめない。

全文をリポジトリに残すことは、japanese-check の決まり（本文や検査結果の全文を新たにプロジェクトへ保存しない）と食い違う。

## Decision

### K1: 上流を APM で commit を固定して入れる

上流の `skills/yomiyasu` を、APM で commit `3979c75` に固定して入れる。scripts は利用者の権限で、確認なしに動く。そこで、固定する commit を替える前に、scripts を含む上流の差分を読む。dotfiles のリポジトリに yomiyasu のコピーを置かない。Gemini には配置しない。

### K2: 上流の状態フォルダを、リポジトリの外の 1 か所に固定する

上流が読む環境変数 `YOMIYASU_STATE_DIR` を `~/.local/state/yomiyasu` にし、Claude Code、Codex、エージェントのシェルに同じ値を渡す。このディレクトリは chezmoi が、持ち主だけが読める実体のディレクトリとして作る。上流に作らせないのは、上流が既にある状態フォルダを確かめないためである。

### K3: yomiyasu を入口のスキルの決まりから外す

上流の SKILL.md は dotfiles の役割スキルを読まない。そこで、yomiyasu を入口の契約と重ね方から外す。入口のスキル（tanteki、koncise、japanese-tech-writing）は yomiyasu のファイルを読まない。yomiyasu の文書にあった判断は、quipu の参照の文書が持つ。

### K4: japanese-check の仕上げの検査は quipu の lint と drift で行う

japanese-check は、自分の `check` と受領証に加えて、同じ最終稿に quipu の lint と drift を走らせる。改稿では原文のコピーを、新規作成では資料を drift に渡す。提出した本文と検査した本文が同じかは、japanese-check の受領証で確かめる。

### 決定しないこと

- 上流のバージョンを上げる時期と、新しいバージョンを知らせる仕組みは決めない。必要になったら別の計画で決める。
- japanese-check の `check` と quipu の lint に重なる判定の整理は決めない。`docs/plans/japanese-check-quipu-overlap.md` で決める。
- 推敲の規則をほかの入口にも当てるかは決めない。`docs/plans/yomiyasu-upstream-and-japanese-check.md` で決める。
- quipu の中の判定の作り方は決めない。quipu のリポジトリで決める。

## 却下した代替案

- **手元のコピーを上流 3.4.1 の中身で置き換える。** 利用者は手元で書き換えたコピーを持たないと述べた。コピーを置く限り、ADR-0082 の経緯にある 3-way merge の衝突が戻る。上流の文書は yomiyasu 自身の手順を指すので、入口のスキルから読むと入口に無い手順を指す。
- **APM で上流の main を追う。** scripts が確認なしに動くので、読んでいないバージョンの scripts が動く。
- **Claude の plugin として入れる。** Codex にも配置する必要がある。APM は、ほかの外部スキルと同じ形で両方に配置する。
- **上流の scripts を止める。** 利用者は scripts を動かすと答えた。
- **japanese-check の検出も quipu に集める。** この作業の範囲の外である。利用者は 2026-11-25 に、japanese-check の検出を残すと決めた。

## Consequences

### 受け入れた危険

- `/yomiyasu` を使うあいだ、上流の lint と check の Python が確認なしに動く。commit を固定し、上げる前に差分を読むことで抑える。
- 状態フォルダに原文と最終稿の全文が残る。リポジトリの外の 1 か所に固定し、持ち主だけが読めるようにすることで抑える。
- Codex に `YOMIYASU_STATE_DIR` が渡るかは、配置の後に `$yomiyasu` を使うまで確かめていない。渡らなければ、上流は最寄りの `.git` のあるディレクトリに状態フォルダを作り、全文がリポジトリの中に残る。
- 上流のバージョンを上げる操作は、人の注意だけに頼る。APM の固定には、上流の新しいバージョンを知らせる仕組みが無い。

### その他の影響

- ADR-0082 の決定は、この ADR で置き換えた。ADR-0082 の Status に置き換えを足した。
- ADR-0036 が入口として扱った yomiyasu は、入口でなくなった。ADR-0036 の Status にこの ADR を指す行を足した。

## References

- ADR-0036: 日本語の文章スキルを、規則を持つ役割と、読み手と目的を持つ入口の 2 層に分ける
- ADR-0082: yomiyasu の上流はマージせず、発想を取り込む
- ADR-0097: 日本語の文章の規範を quipu に移し、ja系のスキル8つを消す
