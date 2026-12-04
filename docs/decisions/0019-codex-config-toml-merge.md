# ADR-0019: codex の設定を chezmoi の TOML 関数で合成し、行単位の TOML 処理をなくす

## Status

accepted (2026-09-30)

## Context

`~/.codex/config.toml` の合成は dasel と bun に依存していた。host では、dasel が repo の `.mise.toml` から入っていないと `chezmoi apply` が失敗する。bun がないと、ユーザーの設定（`projects` の信頼設定など）が警告なく消える。VM は dasel のためだけに、ソースの `.mise.toml` を信頼していた。

VM の codex の MCP の絞り込みと自己検査は、TOML を行の並びとして扱う awk と grep で実装されていた。そのため、ドット区切りのキー、インラインテーブル、複数行の値で書かれた TOML を正しく扱えない（berlysia/dotfiles-archive#196）。行単位の TOML 処理は設定を破壊しうるという指摘を受けて変更した。

使い方と回復手順は `docs/codex-config.md` にある。

## Decision

支配軸は保守性と、設定が警告なく消えるリスクの回避である。TOML の解釈は、apply の時点で必ず存在する chezmoi 本体に任せる。

- **K1**: 合成は `modify_` テンプレート（`home/dot_codex/modify_private_config.toml`）で行う。既存のファイルは `.chezmoi.stdin` で渡され、存在しないときは空として扱う。base と host overlay の読み込みと `__CHEZMOI_HOME__` の置換は引き継ぐ。`private_config.toml.tmpl` と `private_dot_merge-config.ts` は削除し、配置済みの `~/.codex/.merge-config.ts` は `.chezmoiremove` で削除する。
- **K2**: マージルールは現行の意味を保つ。強制キーは base と overlay から新しい map に再帰的にマージし、非推奨の `features` は出力せず、それ以外の最上位キーは既存のファイルを優先する。違いは 1 点だけで、`model_providers` と `projects` の特別扱いをやめ、他の最上位キーと同じに扱う。テキストの書式は保たれなくなるが、値は保たれる。
- **K3**: 読めない入力では apply を停止する。対象は、既存のファイル・base・overlay が読めないとき、base または存在する overlay が空のテーブルになるとき、overlay が強制キー以外を持つときである。現行の「壊れた既存ファイルは `{}` として上書きする」と「bun がなければ base を素通しする」は、ユーザーの設定を警告なく消すため引き継がない。
- **K4**: VM の codex の絞り込みは、ADR-0018 K19 の構成のまま中身を TOML の解釈に置き換える。`agent-vm/vm-codex-config.awk` を `agent-vm/vm-codex-config.tmpl` に置き換え、最上位の `mcp_servers` のうち許可リスト（`VM_MCP_KEEP`）にないキーを削除する。許可リストが空なら失敗する。テンプレートは `home/` を読まない。
- **K5**: 自己検査は、TOML をパースした構造を全体にわたって探索する。配列の中の `mcp_servers` と、テーブルでない `mcp_servers` も違反とする。パースに失敗したら bootstrap を停止する。絞り込みと同じテンプレートは使わず、絞り込みの誤りを同じ誤りで見逃さないようにする。
- **K6**: VM はソースの `.mise.toml` を信頼しない。dasel を使う処理が VM になくなるため、`mise trust` と `mise install dasel` を削除する。
- **K7**: 開発用の点検・整形スクリプトからも dasel を外す。`toToml` の書式は chezmoi のバージョンで変わりうるため、点検の正規形には使わない。
- **K8**: テストは本物の chezmoi で動かし、CI で実行する。
- **K9**: 判断をこの ADR に、使い方と回復手順を `docs/codex-config.md` に記載する。

## 却下した代替案

- **差分最小案**: `.merge-config.ts` の中の dasel 呼び出しだけを置き換える。Bun は TOML を読めるが書き出せないため、書き出しを自前で持つことになり、`toToml` が既にある機能を重複して保守することになる。bun の有無で設定が消える経路も残る。
- **中間案（VM 専用の TOML ツール）**: host のマージは差分最小案のままにし、VM の後処理だけを `yq` や `taplo` に替える。chezmoi が VM に既にあるためツールを追加する理由がなく、host と VM で別の TOML 処理が残る。
- **host テンプレートでの絞り込み**: VM の絞り込みを `agent_vm` 条件で host の `modify_` テンプレートに入れる。VM の許可リストを host のテンプレートに持ち込み、ADR-0018 K20（host に影響がないことの固定）の対象を広げるため採用しない。
- **`toToml` を点検の正規形にする**: 点検の期待値を chezmoi の出力にする。go-toml のバージョンで書式が変わると、host と CI の chezmoi の差で点検が揺れる。
- **通常テンプレートで既存のファイルを `output "cat"` で読む**: `stat` による分岐と外部コマンドが残るため、`modify_` の標準入力を使う。

## Consequences

- **K3 の停止範囲**: 壊れた `~/.codex/config.toml` があると、その対象で apply が停止し、`~/.codex` より後の対象は適用されない。壊れたファイルは変更されない。Go のテンプレートに例外を捕捉する仕組みがないため、エラー文に回復手順は追加できない。手順は `docs/codex-config.md` に記載した。
- **K3 は意図した host の変更**: ADR-0018 K20（VM の導入が host に影響しない）の対象外である。
- **R1（初回の書式の差分）**: `toToml` の書式は dasel と違い（キーの順、下位テーブルの見出しの字下げ）、初回の apply で書式だけの差分が出る。値は変わらず、コメントは変更前から残らないため、失われるものは増えない。
- **R2（codex が出力を読めるか）**: TOML の仕様では見出しの前の空白は許される。ただし開発ホストでは、codex の CLI が現在起動しない（インストール後にネイティブバイナリが消える。原因は未特定）。そのため「codex が合成したファイルを読める」ことの確認は、ホストではなく agent-vm の VM の中で行う。
- **R7（ローカル日付・時刻のずれ）**: chezmoi の `fromToml` と `toToml` の往復は、タイムゾーンを持たない日付・時刻・日時を、実行環境のタイムゾーンの分だけずらし、ずれは apply のたびに累積する（chezmoi v2.72.1）。host の `~/.codex/config.toml` と repo の base・overlay には日付・時刻の値がなく、日付型のキーを使う codex の設定も知られていないため、現在の実害はない。既知の制約として `docs/codex-config.md` に記載し、`scripts/test-codex-config-merge.sh` の M9 が挙動を固定する。テンプレートの中で検出して停止する案は、見分けの根拠が chezmoi と go-toml の文書化されていない内部ラベルであり、使われない型のためにテンプレートが複雑になるため採用しない。
- **対象外 1（`profile` と `profiles`）**: 既存のファイルの `[profiles.x]` に強制キーを書くと、codex がプロファイルの値を優先しうる（codex の実装では未確認）。現行のコードも同じ挙動で、この変更では変わらない。別の Issue として扱う（berlysia/dotfiles-archive#198）。
- **対象外 2（他の場所から読む MCP の設定）**: プロジェクトの `.codex/config.toml`、`-c` の上書き、`/etc/codex` などは、絞り込みも自己検査も対象にしない。現行の VM の許可リストも対象にしていない。
- **対象外 3（パーサーの違い）**: 自己検査は Go の TOML パーサー（chezmoi）で読み、codex は Rust のパーサーで読む。Go のパーサーは重複したキーなどを拒むため、失敗する側に倒れる。ただし 2 つが同じファイルを違う構造に読む可能性は残る。
- **VM の依存の減少**: VM はソースの `.mise.toml` を信頼しなくなり、VM で `.mise.toml` の env や hook が動く経路がなくなる。

## References

- https://github.com/berlysia/dotfiles-archive/issues/196
- https://github.com/berlysia/dotfiles-archive/issues/198
- `docs/codex-config.md`
- `docs/decisions/0018-agent-vm-orbstack.md`
