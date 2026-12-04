# delivery-policy merge の重複起動と、merge 済みでの終了コード 30

同一 PR に対して `delivery-policy merge` を重複起動すると、同じ PR を二重に待機する。merge 済み PR で終了コード 30 になる件は修正済みである。残りの手順が完了したらこのファイルを削除する。

## 状態

重複起動の拒否は未実装である。出典: dotfiles-feedback 20261030T024901Z-264827650619。

## 分かっていること

- 2026-10-30 に、PR berlysia/dotfiles-archive#512 に対して `delivery-policy merge 512` を background で 4 回起動し、4 プロセスが同時に待機した。結果は `0: merged berlysia/dotfiles-archive#512` が 1 件、`0: already merged at ...` が 2 件、`30: PR state is MERGED` が 1 件だった。
- 重複の原因はエージェントの挙動にある。完了通知が届く前に出力ファイルを読み込み、`waiting:` 行しかない状態を「結果行がない」と誤認して同一コマンドを再起動した。
- round 先頭で `readHead` が MERGED を取得すると終了コード 0 で終了する（`home/dot_claude/hooks/cli/delivery-policy.ts` の `alreadyMergedReason` 呼び出し）。
- 同一 round 内の再読み込みで MERGED を取得し、head が待機中の sha と一致すれば `alreadyMergedReason` により 0 となる。head が異なれば 11 となる。
- 同一 PR に対する重複起動を CLI は拒否していない。
- `developer-experience.md` の Delivery Policy では終了コード 30 を「人に戻す」と定義している。merge 済みで 30 が返ると、不要な手動対応をユーザーへ依頼することになる。

## 未確認

- 終了コード 30 になったのは、2 回の読み込みの間に別プロセスが merge を完了したためと推測している。再現は未確認である。

## 再開するときの手順

1. 同一 (repo, PR) に対する `merge` が実行中の状態で次の起動が来た場合、待機せず専用の終了コードで終了する。実装方式は lock または pid ファイルから選択する。
2. 規約の「結果の行が無ければ起動し直す」に、完了通知が届いてから出力を読み込む前提を追記する。

待ち記録の同時書き込みは `docs/plans/delivery-policy-waits-concurrency.md` で扱う。重複起動そのものは対象外である。
