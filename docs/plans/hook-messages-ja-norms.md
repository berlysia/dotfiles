# hook の応答の日本語に規範を当てる（Sarashina に試させる）

## きっかけ

ユーザーの発言（2026-10-29）:「日本語規範の適用とかはsarashinaにやらせてみても良いかもね、hookの応答内容の日本語に規範が効いてないので」

## 観察した例（このセッションで出た hook の文面）

- plan-review-automation（plan を Edit した後）: 「plan-2.md changed (hash …); Round 10: 前回提示の推奨のまま。reviewer 実行後 workflow-cli round/stamp」。主語と述語がなく、次のアクションが読み取れない。英語と日本語も混在している。
- Document workflow gate の deny: 英語の長文と日本語の Next 行が混在している。

## やること

1. `home/dot_claude/hooks/` 配下で、ユーザーまたはモデルに日本語文面を返す箇所を列挙する（文字列の発生元一覧を作成する）。
2. 文面ごとに、quipu の references/notation.md・tanteki の規範に従って修正する。書き直しは Sarashina に hook 単位で委譲する（規模 S。渡すのは公開リポジトリの追跡ファイル内の該当文字列のみ）。結果はメインループが規範と元の意味に照らして検証し、採否を判断して `delegation record` に記録する。
3. 文面を照合している既存テストを修正する。

- 対象: dotfiles

## 前提と注意

- Sarashina への委譲は、plan-2 で入口となる `delegation offload` が実装された後であればその入口経由で行い、それ以前は route が候補として提示した際に直接起動する。
- 文面の変更によって hook の挙動を変えないこと。複数の hook にまたがるため、Document Workflow（plan.md）で進める。
