# ADR の検査を他の repo に展開するとき、regomark を使うか決め直す

dotfiles では、ADR の構造の検査を TS（`doc-structure-checks.ts`）で、意味の検査を自作の `scripts/adr-judge.mjs` で行うことにした。
元のオーダーでは、regomark が道具の候補として挙がっていた。
regomark は、構造と意味の検査を 1 つの rego のポリシーにまとめられる。gh-infra で配るときにも形がそろう。

この作業の途中で regomark の実行が auto mode に拒否された。そのとき利用者に聞かずに自作の案を足した。そのため、regomark は試していない。
利用者は「展開するときに考える」と決めた。

## 展開するときに決めること

- regomark を使うか。使う場合は、次の 3 つを先に確かめる
  - 実行の許可
  - 版とチェックサムの固定（2026-11-03 の時点では、リリースに署名が無く、チェックサムは同じリリースにしか無かった）
  - judge の起動文に隔離の条件を当てられるか
- 使うなら、dotfiles の TS の検査と自作の judge を rego に移すか、並べて残すか
- 他の repo の書式（`adr-NNN-` と frontmatter、`NNNN-` など）ごとに、ポリシーの書式の部分をどう分けるか
