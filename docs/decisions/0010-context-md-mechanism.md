# ADR-0010: Per-Project CONTEXT.md Mechanism

## Status

accepted (2026-06-10)

## Context

aihero.dev /grill-with-docs (2026-06-09 会話) を起点に、dotfiles プロジェクトが初期化する任意の環境で、各プロジェクトのドメイン語彙を AI が事前読込できる per-project CONTEXT.md 機構が必要と判断した。要件は次のとおりである。

- dotfiles の責務は「環境を提供する」層であり、各プロジェクトのファイル構造に侵入してはならない
- 各プロジェクト側に commit 対象ファイルや CI ルールを要求してはならない
- CONTEXT.md 不在のプロジェクトでも従来どおり動作する（degraded mode 必須）
- 軽量 MVP を重視し、重い投資（スキル / hook / 検出機構 / 規約 SSoT 化）は後続の ADR に延期する

## Decision

配置位置は C 案（`.tmp/docs/CONTEXT.md` + `@path` の薄い index）を採用する。既存の `.tmp/` gitignore 規約と `@path` 自動ロード規約に乗るため、新規の gitignore ルールも新規 syntax も不要である。`pwd` 配下で `tree .tmp/` により一発で見つかり、B 案の劣化点（`<hash>` 解決コスト、`ls` で発見不能）も避けられる。

### K1: ルート位置を `.tmp/docs/CONTEXT.md` に固定

各プロジェクトの `.tmp/` 配下に配置し、既存の gitignore 規約に乗せる。

### K2: 参照解決は lazy + `@path` 規約

CONTEXT.md 内の参照は「`@path` + 1 行要約」のみとする。AI は必要時に該当ファイルを明示的に Read する。

- 同型性の限界: CLAUDE.md の `@path` は Claude Code が読み込み時に自動展開する system 機構である。CONTEXT.md 内の `@path` には同じ system 機構は適用されない（CONTEXT.md は AI が CLAUDE.md の指示により Read する一般ファイルである）
- この差異は CLAUDE.md（`home/dot_claude/CLAUDE.md` の `## Per-Project Context` セクション）で「CONTEXT.md 内の `@path` 表記は AI 必要時の Read 対象」と明記して埋める

### K3: degraded mode

CONTEXT.md 不在時は grill 相当の事前確認機能をオフとし、Document Workflow と他の hook は通常どおり動作する。

- K6 との関係: 本 MVP では grill スキルが deferred のため、「事前確認機能はオフ」の実態は「grill 機能そのものが未実装」と同値である。grill スキルが実装された段階で初めて挙動差が観測可能になる

### K4: `.tmp/docs/` は GC 対象外

GC の対象は `.tmp` 配下のセッション用ディレクトリのみとし、7 日を超えたものを削除する。GC スクリプトはそのディレクトリの path-prefix を固定し、`find -mindepth 1 -maxdepth 1 -type d -mtime +7` で対象とする SAFE pattern を用いるため、`.tmp/docs/` は構造的に GC 対象外である。

`workflow.md` の Session Artifact Retention 節に「`.tmp/docs/` は永続扱い」と明文化済みである。

### K5: 初期化は手動コピー、自動生成しない

`home/dot_claude/templates/context.md.tmpl` を提供し、開発者が必要なプロジェクトで手動コピーする。自動生成は不要なプロジェクトにも増殖する逆効果を招くため避ける。

template 内部規約として、commit 禁止ヘッダ、機密 path 非参照、要約 1 行最小、3 区分（Authoritative references / Personal observations / Open questions）を定める。

### K6: grill skill / context-audit hook は本 ADR スコープ外

本 ADR の MVP は「位置の固定 + 参照規約 + degraded mode + template 提供 + 規約明文化」のみとする。

## Consequences

### Positive

- プロジェクトのファイル構造に侵入ゼロで導入できる（新規 gitignore / CI ルール / コミット対象ファイルを各プロジェクトに要求しない）
- 既存の `@path` 規約と `.tmp/` gitignore に乗るため、新規 syntax を増やさない
- degraded mode により、CONTEXT.md 不在のプロジェクトでも従来どおり動作する
- 仕様 SSoT（`~/.claude/rules/context-md.md`）1 ファイルの編集で仕様変更が完結する。AI 指示は `CLAUDE.md` の Per-Project Context セクション、初期化 template は `templates/context.md.tmpl`、`.tmp/docs/` 永続の規約は `workflow.md` の Session Artifact Retention 節に置く

### Negative / 残るリスク (MVP 範囲で許容)

- **R1 参照腐敗**: `@path` が指す project-side ファイルの move/delete 検出機構がない。silent corruption ではなく Read エラーで顕在化するため許容範囲とし、後続の ADR で `context-audit` を扱う候補とする
- **R2 事前読込忘れ**: 決定論的保証はなく、CLAUDE.md 指示文の効力に依存する。読み忘れが頻発する場合は session-start hook の導入を後続の ADR で検討する
- **R5/R6 機密 path / 誤 commit**: template ヘッダの注意書きで二次防御（`.gitignore` 一次防御の補完）を行う。allowlist/denylist の rule SSoT 化は後続の ADR とする

### Defer to subsequent ADR

/grill スキル、context-audit hook（R1 対策）、session-start hook（R2 対策）、allowlist/denylist の rule SSoT 化（R6 対策）、`templates/` 配下の `.tmpl` 規約の棚卸しは本 ADR では決定せず、後続の ADR で扱う。未実装の一覧は `rules/context-md.md` の「未実装の検討事項」に、優先順位と `.tmpl` 棚卸しの時期は `CONTEXT.md` の Open questions に記載する。

## 却下した代替案

- **A. プロジェクトルート直下 `.context.md`**: 視認性は最大で AI の path 解決も最短だが、各プロジェクト側の `.gitignore` 編集を要求し、「侵入しない」という本義に反する
- **B. 完全外部化 `~/.claude/projects/<repo-hash>/CONTEXT.md`**: 責務境界は最も純粋だが、`<repo-hash>` の解決コストと `ls` で見つからない視認性の劣化がある。劣化は後続の ADR で再評価できる

## 追記（2026-11-12）: 読む場所を 3 つにし、symlink の規約をやめた

K1 は読む場所を `.tmp/docs/CONTEXT.md` のみに固定していた。その後、自分のリポジトリでは root か `docs/` に commit して配置し、`.tmp/docs/CONTEXT.md` をそこへの symlink にする規約を加えていた。AI は commit した版を直接は読まず、symlink がなければ作成を提案するだけだった。

この規約を廃止し、AI は `.tmp/docs/CONTEXT.md`、`./CONTEXT.md`、`./docs/CONTEXT.md` の順に探して最初に見つかった 1 つを読むことにした。理由は次のとおりである。

- `.tmp/` は gitignore の対象であるため、symlink は clone や worktree を作成するたびに失われる。symlink がない間、AI は CONTEXT.md を読まずに作業していた
- symlink の作成は手作業であり、2026-11-12 には相対パスを誤って自分自身を指す symlink が作成された
- 規約が挙げていた利点のうち、変更を git 履歴で追えることと clone し直しても残ることは commit して配置すること自体の利点であり、直接読んでも得られる
- symlink だけが守っていたのは他人のリポジトリで root の `CONTEXT.md` を読まないことだが、commit された `CONTEXT.md` を読んで困る場面は見つからなかった

SessionStart の hook は以前からこの 3 つの場所を確認して context-md スキルを案内しているため、hook は変更していない。

## References

- 元の議論: aihero.dev /grill-with-docs (2026-06-09 会話)
