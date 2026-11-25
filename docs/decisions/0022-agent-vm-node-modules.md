# ADR-0022: agent-vm の VM では、repo の node_modules を VM ローカルのディスクに差し替える

## Status

accepted (2026-10-02)

## Context

ADR-0018 は、repo を host と同じパスで VM に mount する。そのため `node_modules` もツリーの一部として共有される。TS7 のネイティブコンパイラ（`@typescript/typescript-<platform>-<arch>`）や oxc 系のパッケージは、install したプラットフォームの分だけを導入する。mac で install した repo で VM の claude が `tsc` を実行すると `Unable to resolve @typescript/typescript-linux-arm64` で失敗し、逆に VM で install し直すと mac 側が壊れる。

対象は agent-vm で作成するすべての machine とし、repo ごとの設定は要求しない。

設計の全文は `git show 52dc6fd447:docs/plans/agent-vm/node-modules/spec.md`（K1〜K10、R1〜R7）と `plan-1.md`〜`plan-3.md` にある。実験結果は `research.md` にある。

## Decision

ツリーは共有したまま、install 物の層だけを machine ごとに分離する。

- VM 内で、worktree 内の `package.json` を持つ各ディレクトリ（パッケージ）の `node_modules` を、VM ローカルの保存先への bind mount に差し替える。パッケージ単位にするのは、npm、yarn、bun の hoisted 配置がパッケージ配下にプラットフォーム別の実体を置くためである（K1）。
- mount の仕組みは VM 側のヘルパー `agent-vm-node-modules` に集約する。サブコマンドは `sync <repo>`（収束処理。これが正となる）、`attach <worktree>`、`remove <worktree> -- <command>` を持つ。いずれも冪等であり、1 つのロックで直列化する。
- 呼び出しの入口は 3 つあり、いずれも収束を早める近道である。launcher 起動ごとの `sync`（失敗しても起動を停止しない警告とする）、`git-worktree-create`（VM では `attach`、host では `agent-vm node-modules-sync`）、`git-worktree-cleanup`（VM では `remove` で git の削除をラップする）。Claude Code の worktree では、hook の経路が同じ `attach` と `remove` を使う（ADR-0033 の Amendments）。
- ヘルパーは chezmoi で VM にのみ配布する。ADR-0018 K17 の VM 許可リストに追加し、host では無視する。cloud-init と bootstrap の契約（ADR-0021 K9）には触れない。
- ヘルパーは権限の境界ではなく、正規の経路が偽の一覧や差し替えられたパスに誘導されないためのガードである（VM のユーザーはもともとパスワードなし sudo を持つ。ADR-0018 R6）。worktree は repo のルートか `<repo>/.git/worktree/` の配下に、パッケージは worktree の配下に限定する。mount は root の perl が `O_NOFOLLOW` で開いた fd 経由で張り、mount 先を検証する（K6）。mount 先の所有者は検証しない。OrbStack の virtiofs は所有者を参照側の uid の写しとして返すため、ファイル属性として観測できないからである。
- mount の有効性は device:inode の一致で判定し、失効していれば張り直す（K9）。major:minor は条件に含めない。OrbStack の btrfs では mountinfo の major:minor と stat の st_dev が一致せず、一致を条件にすると自身の mount 行を見つけられず、mount 中の内容を削除する側に倒れるためである。
- 起動時の install は自動実行しない。VM の `node_modules` が空で host には存在する worktree について、1 行で促す（K5）。ただし worktree 作成時は install を実行する（Amendments）。
- `git-worktree-cleanup` がヘルパーを通すのは `<repo>/.git/worktree/` 配下の worktree のみとする。ヘルパーが拒否したときは、git を直接呼ばずに worktree を残す。直接呼ぶと、mount された VM ローカルの内容を削除してから mountpoint の削除で失敗する恐れがあるためである。

## 却下した代替案

- **PM のグローバル設定で両方のプラットフォームのパッケージを導入する**: yarn は `.yarnrc.yml`、pnpm は環境変数、bun は install フラグで成立するが、npm では成立しない（`os` / `cpu` / `libc` が単一値であり、install のたびに片方を削除する）。仕組みが PM ごとに分かれ、npm の repo に穴が残る。
- **machine 作成時の OrbStack の mount 一覧に `node_modules` を追加する**: host 側で宣言でき、machine 設定の検査にも乗る。しかし mount 一覧は作成時に固定されるため、セッション中に増える worktree に張れない。保存先も host のディスクになり、linux 用の内容が host に置かれてしまう。
- **launcher が install を自動実行する**: PM の判定と lifecycle スクリプトの方針は repo ごとに異なり、agent の作業と競合する。通知のみに留める。

## Consequences

- 2 つの環境の install が互いを壊さない。VM で一度 install すれば、両側が独立して動作する。
- VM ごとに install が必要になり、ディスク容量を消費する。保存先は machine とともに削除される。
- host に空の `node_modules` ディレクトリ（mount 先）が現れることがあるが、Node のモジュール解決と git には影響しない。
- `git worktree add` / `remove` を直接使うと、次の起動まで差し替えが追従しない。VM で直接 add した worktree でそのまま install すると、host の worktree に linux 用のパッケージが入る。規約上、worktree の作成と削除は 2 つのツールに限定する。
- このリリースより前に、VM の install で host の `node_modules` が上書きされた repo は、host で install をやり直すまで壊れたままである。自動検出は行わない。
- 1 つの worktree で差し替えるパッケージの上限は 500 件とする。
- 実機で検証する観点は `docs/agent-vm.md` 9 節の V24〜V29 である。

## Amendments

- 2026-10-06: `git-worktree-create` は、worktree を作成した直後に依存を install する。launcher 起動時の install は引き続き行わない。launcher の自動 install を却下した 3 つの理由（agent の作業と競合する、PM の判定が repo ごとに異なる、lifecycle スクリプトの方針が異なる）は、作成直後の worktree には当てはまらない。実行するのは PM が一意に決まり、lockfile を書き換えない形で install できる場合に限定し、それ以外は理由と実行すべきコマンドを表示する。VM では `attach` が成功した worktree でのみ install し、差し替え完了前の install で host の worktree に linux 用パッケージが入るのを防ぐ。host では install の後に `agent-vm node-modules-sync` を呼ぶ（sync の後に host で `node_modules` を作り直すと VM の mount が失効するため）。詳細は `docs/commands/git-worktree-create.md` を参照する。

## References

- `git show 52dc6fd447:docs/plans/agent-vm/node-modules/`
- `docs/decisions/0018-agent-vm-orbstack.md`（K17 の VM 許可リスト、R6）
- `docs/decisions/0021-agent-vm-golden-clone.md`（K9 の bootstrap の契約）
- `docs/agent-vm.md`（3 節「node_modules は host と VM で別になる」、9 節 V24〜V29）
