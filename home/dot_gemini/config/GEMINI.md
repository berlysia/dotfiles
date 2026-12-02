# Global Rules (Antigravity)

- `pnpm` / `node` / `bun` / `playwright-cli` 等のコマンドは `~/.local/share/mise/shims/` や `~/.local/share/mise/installs/` のフルパスで直叩きせず、`PATH` 上の素のコマンド名で実行する（`~/.safe-chain/shims` 経由とコマンド承認のプレフィックス一致を維持するため、`~/.safe-chain/shims` より前に `mise` パスを置く `PATH=` 上書きも行わない）。
- 標準サンドボックス（`BypassSandbox: false`）内で `No such file or directory` になり `BypassSandbox: true` へ切り替えた場合でも、探索時のフルパス表記に固定せず素のコマンド名で実行する。
