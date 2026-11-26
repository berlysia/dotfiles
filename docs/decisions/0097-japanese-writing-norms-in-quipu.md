# ADR-0097: 日本語の文章の規範を quipu に移し、ja系のスキル8つを消す

日本語の文章の規範を持つ ja系のスキル8つを消し、入口のスキルが読む規範を quipu のスキルと札の quipu-card に付け替える。利用者が規範を quipu に移すと決めたためで、形態素解析による検出、受領証、語の一覧、hook は dotfiles に残す。quipu の中の規範の書き方は決めない。

## Status

accepted (2026-11-26)

## Context

dotfiles は、日本語の文章の規範を ja系のスキル8つ（ja-core、ja-doc-profile、ja-explain-first、ja-fact-preservation、ja-notation、ja-paragraph、ja-structure、ja-check）に持っていた。ADR-0036 が役割と入口の2層を決め、ADR-0052 と ADR-0053 が役割の読み方を足し、ADR-0089 が書く前に読む札を ja-core にまとめた。同じ規範を、別のリポジトリの quipu も参照の文書として持ち始めた。

利用者は次の立場を述べた。

- 2026-11-25: ja系のスキル8つを消し、入口のスキルの規範を quipu に付け替える。形態素解析による検出、受領証、語の一覧、hook は dotfiles に残す。
- 2026-11-26: quipu は master を追い、バージョンを固定しない。代わりに、配置の失敗を知らせる守りを足す。quipu を build するときに、利用者の権限で quipu のコードが動くことを受け入れる。
- 2026-11-26: tests/ja-eval で札を ja-core と比べた2回の結果は、そのまま記録する。quipu-card が ja-core と同等以上だとは言い切らない。

作業の時点の外部の事実は次のとおりである。quipu と dotfiles は private のリポジトリで、dotfiles の CI は quipu を取得できない。GitHub Actions は 2026-11-25 から 2026-11-26 まで、課金の制約でジョブを起動しなかった。

## Decision

### K1: 規範は quipu に置き、dotfiles は検出と配置を持つ

入口のスキルは、quipu のスキルと参照の文書、札の quipu-card を読む。dotfiles は quipu を chezmoi で取得して配置し、japanese-check による検出、受領証、語の一覧、hook を持つ。ja系のスキル8つは dotfiles から消す。

### K2: quipu は master を追う

quipu はバージョンを固定せず、master を取得して build する。apply が quipu を取得するのは、前の取得から 168 時間（refreshPeriod）が過ぎたときである。すぐに取得するときは `chezmoi apply --refresh-externals` を使う。build や配置に失敗したら、apply の最後に失敗を知らせ、復旧の手順を示す。

### 決定しないこと

- quipu の中の規範の書き方と分け方は決めない。quipu のリポジトリで決める。
- 入口のスキル（tanteki など）の本体を縮めるかは決めない。

## 却下した代替案

- **quipu のバージョンを固定する。** 利用者は、固定せず失敗を知らせる守りを足す案を選んだ。
- **ja系のスキルを残し、quipu と並べる。** 同じ規範を dotfiles と quipu の2か所で持つことになる。利用者は ja系のスキルを消すと決めた。

## Consequences

- quipu の master の変更は、次の apply で入口のスキルが読む規範を変える。dotfiles の review を通らない。
- dotfiles の CI は quipu を取得できないため、配置の検査は手元の apply と smoke テストに頼る。
- ADR-0036、ADR-0052、ADR-0053、ADR-0089 が指す ja系のスキルは無くなった。各 ADR の Status に、この ADR への置き換えを足した。

## References

- ADR-0036: 日本語の文章スキルを、規則を持つ役割と、読み手と目的を持つ入口の 2 層に分ける
- ADR-0089: 日本語の文書は短い札を読んでから書き、check は適合率で選んだ候補だけを返す
- ADR-0094: ADR は外部の事実と当時の選択を残す経緯の記録にし、書き換えない
- tests/ja-eval/results/2026-11-26-quipu-card.md: 札と ja-core を比べた結果
