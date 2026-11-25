# Follow-ups: git write protection

git write protection の作業（spec.md、plan-1.md、plan-2.md）でスコープ外とし、後続タスクに回した項目をまとめる。いずれも別作業として Document Workflow で開始する想定である。

## 1. Bash の境界としてのサンドボックス（dotfiles 以外の repo）

### 背景

- フックによる Bash 字句判定は best-effort であり、境界ではない。自動レビューは判定の抜け穴を繰り返し検出した。
  - 例: グロブ、結合された短いオプション、`sh -c`、ラッパーの後ろのコマンド。
  - 修正するたびに hold が増加するのみで、完全に閉じきれない。
- 許可側の一覧（head の allowlist）へ反転する案は却下した。開発用コマンド（`pnpm install`、`make`、`bun run test`）の多くは任意コードを実行するため、一覧が成立しない。
- Claude Code の sandbox（`sandbox.enabled`）はコマンド形式によらず OS レベルで書き込みを制限し、子プロセスにも適用される（sandboxing.md「Protected paths」）。
  - 作業ディレクトリの `.git/hooks`、`.git/config`、`.gitconfig`、bare repo 化、`~/.claude` の大部分を既定で拒否する。
  - linked worktree 内から本体 repo の `.git` への書き込みは許可するが、その配下の `hooks/` と `config` は拒否のまま維持される。
  - 既定では、作業ディレクトリと temp 以外に書き込めない。

### 決まっていること

- サンドボックスを境界とする方針は妥当である。ただし実用化するには agent-vm のような周辺ツールが必要である。
  - 許可ドメインの調整、書き込み先の調整、拒否されたコマンドの扱い、プロジェクトごとの有効化など。
- dotfiles リポジトリでは使用しない。作業自体（`chezmoi apply` による home への配布）がサンドボックスと衝突するためである。dotfiles では残余リスクを一定範囲で許容する。
- `excludedCommands` に `chezmoi apply` を追加する回避策は採用しない。Claude が chezmoi のソースの `run_*` を編集したうえで、サンドボックス外で実行できてしまうためである。

### 未決

- 有効化の範囲: `~/workspace` の repo ごとに設定するか、user settings で全体有効化して dotfiles のみ除外するか。
- 抜け道の扱い: `allowUnsandboxedCommands: false` で閉じるか。`excludedCommands` に何を含めるか。
- ネットワーク: 許可ドメインの初期値（npm、GitHub など）。
- agent-vm との役割分担。
- ドッグフーディング: ツール自体は dotfiles リポジトリで開発する一方、このリポジトリはサンドボックス外で作業するというねじれをどう扱うか。
  - 候補: 検証時のみ `claude --settings '{"sandbox": {...}}'` でセッション限定で有効化する、または agent-vm 内で検証する。

### 最初の 1 手

- `https://code.claude.com/docs/en/sandboxing.md` と settings reference の `sandbox.*` を読み込み、`research.md` を作成する。
- `~/workspace` の代表的な repo で `/sandbox` を有効化し、日常作業（install、test、git、worktree）で何が停止するかを記録する。

## 2. `chezmoi apply` の自動承認

- 現状: `Bash(chezmoi apply *)` と `Bash(chezmoi apply)` が allow に含まれている（`home/dot_claude/.settings.permissions.json`）。Claude が chezmoi ソースを編集し、確認なしで home へ配備できる状態である。
- 案: allow から除外し、配備のタイミングを必ず人間の確認に通す。サンドボックスにおける「配備は人間が実行する」をルールで近似する形である。
- 決定事項: 見送っている（ユーザーの判断）。1 のサンドボックスの spec、または別の小規模作業で扱う。
- 未決: 毎回の確認コストを許容できるか。

## 3. chezmoi のソースの一般の配布路

- `home/dot_zshrc`、`home/.chezmoiscripts/run_*`、`home/dot_claude/**` などのソースは、配布されると本体の protected なファイル（`~/.zshrc` など）や `chezmoi apply` で実行されるスクリプトになる。
- しかし、ソースのファイル名は本体の protected 一覧に該当しない。今回は git 関連ソース（`*dot_gitconfig*`、`*dot_config/*git/**`）のみを ask とした。
- spec.md「Phase 1 で意図的に提供しない体験」を参照し、項目 2 とあわせて検討する。

## 4. 既存の Bash の allow の過大さ

本体がコマンド形式で承認する範囲の問題であり、フックの hold では閉じられない（spec.md「Phase 1 で意図的に提供しない体験」）。

- `Bash(xargs *)`: フラグ付き `xargs` を介した任意コマンドを承認してしまう（permissions.md「Wrappers」）。
- `Bash(gh config *)`: `gh config set editor` などで、gh が任意コマンドを実行する経路になる。
- `Bash(git rebase *)`、`Bash(git fetch *)`、`Bash(git worktree *)` など: サブコマンドのオプションによっては、config を使わずに外部コマンドを起動できる。
- 項目 1 のサンドボックスで閉じるか、ask ルールで絞り込むかを決定する。

## 5. 検証していない自動レビューの指摘

Bash の hold 追加に対する自動レビュー指摘のうち、次の 3 件は要約のみが届いている。

- 拒否リストが不完全で、ラッパーで迂回できる（`bash-write-hold.ts`）。単純コマンド名のみを見る判定では、`command sh -c …` のようなラッパーの後ろを見落としうる。
- 検証が不完全（`bash-write-hold.ts`）。
- パーサーとの食い違い（`bash-write-hold.ts`）。

対応方針（README「自動承認の hold」）: 追加するのは「フック固有の承認根拠によって protected パスへの書き込みが自動承認される」と検証できたパターンのみに限定し、それ以外は残余リスクとして README に記載する。項目 1 のサンドボックスを導入すれば、多くは不要になる。

## 参照

- 設計と判断: `git show 52dc6fd447:docs/plans/git-write-protection/spec.md`（K1〜K8、Risks、Phase 1 で意図的に提供しない体験）
- 実験の事実: `git show 52dc6fd447:docs/plans/git-write-protection/research.md`（U1、H11: フックの allow が本体の protected paths を消していた）
- 受け入れ: `git show 52dc6fd447:docs/plans/git-write-protection/acceptance.md`
- 残余のリスク: `home/dot_claude/hooks/README.md`「自動承認の hold」
