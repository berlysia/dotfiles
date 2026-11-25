# plamo-translate

`plamo-translate` は PLaMo 3 Translate 8B を用いる翻訳コマンドである。WSL から Windows 側の `llama-server.exe` を呼び出す。

## 動作条件

- Windows に WinGet 版 `ggml.llamacpp` がインストールされており、WSL の `PATH` から `llama-server.exe` を呼び出せること
- WSL2 の `.wslconfig` で `networkingMode=mirrored` が設定されていること
- Vulkan 対応 GPU があり、約 6 GB の空き VRAM があること

モデルは Windows の `%LOCALAPPDATA%\plamo-translate\<revision>` に保存する（8B Q4_K_M ファイルは約 5.3 GB）。`chezmoi apply` 後にコマンドが利用可能になる。

## モデルの準備

初回実行時にモデルと翻訳テンプレートを取得し、ファイルサイズと SHA-256 を検証する。

```bash
plamo-translate --setup
```

検証済みの 2 ファイルが揃った時点で翻訳可能になる。取得に失敗した場合は `--setup` を再実行する。

## 翻訳の実行

```bash
plamo-translate --text '会議は来週の月曜日に変更されました。'
plamo-translate --to ja --text 'The meeting was moved.'
plamo-translate --stream --to ja --text 'The meeting was moved.'
plamo-translate --from en --to ja --context '社内向け' --form polite --text 'Please send the draft.'
plamo-translate memo.txt
cat memo.txt | plamo-translate --to en
```

入力は `--text`、ファイル、標準入力のいずれか 1 つを指定する。入力末尾の改行は送信前に除去され、標準出力には訳文のみが出力される。

`--to` を省略すると、日本語文字を含む入力は英語へ、それ以外は日本語へ翻訳する。`--from` は翻訳元言語、`--context` は背景情報、`--form` は日本語訳の文体（`polite` または `plain`）を指定するオプションである。

`--stream` を指定すると、訳文を受信した断片ごとに標準出力へ逐次表示する。途中で通信が失敗した場合、出力済みの訳文は残り終了コード 1 で終了する。

初回翻訳時にサーバーが自動起動し、準備完了まで最大 120 秒待機する。シェルを閉じた後もサーバーは動作し続けるため、利用後は `--stop` で停止する。

```bash
plamo-translate --stop
```

サーバーは約 5.5 GB の VRAM を占有し続ける。`--stop` は本 CLI が起動したサーバーのみを停止する。

## 接続先の指定

`PLAMO_TRANSLATE_URL` に指定できる URL は以下のとおりである：

- `http://127.0.0.1:<port>`
- `http://localhost:<port>`
- `https://` で始まる URL

指定時は翻訳リクエストをその URL へ送信し、ローカルモデルの確認とローカルサーバーの起動は行わない。HTTP 接続先には loopback のみ使用する。

入力本文と `--context` の内容は指定した URL へ送信されるため、送信先を確認してから設定すること。

`--stream` を使用する場合、接続先は `stream: true` のリクエストに対して SSE（`text/event-stream`）で応答する必要がある。SSE 以外の応答が返ると終了コード 1 になる。

```bash
PLAMO_TRANSLATE_URL=https://translate.example.com plamo-translate --text 'Hello'
```

## 終了コード

- `0`: 翻訳成功
- `1`: 通信失敗、HTTP エラー、応答の読み取り失敗、またはストリームの途中切断
- `2`: 入力やオプションの不正、または許可されない URL の指定
- `3`: 環境・モデルの不足、本 CLI 以外のサーバーによるポート占有、またはサーバー準備タイムアウト（本文は送信しない）
- `4`: `max_tokens` 到達による出力の途中打ち切り（標準出力に途中までの訳文、標準エラーに警告を出力）

## モデルのライセンスと更新

モデルのライセンスは `plamo-community-license` である。利用前にライセンス本文を確認すること。

モデルの revision を更新すると旧 revision のディレクトリ（約 5.3 GB）が残る。`--stop` でサーバーを停止した後であれば、現在使用中の revision 以外のディレクトリは削除して問題ない。
