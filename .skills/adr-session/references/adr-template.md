# ADR Template

Content rules (what to write and not write) are in [adr-authoring.md](adr-authoring.md). New ADRs should be created with this structure. Replace `NNN` with the zero-padded number and `{title}` with the decision title.

Filename: `docs/decisions/adr-NNN-{slug}.md`

```markdown
---
status: Proposed
---

# ADR-NNN: {title}

[要点の段落: 何を決めたかと、なぜか。決めないことは 1 句で触れる。リスト・引用・表・コードにしない]

## コンテキスト

[Why is this decision needed? What problem are we solving?]

## 決定

[What did we decide? Be specific and actionable.]

### 決定しないこと

- [この ADR が決めない事柄。どこで決めるか（別の ADR、利用者向けの文書、実装の判断）を名指しする]

## 影響

### ポジティブ

- [Benefit 1]

### ネガティブ

- [Tradeoff 1]

## 参考

- [Links, references, related ADRs]
```

## Optional Sections

Add these sections when relevant:

- `## 検討した選択肢` — Alternatives considered with pros/cons
- `## 実装計画` — Link to plan file: `[実装計画](../plans/plan-{slug}.md)`
- `## 改訂` — 決定を変えた日付と理由だけを 1 件ずつ書く。変えた後の決定は `## 決定` に書く
- `## マイグレーション` — Migration steps if replacing existing behavior
