# z.ai の削除を、ほかの端末で仕上げる

ADR-0068 の削除は、作業を実施した端末でのみ確認済みである。
認証、環境変数、稼働中セッションは端末ごとの状態であるため、他の端末ではそれぞれの端末上で以下の手順を実行する。
環境変数は名前のみを確認し、値は表示しない。

## 手順

1. `chezmoi apply` の前に、`~/.env.1password` 内の変数名が `ZAI_API_KEY` のみであることを確認する（例: `grep -o '^export [A-Z_]*' ~/.env.1password`）。
   他の変数名が含まれている場合は apply を実行しない。`.chezmoiremove` がファイルごと削除するためである。
2. 引数なしで `chezmoi apply` を実行し、`~/.env.1password`、`~/.local/bin/claude-zai`、`~/.local/bin/zai-usage` が存在しないことを確認する。
3. `opencode auth logout zai-coding-plan` を実行する。auth.json のキーと opencode.db の credential テーブルの integration_id の両方から `zai-coding-plan` が削除されたことを確認する。DB に残っていた場合は、DB を手動で書き換えずに作業を停止する。
4. `~/.env.1password.local` に `ZAI_API_KEY` または `ZAI_CODING_API_KEY` があれば、該当行のみを削除する。
5. 以下の条件に該当する claude プロセスを再起動する。Remote Control のフォルダは `rc-sync restart <name>`、ローカルの対話セッションは終了して再起動する。
   - その端末で PR #571 を配備する前に起動したもの
   - `ANTHROPIC_BASE_URL` が z.ai を指しているもの
   - 環境変数に `ZAI_API_KEY` または `ZAI_CODING_API_KEY` を持つもの

## 次に opencode の検証をやり直すとき

`home/dot_config/opencode/opencode.jsonc` のコメントにある `-m zai-coding-plan/...` の例を、現行の委譲先モデル名に修正する。
修正すると hash が変わるため、検証の再実施と同じ変更で行う（ADR-0068 K9）。
