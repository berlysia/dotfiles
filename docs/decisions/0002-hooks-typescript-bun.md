# ADR-0002: Hook TypeScript実装 (bun実行)

## Status

Accepted (2026-02-18)

## Context

Claude Code の hook はシェルコマンドとして実行される。単純な hook であれば bash のワンライナーで十分だが、複雑なロジック（permission evaluation、workflow guard、plan review automation など）にはプログラミング言語が必要である。

## Decision

- Hook を TypeScript で実装し、`bun` で実行する
- `cc-hooks-ts` ライブラリで型安全に hook を定義する
- `~/.claude/hooks/implementations/` に配置する
- `home/dot_claude/package.json` で hook 依存パッケージを管理する（pnpm workspace）
- デプロイ後は `~/.claude/` で `bun install` を実行する

## Consequences

- 型安全性により hook の不具合を事前に検出できる
- `cc-hooks-ts` の `defineHook` パターンにより hook 定義が統一される
- `bun` への依存が増えるが、高速な起動時間により hook の UX への影響は最小限に抑えられる
- テストは `node:test` で実行する（bun 非依存）
