# ADR-0005: Single source of truth for the always-on reviewer set

## Status

accepted

## Context

ADR-0004 で常時必須レビュアーを 4 名に拡張した際、リスト（slug 4 件）が 4 箇所に重複している事実が顕在化した。重複箇所は、`workflow.md` の Step 5 の散文、`external-review.md` の責務マップ（slug と日本語の責務文）、`plan-review-automation.ts` の reviewer 名の配列、および同ファイルの推奨文の配列である。

ADR-0004 は、次回の追加で drift する懸念を Consequences に記録し、SSoT 化を別 ADR で扱う方針を示した。本 ADR はその follow-up である。

drift 抑制の判断軸は次の 4 点とする。

- コード 1 箇所の更新で他が追随すること
- 個人 dotfiles の軽さを保ち、過剰な generation pipeline を避けること
- ドキュメント側の責務マップ（自由文の説明）を磨ける表現の自由度を保つこと
- 削除 drift（ドキュメントに取り残された slug）も検知すること

## Decision

**Option G**（hook を SSoT とし、ドキュメントは手書き + マーカー + drift 検知テストで維持する方式）を採用する。

- **SSoT**: `plan-review-automation.ts` の `ALWAYS_ON_REVIEWERS` 定数（`{ slug, responsibility }` の配列）を正本とする。reviewer 名の配列と推奨文の配列はこの定数から派生させる。
- **ドキュメント側**: `workflow.md` と `external-review.md` の常時必須リスト記述箇所に `<!-- ssot:always-on-reviewers:start -->` 〜 `<!-- ssot:always-on-reviewers:end -->` マーカーを挿入する。ドキュメント自体は手書きを維持する。
- **drift 検知**: 両ドキュメントのマーカー区間内の slug 集合が、定数の slug 集合と完全一致することをテストで検証する（追加・削除・差し替えのすべてを失敗として検知する）。派生した推奨文が元の配列と逐字で一致することも検証し、em-dash・空白・番号書式の drift を検出する。
- **運用**: reviewer を追加・削除・差し替えるときは定数のみを変更する。ドキュメント側の不一致はテストの失敗で通知されるため、それをドキュメント更新のトリガーとする。これにより、コードの変更がドキュメントの変更を強制する依存方向になる。

### マーカー規約のスコープ

`<!-- ssot:*:start/end -->` マーカーは **コードが消費する slug 識別子** の SSoT 区間にのみ使用する。prose（責務文の自由記述や説明本文）の同期には使わない。これにより、マーカーがドキュメント全体に蔓延する pattern overuse を防ぐ。

責務マップの表現粒度は次のように分ける。

- コード内 `responsibility`: 英語で記述する agent への instruction（推奨文の出力に使う agent-tool contract）
- ドキュメント内責務文: 日本語で記述する人間向け解説。表現は手書きで調整してよい

両者は SSoT 化の対象外とし、slug 集合のみを drift 検知の対象とする。

## 却下した代替案

- **Option B/E (YAML SSoT、E は build 時 codegen の variant)**: reviewer が 4 件と少なく YAML による規模メリットが出ないうえ、責務マップ自由文の表現自由度が下がる。`chezmoi apply` サイクルを伴う編集ループも Option G より保守性で劣る。既存の `claude_skills.yaml` / `claude_plugins.yaml` との整合性はあるが採用しない。
- **Option A (生成スクリプト)**: ドキュメントに「触ってはいけない」領域が生じ、責務マップの表現を調整するたびにコード編集が必要になる。
- **Option C (doc SSoT)**: 依存方向が runtime code → doc となり権威性が逆転する。ドキュメントパーサーの脆さも問題である。
- **Option D (放置 + checklist)**: ADR-0004 で問題視した drift がそのまま残る。
- **責務文も SSoT 化**: 英語 instruction と日本語解説で表現粒度が異なるため、一致を強制すると双方の表現力が低下する。

## Consequences

- **drift 抑制**: reviewer の追加・削除時の編集箇所は `ALWAYS_ON_REVIEWERS` の 1 箇所に集約される。ドキュメント 2 箇所の更新漏れは drift detection テストが loud failure として検知する（silent passing は発生しない）。
- **責務マップの表現自由度**: ドキュメント側の日本語責務文とコード側の英語 `responsibility` は独立して調整できる。drift detection は slug のみを assert する。
- **テストの architectural boundary 越境**: `plan-review-automation.test.ts` が初めて `home/dot_claude/rules/*.md` を読む integration test の性質を持つ。ドキュメントが移動・リネームされるとテストが失敗するため、専用の `describe` ブロックで boundary を明示し、ドキュメントパスを `describe` 内定数 `RULES_DIR` で単一編集点化する。
- **マーカーの pattern overuse 予防**: 本 ADR でマーカー規約を「コード消費される slug 識別子の SSoT 区間に限定」と明示した。将来別箇所で SSoT 化したい場合は本 ADR の規約を参照する。
- **chezmoi 既存パターンとの divergence**: `chezmoidata` YAML は deployment installation manifest としての位置づけであり、runtime constants の SSoT には適さない。本選択は規模（4 件）と責務文の表現自由度の判断に基づく。将来 reviewer が大幅に増えた場合や `rules/*.md` 全体のテンプレート化が独立に進んだ場合は、再検討の余地がある。

## References

- ADR-0004 Consequences: 本 ADR のトリガー
- 関連 ADR: ADR-0001 (Document Workflow), ADR-0003 (Document Workflow Guard enforce)
