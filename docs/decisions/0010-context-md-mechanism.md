# ADR-0010: Per-Project CONTEXT.md Mechanism

## Status

accepted (2026-06-10)

## Context

aihero.dev /grill-with-docs (2026-06-09 会話) を起点に、dotfiles プロジェクトが初期化する任意の環境で、各プロジェクトのドメイン語彙を AI が事前読込できる per-project CONTEXT.md 機構が必要と判断された。要件:

- dotfiles の責務は「環境を提供する」層であり、各プロジェクトのファイル構造に侵入してはならない
- 各プロジェクト側に commit 対象ファイルや CI ルールを要求してはならない
- CONTEXT.md 不在のプロジェクトでも従来通り動作 (degraded mode 必須)
- 軽量 MVP 重視、重い投資 (skill / hook / 検出機構 / 規約 SSoT 化) は subsequent ADR に defer

## Decision

位置は C 案（`.tmp/docs/CONTEXT.md` + `@path` の薄い index）。既存の `.tmp/` gitignore 規約と `@path` 自動ロード規約に乗るので、新規の gitignore ルールも新規 syntax も要らない。`pwd` 配下で `tree .tmp/` 一発で見つかり、B 案の劣化点（`<hash>` 解決コスト、`ls` で発見不能）も避けられる。

### K1: ルート位置を `.tmp/docs/CONTEXT.md` に固定

各プロジェクトの `.tmp/` 配下に置き、既存 gitignore 規約に乗る。

### K2: 参照解決は lazy + `@path` 規約

CONTEXT.md 内の参照は「`@path` + 1 行要約」のみ。AI は必要時に該当ファイルを明示的に Read する。

- 同型性の限界: CLAUDE.md の `@path` は Claude Code が読み込み時に自動展開する system 機構。CONTEXT.md 内の `@path` には同じ system 機構は適用されない (CONTEXT.md は AI が CLAUDE.md の指示により Read する一般ファイル)
- 差異は CLAUDE.md (`home/dot_claude/CLAUDE.md` の `## Per-Project Context` セクション) で「CONTEXT.md 内の `@path` 表記は AI 必要時の Read 対象」と明記して埋める

### K3: degraded mode

CONTEXT.md 不在時は grill 相当の事前確認機能はオフ、Document Workflow と他の hook は通常通り動作。

- K6 との関係: 本 MVP では grill skill が deferred のため、「事前確認機能はオフ」の実態は「grill 機能そのものが未実装」と同値。grill skill が実装された段階で初めて挙動差が観測可能になる

### K4: `.tmp/docs/` は GC 対象外

GC の対象は `.tmp` 配下のセッション用ディレクトリだけで、7 日を超えたものを消す。GC スクリプトはそのディレクトリの path-prefix を固定して `find -mindepth 1 -maxdepth 1 -type d -mtime +7` で対象とする SAFE pattern なので、`.tmp/docs/` は構造的に GC 対象外。

`workflow.md` の Session Artifact Retention 節に「`.tmp/docs/` は永続扱い」を明文化済。

### K5: 初期化は手動コピー、自動生成しない

`home/dot_claude/templates/context.md.tmpl` を提供し、開発者が必要なプロジェクトで手動コピーする。自動生成は「不要なプロジェクトにも増殖する」逆効果を招くため避ける。

template 内部規約: commit 禁止ヘッダ / 機密 path 非参照 / 要約 1 行最小 / 3 区分 (Authoritative references / Personal observations / Open questions)

### K6: grill skill / context-audit hook は本 ADR スコープ外

本 ADR の MVP は「位置の固定 + 参照規約 + degraded mode + template 提供 + 規約明文化」のみ。

## Consequences

### Positive

- プロジェクトのファイル構造に侵入ゼロで導入可能 (新規 gitignore / CI ルール / コミット対象ファイルを各プロジェクトに要求しない)
- 既存 `@path` 規約・`.tmp/` gitignore に乗るため新規 syntax を増やさない
- degraded mode により CONTEXT.md 不在プロジェクトでも従来通り動作
- 仕様 SSoT (`~/.claude/rules/context-md.md`) 1 ファイルの編集で仕様変更が完結。AI 指示は `CLAUDE.md` の Per-Project Context セクション、初期化 template は `templates/context.md.tmpl`、`.tmp/docs/` 永続の規約は `workflow.md` の Session Artifact Retention 節

### Negative / 残るリスク (MVP 範囲で許容)

- **R1 参照腐敗**: `@path` が指す project-side ファイルの move/delete 検出機構なし。silent corruption ではなく Read エラーで顕在化するため許容範囲。subsequent ADR で `context-audit` を扱う候補
- **R2 事前読込忘れ**: 決定論的保証なし、CLAUDE.md 指示文の効力に依存。読み忘れ頻発時は session-start hook 導入 (subsequent ADR)
- **R5/R6 機密 path / 誤 commit**: template ヘッダの注意書きで二次防御 (`.gitignore` 一次防御の補完)。allowlist/denylist の rule SSoT 化は subsequent ADR

### Defer to subsequent ADR

/grill skill、context-audit hook（R1 対策）、session-start hook（R2 対策）、allowlist/denylist の rule SSoT 化（R6 対策）、`templates/` 配下の `.tmpl` 規約の棚卸しは、この ADR では決めず、後続の ADR で扱う。未実装の一覧は `rules/context-md.md` の「未実装の検討事項」、優先順位と `.tmpl` 棚卸しの時期は `CONTEXT.md` の Open questions が持つ。

## 却下した代替案

- **A. プロジェクトルート直下 `.context.md`**: 視認性は最大で AI の path 解決も最短だが、各プロジェクト側の `.gitignore` 編集を要求し、「侵入しない」本義に反する
- **B. 完全外部化 `~/.claude/projects/<repo-hash>/CONTEXT.md`**: 責務境界は最も純粋だが、`<repo-hash>` の解決コストと、`ls` で見つからない視認性の劣化がある。劣化は後続の ADR で再評価できる

## 追記（2026-11-12）: 読む場所を 3 つにし、symlink の規約をやめた

K1 は読む場所を `.tmp/docs/CONTEXT.md` だけに固定していた。その後、自分のリポジトリでは root か `docs/` に commit して置き、`.tmp/docs/CONTEXT.md` をそこへの symlink にする規約を加えていた。AI は commit した版を直接は読まず、symlink が無ければ作成を提案するだけだった。

この規約をやめ、AI は `.tmp/docs/CONTEXT.md`、`./CONTEXT.md`、`./docs/CONTEXT.md` の順に探して、最初に見つかった 1 つを読むことにした。理由は次のとおりである。

- `.tmp/` は gitignore の対象なので、symlink は clone や worktree を作るたびに無くなる。無い間、AI は CONTEXT.md を読まずに作業していた
- symlink を作るのは人の手作業で、2026-11-12 には相対パスを誤り、自分自身を指す symlink ができた
- 規約が挙げていた利点のうち、変更を git の履歴で追えることと、clone し直しても残ることは、commit して置くことの利点であり、直接読んでも得られる
- symlink だけが守っていたのは、他人のリポジトリで root の `CONTEXT.md` を読まないことである。commit された `CONTEXT.md` を読んで困る場面は見つからなかった

SessionStart の hook は、以前からこの 3 つの場所を見て context-md skill を案内している。hook は変えていない。

## References

- 元の議論: aihero.dev /grill-with-docs (2026-06-09 会話)
