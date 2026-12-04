# no-prose の残り（常時読み込みの文書）

pstack の `no-prose` のステップ 1〜2 を常時読み込みの文書にかけた際、検査への置き換えと確認が要るため見送った項目を記録する。対象は Claude の CLAUDE.md と `@` で読み込む rules、Codex の AGENTS.md、agy の GEMINI.md である。

## 検査へ置き換えられる主張

置き換えたら、対応する散文を消す。

- **Codex の mise 直叩き**: 対象は AGENTS.md の Commands にある「Mise tools」の行である。Claude と agy では `mise-direct-exec-guard` が止める。Codex には同等の hook がない。guard の `harness` に `codex` を足し、`home/dot_codex/hooks.json.tmpl` に登録できるかを確かめる。
- **`git worktree add` の直叩き**: 3 か所にある（developer-experience.md、AGENTS.md、GEMINI.md）。どの harness の hook も止めていない。deny の文面で `git-worktree-create` を案内する hook にできる。
- **ページャを起動する Git コマンド**: GEMINI.md の `git --no-pager` の行。agy の hook で `GIT_PAGER` を確かめるか、コマンドを書き換える形にできるかを調べる。

## 見つけた不具合

- workflow.md の Task Intake Routing と `scope-guard` スキルは `/approach-check` を案内している。しかし、その名前の skill と command は存在せず、permissions の許可行だけが残っている。経路を直接実行に寄せるか、skill を作るかを決める。

## 手を付けなかった文書

- **workflow.md**: 大半は `workflow-cli` と `document-workflow-guard` を操作する手順である。byte 予算のテストと ssot の範囲も持つ。Document Workflow の改修と同時に見直す。
- **AGENTS.md**: Codex の hook は Claude より少ない。同じ主張でも、Codex では強制の効かないものが多い。上の置き換えが済んでから削る。

## ステップ 3（ablation）の結果

2026-12-04 に、6 作業 × 3 条件（グローバル指示と skills の有無）× 3 反復で実施した。成果の probe では差が出なかったが、規則の遵守と Codex の盲検比較では、グローバル指示に明確な効果があった（A 対 B は 12 勝 2 敗 4 分）。一括で削る根拠はない。

指示が無くても同じように行われ、振る舞いを変えていなかった行（commit 前のテスト、typecheck、lint・format）は削除した。対象は code-quality.md の「Tests must pass before commits」と Security 節の「all tests/lints passing」、CLAUDE.md の Key Commands の Typecheck と Lint の行である。Test の行は、全単体テストを回す割合に差があった（A 8/18、B 5/18）ため残した。AGENTS.md の Quality Gates は Codex では測っていないため残した。

## このファイルを消す条件

上の各項目を終えるか、不要と判断して理由を commit の本文に書いたら削除する。
