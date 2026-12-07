# Claude Projects の共通指示

claude.ai の Claude Projects すべてに適用する指示を記載する。
各 Project の指示欄にはこの文書の raw URL と、その Project 固有の指示だけを書く。

- 調整役とスレッドは、作業の最初に毎回この文書を読み、従う。
- 正とするのは master の最新版である。リポジトリを clone したスレッドは master を、clone していない調整役は次の raw URL を読む。
  - `https://raw.githubusercontent.com/berlysia/dotfiles/master/docs/claude-projects.md`

## 指示

- スレッドは作業の最初に、グローバル CLAUDE.md の元ファイル `home/dot_claude/CLAUDE.md` を読み、従う。
  - clone していない場合は次の raw URL を読む。
    - `https://raw.githubusercontent.com/berlysia/dotfiles/master/home/dot_claude/CLAUDE.md`
  - 本文中の `~/.claude/` は `home/dot_claude/` に読み替える。
    - 例：`~/.claude/rules/workflow.md` → `home/dot_claude/rules/workflow.md`
- 返事は日本語で書く。
- ユーザーに判断を仰ぐときは、何を決めるのか、どういう基準で考えるのか、選択肢ごとの得失、推奨とその理由を説明する。

## この文書の更新

- 特定の Project に依存しない指示は、Project の指示欄ではなくこの文書へ PR で追加する。
- 特定の Project だけに必要な指示は、その Project の指示欄に書く。
