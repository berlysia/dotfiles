# hook と CLI が、開いた repo の bunfig.toml を実行する

## 観察（2026-11-09、bun 1.4.4）

cwd に `bunfig.toml`（`preload = ["./x.ts"]`）と `.env` を置いた使い捨ての一時ディレクトリで、次を確かめた。

- `bun run --silent <絶対パス>` と `bun <絶対パス>` は、cwd の preload を実行し、`.env` も読む。
- `bun --config=/dev/null --no-env-file run --silent <絶対パス>` は、どちらもしない。

## 影響

- Claude の hook は `bun ~/.claude/hooks/...` で起動する。hook の cwd は開いた repo なので、`bunfig.toml` を持つ repo を開くだけで、その preload が hook と同じ権限で動く。
- `home/dot_local/bin/` の自作 CLI の多くは `bun run --silent` で起動する。Codex の `default.rules` はそれらを allow にしていて、sandbox の外で動く。
- `due-notice` だけは `--config=/dev/null --no-env-file --no-install` で起動している。

## 決めること

- hook の起動の形（`.settings.hooks.json.tmpl`）と wrapper に、同じフラグを付けるか。
- フラグを付けると、dotfiles 自身の `bunfig.toml` に頼る処理が動かなくなるかを、先に調べる。
