# LLM gateway セッションで Claude Code を使う

LLM gateway（Anthropic 互換の `ANTHROPIC_BASE_URL` と API キーで使うプロキシ）経由で Claude Code を利用する手順である。`LLM_GATEWAY_API_KEY` と `ANTHROPIC_BASE_URL` の双方が設定された状態で起動した Claude Code を「gateway セッション」と呼ぶ。公開リポジトリに社内値を含めないため、本文書では `<gateway-host>` や `example.invalid` を用いる。

## セットアップ

手順 1〜2 のファイルは社内固有値を含むためリポジトリへコミットしない。別 private リポジトリの chezmoi source で管理しても配置先と読み込み方は変わらない。

1. `~/.env.1password.local` に `op://` 参照で次の 2 行を追加する（平文キーは書かない）。
   ```sh
   export LLM_GATEWAY_API_KEY=op://<vault>/<item>/<field>
   export ANTHROPIC_BASE_URL=https://<gateway-host>
   ```
2. `~/.config/claude-local/gateway-mcp.json` に MCP 定義を置き、パーミッションを `600` にする。ヘッダーにはキーを直書きせず `${LLM_GATEWAY_API_KEY}` を参照する。ファイルがなければ MCP 追加のみ通知せずスキップする。
   ```json
   {
     "mcpServers": {
       "example_server": {
         "type": "http",
         "url": "https://gateway.example.invalid/example/mcp",
         "headers": {
           "Authorization": "Bearer ${LLM_GATEWAY_API_KEY}"
         }
       }
     }
   }
   ```
3. gateway 専用プラグインは `~/.config/claude-local/plugins/<名前>/` に配置する。直下ディレクトリと symlink は名前順に検証なしで `--plugin-dir` へ渡される。
4. `ope -gi claude` で起動する。

## 仕組みと起動方法ごとの挙動

`home/dot_shell_common/functions.sh` の `claude()` 関数が `claude` をラップする。`LLM_GATEWAY_API_KEY` と `ANTHROPIC_BASE_URL` の**両方**が設定されている場合のみ gateway セッションと判定する。いずれかが欠けていれば素通しし、既定の Anthropic API へキーが送られるのを防ぐ。

gateway セッションでは次の 3 つを適用して `command claude` を起動する。

1. プレフィックス代入で `ANTHROPIC_AUTH_TOKEN` を `claude` 子プロセスにのみ渡す（親シェルには残さない）。
2. `gateway-mcp.json` があれば `--mcp-config=<パス>` を引数先頭へ付与する（後続サブコマンドを巻き込まないよう `=` 形式で先頭に置く）。
3. `plugins/` 直下にディレクトリがあれば名前順に `--plugin-dir=<パス>` をさらに先頭へ付与する。

| 起動方法                              | 挙動                                            |
| ------------------------------------- | ----------------------------------------------- |
| `claude`（2 変数未設定）              | 素通しで通常の Claude.ai ログイン起動           |
| `ope -gi claude`                      | 対話シェル経由で `claude()` が動き gateway 起動 |
| zsh で `ope -gl` 後の `claude`        | 読み込んだ 2 変数を使い gateway 起動            |
| gateway セッション内の入れ子 `claude` | 2 変数を継承し親と同じく gateway + MCP で起動   |
| 非対話の `ope -g claude`              | `op run` が直接起動し `claude()` を通らない     |

## 制約とトラブルシュート

- **gateway セッションにならない起動経路**: 非対話の `ope -g claude` は `claude()` を通らず認証エラーになるため `ope -gi claude` を使う。bash の非 login 対話シェルは `functions.sh` を読まず、bash の `ope -gl` もパイプ内 `while` のため親シェルに環境変数が残らない。zsh または `ope -gi` を使う。
- **`/mcp` に MCP が出ない**: `gateway-mcp.json` の存在と `LLM_GATEWAY_API_KEY` の設定を確認する。
- **`/mcp` が `needs-auth` になる**: gateway とは別にユーザーごとの OAuth 同意が必要である。`/mcp` の Authenticate からブラウザで同意を完了させる。この際 gateway キーは `Authorization` 以外の指定ヘッダーで送り、`Authorization` は OAuth トークン用に空けておく。埋めていると `tools/list` が空になる。要 OAuth かは 401 応答の `WWW-Authenticate` が指す `/.well-known/oauth-protected-resource/…` で判別できる。
- **別ホストへキーが送られる**: `claude()` は `ANTHROPIC_BASE_URL` の宛先までは検証しない。gateway キーを持つシェルで別ホストの `ANTHROPIC_BASE_URL` を使う前は `LLM_GATEWAY_API_KEY` を `unset` する。

## statusline

個人側の statusline は 1 つに統一しており、gateway セッションでも切り替えない。残予算など gateway 専用表示は、マシン固有層（ADR-0038 の 2 つ目の source）が起動ラッパーの `--settings` で差し替えて出力する。

マシン固有層は `~/.config/ccstatusline/settings.json` の構造（`version: 4`・`lines`）に依存している。`~/.claude/node_modules/ccstatusline/dist/ccstatusline.js` の配置先も同様である。これらを変えるときは、マシン固有層を先に更新してから個人側を更新する。
