# ADR-0091: 自律レーン憲章は CI の workflow を触るときだけ読み込む

自律レーン憲章（`autonomous-lane.md`）は、毎セッション読み込む一覧から除外し、`.github/workflows/**` のファイルを読み書きしたときだけ読み込む。憲章の本文は変更しない。8.5 KB を常に読み込むのは、CI の自律レーンを触る場面が少ないのに対して見合わないためである。新しい TypeScript プロジェクトの標準はルールからスキルへ移し、`description` で読ませる。

## Status

accepted (2026-11-17)

## Context

新規 ADR とした理由: ADR-0011 の K3 は、憲章をルールファイルにして `CLAUDE.md` の一覧へ載せる決定だった。その理由は「登録しないと auto-load されない」ことであり、この前提は変わらない。本 ADR で決めるのは、毎回読み込むか場面に応じて読み込むかという別の問いである。ADR-0061 は移したルールの通知方法と安全の床を定めたが、ルールそのものを `paths:` に変更する決定は扱っていない。

毎セッションの読み込み量は、`CLAUDE.md` と rules 9 本で約 89.9 KB ある。このうち `autonomous-lane` は 8.5 KB、`typescript-new-project` は 2.3 KB である。前者は CI の自律レーンの workflow を書き換えるときのみ必要であり、後者は新しいプロジェクトを作成するときのみ必要である。

ルール内の `@` 参照は読み込みを引き起こさない。実際に確認したところ、`workflow.md` にある `autonomous-lane` と `model-offloading` への `@` 行は参照先のルールを読み込まない。`@` で読み込まれるのは `CLAUDE.md` からのみである。そのため `CLAUDE.md` の一覧から除外すれば、`autonomous-lane` は常時読み込みから外れる。`paths:` を持つルールは一致するファイルを読んだときに読み込まれることを使い捨てのルールで確認した。user 層（`~/.claude/rules/`）で同様に動作するかは配置後に検証する。

## Decision

### K1: 憲章は `paths:` で読み込む

- `autonomous-lane.md` の先頭に `paths: [".github/workflows/**"]` を付与し、`CLAUDE.md` の一覧の行を削除する。
- ADR-0011 の K3 のうち、「CLAUDE.md の一覧に載せる」の部分を本決定に改訂する。ルールファイルを独立させる部分は変更しない。
- `workflow.md` にある `@` 行は読み込みを起こさない参照であるため、そのまま残す。

### K2: typescript-new-project は skill に移す

- ルールの本文を変更せずに `typescript-new-project` スキルへ移し、`description` に「新しい TypeScript プロジェクトを作るとき」の場面を記載する。ルールファイルは削除し、配置先の掃除に `home/.chezmoiremove` を使用する。
- `package.json` を指す `paths:` にはしない。既存のプロジェクトを触るたびに読み込まれてしまい、場面に合わないためである。

### K3: ADR-0061 の K3 との関係

- 憲章は ADR-0061 K3 の床の 8 項目には入らない。憲章が縛るのは system が起動する CI の自律実行である。人間が起動するセッションの Delivery Policy の Never 一覧は、`developer-experience` のルールに床として残っている。
- 憲章の C2 と C3 は CI プロンプトの指示に依存しており、機構では強制していない。この限界は ADR-0011 の K4 と同じであり、本 ADR では変わらない。
- このほか、ルールからスキルへ移した文を削除する作業（`model-offloading`、`developer-experience`、`debugging`、`context-md`）は、同じ文がスキルの本文に逐語で存在する項目のみを削除する。床の行と、スキルでは英訳になっている行はルールに残す。

### 決定しないこと

- 憲章の C1〜C3、防御層、Phase 2 の内容は決めない。ADR-0011 の決定のままとする。
- CI の workflow に書かれた自律レーンのプロンプトは決めない。停止中の自律レーンを再開する際に、ADR-0087 の続きとして決める。
- スキルでは英訳になっている Delivery Policy の行（終了コード 33 の手順、gh 認証、`direct`）をルールから削除するかは決めない。逐語の一致がないため、ユーザーが判断する。
- ルールが再び膨張することの検査は決めない。`docs/plans/jit-rules-remaining.md` で扱う。

## 却下した代替案

- **憲章を CLAUDE.md の一覧に残す**: 8.5 KB を毎回読み込むことになる。CI の workflow を触らないセッションが大半である。
- **憲章をスキルに移す**: 憲章は安全境界を定めるルールであり、workflow を触る前に確実に読まれる必要がある。`paths:` であればファイルを読んだ時点で読み込まれ、モデルが自律的に読むかどうかに依存しない。
- **typescript-new-project に `package.json` の `paths:` を付ける**: 既存プロジェクトで常に読み込まれてしまう。

## Consequences

### 確かめること

- 配置後、新しいセッションで `.github/workflows/` のファイルを読んだときに憲章が読み込まれることを確認する。user 層の `~/.claude/rules/` の `paths:` が実環境で一致するかは配置して初めて確認できる。読み込まれなければ憲章を `CLAUDE.md` の一覧へ戻す。
- 新しい TypeScript プロジェクトを作成する依頼で、`typescript-new-project` スキルが読まれることを確認する。読まれなければ `description` を見直す。

### Risks（受け入れたもの）

- workflow を読まずに CI の自律レーン方針を変えようとするセッションは憲章を読まない。方針は ADR-0011 と停止決定の ADR-0087 にも記載されている。
- 新しいプロジェクトを作成するときにスキルが読まれないと、標準ツールが選ばれない。発生した場合は `description` を修正する。

## References

- 改訂の対象: `docs/decisions/0011-autonomous-lane-charter.md`（K3）
- 床と通知方法: `docs/decisions/0061-jit-delivery-for-moved-rules.md`（K3）
- 自律レーンの停止: `docs/decisions/0087-renovate-rebase-and-autofix-stop.md`
- ルール本体: `home/dot_claude/rules/autonomous-lane.md`
- 移したスキル: `.skills/typescript-new-project/SKILL.md`
