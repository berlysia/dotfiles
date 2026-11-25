# merge の後の後始末を 1 コマンドにする

merge 後に手動で行っている作業（worktree の削除、local branch の削除、本体 checkout の既定 branch の fast-forward、`chezmoi apply` の 4 つ）を 1 つの CLI に統合する課題である。完了したらこのファイルを削除する。

## 状態

提案・未着手。2026-10-29 に delivery-policy の merge 前待機時間の改修を優先したため後回しにした。

## 利用者が決めたこと

- 配置先は delivery-policy とは別の `~/.local/bin` の CLI とする。delivery-policy は保護パスに含まれ、分類器を通らずに実行されるためである。
- 「掃除はワークツリー削除と調和するようにしといてね」。worktree の削除は `git-worktree-cleanup` に委ね、merge 済み判定を自前で持たない。

## 分かっていること

- `git-worktree-cleanup <branch>` を対象指定で呼び出したときの終了コード:
  - 0: 削除した
  - 1: 対象が見つからない（すでに存在しない場合も含む）
  - 2: 残した
- cleanup は最初に `fetch --prune` を実行するが、branch は削除しない。削除しない理由はどこにも記載されていない。
- cwd が対象 worktree の内部にあると、cleanup はその worktree を「使用中」として残す。
- Claude Code の worktree hook（ADR-0033 D4）は、branch を CAS で削除する（`git update-ref -d refs/heads/<br> <tip>`）。
- chezmoi の source かどうかは、`dotfiles-sync-doctor:139` と同じ方法（`git -C "$(chezmoi source-path)" rev-parse --show-toplevel`）で判定できる。
- テストを `tests/heavy/*.test.mjs` に作成すれば、`.github/` を変更せずに CI で実行される。新しい CLI は `tests/heavy/cli-help.test.mjs` の `ROWS` にも 1 行追加する。

## 再開の入口

方針案（未レビュー）:

1. 引数は PR 番号とする。`gh pr view N --json state,headRefName,headRefOid` で、MERGED であることと local の tip が `headRefOid` と一致することの 2 点を確認する。一致すれば branch を CAS で削除する。この確認方法は merge 方式に依存しない。
2. 実行順序は cleanup、branch、ff、apply とする。
   - worktree がすでにない場合は、そのステップを完了済みとして続行する。
   - cleanup が 2 を返した場合は停止する。
3. ff は以下の 3 条件がすべて揃ったときのみ `merge --ff-only` で進める。stash は行わない。
   - 本体の HEAD が既定 branch を指している
   - status が空である
   - 先行 commit が 0 である
4. apply は `chezmoi status` が空であれば省略する。

着手時は Document Workflow の plan.md を通す。
