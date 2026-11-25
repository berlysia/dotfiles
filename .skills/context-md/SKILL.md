---
name: context-md
description: project に CONTEXT.md があるとき、語彙や参照の入口として読み、配置・参照・更新を判断するときに使う。CONTEXT.md がない通常作業には使わない。
---

# CONTEXT.md Rules

プロジェクトごとのドメイン語彙を AI が事前に読み込む単一エントリ機構の仕様 SSoT である。

## 目的

- 各プロジェクトの新規概念・用語・cardinality・ステータス遷移を AI が session 開始時に取得し、毎回 grep / 質問で再構築する負荷を減らす
- 他人のプロジェクトでは、ファイル構造に侵入せず `.tmp/` gitignore 配下で完結できるようにする
- aihero.dev の grill-with-docs 思想（Socratic 質問で語彙を確定する）を将来のスキルとして接続する基盤を提供する

## 配置

- 個人用の置き場: `${projectRoot}/.tmp/docs/CONTEXT.md`。commit して配置する場合は root または `docs/` に置く（詳細は「読む順」を参照）
- 既存の `.tmp/` gitignore と WIP docs 規約に従う（各プロジェクトに新規 gitignore ルールを要求しない）
- GC 対象外: `.tmp/docs/` は永続扱いである。chezmoi の GC スクリプトは `.tmp/sessions/` の path-prefix のみを対象とする SAFE pattern を用いる

## 構造 (3 区分)

CONTEXT.md は以下の 4 区分で構成する。template（`~/.claude/templates/context.md`）がこの構造を提供する。

1. **Authoritative references** — `@path` で project-side SSoT（`CONTRIBUTING.md`、`README.md` 等）を index する。各エントリは 1 行要約のみとする（要約と本体の drift を最小化し、本体を SSoT として保つ）
2. **History** — ADR（`docs/decisions/`）など経緯の記録を index する。拘束ではなく、外部の事実のみが前提であり、その時点の選択は既定値として読む
3. **Personal observations** — 個人理解をインライン記述する。grill で得た語彙定義、ステータス遷移、暗黙ルール、自身の暫定理解等を記す。チーム合意が必要な内容は `docs/` 配下や ADR へ昇格する
4. **Open questions** — チーム確認用 TODO である。確認後は Authoritative references（合意済みの場合）または Personal observations（自身の解釈の場合）へ移動する

## 参照解決規約 (`@path`)

- **syntax は CLAUDE.md の path reference と同じ見た目**: `@` プレフィックス + path 表記
- **解決メカニズムは異なる**:
  - CLAUDE.md 内の `@path` は Claude Code が読み込み時に自動展開する system 機構である
  - CONTEXT.md 内の `@path` は system 機構の対象外である。「人間と AI が共有する表記規約」として、AI は session 開始時に CONTEXT.md を Read した後、必要時に明示的に該当 path を Read する
- **path 種別**: `${projectRoot}` 相対（例: `@docs/decisions/NNNN-foo.md`）を基本とする

## degraded mode

- **CONTEXT.md 不在時**: 事前読込せず、Document Workflow と他機能は通常動作する。AI 指示文（CLAUDE.md の Per-Project Context セクション）で「ファイルが存在すれば読む、なければ無視」と明示する
- **MVP 段階の同値性**: 本 MVP では grill スキル（Socratic 質問発火）が未実装のため、CONTEXT.md 不在時の degraded mode と grill 未実装の常時状態は事実上同値である。grill スキルが後続 ADR で実装された段階で初めて挙動差（grill 発火 vs 非発火）が観測可能になる

## grill 発火条件 (将来の skill 実装前提)

将来 `/grill` スキルを実装する際、以下のいずれかが成立した場合のみ発火する設計とする（本スキルで予約）:

- 新規ドメイン概念がオーダーに含まれる（例: 新機能の名前空間、新しい entity タイプ）
- 既存用語と衝突する用語がオーダーに含まれる（例: 既存「Order」と新規「Order」が別物として登場）
- ユーザーが多義語を意識せず使用している（例: 「セッション」がブラウザセッション / Claude セッション / ユーザーセッションのいずれを指すか不明瞭）

**非該当（発火させない）**:

- bug fix / rename / mechanical refactor（決定論的変換、新規概念導入なし）
- 設定変更 / 依存追加（ドメイン語彙が動かない）
- 既存概念への小規模追加（語彙は安定）
- mechanical-lane criteria 全 4 条件 AND 成立タスク

## 読む順

AI は session 開始時に、次の順で探し、最初に見つかった 1 つを読む。

1. `.tmp/docs/CONTEXT.md`
2. `./CONTEXT.md`
3. `./docs/CONTEXT.md`

いずれも見つからない場合は degraded mode である。

`.tmp/docs/CONTEXT.md` は commit しない個人用の置き場である。自分のリポジトリでは、root か `docs/` に commit して配置してよい。commit した版は git の履歴で変更を追え、clone や worktree を作り直しても残る。

commit した版へ向けた symlink を `.tmp/docs/` に作る必要はない。AI も作成を提案しない。共有 `.tmp` の実体は checkout の外にあり、worktree を削除しても残るが、clone には引き継がれない。

dotfiles リポジトリは、root の `CONTEXT.md` を commit して運用している。

## template

- **場所**: `~/.claude/templates/context.md`
- **初期化**: 開発者が必要なプロジェクトで手動コピーする。自動生成しない（不要プロジェクトへの増殖を回避）
- **template ヘッダ規約**:
  - commit 禁止: 個人スコープのため `.tmp/` gitignore + template ヘッダ注意書きで二重防御する
  - 要約 1 行最小: Authoritative references の要約は 1 行に絞る（本体との drift surface を最小化）

## 未実装の検討事項

grill スキル / context-audit / session-start hook / allowlist 規約 / `.tmpl` 規約の棚卸しは、後続で判断する。

## 届く経路

SessionStart hook が CONTEXT.md を検出したときに読み込みを案内する。
