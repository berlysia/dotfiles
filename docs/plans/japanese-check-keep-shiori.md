# ref の無い ja-check-keep の注記も CI で落とす

dotfiles の `ja-check-keep` 注記は shiori の台帳（`.config/shiori/registry.json`）で追跡している。CI の「shiori Annotations」は台帳と文書の ref を照合するが、現在は理由に `shiori: JA-<番号>` を付け忘れた注記を CI で失敗させていない。付け忘れた注記は、`shiori check` の出力に台帳未登録の候補として表示されるのみである。

失敗させない理由は、shiori 0.3.0 が Markdown のコードブロックやインラインコード内のコメントも読み取るためである。ADR-0048 や japanese-check の手順書にある記述例が候補として検出されるため、候補で失敗させると例のたびに CI が停止する。この件は berlysia/shiori#9 として報告済みである。

## やること

shiori#9 が修正されたバージョンが公開されたら、以下を実施する。

1. ルートの `package.json` の `@berlysia/shiori` を更新し、`bun install` で `bun.lock` も更新する。
2. リポジトリルートで `shiori check` を実行し、候補が本物の注記のみになったことを確認する（記述例が候補に出なければよい）。
3. 台帳にない候補でも失敗するように、`.github/workflows/ci-lint.yml` の check 条件を変更する。shiori の新バージョンで候補を失敗させるオプションを確認してから記述する。
4. ADR-0048 の Amendments に、ref のない注記も失敗させるようにした旨を追記し、このファイルを削除する。

- 対象: dotfiles
