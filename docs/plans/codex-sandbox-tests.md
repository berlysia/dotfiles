# Codex の委譲先でソケットとプロセスを使うテストを実行できるようにする

## 何をするか

Codex に実装を委譲したとき、委譲先が自分でテストまで実行して終えられるようにする。

## なぜ

2026-11-09 の ai-usage の作業で、Codex Terra と Codex Luna max に実装を委譲した。どちらも、ローカル HTTP stub の listen と、子プロセスを起動するテストが EPERM で失敗した（`listen EPERM`、`spawnSync EPERM`）。テストを実行できないので、委譲先は途中で止まり、テストはメインループが sandbox の外でやり直した。

## 分かっていること

- `~/.codex/config.toml` では、`network_access = true` がトップレベルにある。`[sandbox_workspace_write]` の表には `writable_roots` しかない
- 設定は `home/dot_codex/modify_private_config.toml` が強制キーとして管理している
- 委譲の起動で `-c` に指定してよいのは `model_reasoning_effort` だけで、sandbox を緩める指定は規則で禁止されている（model-offloading）

次の 2 点は確かめていない推測である。

- workspace-write でネットワークを許すキーは `[sandbox_workspace_write]` の表の中の `network_access` で、トップレベルの指定は使われていない
- `spawnSync` の EPERM はネットワークとは別の制限で、`network_access` では直らない

## 案

1. `[sandbox_workspace_write]` の中に `network_access = true` を置き、listen が成功するかを確かめる。spawn の EPERM は別に調べる
2. bwrap で、Codex の sandbox と同じ範囲を外側に作る。範囲は、書ける場所、読める場所、ネットワークの 3 つである。その中で Codex を sandbox なし（`danger-full-access` 相当）で動かす。テストの子プロセスやソケットは bwrap の中で動く。規則の禁止事項（`danger-full-access` を使わない）を変えることになるので、model-offloading の規則も合わせて見直す
3. VM（agent-vm など）を立て、その中で Codex を sandbox なしで動かす。隔離は VM が受け持つ。起動の手間と、作業ツリーを VM と共有する方法を確かめる
4. OpenCode の `sandbox_run` のように、テストだけを外の仕組みで実行する手段を Codex にも用意する

まず 1 を試し、spawn が直らなければ 2〜4 を比べる。

## 終わりの条件

ai-usage のテスト（`tests/ai-usage-antigravity.test.mjs` など、listen と spawn を使うもの）を、Codex の委譲先が自分で実行して通せる。
