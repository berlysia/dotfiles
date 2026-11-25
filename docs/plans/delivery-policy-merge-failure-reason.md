# delivery-policy merge の失敗の理由が空になる

`gh pr merge` が 0 以外で終了し stderr が空の場合、`delivery-policy merge` の理由が `gh pr merge failed:` のみになる。解消したらこのファイルを削除する。

## 状態

不具合・未修正。出どころ: dotfiles-feedback 20261029T091624Z-a3f92693a635。対象: `home/dot_claude/hooks/cli/delivery-policy.ts` の `gh pr merge failed` の理由を組み立てる行。

## 分かっていること

- 2026-10-29 に `~/.local/bin/delivery-policy merge 478` が exit 40 を返した。出力の最終行は `delivery-policy: 40: gh pr merge failed:` で、コロンの後ろが空だった。
- 直後に `gh pr view 478` を実行すると、state は MERGED、mergedAt は 2026-10-29T09:14:36Z だった。
- 実行時の cwd は、その PR の head ブランチの worktree（`.git/worktree/fix/...`）だった。
- 報告には 2 つの問題が含まれていた。1 つ目は merge 完了済みでも exit 40 を返す問題であり、背景の 1 回呼び出しで待つ改修（ADR-0046 の 2026-10-29 の節）で修正した。`gh pr merge` の失敗後に PR を再取得し、MERGED かつ head が一致すれば exit 0 を返す。
- 2 つ目は理由に stderr のみを使用する問題である。stderr が空だと理由も空になり、gh の終了コードと stdout は含まれない。こちらは未修正である。

## 未確認

- gh が 0 以外で終了した原因は判明していない。
- worktree 内で実行したことが関係するかも未確認である。

## 再開するときの手順

理由に gh の終了コードと stdout を追加し、出力は既存の `sanitizeLine` で 1 行に整形する。その前に、上記改修を配布した後の delivery-policy で同じ失敗が再現するかを確認する。再現した場合は、gh が 0 以外で終了した原因を調査する。
