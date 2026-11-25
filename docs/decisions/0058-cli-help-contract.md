# ADR-0058: 独自コマンドの --help の契約を決め、全コマンドを列挙するテストで守る

## Status

accepted (2026-10-29)

## Context

2026-10-29、ユーザーは「独自コマンドたちにはすべて --help があるようにしてください」と求めた。範囲はユーザーの回答で次の 2 つに決まった。

- すべての独自コマンドで、`cmd --help` と `cmd -h` が usage を出力して終了する
- `<sub> --help` が現在は本体を実行するコマンド（delegation、agent-vm、workflow-cli）では、サブコマンドの位置でも help を出力して停止する

対象は `home/dot_local/bin/executable_*` の 24 本と `home/dot_shell_common/executable_doctor` である。調査の結果、次のことが分かった。

- 8 本は最上位の `--help` を持たず、usage を stderr に出力して 0 以外で終了するか、`--help` を引数の値として扱っていた
- 次のコマンドでは `--help` で副作用が生じた
  - `claude-rc-sync --help` は全体の同期に進み、systemd の unit を有効化・停止する
  - `agent-vm prewarm --help` は VM を用意し、`agent-vm sync --help` は outbox を取り込む
  - `delegation review --help` は台帳に行を追加する
  - `workflow-cli round plan.md --help` は文書に骨格を挿入する
- 値を取るフラグがある（例: `agent-vm fetch-browsers --from-apply <working tree>`、`workflow-cli stamp --verdict <v>`）。値の位置の `--help` を help と見なすと、渡したはずの値が使われない
- コマンドは bash、POSIX sh、node、bun に分かれ、引数の解析の形もコマンドごとに異なる

## Decision

### 契約

対象のすべてのコマンドは次を守る。

- `--help` と `-h` で usage を stdout に出力し、exit 0 で終了する。stderr には何も出力しない
- help の分岐は、lock、ファイルの書き込み、ネットワーク、systemctl、VM の起動、stdin の読み取り、設定ファイルの存在確認より前で行う。workflow-cli は `resolveCliDeps` より前で分岐するため、Claude Code のセッションの外でも help が出る
- usage には用途 1 行、使い方（サブコマンドと主なオプション）、意味のある終了コードを書く。サブコマンドの位置の help も、コマンド全体の usage を出力する
- 未知の引数や引数不足のときの stderr と終了コードは変えない

### help と見なす位置

値の位置にある `--help` と `-h` は help と見なさない。位置の決め方は 2 通りある。

- 自前の引数解析が値の位置を知っている CLI（workflow-cli と delegation）は、その解析が値として消費しない位置であればどこにあっても help と見なす。`workflow-cli round plan.md --help` も help になる
- それ以外の CLI は最初の引数だけを調べる。サブコマンドを持つ agent-vm はサブコマンド名の直後も調べる。`env` と `golden` は 2 語目のサブコマンドの直後も調べる

次の形は help と見なさない。

- agent-vm で、サブコマンドの 2 語目（`env` と `golden` は 3 語目）より後ろにある `--help`
- `agent-vm claude --help` と `agent-vm codex --help`（VM 内の claude と codex に `--help` を渡す既存の挙動を維持する）

次の 5 本はすでに任意の位置の `--help` を help と見なしているため変更しない。

- ask-grokbot
- git-worktree-create、git-worktree-cleanup
- dotfiles-feedback
- workflow-band-preview

### textlint-global

`textlint-global --help` は、wrapper 自身の usage（`--text`、`-`、`--stdin-filename` など）を先に出力する。runtime があれば、続けて textlint 自身の help を出力する。runtime がなくても exit 0 で終了し、runtime の警告は出力しない。

### 全コマンドを列挙するテスト

`tests/heavy/cli-help.test.mjs` が契約を全コマンドについて検証する。CI は `test:heavy` を実行するため、このテストも CI に含まれる。

- テストは `home/dot_local/bin/executable_*` の glob と、名前ごとのテーブルを突き合わせる。テーブルは起動方法と stdout に含むべき語、または除外とその理由を持つ。glob にあってテーブルにない名前と、テーブルにあって glob にない名前は、名前を出して失敗する。新しいコマンドを追加してテーブルに書き忘れるとテストが失敗する
- 各コマンドを偽の HOME から起動する。`.local/bin` には各 `executable_<name>` を配置名でコピーし、bun の wrapper が起動する `.claude/hooks` などは source への symlink にする。テストは配置先の構造に意図して依存する。配置先を変えたときにテストが失敗するのは正しい挙動である
- 副作用は 2 つの方法で検出する。1 つは stub（systemctl、orb、claude、codex、gh、op、tailscale、ssh、editor）が呼ばれたときに書き込む印のファイルである。もう 1 つは、偽の HOME のファイル一覧と cwd の一時リポジトリの `git status --porcelain` を起動の前後で比較することである
- 値の位置の `--help` が help にならないことも検証する（例: `workflow-cli stamp plan.md --verdict --help`、`agent-vm fetch-browsers --from-apply --help`）

除外は次の 3 つである。

- `claude-zai.tmpl`: only_private のマシンでだけ描画される chezmoi のテンプレートである。テストで描画するには `chezmoi execute-template` がテスト環境に必要であり、描画結果もマシンの設定で変わるため検査しない
- delivery-policy の wrapper: HOME を passwd から取得し、配置済みのコードを起動するため、source を検査できない
- delivery-policy の CLI: 保護パスのため別の PR で help を追加する。それまでは理由付きの除外としてテーブルに名前を残す

### delivery-policy は別の PR にする

`home/dot_claude/hooks/cli/delivery-policy.ts` は保護パスである。これを含む PR では `delivery-policy merge` が終了コード 30 で停止し、ユーザーが merge する。ほかのコマンドの変更を先に取り込むため、delivery-policy の help は別の PR にする。その PR が、テストのテーブルにある delivery-policy の CLI の行を有効にする。

## 却下した代替案

- **共通の引数解析ライブラリ（bash 用と TS 用）を作り、help を宣言から生成する**: ゼロから作るならこの形が自然だが、25 本の解析を置き換えると全コマンドの挙動が変わる。POSIX sh 固定の dotfiles-sync-doctor と保護パスの delivery-policy にも手が入る。必要な契約はテストで機械的に検証できるため、ライブラリは作らない
- **全 CLI で、任意の位置の `--help` を help と見なす**: 値の位置の `--help` を誤認する
- **全 CLI で、最初の引数とサブコマンドの直後だけを調べる**: `workflow-cli round plan.md --help` が骨格を挿入したまま残る。値の位置を知っている 2 本では、値の位置を除けばどの位置の `--help` を help と見なしても誤認は起きない
- **CI のスクリプトで `--help` の文字列の有無を調べる**: 文字列があっても、help として動作することは保証されない
- **textlint-global を textlint への素通しのままにする**: runtime がないと exit 2 で終了し、wrapper 自身のオプションが help に載らない
- **textlint-global で wrapper の usage だけを出す**: 素通しする textlint のオプション（`--format` など）が help から消える

## Consequences

- `textlint-global --help` の出力が変わる。wrapper の usage が先に出て、runtime がないときの終了コードが 2 から 0 になる
- 次の 4 つは、副作用を起こさずに usage を出力して終了する
  - `claude-rc-sync --help`
  - `agent-vm <sub> --help`
  - `delegation <sub> --help`
  - `workflow-cli <sub> --help`
- 新しい独自コマンドを `home/dot_local/bin/` に追加するときは、`--help` を実装し、`tests/heavy/cli-help.test.mjs` のテーブルに行を追加する必要がある
- テストは配置先の構造（`~/.local/bin`、`~/.claude/hooks` など）に依存するため、配置先を変えるときはテストのテーブルも修正する
