# 新規セッションの初期コンテキストを減らした作業の残件

2026-11 に、新規セッションが作業前に消費する約 12 万トークンを削減した。`claude -p`（中立のディレクトリ、既定設定）の初回応答では、約 90.2k から約 69.1k に減少した（3 回の中央値）。段階ごとの計測値は次のとおりである。

- drawio MCP を除外した後: 89,364（幅 7）
- agent の description を短縮した後: 82,065（幅 9）。7.3k の削減
- 未使用のスキル 7 件を除外した後: 81,829（幅 751）。差が幅より小さく測定不能
- rules を削減した後: 72,922（幅 6）。8.9k の削減
- `delivery-policy` のルールをスキルへ移行し、`model-offloading` の重複行を削除した後: 69,136（幅 8）。3.8k の削減

決定事項は ADR-0091（自律レーンの憲章を `paths:` で読み込む）と各 PR 本文に記載されている。ルールの再膨張は `home/dot_claude/hooks/tests/unit/always-loaded-budget.test.ts` で防止する。このテストは、起動時に読み込まれるルールと CLAUDE.md の合計に上限を設ける。残件は次のとおりである。

## 残件

- drawio の launchd job は darwin 環境で検証できないため除外していない。対象の plist は `home/Library/LaunchAgents/com.berlysia.mcp-drawio.plist.tmpl`、再読み込みスクリプトは `home/.chezmoiscripts/run_after_reload-mcp-launchd.sh.tmpl` である。テンプレートから drawio 定義を除外したため、この job は darwin の shared-mode でも使用されない。darwin で shared-mode の drawio を使用していなければ削除する。
- SessionStart hook が出力するコンテキストは約 3.2k 文字（約 1.2k トークン）であり、他の hook と合わせても約 2k トークンである。以前ここに記載していた約 9.2k トークンは測定誤りだった。削減効果が小さいため着手しない。
- `sdk-cli`（remote-control の橋渡し）経由で起動した際に増加する約 22〜29k トークンの大半は dotfiles の外にある。内訳は claude-code-remote の MCP ツール（alwaysLoad）と SDK モードの組み込みツールである。dotfiles 側で削減できる要素は見つかっていない。
- `delivery-policy` を、読んでから実行する gate の対象にするかは未決定である。対象にする場合は ADR-0061 の K4 の改訂が必要である。現在は、CLI が終了コード 13、31、32、33 の結果行の前にスキルを読む案内を出力している。
- プロジェクト単位での MCP 有効化。agent-vm の前提（ADR-0018）を変更するため別作業とする。
- スキル除外の効果は一覧に表示される件数で確認する想定だったが、`claude -p` の出力にスキル一覧がないため未確認である。新規セッションの初回 system-reminder に含まれる `- name:` 行をカウントすれば確認できる。
