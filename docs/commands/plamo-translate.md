# plamo-translate

`plamo-translate` は PLaMo 3 Translate 8B を使う翻訳コマンドです。WSL から Windows の `llama-server.exe` を呼び出します。

## 動作条件

- Windows に WinGet 版 `ggml.llamacpp` が入り、WSL の PATH から `llama-server.exe` を呼べること
- WSL2 の `.wslconfig` で `networkingMode=mirrored` を設定していること
- Vulkan を使える GPU があり、約 6 GB の空き VRAM があること

モデルは Windows の `%LOCALAPPDATA%\plamo-translate\<revision>` に保存します。8B Q4_K_M のファイルは約 5.3 GB です。`chezmoi apply` 後にコマンドを使えます。

## モデルを準備する

初回にモデルと翻訳テンプレートを取得し、サイズと SHA-256 を検証します。

```bash
plamo-translate --setup
```

検証した 2 ファイルがそろったときだけ、翻訳に使える状態になります。取得に失敗した場合は、`--setup` を再実行してください。

## 翻訳する

```bash
plamo-translate --text '会議は来週の月曜日に変更されました。'
plamo-translate --to ja --text 'The meeting was moved.'
plamo-translate --stream --to ja --text 'The meeting was moved.'
plamo-translate --from en --to ja --context '社内向け' --form polite --text 'Please send the draft.'
plamo-translate memo.txt
cat memo.txt | plamo-translate --to en
```

入力は `--text`、ファイル、標準入力のいずれか 1 つです。入力末尾の改行は送信前に取り除きます。標準出力には訳文だけが表示されます。

`--to` を省略した場合、日本語の文字を含む入力は英語、それ以外は日本語に翻訳します。`--from` は翻訳元、`--context` は背景情報、`--form` は日本語訳の文体（`polite` または `plain`）を指定するオプションです。

`--stream` を付けると、訳文を受信した断片ごとに標準出力へ表示します。途中で通信に失敗した場合、すでに表示した訳文は残り、終了コード 1 になります。

初回の翻訳時にサーバーが起動し、準備ができるまで最大 120 秒待ちます。シェルを閉じた後もサーバーは動作を続けます。利用後に `--stop` を実行してください。

```bash
plamo-translate --stop
```

サーバーは約 5.5 GB の VRAM を使い続けます。`--stop` はこの CLI が起動したサーバーだけを停止します。

## 接続先を指定する

`PLAMO_TRANSLATE_URL` に指定できる URL は次のとおりです。

- `http://127.0.0.1:<port>`
- `http://localhost:<port>`
- `https://` で始まる URL

翻訳要求は指定した URL へ送ります。設定時は翻訳時にローカルモデルを確認せず、ローカルサーバーも起動しません。HTTP の接続先には loopback を使ってください。

入力した文章と `--context` の内容は、指定した URL へ送信されます。送信先を確認してから設定してください。

`--stream` を使う場合、接続先は `stream: true` の要求に SSE（`text/event-stream`）で応答する必要があります。SSE 以外の応答が返ると終了コード 1 になります。

```bash
PLAMO_TRANSLATE_URL=https://translate.example.com plamo-translate --text 'Hello'
```

## 終了コード

- `0`: 翻訳に成功した。
- `1`: 通信に失敗した、HTTP エラーが返った、応答を読み取れなかった、またはストリームが完了前に切れた。
- `2`: 入力やオプションが不正、または許可されない URL を指定した。
- `3`: 環境かモデルが足りない、この CLI が起動していないサーバーがポートを使っている、またはサーバーの準備が整わなかった。本文は送らない。
- `4`: `max_tokens` で出力が途中までになった。標準出力に途中までの訳文を、標準エラーに警告を出す。

## モデルのライセンスと更新

モデルのライセンスは `plamo-community-license` です。利用前にライセンス本文を確認してください。

モデルの revision を更新すると、以前の revision のディレクトリ（約 5.3 GB）が残ります。サーバーを `--stop` で停止した後なら、現在使っている revision 以外のディレクトリを削除できます。
