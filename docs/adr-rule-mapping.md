# ADR-Linter Rule Mapping

ADR と自動リンタールールの対応関係を管理する。

## 対応表

| ADR                                                | ルール              | リンターシステム | 概要                                         |
| -------------------------------------------------- | ------------------- | ---------------- | -------------------------------------------- |
| [ADR-0002](decisions/0002-hooks-typescript-bun.md) | `no-console-log`    | oxlint jsPlugin  | hooks 内の `console.log` 禁止                |
| [ADR-0002](decisions/0002-hooks-typescript-bun.md) | `no-process-exit`   | oxlint jsPlugin  | hooks 内の `process.exit` 禁止               |
| (なし)                                             | `no-any-cast`       | oxlint jsPlugin  | `as any` キャスト禁止                        |
| (なし)                                             | `no-hardcoded-home` | custom-rules     | ハードコードされたホームディレクトリパス禁止 |

## リンターシステム

- **oxlint jsPlugin** (`custom-lint-plugin.mjs`): AST 解析ベース、JS/TS 向け
- **custom-rules** (`home/dot_claude/hooks/lib/custom-rules.ts`): 正規表現ベース、shell / template 向け

## 新 ADR 作成チェックリスト

新しい ADR を作成する際は、以下を確認する：

- [ ] ADR の決定事項をコードで自動検証できるか
- [ ] 検証可能な場合、適切なリンターシステムにルールを追加する
  - JS/TS の AST パターン → oxlint jsPlugin (`custom-lint-plugin.mjs`)
  - テキストパターン（shell / template） → custom-rules (`hooks/lib/custom-rules.ts`)
- [ ] ルールの `message` に `ADR: docs/decisions/XXXX-*.md` を含める
- [ ] 本対応表を更新する
