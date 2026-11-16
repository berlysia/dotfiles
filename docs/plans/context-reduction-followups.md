# 新規セッションの初期コンテキストを減らした作業の残件

2026-11 に、新規セッションが作業前に使う約 12 万トークンを減らした。`claude -p`（中立のディレクトリ、既定の設定）の最初の応答で、約 90.2k から約 72.9k になった（3 回の中央値）。段階ごとの値は次のとおり。

- drawio MCP を外した後: 89,364（幅 7）
- agent の description を縮めた後: 82,065（幅 9）。7.3k の減
- 使われていない skill 7 件を外した後: 81,829（幅 751）。差が幅より小さく、測定できない
- rules を減らした後: 72,922（幅 6）。8.9k の減

決めたことは、ADR-0091（自律レーンの憲章を `paths:` で読み込む）と、各 PR の本文にある。残りは次のとおり。

## 残件

- drawio の launchd job は、darwin で確かめられないので外していない。対象の plist は `home/Library/LaunchAgents/com.berlysia.mcp-drawio.plist.tmpl` である。読み込み直すスクリプトは `home/.chezmoiscripts/run_after_reload-mcp-launchd.sh.tmpl` である。テンプレートから drawio の定義を外したので、この job は darwin の shared-mode でも使われない。darwin で shared-mode の drawio を使っていなければ、外す。
- 規則の再膨張を防ぐ予算チェックが無い。起動時に入る規則と CLAUDE.md は、約 65KB ある。
- `delivery-policy` の規則の約 10.9KB は消せなかった。skill に英語で意味の合う文があるだけで、同じ文ではないためである。skill を日本語にするか、規則と skill のどちらを元の文として残すかを決めてから消す。
- `context-md.md` には、見出しの下に残った箇条書きがある。`model-offloading.md` の effort の行は、skill の同じ主題の行と内容が食い違うので、どちらを残すか決める。
- SessionStart の hook が出す約 9.2k トークンの削減。
- `sdk-cli` で起動したときの、説明のついていない約 25k トークンの調査。
- プロジェクト単位の MCP の有効化。agent-vm の前提（ADR-0018）を変えるので、別の作業にする。
- `tests/shell-updates-signals.test.mjs` が、全体の実行で 1 度だけ落ちた。再実行では通った。原因は調べていない。
- skill を外した効果は、一覧に出る件数で確かめる想定だった。`claude -p` の出力に skill の一覧が無いので、確かめていない。
