# LLM gateway セッションで Claude Code を使う

別マシンで LLM gateway 経由の Claude Code を利用するには、「セットアップ」の 4 手順を実施する。
LLM gateway は Anthropic 互換の `ANTHROPIC_BASE_URL` と API キーで利用できるプロキシ（社内プロキシ等）を指す。
本文書では、`LLM_GATEWAY_API_KEY` と `ANTHROPIC_BASE_URL` の双方が設定された状態で起動した Claude Code を「gateway セッション」と呼ぶ（判定条件は「仕組み」を参照）。
gateway の URL、MCP サーバー名、`op://` 参照は公開リポジトリに含めないため、本文書では `<gateway-host>` や `example.invalid` などのプレースホルダで表記する。

## セットアップ

手順 1〜2 で配置するローカルファイルはいずれも社内固有の値を含むため、リポジトリにはコミットしない。

1. `~/.env.1password.local` に以下の 2 行を追加する。値は `op://` 参照で記述し、平文のキーは記載しない。

   ```sh
   export LLM_GATEWAY_API_KEY=op://<vault>/<item>/<field>
   export ANTHROPIC_BASE_URL=https://<gateway-host>
   ```

2. `~/.config/claude-local/gateway-mcp.json` に gateway 経由の MCP 定義を配置する。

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

3. `~/.config/claude-local/gateway-mcp.json` のパーミッションを `600` に設定する。
4. `ope -gi claude` で起動する。

手順 2 のヘッダーにはキーを直接書かず `${LLM_GATEWAY_API_KEY}` を参照する。これは `claude()` が子プロセスへ渡す 2 つの変数（`LLM_GATEWAY_API_KEY` と `ANTHROPIC_AUTH_TOKEN`）のうち、env ファイル側の本来の変数名である。この表記により、JSON とシェル設定でキー名が食い違うのを防げる。

JSON ファイルの有無が、そのマシンで gateway の MCP を利用するかどうかの意思表示となる。JSON が存在しない場合は MCP の追加のみスキップされ、キーの受け渡し自体は実行される。

gateway セッション専用プラグインは `~/.config/claude-local/plugins/<名前>/` にディレクトリごと配置する。直下の各ディレクトリ（ディレクトリへの symlink を含む）が名前順に `--plugin-dir` で読み込まれる。このディレクトリはユーザー本人が管理する前提であり、配置したプラグインは検証なしでそのまま読み込まれる。

`~/.env.1password.local`、`gateway-mcp.json`、`plugins/` は本リポジトリの管理対象外である。社内固有の値を含むため、別の chezmoi source（config と state を分離した private リポジトリ）で管理する場合があるが、本リポジトリから見た配置先と読み込み方は変わらない。

## 仕組み

`home/dot_shell_common/functions.sh` の `claude()` 関数が `claude` コマンドをラップする。以下の 2 つの環境変数が**両方**設定されている場合のみ gateway セッションと判定する。

- **`LLM_GATEWAY_API_KEY`**: gateway のキー。`~/.env.1password.local` に定義し、`ope` が 1Password から注入する。
- **`ANTHROPIC_BASE_URL`**: gateway の URL。

gateway セッションでは、以下の 3 つを適用してから本体の `claude` を起動する。

1. キーを `ANTHROPIC_AUTH_TOKEN` として `claude` プロセスにのみ渡す（Claude Code はこの変数名でキーを参照する）。
2. `~/.config/claude-local/gateway-mcp.json` が存在する場合、`--mcp-config=<そのパス>` を引数先頭に付与して gateway 経由の MCP サーバーを追加する。
3. `~/.config/claude-local/plugins/` 直下にディレクトリが存在する場合、名前順に `--plugin-dir=<そのパス>` をさらに先頭へ付与する。

いずれかの環境変数が欠けている場合は何もせず `command claude` へ素通しする。

### 起動方法ごとの挙動

| 起動方法                                  | 挙動                                                                                      |
| ----------------------------------------- | ----------------------------------------------------------------------------------------- |
| `claude`（2 変数とも未設定のシェル）      | 素通し。通常の Claude.ai ログインで起動する                                               |
| `ope -gi claude`                          | `ope` が 2 変数を注入し、対話シェル経由で `claude()` が呼ばれる。gateway セッションになる |
| zsh で `ope -gl` 実行後の `claude`        | 読み込まれた 2 変数を `claude()` が拾い、gateway セッションになる                         |
| gateway セッション内から入れ子の `claude` | 2 変数を継承するため、親と同じく gateway + MCP で起動する                                 |
| 非対話の `ope -g claude`                  | 関数を経由しない。下記の「既知の制限とトラブルシュート」を参照                            |

## 設計理由

### `--mcp-config=` の `=` 形式と先頭配置

`--mcp-config` は可変長オプションであり、`--mcp-config FILE mcp list` のように空白区切りで指定すると、後続の `mcp` や `list` まで設定ファイルパスとして解釈される。`=` 形式であれば後続の引数を巻き込まない。

また、サブコマンド（`mcp list` 等）はルートオプションを後置できない（`claude mcp list --mcp-config FILE` は unknown option となる）。したがって、`=` 形式で**引数の先頭**に付与することが、サブコマンド一覧を持たずに全呼び出しで成立する唯一の形である。将来ルートオプションの先頭配置が受け付けられなくなった場合も、`claude mcp list` 等がエラーで顕在化するため、無言で壊れることはない。

### プレフィックス代入によるキーの受け渡し

`ANTHROPIC_AUTH_TOKEN="$LLM_GATEWAY_API_KEY" command claude "$@"` の形式では、その 1 コマンドの環境にのみ変数が渡され、呼び出し元シェルには `ANTHROPIC_AUTH_TOKEN` が残らない（zsh / bash / sh で確認済み）。キーは本来の役割の変数名（`LLM_GATEWAY_API_KEY`）で保持し、Claude Code 向けの変数名は起動時に生成する値として扱う。

### `ANTHROPIC_BASE_URL` も条件に含める理由

キーのみが存在し `ANTHROPIC_BASE_URL` が未設定のシェルで `ANTHROPIC_AUTH_TOKEN` を渡すと、gateway のキーがデフォルトの Anthropic API へ Bearer トークンとして送信されてしまう。`ANTHROPIC_BASE_URL` も揃っている場合のみ渡すことでこれを防いでいる。

### 関数として実装した理由

`ope -gi claude` という既存の起動習慣を維持し、zsh での `ope -gl` 後の起動や gateway セッション内からの入れ子起動にも同一経路で適用するため、専用コマンドではなくシェル関数として実装している。`functions.sh` は `init.sh` から読み込まれ、`init.sh` は zsh の全シェルおよび bash の login シェルで読み込まれるため、その範囲で関数が有効になる。

## 既知の制限とトラブルシュート

### gateway セッションにならない起動経路

- **非対話の `ope -g claude -p ...` が認証エラーになる**: `ope -g` の非対話経路は `op run -- "$@"` でバイナリを直接起動し `claude()` を通らないため、`ANTHROPIC_AUTH_TOKEN` が渡らない。`"$SHELL" -i -c` 経由で関数が効く `ope -gi claude ...` を使用すること。
- **bash の非 login 対話シェルで gateway セッションにならない**: `dot_bashrc` が `functions.sh` を読み込まないため `claude()` が未定義となる。zsh から起動すること（既存の読み込み構造を変えることになるため bash 対応は行っていない）。
- **bash で `ope -gl` 実行後に環境変数が残らない**: `ope -gl` の読み込みがパイプ内の `while` で実行され、bash では親シェルへ変数が残らない（zsh では残る）。zsh または `ope -gi` を使用すること。

### `/mcp` に gateway の MCP が出ない

原因は JSON ファイルが存在しないか、`LLM_GATEWAY_API_KEY` が空で認証ヘッダーが空展開されているかのいずれかである。JSON が存在しない場合のスキップは無言で行われるため、`~/.config/claude-local/gateway-mcp.json` の存在・パスと `LLM_GATEWAY_API_KEY` の設定を確認する。

`/mcp` に表示されるものの状態が `needs-auth` の場合は、その MCP サーバーが gateway のキーとは別にユーザーごとの OAuth（外部サービスへの同意）を要求している。`/mcp` から対象サーバーを選択し、Authenticate からブラウザで同意を完了させる。この際、gateway のキーは `Authorization` 以外のヘッダー（gateway 側が指定したもの）で送信し、`Authorization` は Claude Code が OAuth トークンを格納する枠として空けておく。設定で `Authorization` にキーを埋めてしまうと gateway は通過しても外部サービスのトークンが欠落し、接続できても `tools/list` が空になる。サーバーが OAuth を要求するかは、未認証で呼び出した際の 401 応答の `WWW-Authenticate` が指す `/.well-known/oauth-protected-resource/…` で判別できる。

### gateway のキーが別のホストに送られる

原因は、`claude()` のゲート条件（2 変数の存在確認）が `ANTHROPIC_BASE_URL` の**宛先**までは検証しない点にある。gateway のキーを持つシェルで `ANTHROPIC_BASE_URL` を別ホストへ変更して起動する場合は、事前に `LLM_GATEWAY_API_KEY` を `unset` する。

例えば、`ANTHROPIC_BASE_URL` を別ホストに向けて Claude Code を起動するコマンドを実行した場合、そのセッション内から起動した zsh は gateway のキーと別ホストの `ANTHROPIC_BASE_URL` の双方を継承し得る。そこで `claude` を呼ぶと gateway のキーが別ホストへ送信される。宛先照合には社内 URL が必要で公開リポジトリに置けないため、ゲートには組み込んでいない。なお、起動コマンドが bash の非対話スクリプトであれば `functions.sh` を読まないため `claude()` を経由しない。

## statusline

個人側の statusline は 1 つに統一しており、gateway セッション時も切り替えない。gateway の残予算など gateway 専用の表示は、マシン固有層（ADR-0038 の 2 つ目の source）が起動ラッパーの `--settings` で statusline コマンドを差し替えて出力する。

この層は `~/.config/ccstatusline/settings.json` の構造（ccstatusline の `version: 4` および `lines`）と、ccstatusline の配置先（`~/.claude/node_modules/ccstatusline/dist/ccstatusline.js`）に依存している。これらを変更する場合は、マシン固有層を先に更新してから個人側を更新する。
