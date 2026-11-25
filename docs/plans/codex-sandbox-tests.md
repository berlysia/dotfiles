# Codex の委譲先でソケットとプロセスを使うテストを実行できるようにする

## 何をするか

Codex に実装を委譲した際、委譲先が自身でテストまで実行して完了できるようにする。

## なぜ

2026-11-09 の ai-usage の作業で、Codex Terra と Codex Luna max に実装を委譲した。いずれにおいても、ローカル HTTP stub の listen と子プロセスを起動するテストが EPERM で失敗した（`listen EPERM`、`spawnSync EPERM`）。テストを実行できないため委譲先は途中で停止し、テストはメインループが sandbox 外で再実行した。

## 分かっていること

- `~/.codex/config.toml` では、`network_access = true` がトップレベルに置かれている。`[sandbox_workspace_write]` テーブルには `writable_roots` のみがある
- 設定は `home/dot_codex/modify_private_config.toml` が強制キーとして管理している
- 委譲起動時に `-c` で指定してよいのは `model_reasoning_effort` のみであり、sandbox を緩和する指定はルールで禁止されている（model-offloading）

以下の 2 点は未検証の推測である。

- workspace-write でネットワークを許可するキーは `[sandbox_workspace_write]` テーブル内の `network_access` であり、トップレベルの指定は参照されていない
- `spawnSync` の EPERM はネットワークとは別の制限であり、`network_access` では解消しない

## 案

1. `[sandbox_workspace_write]` 内に `network_access = true` を配置し、listen が成功するか検証する。spawn の EPERM は別途調査する
2. bwrap を用いて Codex の sandbox と同じ範囲（書き込み可能パス、読み取り可能パス、ネットワークの 3 点）を外側に構成し、その中で Codex を sandbox なし（`danger-full-access` 相当）で実行する。テストの子プロセスやソケットは bwrap 内で動作する。ルールの禁止事項（`danger-full-access` を使わない）を変更することになるため、model-offloading のルールもあわせて見直す
3. VM（agent-vm など）を起動し、その中で Codex を sandbox なしで実行する。隔離は VM が担う。起動コストと、作業ツリーを VM と共有する方法を確認する
4. OpenCode の `sandbox_run` のように、テストのみを外部機構で実行する手段を Codex にも用意する

まず案 1 を試し、spawn の失敗が解消しなければ案 2〜4 を比較する。

## 終わりの条件

ai-usage のテスト（`tests/ai-usage-antigravity.test.mjs` など、listen と spawn を使用するテスト）を、Codex の委譲先が自身で実行して通過させられること。
