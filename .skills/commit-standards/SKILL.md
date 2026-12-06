---
name: commit-standards
description: Use when creating a Git commit to choose its boundaries, staged files, and message. Do not use for PR descriptions or Git operations that do not create a commit.
read-before: ["Bash(git commit)"]
---

# Git Commit & PR Standards

## Commit body and comments

- **コミットの本文に Why**: 変更の理由（意図・決定・制約）は commit 本文に記載する（Contextual Commits の action lines。後述の Contextual Commits の項目を参照）

## Git Commit & PR Standards

- Keep moves separate from behavior changes so each commit passes checks and its description stands alone. Stage the next group only after the preceding commit succeeds.
- Require commit signing only when the repository's policy or local Git configuration requires it; do not bypass that requirement without permission.
- Stage intended files individually to exclude generated caches, and check document formatting even when hooks omit it.

- Conventional Commit format: `<type>(<scope>): <description>`
- Types: feat, fix, refactor, test, docs, chore, perf, style, build, ci
- Present tense imperative, lowercase, no trailing period
- Apply the `pr-description` skill's 「タイトル」 criteria to the description.
- Follow the `pr-description` skill's 「リンクの書き方」 for links.
- commit メッセージに内部の名前（端末名・ホスト名、社内のサービス名、個人の環境のパス）を書かない。非公開の repo でも同じ
- Commit body follows [Contextual Commits](https://github.com/berserkdisruptors/contextual-commits) — use action lines (`intent`, `decision`, `rejected`, `constraint`, `learned`) to capture reasoning the diff cannot show
- Use `/commit` for complex multi-type changes
- PR titles and descriptions: follow the `pr-description` skill

## commit 列を変換の連なりにする

commit 列は、最終的な差分を 1 つ作って分けたものではなく、意味のある変換を順に重ねたものにする。各 commit は 1 つの変換を行い、読む人は前の状態から何をしたかを 1 つずつ追える。最終的な差分をまとめて読む必要がなくなる。

- 順序にも意味を持たせる。振る舞いを変えない準備を先に置き、移動、振る舞いの変更の順に重ねる。準備とは、境界を整える、名前を変える、関数を切り出すといった変換を指す。
- 準備の commit が大きくなったときは、既存のコードが今回の操作に抵抗している。準備を別の commit に分けると、その抵抗が diff に現れ、読む人にも見える。
- 途中で試して戻した変換は commit 列に残さない。push する前に、変換の順に並べ直す。

## 届く経路

`git commit` の前に、未読なら gate がこのスキルの読み込みを求める。
