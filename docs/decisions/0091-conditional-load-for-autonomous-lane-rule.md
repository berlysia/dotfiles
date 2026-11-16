# ADR-0091: 自律レーン憲章は CI の workflow を触るときだけ読み込む

自律レーン憲章（`autonomous-lane.md`）は、毎セッション読み込む一覧から外し、`.github/workflows/**` のファイルを読み書きしたときだけ読み込む。憲章の本文は変えない。8.5 KB を常に読み込むのは、CI の自律レーンを触る場面が少ないのに見合わないからである。新しい TypeScript プロジェクトの標準は、規則から skill へ移し、description で読ませる。

## Status

accepted (2026-11-17)

## Context

新規にした理由: ADR-0011 の K3 は、憲章を規則ファイルにして CLAUDE.md の一覧へ載せる決定だった。その理由は「登録しないと auto-load されない」ことで、この前提は変わらない。ここで決めるのは、毎回読み込むか、場面で読み込むかの別の問いである。ADR-0061 は、移した規則の知らせ方と安全の床を決めたが、規則そのものを `paths:` に変える決定は扱っていない。

毎セッションの読み込みは、CLAUDE.md と rules 9 本で約 89.9 KB ある。このうち autonomous-lane は 8.5 KB で、typescript-new-project は 2.3 KB である。前者は CI の自律レーンの workflow を書き換えるときだけ要る。後者は新しいプロジェクトを作るときだけ要る。

規則の中の `@` 参照は、読み込みを引き起こさない。実際に確かめたところ、`workflow.md` にある autonomous-lane と model-offloading への `@` 行は、指す規則を読み込まない。`@` で読み込まれるのは CLAUDE.md からだけである。そのため CLAUDE.md の一覧から外せば、autonomous-lane は常時の読み込みから外れる。`paths:` を持つ規則は、一致するファイルを読んだときに読み込まれることを、使い捨ての規則で確かめた。user 層（`~/.claude/rules/`）で同じに働くかは、配置の後に確かめる。

## Decision

### K1: 憲章は `paths:` で読み込む

- `autonomous-lane.md` の先頭に `paths: [".github/workflows/**"]` を付ける。CLAUDE.md の一覧の行は外す。
- ADR-0011 の K3 のうち、「CLAUDE.md の一覧に載せる」の部分をこの決定に改める。規則ファイルを独立させる部分は変えない。
- `workflow.md` にある `@` 行は、読み込みを起こさない参照である。そのまま残す。

### K2: typescript-new-project は skill に移す

- 規則の本文を変えずに `typescript-new-project` skill へ写し、description に「新しい TypeScript プロジェクトを作るとき」の場面を書く。規則ファイルは消し、配置先の掃除に `home/.chezmoiremove` を使う。
- `package.json` を指す `paths:` にはしない。既存のプロジェクトを触るたびに読み込まれ、場面に合わないからである。

### K3: ADR-0061 の K3 との関係

- 憲章は ADR-0061 K3 の床の 8 項目には入らない。憲章が縛るのは、system が起動する CI の自律実行である。人が起動するセッションの Delivery Policy の Never の一覧は、developer-experience の規則に床として残っている。
- 憲章の C2 と C3 は、CI のプロンプトの指示に頼っており、機構では強制していない。この限界は ADR-0011 の K4 と同じで、ここでは変わらない。
- このほか、規則から skill へ移した文を消す作業（model-offloading、developer-experience、debugging、context-md）は、同じ文が skill の本文に逐語であるものだけを消す。床の行と、skill では英訳になっている行は、規則に残す。

### 決定しないこと

- 憲章の C1〜C3、防御層、Phase 2 の内容は決めない。ADR-0011 の決定のままである。
- CI の workflow に書かれた自律レーンのプロンプトは決めない。停止中の自律レーンを再開するときに、ADR-0087 の続きで決める。
- skill では英訳になっている Delivery Policy の行（終了コード 33 の手順、gh 認証、`direct`）を、規則から消すかは決めない。逐語の一致がないので、利用者が決める。
- 規則が再び膨らむことの検査は決めない。`docs/plans/jit-rules-remaining.md` で扱う。

## 却下した代替案

- **憲章を CLAUDE.md の一覧に残す**: 8.5 KB を毎回読み込む。CI の workflow を触らないセッションが大半である。
- **憲章を skill に移す**: 憲章は安全の境界を決める規則で、workflow を触る前に確実に読まれてほしい。`paths:` ならファイルを読んだ時点で入り、モデルが読むかどうかに頼らない。
- **typescript-new-project に `package.json` の `paths:` を付ける**: 既存のプロジェクトで常に読み込まれる。

## Consequences

### 確かめること

- 配置の後、新しいセッションで `.github/workflows/` のファイルを読んだときに、憲章が読み込まれることを確かめる。user 層の `~/.claude/rules/` の `paths:` が実環境で一致するかは、配置して初めて確かめられる。読み込まれなければ、憲章を CLAUDE.md の一覧へ戻す。
- 新しい TypeScript プロジェクトを作る依頼で、`typescript-new-project` skill が読まれることを確かめる。読まれなければ、description を見直す。

### Risks（受け入れたもの）

- workflow を読まずに CI の自律レーンの方針を変えようとするセッションは、憲章を読まない。方針は ADR-0011 と、停止の決定の ADR-0087 にもある。
- 新しいプロジェクトを作るときに skill が読まれないと、標準の道具が選ばれない。起きたら description を直す。

## References

- 改訂の対象: `docs/decisions/0011-autonomous-lane-charter.md`（K3）
- 床と知らせ方: `docs/decisions/0061-jit-delivery-for-moved-rules.md`（K3）
- 自律レーンの停止: `docs/decisions/0087-renovate-rebase-and-autofix-stop.md`
- 規則本体: `home/dot_claude/rules/autonomous-lane.md`
- 移した skill: `.skills/typescript-new-project/SKILL.md`
