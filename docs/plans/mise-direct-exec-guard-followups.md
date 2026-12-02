# mise 直接実行ガードの残件

ADR-0105 の作業で確認できなかった項目と、別の作業に回した項目を記録する。

## 新しいセッションでの確認

<!-- due: 2026-12-09 -->

`hooks.json` と `GEMINI.md` を配備したのは、作業していた Antigravity のセッションが始まった後である。そのため、新しく登録したフックとルールは読み込まれていない。Antigravity の新しいセッションで次の 5 点を確認する。

- `agy-workflow-guard` が `allow`、`agy-mise-guard` が `deny` を返す組み合わせで、`~/.local/share/mise/shims/pnpm --version` が拒否されるか
- `agy-workflow-guard` が保護対象への書き込みを `deny`、`agy-mise-guard` が `allow` を返す組み合わせで、拒否が保たれるか
- 実際のセッションで `~/.claude/state/mise-direct-exec/agy-<conversationId>.YYYYMMDD.jsonl` が作られ、行が `v:1` の形式で生のコマンド文を含まないか
- `~/.gemini/config/GEMINI.md` が読み込まれるか
- `~/.gemini/antigravity-cli/settings.json` の `permissions.allow` に 6 パスを手で適用した後、通常のサンドボックス（`BypassSandbox: false`）内で素の `node --version`、`pnpm --version`、`bun --version`、`which -a pnpm node bun` が動くか

複数の節の合成で `allow` が `deny` を上書きする挙動が見えた場合は、独立した節をやめ、`"document-workflow"` 節の中に入れるか、1 つの入口にまとめる。

## Antigravity の設定ファイルを chezmoi で管理する

`~/.gemini/antigravity-cli/settings.json` の `permissions.allow` は、現在は手で適用している。chezmoi の jq マージで管理する作業を、別の PR に回した。

## 共通部品へ寄せる

- `lib/repeat-failure.ts` の状態ファイルの読み書きを `lib/session-jsonl-store.ts` へ移す
- `workflow-casm-gate.ts` と `lib/mise-direct-exec-guard.ts` が別々に持つラッパー展開を、汎用の `shell-command-unwrap.ts` に切り出す

どちらも既存のフックの ALLOWLIST の境界に波及するため、今回は手を付けなかった。
