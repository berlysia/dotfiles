# WSL の Chrome が古いままになりうる

未着手（提案・未決）。

WSL の `google-chrome-stable` は apt で導入したものであり、ユーザーが `sudo apt update && sudo apt install --only-upgrade google-chrome-stable` を実行した場合のみ更新される（管理者権限が必要なため、エージェントからは実行していない）。古いバージョンで動作し続けていることを通知する仕組みがなく、エージェントのブラウザ操作が旧版のまま継続しうる。ユーザーが気づけるのは、確認結果に記載されたバージョン番号を目視した時点のみである。

## 分かっていること

- Playwright の MCP はシステムの Chrome を使用する（ページの UA に含まれる `Chrome/<主版>` でバージョンを判別できる）。
- Playwright が別途保持する検証用 Chrome が `~/.cache/ms-playwright/` に存在するが、MCP はこれを使用していない。`playwright-core` の `chromium.launch({ executablePath })` にパスを渡せば起動でき、`file://` も開ける。
- chezmoi が Chrome を管理しているのは `home/.chezmoidata/packages.yaml` の Homebrew cask（macOS）のみであり、Linux の Chrome は管理対象外である。

## 決まっていないこと

- Linux の Chrome 更新を `chezmoi apply` の手順へ組み込むか。組み込む場合、管理者権限をどう扱うか。
- 古いバージョンのまま動作している状態を apply の検証（`run_after_zz-verify-provisioning`）で通知するか。通知する場合、何をもって古いと判定するか（apt の候補版との差分、リリース日からの経過日数など）。
- Playwright の MCP にシステムの Chrome ではなく検証用 Chrome を使用させるか（MCP の起動引数で指定可能かは未確認である）。
