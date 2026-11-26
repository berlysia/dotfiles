# 波5（ja系のスキルを quipu に置き換える作業）の dotfiles 側の残件

ja系のスキル8つを消し、入口のスキルを quipu に付け替えた作業（ADR-0096）で残ったことを並べる。以下の節がすべて解消したら、このファイルを消す。

## quipu を配置できていない端末で ja系が消える

- 対象: dotfiles
- quipu の有効な build が無い端末（初回の build の失敗、node が24未満）で apply すると、sync-skills の `--delete` が ja系のスキルを消し、新旧どちらの規範も無い状態になる。
- 今の守り: apply の最後に zz-verify が `[quipu-install]` の失敗と `Recover with: chezmoi apply` を出す（`tests/smoke/run_after_zz-verify-provisioning/run.sh` が確かめる）。ja系を残す仕組みは入れていない。
- 再開の入口: 実際にこの状態になった端末が出たら、ja系を残す形にするかを決める。

## quipu の build が利用者の権限でコードを動かす

- 対象: dotfiles
- apply は quipu の master を取得し、利用者の権限で `pnpm install --ignore-scripts` と `pnpm run build` を動かす。利用者はこれを受け入れた（ADR-0096）。
- 再開の入口: quipu に、利用者のほかに push できる人が加わったら見直す。

## quipu で扱う残件

docs/plans の次の項目は、直す対象が quipu の参照の文書になった。quipu の docs/plans に移すかは、利用者に聞いて決める。

- 対象: quipu。`heavy-test-failures-on-master.md` の「配布する文書からの ADR の参照」のうち、quipu-card の SKILL.md の例「ADR-0084 の K5 のまま送らない」
- 対象: quipu。`ja-notation-diagram-names.md` の全体（notation.md）
- 対象: quipu。`kuden-writing-intake.md` の「置き場」の心得1（notation.md）
- 対象: dotfiles と quipu。`ja-notation-translationese-followups.md` の「書き手・読み手を言い換える」と「工程の意味の段」、`yomiyasu-upstream-and-japanese-check.md` の「推敲の規則をほかの入口にも当てる」

## 作業の後片付け

- 対象: dotfiles
- 別のセッションが作った未 merge のブランチ add-quipu-skill の扱いを、利用者に聞いて決める。
- 一時の worktree tmp/ci-base-7dc2d98 とそのブランチは、利用者が端末で消す（`git-worktree-cleanup` と `git branch -D`）。
- test:heavy の master にもとからある失敗は `heavy-test-failures-on-master.md` で扱う。
