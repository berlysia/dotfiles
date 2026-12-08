# Claude Projects の共通指示

claude.ai の Claude Projects すべてに適用する指示を記載する。
各 Project の指示欄にはこの文書の raw URL と、その Project 固有の指示だけを書く。

- 調整役とスレッドは、作業の最初に毎回この文書を読み、従う。compact の要約から作業を再開したときも読み直す。
- 正とするのは master の最新版である。リポジトリを clone したスレッドは master を、clone していない調整役は次の raw URL を読む。
  - `https://raw.githubusercontent.com/berlysia/dotfiles/master/docs/claude-projects.md`

## 指示

- casm の project と共通の指示 `docs/projects-common.md` を読み、従う。
  - clone していない場合は次の raw URL を読む。
    - `https://raw.githubusercontent.com/berlysia/dotfiles/master/docs/projects-common.md`
- スレッドは作業の最初に、グローバル CLAUDE.md の元ファイル `home/dot_claude/CLAUDE.md` を読み、従う。
  - dotfiles を clone したスレッドでは、このリポジトリの SessionStart hook が `~/.claude/CLAUDE.md` と `~/.claude/rules/` に配置する。配置後に始まったターンでは自動で読み込まれ、compact の後も読み直される。読み込まれていないときだけ自分で読む。
  - clone していない場合は次の raw URL を読む。
    - `https://raw.githubusercontent.com/berlysia/dotfiles/master/home/dot_claude/CLAUDE.md`
  - 自分で読む場合、本文中の `~/.claude/` は `home/dot_claude/` に読み替える。
    - 例：`~/.claude/rules/workflow.md` → `home/dot_claude/rules/workflow.md`

## この文書の更新

- casm の project にも当てはまる指示は `docs/projects-common.md` へ、Claude Projects だけに当てはまる指示はこの文書へ PR で追加する。
- 特定の Project だけに必要な指示は、その Project の指示欄に書く。
