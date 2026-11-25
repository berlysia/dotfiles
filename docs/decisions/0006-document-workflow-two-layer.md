# ADR-0006: Document Workflow の二層化 (spec.md + plan-N.md)

## Status

accepted

plan-N.md の Tasks を「バイトサイズ TDD scaffold」とした決定は、ADR-0032 で改訂した（Tasks は契約・不変条件・テストケースの列挙とし、コード本体は書かない）。

routing テーブルの判定基準は ADR-0009 で改訂した（mechanical-lane の追加。supersede はしない）。plan-N の承認委任は ADR-0028 で追加した（Amendments 参照）。

## Context

Document Workflow (ADR-0001) は、plan.md 単一ファイルに設計判断と実行手順を同居させる構造を採用してきた。3-5 ステップ規模の変更ではこの構造で十分に機能するが、6+ ステップや複数の設計判断を含む大規模変更では以下の問題が生じている。

- **plan.md の肥大化**: Goal / Alternative Approaches / Key Decisions / Files / Tasks / ISO 25010 テスト計画が 1 枚に同居し、レビュアーの守備範囲が曖昧になる。
- **再計画コストの非局所化**: 設計判断は変わらないのに実行手順を差し替えると plan.md 全体の hash が無効化され、全レビューが再実行される。
- **worktree 並列実装との不整合**: 1 plan に複数モジュールの実装計画が混在すると、各モジュールを独立にレビュー・承認・実装できない。
- **incremental bias の温床**: Greenfield View が実行詳細と同居するため、設計層として独立した白紙視点が薄まる。

obra/superpowers の brainstorming → writing-plans → executing-plans 三層スキル構造との比較から、「設計の承認単位 (spec)」と「実行の承認単位 (plan)」を別ファイルに分離することで、再レビューコストの局所化と並列実装の整合性を同時に達成できることが示唆された。

## Decision

**Option A**: spec.md (設計層) と plan-N.md (実行層) を完全に分離し、独立 hash・独立承認として、parent-spec-hash で連鎖を検証する。

差分最小案（plan.md 内にセクションマーカーを追加するだけ）を白紙視点と比較した結果、別ファイル化が必須と判断した。理由は以下のとおりである。

- 1 plan の再計画で他 plan の hash が無効化される副作用を避けるには独立 hash が必要であり、独立 hash には別ファイル化が前提となる。
- worktree 並列実装で各 plan を独立にレビュー・承認・実装するには、guard が plan ごとに状態を判定する必要があり、別ファイル化が前提となる。
- spec 層レビュアー (greenfield / decision-quality 等) と plan 層レビュアー (test-quality / code-simplicity 等) の SSoT 分離が ADR-0005 の規約と整合する。

しきい値判定には **ステップ数 (6+) OR 複数設計判断 OR 複数サブシステム** の OR 条件を採用する。AND 条件にすると「6+ ステップだが単一判断」（機械的な書き換えなど）が過剰な手続きになるためである。

### モード判定（人間/Claude が routing 表で判定、hook は spec.md 存在で自動分岐）

| 条件                                                                  | モード                                   |
| --------------------------------------------------------------------- | ---------------------------------------- |
| 1-2 ステップ、1-2 ファイル                                            | 直接実行                                 |
| 3-5 ステップ、明確な方針                                              | `/approach-check`                        |
| 3-5 ステップ + 単一の設計判断                                         | DW (plan.md のみ)                        |
| 3-5 ステップ + 複数判断 OR 6+ ステップ + 単一判断 OR 複数サブシステム | DW (spec + plan-N)                       |
| Scope Guard 検知                                                      | `/scope-guard` → spec + 1..N plan に分解 |

### 二層モードの成果物

- spec.md（設計層、1 つ）: Goal / Experience Delta / Alternative Approaches (Greenfield View) / Key Decisions / Architecture / Risks / ISO 25010 次元選択 / Approval
- plan-N.md（実行層、N 個）: spec-ref / Files / Tasks（バイトサイズ TDD scaffold）/ ISO 25010 具体テストケース / Approval（`parent-spec-hash` 必須）

### 承認連鎖

1. spec.md を `Plan Status: complete` → `Review Status: pass` → `Approval Status: approved` の順に進める。
2. spec 承認後、plan-N.md を独立に同手順で承認する。
3. `document-workflow-guard` は実装系書き込み時に、spec.md の三状態と hash 一致、対象 plan-N.md の三状態と hash 一致、さらに plan-N.md の `parent-spec-hash` と現行 spec.md hash の一致を、read-snapshot で検証する。
4. spec の承認時に人間が選択した場合、spec の `## Scope` に収まる plan-N は個別承認なしで gate を通過する（ADR-0028）。

### 決定の ID

- **K4（レビュアー集合の SSoT 分離）**: `ALWAYS_ON_REVIEWERS` を `SPEC_REVIEWERS`（logic-validator / scope-justification-reviewer / decision-quality-reviewer / greenfield-perspective-reviewer）と `PLAN_REVIEWERS`（logic-validator / scope-justification-reviewer + コンテンツベース選定）に分離する。同名 slug が双方に出現するため、ドキュメント側のマーカー区間も spec 用と plan 用に分け、各区間と各定数配列を独立に照合する。これは ADR-0005 の規約（マーカーは slug 識別子の SSoT 区間にのみ使用し、責務文の prose は対象外とする）を踏襲する解釈である。
- **K5（hash 関数の汎化）**: hash 関数を文書種別ごとの正規化ルールで切り替えられる構成にする。spec.md は Tasks の checkbox を持たないため、plan.md と正規化ルールが異なる。
- **K7（parent-spec-hash 連鎖）**: plan-N.md の auto-review marker に `parent-spec-hash` を必須とし、書き込みは `plan-review-automation` hook が担う。欠落した plan-N.md は conservative deny としてバイパスを防止する。これにより、spec.md の改訂で plan-N.md がサイレントに陳腐化する整合性ホールを塞ぐ。
- **K8（Files 節の書式）**: plan-N.md の Files は 1 行 1 パスの固定書式とし、形式違反は conservative deny とする。
- **K9（plan ファイルの glob 制限）**: guard が列挙する plan ファイルは `plan.md` と連番の `plan-N.md` に限定する。`plan-draft.md` や `.bak` などは対象外である。
- **K11（prompt injection 防御）**: reviewer が読む spec.md / plan-N.md 本文は `<spec>` / `<plan>` タグで区切り、ADR-0004 の区切りを拡張する。
- **後方互換**: spec.md 不在時は単層モード（現行 plan.md ベース）へ自動でフォールバックする。進行中の plan.md は単層で継続し、新規セッションのみ二層モードの判定を適用する。
- **No Placeholders 禁則**: spec.md / plan-N.md / 単層 plan.md 共通で、"TBD" / "後で実装" / "適切にエラー処理" のようなプレースホルダを禁止し、`workflow.md` に明記する。

## 却下した代替案

- **差分最小案 (マーカー分離)**: ファイル分離なしでは hash 単位を分離できず、独立承認や並列実装が不可能である。
- **Option B (plan が spec hash を継承で再承認不要)**: plan の独立性が失われ、1 plan の再計画が他 plan に波及する。worktree 並列実装の前提が壊れる。
- **Option C (統合 hash)**: spec 変更で全 plan が再レビューとなり、本 ADR の主目的である再計画コストの局所化が失われる。
- **しきい値の AND 条件採用**: 「6+ ステップだが単一判断」（機械的な書き換えなど）が過剰な手続きになり、運用コストが許容範囲を超える。
- **K1 自動判定 (hook がモード推奨)**: hook 側にステップ数判定ロジックを持ち込むと、plan 内容のパース責務が肥大化する。判定は人間/Claude（routing テーブル参照）に委ね、hook は spec.md の存在のみで分岐する設計のほうが責務として軽い。
- **責務文の SSoT 化** (ADR-0005 で確認済み): 表現粒度（英語 instruction と日本語解説）が異なるため、一致を強制すると双方の表現が痩せる。本 ADR でもこの判断を踏襲する。
- **P0 規律 (Spec Self-Review ゲート / 一問一答) を本 ADR に同梱**: ファイル構造の二層化とプロセス規律は責務軸が直交しており、独立に採否を判断できる。本 ADR ではファイル構造変更と No Placeholders 禁則のみを採用し、Spec Self-Review と一問一答は ADR-0007 へ分離した。

## Consequences

- **再レビューコストの局所化**: spec を変更せずに plan-N.md のみを差し替えられる。1 plan の再計画が他 plan の hash を無効化しない。
- **worktree 並列実装との整合**: 各 plan-N.md を独立に承認・実装でき、1 spec → N plan の関係が成立する。
- **承認ゲートの二重化コスト**: spec 承認と plan 承認の二段階になるため承認サイクルが伸びる。しきい値判定（3-5 ステップ + 単一判断 → plan.md のみ）で軽量モードを残すことで軽減する。
- **hook 複雑度の増加**: `document-workflow-guard` に承認連鎖検証・parent-spec-hash 検証・Files 節パーサ・glob 厳格化が追加される。増加分はテストカバレッジで吸収する。
- **既存進行中 workflow との互換性**: spec.md 不在時は単層モードへフォールバックするため破綻しない。二層モードは新規セッションにのみ適用される。
- **テンプレート間の構造 drift**: 軽量 spec（plan.md-only モード）と完全 spec（二層モード）のセクション集合が乖離する可能性がある。テンプレート間の構造照合 CI は導入せず、この節に記録して、必要になった際に別 ADR で対処する。
- **直積状態空間の未網羅**: spec 三状態 × plan-N 三状態の 9 セルのうち、テストは 7 ケースを網羅する。未網羅は spec=complete + plan=Review:pending と、hash 同時更新後の片方残存の 2 ケースであり、代表性で許容する。
- **hook 完了後の race の受容（K12）**: read-snapshot は hook 単一実行内の TOCTOU を防ぐが、hook 完了後の編集は次回 Write 時の K7 連鎖検証で検出する設計とする。

## Amendments

### Amendment (2026-10-06): plan-N の承認を委任できる

ADR-0028 により、人間が spec の承認時に選択すると、spec の `## Scope` に収まる plan-N が個別承認なしで gate を通過できるようになった。

これは却下した代替案の Option B とは異なる。plan-N は自身の marker の hash と `parent-spec-hash` を持ち続け、省略するのは plan-N の承認記録のみである。そのため、Option B を却下した理由（plan の独立性が失われる）には該当しない。

ただし、spec を改訂すると、全 plan-N の委任が同時に無効になる。人間が改訂後の spec を再承認するまで、委任で通過していた plan-N は停止する。

## References

- ADR-0001: Document Workflow の起源
- ADR-0003: Guard enforce mode
- ADR-0004: Greenfield Reviewer + plan.md MANDATORY セクション
- ADR-0005: Always-on reviewers SSoT 規約
- obra/superpowers (`https://github.com/obra/superpowers`): brainstorming / writing-plans / executing-plans skills
- Followup ADR: ADR-0007 — Spec Self-Review ゲート + 一問一答ルール
- Amended by: ADR-0009 — mechanical-lane routing（routing criteria を amend、supersede しない）
