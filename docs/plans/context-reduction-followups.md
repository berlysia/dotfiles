# 新規セッションの初期コンテキストを減らした作業の残件

2026-11 に、新規セッションが作業前に使う約 12 万トークンを減らした。`claude -p`（中立のディレクトリ、既定の設定）の最初の応答で、約 90.2k から約 69.1k になった（3 回の中央値）。段階ごとの値は次のとおり。

- drawio MCP を外した後: 89,364（幅 7）
- agent の description を縮めた後: 82,065（幅 9）。7.3k の減
- 使われていない skill 7 件を外した後: 81,829（幅 751）。差が幅より小さく、測定できない
- rules を減らした後: 72,922（幅 6）。8.9k の減
- `delivery-policy` の規則を skill に寄せ、`model-offloading` の重複行を消した後: 69,136（幅 8）。3.8k の減

決めたことは、ADR-0091（自律レーンの憲章を `paths:` で読み込む）と、各 PR の本文にある。規則の再膨張は、`home/dot_claude/hooks/tests/unit/always-loaded-budget.test.ts` で防ぐ。このテストは、起動時に入る規則と CLAUDE.md の合計に上限を設ける。残りは次のとおり。

## 残件

- drawio の launchd job は、darwin で確かめられないので外していない。対象の plist は `home/Library/LaunchAgents/com.berlysia.mcp-drawio.plist.tmpl` である。読み込み直すスクリプトは `home/.chezmoiscripts/run_after_reload-mcp-launchd.sh.tmpl` である。テンプレートから drawio の定義を外したので、この job は darwin の shared-mode でも使われない。darwin で shared-mode の drawio を使っていなければ、外す。
- SessionStart の hook が出す文脈は、約 3.2k 文字（約 1.2k トークン）で、ほかの hook と合わせても約 2k トークンである。以前ここに書いた約 9.2k トークンは、測定の誤りだった。減らす効果が小さいので、手をつけない。
- `sdk-cli`（remote-control の橋渡し）で起動したときに増える約 22〜29k トークンの大半は、dotfiles の外にある。占めるのは、claude-code-remote の MCP ツール（alwaysLoad）と、SDK モードの組み込みツールである。dotfiles から減らせるものは、見つかっていない。
- `delivery-policy` を、読んでから動かす gate の対象にするかは決めていない。対象にするなら、ADR-0061 の K4 の改訂が要る。今は、CLI が終了コード 13、31、32、33 の結果行の前に、skill を読む案内を出す。
- プロジェクト単位の MCP の有効化。agent-vm の前提（ADR-0018）を変えるので、別の作業にする。
- `tests/shell-updates-signals.test.mjs` が、全体の実行で 1 度だけ落ちた。再実行では通った。原因は調べていない。
- skill を外した効果は、一覧に出る件数で確かめる想定だった。`claude -p` の出力に skill の一覧が無いので、確かめていない。新規セッションの最初の system-reminder にある `- name:` の行を数えれば確かめられる。
