# worktree の置き場をリポジトリの外へ移す

提案・未決。出どころは dotfiles-feedback の 2 件である。

- 20261029T083851Z-eea90f8e8c20: 配置先を移行する提案
- 20261029T084310Z-f9c78f34c7ac: 上記提案で確認すべき hook 箇所の一覧

## `.git/` の下の worktree で Vite の開発サーバーが起動しない

- **観察**: `<repo>/.git/worktree/<branch>` に配置した worktree で、`pnpm run dev` が停止した。
  - エラーは `Failed to load url /.void/entry.ts` だった。
- 対象は cpk-events の views/web（void + Vite 8.3.4）である。
- 同じ内容を `.git/` の外へコピーすると正常に起動した。
- **報告者が挙げた原因**: worktree の絶対パスに `/.git/` が含まれるため、`.git` を危険な領域として除外するツールに拒否される。
  - Vite の配信拒否リスト（`server.fs.deny`）の既定値に `**/.git/**` が含まれている。void（Cloudflare）のプラグインも config で同じパターンを再追加するため、プロジェクト設定では除外できない。
  - Vite のファイル監視除外にも `**/.git/**` があり、こちらは Vite 側で固定されている。拒否リストをプラグインで書き換えれば起動はするものの、ファイル変更が反映されなかった。
- 報告者の見解: worktree を `.git/` 配下に置くと検索・エディタ・ファイル監視が自動除外してくれる一方、`.git` を安全上の理由で拒否するツールでは裏目に出る。プロジェクト側へプラグインを追加する回避策は避けたい。

## 直す方向の案

- 配置先を、リポジトリ外の兄弟ディレクトリへ変更する（例: `~/workspace/cpk-events.worktrees/<branch>`）。
- メインの作業ツリー外になるため、gitignore を追加しなくてもメインツリーを走査するツールに拾われない。
- worktree のパスに `.git/` が含まれないため、Vite などが正常に動作する。

## 変える範囲（送った人の見込み）

- `dot_local/bin/executable_git-worktree-create` と `executable_git-worktree-cleanup`
- `dot_claude/hooks/lib/claude-worktree*.ts`（WorktreeCreate と WorktreeRemove の配置先）およびそのテスト
- `rules/developer-experience.md` の Git Worktree Convention
- `rules/model-offloading.md` における Codex への `-C` パス確認方法（現行の基準が `<repo>/.git/worktree/`）
- 既存の `.git/worktree/` 配下にある worktree の移行手順

## `.git/worktree/` を前提にしている箇所

以下はコードリーディングによる調査結果であり、いずれも実機検証は未実施である。

- `dot_claude/hooks/lib/write-protection.ts` の `WORKTREE_DIR = "/.git/worktree/"`:
  - ドットを含むパスへの書き込みを拒否するルールの例外として、`.git/worktree/` 配下のみを worktree 内部として許可している。
  - 兄弟ディレクトリではパスにドットが入らないため、この例外は不要になる見込みである。削除するか、新配置先に合わせて修正するかを決定する。
  - 代わりに Claude Code の作業ディレクトリ外となるため、本体の権限確認が発生する見込みである。
- `dot_claude/hooks/lib/bash-write-hold.ts` の `WORKTREE_PATH`:
  - Bash の書き込み先が `.git/worktree/` 配下であれば保留せず通過させる処理である。修正するか削除するかを上記と同様に決定する。
- `dot_claude/hooks/lib/workflow-files.ts` の `findRepoToplevel`:
  - plan の `## Files` の相対パスをどの checkout 基準で解決するかを判定する。
  - worktree かどうかは、`.git` ファイルの gitdir が `<root>/.git/worktrees/`（git 管理情報）を指すかで判定している。管理情報の場所は配置先を移しても変わらないため、コード上は兄弟ディレクトリでも worktree と判定される。
  - 親方向へたどるループは `realRoot` に到達する前提で書かれている。root 外の target に対して実機で動作確認を行う。
- workflow-cli dir と承認表示:
  - wfDir はセッション開始場所の `.tmp/sessions/<id>`（`cli/workflow.ts` の `SESSIONS_SUBDIR`）で決まる。メインの作業ツリーで開始して兄弟 worktree で作業する構成なら、現行と変わらない。
  - worktree 内でセッションを開始した場合の wfDir の位置と gate 判定を検証する。
  - 承認質問に表示する作業ツリー名（`lib/workflow-approval.ts` の `describeApprovalWorkflow`）は wfDir の親ディレクトリ名を使用する。worktree 内で開始した場合、表示がブランチ名からディレクトリ名へ変わる見込みである。表示のみの変化かを確認する。

## 未決

- Claude Code の作業ディレクトリ外になることで、権限確認が増加しないか。
- 上記箇所のほかに、`.git/worktree/` を前提とした hook や guard がないか。
- 既存の worktree をどう移行するか。移行期間中、新旧両方の配置先を受け付けるかを決定する。
- ADR の変更を伴うため、Document Workflow（spec + plan-N）を通して進める。
