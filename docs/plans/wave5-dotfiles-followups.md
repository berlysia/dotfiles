# 波5（ja系のスキルを quipu に置き換える作業）の dotfiles 側の残件

ja系のスキル8つを消し、入口のスキルを quipu に付け替えた作業（ADR-0097）で残ったことを並べる。以下の節がすべて解消したら、このファイルを消す。

## quipu を配置できていない端末で ja系が消える

見送り（2026-11-27、利用者が承認した計画で決定）。実害が出るまで着手しない。

- 対象: dotfiles
- 起きること: quipu の有効な build が無い端末がある。初回の build の失敗、node が 24 未満、pnpm が無い場合である。この端末で apply すると、sync-skills の `--delete` が古い ja系のスキルを消し、quipu のスキルも入らない。
- 今の守り:
  - apply の最後に zz-verify が `[quipu-install]` の失敗と `Recover with: chezmoi apply` を出す（`tests/smoke/run_after_zz-verify-provisioning/run.sh` が確かめる）。
  - 入口のスキル（tanteki、koncise、japanese-tech-writing）は、quipu の参照を読めなければ作業を止めて伝える。
- ja系の古い写しを残す仕組みは入れない。入口は quipu の参照しか読まないので、古い ja系を残しても使われない。
- quipu の clone が無いときは、install スクリプトが WARNING の行を出すだけで、marker を作らない。zz-verify も何も出さない。ただし、clone の取得に失敗した apply は run_after の前で止まる。2026-11-27 に chezmoi v2.74.0 で、取得できない git-repo の external を置いて apply した。apply は `exit status 128` で止まり、run_after のスクリプトは走らなかった。clone が無いまま run_after まで進むのは、`CHEZMOI_QUIPU_SRC` が clone でない場所を指す場合などに限られる。
- 見立てと判断（自身／subagent）:
  - 最悪の場合: 入口のスキルが規範を読めずに止まる。データは失わない。／同じ。
  - 条件と頻度: build の失敗か、node や pnpm が無い端末での apply。整った端末では起きず、通常の使い方で 100 回に 1 回未満（コードからの推定）。clone が無い経路は、通常の apply ではほぼ起きない。／同じく 100 回に 1 回未満。clone が無い経路は 1000 回に 1 回未満。
  - 戻せない・気づけない: いいえ（apply のやり直しで戻り、zz-verify か入口の停止で気づける）。／いいえ。
  - 深刻度が高い: いいえ（失うのは日本語の補助のスキルだけ）。／いいえ。
  - 頻繁に起きる: いいえ。／いいえ。
- 再開の入口: 実際にこの状態になった端末が出たら、表示と復旧の手順を足すかを決める。

## quipu の build が利用者の権限でコードを動かす

現状維持（2026-11-26、利用者の決定）。見直しの条件つき。

- 対象: dotfiles
- apply は quipu の master を取得し、利用者の権限で `pnpm install --frozen-lockfile --ignore-scripts` と `pnpm run build` を動かす。
- 守る境界は build ではなく「quipu の master に何が入るか」である。build を sandbox に入れても、同じ commit の CLI（`~/.local/bin/quipu`）とスキル本文は、あとで利用者の権限で動き、読まれる。
- 受け入れるリスク: quipu の master に書き込める者は、利用者が次に apply したとき、利用者の権限でコードを動かせる。`--ignore-scripts` は依存の lifecycle script だけを止め、quipu 自身の `pnpm run build` は止めない。
- 2026-11-26 に gh で確かめた事実: quipu は private で、master に branch protection は無く、deploy key も無い。直近 100 commit の committer は berlysia だけである。
- 再開の入口（どれか 1 つが起きたら見直す）:
  - quipu に collaborator が加わったとき
  - 書き込み権限を持つ deploy key か GitHub App を足したとき
  - エージェントが利用者の資格情報で quipu の master へ PR を通さず直接 push する運用を始めたとき
  - quipu を public にしたとき（外部からの PR を merge する経路ができる）
  - GitHub の資格情報（SSH 鍵、gh のトークン）の漏えいが疑われたとき

## quipu へ移した残件

直す対象が quipu の参照になった残件は、quipu の `docs/plans/ja-carry-over-followups.md` に移した（2026-11-26、利用者の決定）。dotfiles と quipu の両方に関わる残件は、dotfiles 側の部分を元の文書に残し、quipu 側の部分を移したことを元の文書に書いた。

## 作業の後片付け

- 対象: dotfiles
- 一時の worktree tmp/ci-base-7dc2d98 とそのブランチは、利用者が端末で消す（`git-worktree-cleanup` と `git branch -D`）。
- test:heavy の master にもとからある失敗は `heavy-test-failures-on-master.md` で扱う。
