# z.ai の削除を、ほかの端末で仕上げる

ADR-0068 の削除は、作業した端末でだけ確かめた。
認証、環境変数、動いているセッションは端末ごとの状態なので、ほかの端末ではその端末で次の手順を行う。
変数は名前だけを見て、値は表示しない。

## 手順

1. `chezmoi apply` の前に、`~/.env.1password` の変数名が `ZAI_API_KEY` だけかを確かめる。
   例は `grep -o '^export [A-Z_]*' ~/.env.1password` である。
   ほかの名前があれば apply しない。`.chezmoiremove` がファイルごと消すからである。
2. 引数なしの `chezmoi apply` を実行する。
   `~/.env.1password`、`~/.local/bin/claude-zai`、`~/.local/bin/zai-usage` が無いことを確かめる。
3. `opencode auth logout zai-coding-plan` を実行する。auth.json のキーと、opencode.db の credential 表の integration_id の両方から `zai-coding-plan` が消えたことを確かめる。DB に残ったら、DB を手で書き換えずに止める。
4. `~/.env.1password.local` に `ZAI_API_KEY` か `ZAI_CODING_API_KEY` があれば、その行だけを消す。
5. 次の claude のプロセスを再起動する。Remote Control のフォルダは `claude-rc-sync restart <name>`、ローカルの対話セッションは終了して起動し直す。
   - その端末で PR #571 を配置する前に起動したもの
   - `ANTHROPIC_BASE_URL` が z.ai を指すもの
   - 環境に `ZAI_API_KEY` か `ZAI_CODING_API_KEY` を持つもの

## 次に opencode の検証をやり直すとき

`home/dot_config/opencode/opencode.jsonc` のコメントにある `-m zai-coding-plan/...` の例を、今の委譲先のモデル名に直す。
直すと hash が変わるので、検証のやり直しと同じ変更で行う（ADR-0068 K9）。
