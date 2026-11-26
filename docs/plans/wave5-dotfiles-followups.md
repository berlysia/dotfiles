# 波5（ja系のスキルを quipu に置き換える作業）の dotfiles 側の残件

ja系のスキル8つを消し、入口のスキルを quipu に付け替えた作業（ADR-0097）で残ったことを並べる。以下の節がすべて解消したら、このファイルを消す。

## quipu を配置できていない端末で ja系が消える

- 対象: dotfiles
- quipu の有効な build が無い端末（初回の build の失敗、node が24未満）でも、apply は sync-skills の `--delete` で ja系のスキルを消す。その端末では、新旧どちらの規範も無い状態になる。
- 今の守り: apply の最後に zz-verify が `[quipu-install]` の失敗と `Recover with: chezmoi apply` を出す。これは `tests/smoke/run_after_zz-verify-provisioning/run.sh` が確かめる。ja系を残す仕組みは入れていない。
- 再開の入口: 実際にこの状態になった端末が出たら、ja系を残す形にするかを決める。

## quipu の build が利用者の権限でコードを動かす

- 対象: dotfiles
- apply は quipu の master を取得し、利用者の権限で `pnpm install --ignore-scripts` と `pnpm run build` を動かす。利用者はこれを受け入れた（ADR-0097）。
- 再開の入口: quipu に、利用者のほかに push できる人が加わったら見直す。

## quipu へ移した残件

直す対象が quipu の参照になった残件は、quipu の `docs/plans/ja-carry-over-followups.md` に移した（2026-11-26、利用者の決定）。dotfiles と quipu の両方に関わる残件は、dotfiles 側の部分を元の文書に残し、quipu 側の部分を移したことを元の文書に書いた。

## 作業の後片付け

- 対象: dotfiles
- 一時の worktree tmp/ci-base-7dc2d98 とそのブランチは、利用者が端末で消す（`git-worktree-cleanup` と `git branch -D`）。
- test:heavy の master にもとからある失敗は `heavy-test-failures-on-master.md` で扱う。
