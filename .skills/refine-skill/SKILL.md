---
name: refine-skill
description: Use when asked to review, refine, or shorten an existing Claude Code Skill, or when a skill is too verbose or does not trigger. Not for creating a new skill (use skill-creator).
context: fork
---

# Skill Refinement

既存のClaude Code Skillを分析し、より簡潔で効果的なものに洗練する。

## Core Principle

品質 = AIの消費しやすさ。Claude既知の情報は削除。

## Workflow

1. **読込**: 全ファイル読み込み、行数・文字数測定
2. **分析**: CHECKLIST.mdと照合、問題特定
3. **修正**: 削除・追加・書き換え適用
4. **検証**: 行数減少、機能維持、トリガー明確化確認

ルールを改訂するときは、以下を分析・検証に含める。

- **衝突**: 追加ルールを本文・例・参照先にも適用し、併用時の優先順位、除外範囲、モードごとの対象、行数上限と必須内容、出力経路ごとのエスケープ条件を照合する。例がルールに反するとモデルは例を模倣するため、言い換え例には修正先を判断できる原文を添え、推測による補完をさせない。
- **移動**: 移動元の各ルールが移動先でも条件ごと維持され、残した参照先の旧ルールとも矛盾しないか比較確認する。元の語句を削除しただけでは、移動先での欠落に気づけない。
- **比較**: 改訂前の標本を先に確保し、本文の例とは別の複数題材を同じ入力で改訂前後に検証する。実行者には期待結果を渡さず、評価者には改訂前後を伏せた出力と共通の評価基準をまとめて渡す。根拠の節・行を挙げさせて本文と照合し、複数試行で揺れを確認する。合否は不変条件で判定し、文言差は分けて整理する。ログ再生では再現できた入力だけを母数にし、除外件数と理由を記録する。改善しない場合は、評価基準が目的に合致するかも見直す。
- **意味の確認**: 読み込み量が増えるほどルールは遵守されにくくなる前提で、通常の依頼から参照すべき場面が判別できるか確認する。明示起動の指定と一般語の使用の区別、および出力形式を定める節でのルールの明確さも確認する。測定結果の解釈では読み込みと遵守を分離し、観察用の権限制限や試験用コピーが通常の動作を変えていないか検証する。読まれた回数だけでは、依頼に合う場面でルールが機能したかは判断できない。

## Actions

- **削除**: 「〜とは」説明、背景説明、自明なステップ、重複
- **追加**: 具体例、トリガー、失敗対処
- **書き換え**: 曖昧→具体的、複雑→シンプル

## Patterns

| Pattern      | Action                    |
| ------------ | ------------------------- |
| Description  | 曖昧→具体的、トリガー追加 |
| 説明         | 教育的散文→実行可能コード |
| ワークフロー | 10+ステップ→3-5ステップ   |
| Progressive  | 500行超→分割+参照         |

詳細例はCHECKLIST.md参照。

## Quality Targets

- Description: what + when + triggers (≤1024文字)
- Lines: ≤500
- References: 1階層
- Examples: 具体的・実行可能

詳細: [CHECKLIST.md](CHECKLIST.md)

## Description Formula

description は `[What it does] + [When to use it] + [Key capabilities]` の公式に従う。

```yaml
# Good — 具体的な what/when/triggers
description: Extract text from PDFs, fill forms, merge documents. Use when working with PDF files or when user mentions "PDF", "forms", "document extraction".

# Bad — 曖昧、トリガーなし
description: Helps with documents.

# Bad — 技術的すぎ、ユーザー視点なし
description: Implements the Project entity model with hierarchical relationships.
```

negative trigger で over-triggering を防ぐ:

```yaml
description: ...Use for statistical modeling, regression. Do NOT use for simple data exploration (use data-viz skill instead).
```

## Common Issues

| Symptom                      | Cause                                 | Fix                                                        |
| ---------------------------- | ------------------------------------- | ---------------------------------------------------------- |
| スキルがロードされない       | description が曖昧/トリガー不足       | trigger phrases 追加、ユーザーが言いそうなフレーズを含める |
| 無関係なクエリでロードされる | スコープが広すぎる                    | negative trigger 追加、対象を限定                          |
| 指示が無視される             | instructions が冗長/埋もれている/曖昧 | 重要指示をトップに、箇条書き化、詳細は references/ へ      |
| 出力品質が低い               | model laziness                        | `## Performance Notes` で明示的に品質要求                  |
| 過剰な説明                   | Claude既知の情報を記載                | 「〜とは」説明・背景・自明なステップを削除                 |
| 深い参照チェーン             | A→B→C の多段参照                      | 1階層にフラット化                                          |

## Iteration Signals

- **Undertriggering**: ロードされない、手動有効化が必要、使い方の質問が来る → description にキーワード・ファイル種別を追加
- **Overtriggering**: 無関係クエリでロード、無効化される → negative trigger 追加、スコープ限定
- **Execution issues**: 一貫性なし、ユーザー修正必要 → instructions 改善、error handling 追加

## Examples

### Example 1: 冗長な description の改善

Before:

```yaml
description: Creates sophisticated multi-page documentation systems.
```

問題: What はあるが When/Triggers がない。「sophisticated」は無意味。

After:

```yaml
description: Generate multi-page documentation from source code. Use when user says "generate docs", "API documentation", or uploads code files for documentation.
```

### Example 2: Instructions not followed の診断

Symptom: スキルはロードされるが指示通りに動かない。

診断チェック:

1. **Verbose?** → 500行超なら references/ に分割
2. **Buried?** → 重要指示が下部にある → `## Critical` でトップに移動
3. **Ambiguous?** → 「適切に処理」→ 具体的な検証項目リストに置換
4. **Model laziness?** → `## Performance Notes` セクションで品質明示
