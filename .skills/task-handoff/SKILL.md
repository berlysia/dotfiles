---
name: task-handoff
description: Identify current session's task list and generate commands to start a new Claude session sharing the same tasks, and choose where a conversation handed to another agent or model runs (Herdr or elsewhere). Use when "handing off", "continuing later", "resuming tasks", "hand this conversation to another model", or preparing work for next session.
context: inherit
---

# Task Handoff

現在のセッションのタスクリストを特定し、次のClaudeセッションで同じタスクを引き継ぐためのコマンドを生成する。

## 対話の引き継ぎ先を選ぶ

利用者が新しい相手と直接話し続ける引き継ぎ（「続きを任せたい」「この会話を別のモデルに渡して」）では、先に引き継ぎ先の端末を決める。作業を任せて結果だけ受け取る依頼は対話の引き継ぎではないため、`casm` スキルに従う。利用者が起動方法を指定したら、その指定に従う。

1. 動いている場所を確かめる。環境変数 `HERDR_ENV=1`・`HC_TERMINAL_ID`・`HC_TERMINAL_SOCKET` のどれかがあれば、Herdr（herdr-core）の pane で動いている。
2. **Herdr の pane で動いているとき**は、Herdr に新しい端末を起動して引き継ぐ。利用者には聞かない。
   - 起動は `hc run --bg --name <端末名> [--cwd <dir>] <agent> ...` で行う。agent とモデルは利用者の指定に従う。
   - hc の端末は既定で起動元の agent の配下に置かれ、起動元と一緒に止まる。元のセッションを終える場合は `--no-parent` を付ける。
   - 起動後、`hc ls` で端末が動いていることを確かめ、`hc read <端末名> --lines 40` で指定のモデルで起動したことを確かめる。
   - 利用者が Herdr のアプリで見ているなら、起動した端末がアプリのタブに出ているかを確かめる。`hc run` で起動しただけでは、アプリにタブを作らないことがある。`herdr-app do agent.focus` で成功が返っても、選択中のタブは変わらないことがある。
     1. 利用者が見ているマシンで `herdr-app ls` を実行し、スペース・タブ・端末を確かめる。起動したマシンと画面のマシンが違うときは、画面側の一覧に出る端末 ID（`<マシン>/` で始まる）を使う。
     2. 端末がどのタブにも無ければ `herdr-app do terminal.keep --terminal <端末ID> --place tab` でタブに置く。タブがあれば `herdr-app do tab.select --id <タブID>` で選ぶ。どちらも応答の後に反映されるため、少し待つ。
     3. もう一度 `herdr-app ls` を実行し、そのタブが選択され、起動した端末が入っていることを確かめてから、スペースとタブの名前を利用者に伝える。確かめられないときは、起動したことと下の接続方法を伝える。
   - 端末名と、接続方法（`hc attach <端末名>`、離れるときは Ctrl+\）を利用者に伝える。
3. **Herdr の外で動いているとき**は、動いている場所に合う出し先を挙げ、どれにするかを利用者に聞く。候補は次のとおり。
   - 画面のある端末: claude なら新しい端末を開く link（`repo-handoff open`）。同じ Claude で続けるなら下の経路 A・B も使える。
   - SSH 先など画面の無い端末で `hc` が入っているとき: Herdr に起動し、利用者が `hc attach` でつなぐ。
   - どちらでもないとき: 利用者が手で打つ起動コマンドを示す。

Claude のタスクリストを同じ Claude の次のセッションへ渡す場合は、以下の手順を続ける。

## 前提

- タスクは `~/.claude/tasks/<task-list-id>/<num>.json` に保存される
- `cat <file> | jq '.subject'` でタスクの件名、`.description` で詳細を確認可能
- `CLAUDE_CODE_TASK_LIST_ID` 環境変数でタスクリストIDを指定すると、新規セッションで同じタスクリストを共有できる（Claude Code内部で最優先参照される）

## ワークフロー

### Step 1: 現在のタスクリストを取得

TaskList ツールを呼び出し、現在のセッションにタスクがあるか確認する。

タスクがない場合は「タスクリストが空です。先に `/decompose` でタスクを作成するか、TaskCreate でタスクを追加してください。」と案内して終了する。

### Step 2: タスクリストIDを特定

タスクリストID（= `~/.claude/tasks/` 配下のディレクトリ名）を特定する。

`$CLAUDE_TASK_LIST_ID` が設定済みならそれを使用。未設定なら `claude-task-list-id` スクリプトで検索する。

1. TaskGet で最初のタスクの subject を読み取る
2. 以下を実行:

```bash
echo ${CLAUDE_TASK_LIST_ID:-$(claude-task-list-id "<TaskGetで取得した最初のタスクのsubject>")}
```

出力されたディレクトリ名が TASK_LIST_ID となる。

**見つからない場合**: `~/.claude/tasks/` にまだ書き込まれていない可能性がある。ユーザーに「タスクが未保存の可能性があります」と通知する。

**注意**: `TASK_LIST_ID` はタスクファイルの格納ディレクトリ名であり、通常はセッションIDと一致するが、`CLAUDE_CODE_TASK_LIST_ID` 環境変数で別セッションのタスクリストを使用している場合は異なる。`--resume` に渡すセッションIDとは区別する。

### Step 3: タスクサマリーを表示

以下の形式で現在のタスク状況を表示する:

```markdown
## タスクリスト状況

**タスクリストID**: `<task-list-id>`
**タスクディレクトリ**: `~/.claude/tasks/<task-list-id>/`

| #   | Status         | Subject       |
| --- | -------------- | ------------- |
| 1   | ✅ completed   | タスク件名... |
| 2   | 🔄 in_progress | タスク件名... |
| 3   | ⏳ pending     | タスク件名... |

**集計**: ✅ N completed / 🔄 N in_progress / ⏳ N pending
```

### Step 4: タスクの自己完結性を簡易評価

各 pending/in_progress タスクの description を確認し、以下の基準で簡易評価する:

- **What**: 何をするか明確か
- **Where**: 対象ファイル/場所が特定されているか
- **How**: 実装方法の手がかりがあるか

3つすべてを満たすタスクは ✅、不足があるタスクは ⚠️ マーク付きで表示する。

⚠️ が1つ以上ある場合は、以下のメッセージを追加:

```
> ⚠️ 一部のタスクに文脈が不足しています。`/task-enrich` で説明を拡充してからハンドオフすることを推奨します。
```

### Step 5: 引き継ぎ経路を判定する

引き継ぎ先には 2 経路あり、**env 変数を渡せるかどうか**が異なる。先にどちらかを確定させる。

| 経路                                                   | env の扱い                                                                                                         | 生成物                                      |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| **A. `/clear` して同じプロセスで続ける**（既定・最頻） | env は一切渡せない。`claude` プロセスは起動済みで、session 途中の `export` は Bash 呼び出し 1 回限りにしか効かない | `/clear` 後に貼る**プロンプト本文**         |
| **B. `claude` を起動し直す**                           | 起動コマンドの前置きで env を渡せる                                                                                | `ENV=... claude "..."` の**シェルコマンド** |

**禁止**: どちらの経路でも `export DOCUMENT_WORKFLOW_DIR=...` / `export CLAUDE_CODE_TASK_LIST_ID=...` を「次セッションで実行させる手順」として書くこと。既に起動しているプロセスの env は差し替えられないため、無効な指示になる。

Document Workflow が進行中か（wfDir（`workflow-cli dir` の `wfDir=`）に `research.md` / `spec.md` / `plan*.md` があるか）を確認し、あれば旧 dir の実パスを控える:

```bash
workflow-cli dir && ls "<wfDir の値>" 2>/dev/null
```

#### 経路 A: `/clear` 後に貼るプロンプト

`/clear` は session を終了して新しい session id を発行するため、wfDir は新しい `.tmp/sessions/<新 id 先頭8桁>` に切り替わり、タスクリストも新規になる。旧成果物は**パスで明示し、コピーさせる**（auto-review hash は文書内容から算出されるため、dir を移しても承認状態は保たれる）。

```markdown
## `/clear` 後に貼るプロンプト

\`\`\`
タスクを引き継ぎます。

1. 前セッションの Document Workflow 成果物を現セッションの dir に取り込む:
   cp -a .tmp/sessions/<旧 id 先頭8桁>/. <新 session の wfDir>/
2. 前セッションのタスクは ~/.claude/tasks/<task-list-id>/ にある。読み込んで TaskCreate で再登録するか、内容を確認して作業を再開する
3. /execute-plan でタスクを順番に実装（ビルド・テスト検証付き）
   CLAUDE.md にプロジェクト固有のルールがあれば従ってください。
   \`\`\`
```

Document Workflow が進行中でない場合は手順 1 を省略する。

#### 経路 B: 新プロセスを起動するコマンド

Step 4 の評価結果に応じて、`claude "<prompt>"` 形式のコマンドを生成する。プロンプトには**確認手順・関連ドキュメント・推奨フロー**を含め、次セッションが自律的に作業を再開できるようにする。Document Workflow が進行中なら `DOCUMENT_WORKFLOW_DIR=<旧 dir>` も前置きに含める（この形なら起動時 env として有効）。

#### ⚠️ タスクに文脈不足がある場合

```markdown
## ハンドオフコマンド

\`\`\`bash
CLAUDE_CODE_TASK_LIST_ID=<task-list-id> DOCUMENT_WORKFLOW_DIR=<進行中なら旧 dir、なければ省略> claude "タスクを引き継ぎます。以下の手順で進めてください:

1. TaskList でタスク一覧を確認
2. /task-enrich でタスク説明を検証・拡充（一部のタスクに文脈が不足しています）
3. 拡充完了後、/execute-plan でタスクを順番に実装（ビルド・テスト検証付き）
   CLAUDE.md にプロジェクト固有のルールがあれば従ってください。"
   \`\`\`
```

#### ✅ タスクが自己完結している場合

```markdown
## ハンドオフコマンド

\`\`\`bash
CLAUDE_CODE_TASK_LIST_ID=<task-list-id> DOCUMENT_WORKFLOW_DIR=<進行中なら旧 dir、なければ省略> claude "タスクを引き継ぎます。以下の手順で進めてください:

1. TaskList でタスク一覧と各タスクの状態を確認
2. /execute-plan でタスクを順番に実装（ビルド・テスト検証付き）
   CLAUDE.md にプロジェクト固有のルールがあれば従ってください。"
   \`\`\`
```

**注意**: タスクの description が自己完結していることが前提である。会話コンテキストは新セッションに引き継がれないため、description に必要な文脈がすべて含まれている必要がある。

### Step 6: 推奨フローの案内

最後に推奨ワークフローを案内する:

```markdown
## 推奨ハンドオフフロー

### ハンドオフ前（このセッション）

1. `/task-enrich` でタスク説明を検証・拡充（⚠️ がある場合は必須）
2. 必要に応じて `/session-memo` でセッションの文脈を保存

### 新セッション開始後

1. 経路 A なら `/clear` してから生成プロンプトを貼る / 経路 B なら生成コマンドで新プロセスを起動（どちらもプロンプトに手順が含まれています）
2. `TaskList` でタスク一覧を確認
3. `/execute-plan` で自動実行、または手動で1タスクずつ実装

### 利用可能なスキル

| スキル          | 役割                       |
| --------------- | -------------------------- |
| `/task-enrich`  | タスク説明の検証・拡充     |
| `/execute-plan` | タスクの順次自動実行       |
| `/session-memo` | セッション文脈の保存・参照 |
| `/decompose`    | 複雑タスクの分解           |
```

## 連携スキル

| スキル                       | 役割                   | タイミング             |
| ---------------------------- | ---------------------- | ---------------------- |
| `/task-enrich`               | タスク説明の検証・拡充 | ハンドオフ前に実行推奨 |
| `/session-memo`              | セッション文脈の保存   | ハンドオフ前（任意）   |
| `/execute-plan`              | タスクの順次自動実行   | 新セッションで使用     |
| `/decompose`                 | 複雑タスクの分解       | タスク作成時           |
| `/task-handoff` (このスキル) | 次セッション引き継ぎ   | セッション終了時       |
