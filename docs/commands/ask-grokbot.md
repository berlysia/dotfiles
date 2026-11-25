# ask-grokbot

`ask-grokbot` は、手元のコーディングエージェントから Grok Bot へ依頼を渡すコマンドである。依頼を routine の webhook へ JSON で送信し、成功すると返信ファイルの絶対パスを標準出力へ出力する。

`chezmoi apply` により `~/.local/bin/ask-grokbot` に配置される。`~/.local/bin` は本リポジトリのシェル設定で既に `PATH` に含まれている。送信には `curl` と JSON 組み立て用の `jq` が必要である。

## 認証設定

webhook の URL は `ASK_GROKBOT_WEBHOOK_URL`、`Authorization` ヘッダーの値は `ASK_GROKBOT_AUTH` で指定する。設定画面に表示される Authorization の値をそのまま設定する（コマンド側で先頭に `Bearer` は付与しない）。いずれかが未設定または空の場合は `~/.config/ask-grokbot/env` を読み込む。このファイルはリポジトリ外に配置し、コミットしない。既に設定済みの環境変数はファイルの値で上書きしない。

1. `mkdir -p ~/.config/ask-grokbot` を実行する。
2. `chmod 700 ~/.config/ask-grokbot` を実行する。
3. `~/.config/ask-grokbot/env` に以下の形式で 2 行を記述し、`chmod 600` を設定する。

```
ASK_GROKBOT_WEBHOOK_URL=https://example.invalid/webhook
ASK_GROKBOT_AUTH=Bearer ...
```

行形式は `KEY=value` とする。`#` で始まる行はスキップし、値の中の `$` やコマンド置換は展開しない。行頭の `export ` と値を囲む一組の引用符は除去し、引用符のない値は前後の空白を除去する。

## 使い方

```bash
ask-grokbot "依頼の本文"
ask-grokbot -t reviewer "依頼の本文"
printf '%s\n' "依頼の本文" | ask-grokbot
ask-grokbot --wait 120 "依頼の本文"
ask-grokbot --dry-run "依頼の本文"
```

引数がない場合は標準入力を依頼本文として読み込む。標準入力が端末かつ引数もない場合は待機せず終了コード 1 で終了する。`-t` を指定すると JSON の `to` フィールドにその名前が設定される（未指定時は `to` を送信しない）。

`--wait` の秒数を省略すると 120 秒待機し、返信ファイルが生成されて中身が空でなくなった時点で、パスの次の行からその内容を出力する。時間内に返信が現れない場合は終了コード 1 で終了する。`--dry-run` は送信せず JSON を標準出力へ出力する（認証設定なしでも実行可能）。

## 送信 JSON 仕様

- `machine`: `ASK_GROKBOT_MACHINE`（未設定時は `hostname` の出力）
- `agent`: `ASK_GROKBOT_AGENT`（未設定時は `claude-code`）
- `cwd`: 実行時の `$PWD`
- `session`: `CLAUDE_CODE_SESSION_ID`（未設定時は `CLAUDE_SESSION_ID`、いずれも未設定なら空文字）
- `request`: 依頼本文
- `reply_to`: `~/.ask-grokbot/inbox/<時刻>-<pid>.md` の絶対パス
- `to`: `-t` 指定時のみ含まれる項目

WSL 環境では `hostname` が Windows のマシン名と異なるため、`ASK_GROKBOT_MACHINE` に Windows 側の名前を設定する。送信前に `~/.ask-grokbot/inbox/` をパーミッション `700` で作成する。返信ファイル自体は作成せず、受信側が `reply_to` のパスへ書き込む。

## 失敗時の挙動

URL または Authorization が不足している場合は、不足している変数名と `~/.config/ask-grokbot/env` を提示して終了コード 1 で終了する。URL が `http://` または `https://` で始まらない場合も送信せず終了する。HTTP エラー時は `curl -fsS` の終了コードをそのまま返し、返信パスは出力しない。
