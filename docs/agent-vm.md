# agent-vm: claude / codex を OrbStack の隔離マシンで動かす

## 1. 概要

`agent-vm` は、macOS で `vclaude` / `vcodex` を実行した際にリポジトリ専用の OrbStack 隔離マシン（isolated machine）でツールを起動する仕組みである。素の `claude` / `codex` はホスト上で直接動作する（`docs/decisions/0034-agent-vm-opt-in.md` 参照）。

隔離マシンは `--isolated --isolate-network --forward-ssh-agent` で作成するため、ホストのホーム全体や `mac` コマンドには到達できない。dotfiles（設定・hooks・skills）は、dotfiles リポジトリの追跡対象ファイル（tracked files）を毎回コピーした専用複製として VM に渡す。そのため VM が何を書き込んでもホスト側の dotfiles 原本には影響しない。一方、作業対象リポジトリ自体はホストと同パスで読み書き可能（rw）にマウントされる。

1Password のシークレットは起動ごとに macOS 側の `op` で解決して VM の tmpfs へ渡す。SSH 認証・署名は 1Password の SSH agent を agent forwarding で利用し、認証情報自体は VM に保存しない。VM に配置するのは `.chezmoiignore` の VM ブロック対象のみである。VM 用ツールの導入と設定絞り込み（MCP、音声通知 hook）は bootstrap が担う。

## 2. 初回セットアップ

1. `chezmoi apply` を実行し（Homebrew cask で OrbStack を導入）、OrbStack の初回セットアップを完了する。
2. `chezmoi init` を実行して `agent_vm` キーを追加する（未実行でも既定値 `false` のホスト扱い）。
3. 1Password の SSH agent 設定で、承認を毎回アプリごとに要求する方式を選ぶ（承認中の全鍵利用を防ぐ）。
4. 待ち時間を前倒しするため、`agent-vm golden refresh` を一度実行しておくとよい。

## 3. 普段の使い方

リポジトリ内で `vclaude` または `vcodex`（`agent-vm claude` / `agent-vm codex` と同一）を実行する。リポジトリごとのマシンは bootstrap 済みの golden machine（`agent-vm-golden`）から clone する。最初の 1 台や dotfiles 更新後のみ数分待ち、2 台目以降は数秒で起動する。`agent-vm prewarm` でツール起動なしに事前準備できる。

マシン設定は起動ごとに照合され、差分があれば停止する。作り直す場合は `agent-vm rm <repo>` 後に再起動する。Claude と Codex はマシンごとに初回のみブラウザ承認＋コード貼付でログインする（2 回目以降は保持）。

### VM でブラウザを使う

VM 内の Claude は `playwright` と `chrome-devtools` MCP でヘッドレスブラウザを使える（`drawio` は無効、Codex は非対応）。ブラウザ本体（linux-arm64 の headless shell）は `chezmoi apply` が自動取得し、APFS の clonefile で複製する。手動取得は `agent-vm fetch-browsers`、破損時は `--force` を使う。バージョンは `package.json` の `@playwright/mcp` に連動する。

- **dev server の起動**: VM 内で `portless run <dev コマンド>` を使う。macOS から `http://<app>.localhost:<port>` で開く（linked worktree は `<branch>.<app>.localhost:<port>`）。`<port>` は起動時表示または `agent-vm list` の 4 列目、`<app>` は `portless list` で確認する。`portless <name> <cmd>` は worktree 名を付けないため使わない。
- **portless を通さない場合**: loopback bind（`127.0.0.1`）のまま `http://localhost:<port>` で開ける。ただし複数マシンが同一ポートを使うと先に bind したマシンが優先され衝突する。
- **開けないときの対処**: VM で `portless proxy stop` 実行後に `ss -ltn | grep <port>` で停止を確認し、dev server を起動し直す。`17300〜17399` の枠枯渇や macOS 側のポート競合時は不要マシンを `agent-vm rm` で削除・作り直す。
- **セキュリティ注意**: `localhost` や同名 `<app>.localhost` はポートを跨いで cookie を共有する。別マシンの proxy ポートへ他 VM が直接 bind して奪取する挙動も防げない。認証付き dev server はシークレットウィンドウや別プロファイルで開き、未確認 URL に認証情報を入れない。到達先確認は `nosuch.localhost` への 404 応答をホストと VM で比較する。
- **ブラウザ警告の復旧**: ストア欠損や不一致は `agent-vm fetch-browsers`（破損時は `--force`）で解消する。clonefile 失敗は `$AGENT_VM_STATE_DIR` の APFS 単一ボリュームを確認する。ブラウザマウント欠損は `agent-vm rm` で作り直す（リポジトリ・取り込み済みログ・env は保持される）。

### `node_modules` はホストと VM で分離される

VM 内では各パッケージの `node_modules` を VM ローカルディスクへ bind mount する。これにより macOS とのプラットフォーム固有バイナリ衝突を防ぐ（`docs/decisions/0022-agent-vm-node-modules.md` 参照）。

- 起動時に空の `node_modules` を検知するとインストールを促す。worktree 操作は `git-worktree-create` / `git-worktree-cleanup` を使う（`docs/commands/git-worktree-create.md`）。
- ホスト側に現れる空の `node_modules` はマウント先であり、実害はない。VM の Claude は保護フックにより mount を直接張り直せない。
- 警告や障害時の復旧手順は以下のとおりである。
  - 空表示なら VM 内で依存を再インストールする。
  - ヘルパー欠損・契約不一致なら `agent-vm rm <repo>` 後に再起動する。
  - 同期失敗時は `agent-vm shell` 内で `agent-vm-node-modules sync <repo>` を確認する。
  - ホスト側での worktree 追加直後の即時同期には `agent-vm node-modules-sync <repo>` を使う。

## 4. シークレットの渡し方

シークレットはホスト所有の 2 ファイルにのみ `op://` 参照で記述し、平文は書かない。起動ごとにホストの `op inject` が解決して VM の tmpfs にのみ渡す。**リポジトリ内の `.env` / `.env.local` は解決しない**（VM から任意シークレットを抽出させないため）。

- `~/.config/agent-vm/env.1password`: 全リポジトリ共通（直接編集）
- リポジトリ別ファイル: `agent-vm env edit` で編集（新規時は権限 `600`）

### `gh` のトークン

VM 内の `gh` にはリポジトリごとの fine-grained PAT を `GH_TOKEN` として起動時注入する。権限は `pull_requests`・`issues` の write と `contents`・`actions` の read に限定しており、push はできない。

```bash
cd <repo>
agent-vm env gh [--repo OWNER/REPO] [--vault Personal|Formal]
```

初回はホストで確認した `OWNER/REPO` と vault（Personal 90 日、Formal 30 日）を指定する。開いた GitHub 画面で**対象リポジトリのみ**選んでトークンを貼る。期限 7 日前から更新案内が出る（同一コマンドで更新）。

- `gh pr merge` はホストで行う。`agent-vm env gh` の並行実行は不可。
- 更新後は旧 PAT 削除と 1Password 旧アイテムのアーカイブを行う。
- 侵害のおそれがある場合は GitHub の Personal access tokens 画面で該当 PAT を削除する。PAT 名は状態ファイル（`~/.config/agent-vm/repos/<machine>.gh`）の `pat_name` または env 参照アイテムから特定する。

## 5. VM 実行とホスト実行の切り替え

- **(a)** 素の `claude` / `codex` は常にホストで直接実行する。
- **(b)** `vclaude` / `vcodex` と `agent-vm claude|codex` は通常 VM で起動する。リポジトリ外および (c) の対象ではホスト起動し、異常時は停止する。
- **(c)** `~/.config/agent-vm/config`（ホスト専用）に 1 行 1 パスで絶対パスを書いたリポジトリは、隔離・Git 面検査・ログ取り込みをスキップしてホスト起動する。

## 6. 終了時の表示と復旧

| コード | 意味                                                 |
| ------ | ---------------------------------------------------- |
| 1      | 起動停止（OrbStack 無応答、`.git` 破損・消失など）   |
| 3      | `.git/hooks` や `.git/config` の実行系設定に変更あり |
| 4      | セッションログの一部がホスト記録と食い違い未取込     |
| 5      | 終了処理ロック取得失敗（検査・取込をスキップ）       |

終了コード 1 ではホストへ自動フォールバックしない（ホスト作業は素の `claude` / `codex` を直接実行する）。コード 3・4 でも作業内容自体は失われない。

- `agent-vm restore-git [repo]`: `.git/hooks` や実行系 config の変更を復元する。`.envrc` 等の untracked ファイルは `*.agent-vm-quarantine` へ退避する。
- `agent-vm accept-git [repo]`: ホスト側で行った正当な `.git/hooks` 変更を `/dev/tty` 対話の diff 確認で基準へ取り込む。hook 以外や過大・バイナリ等は拒否され、hook が呼ぶスクリプト自体は承認しない。心当たりがない変更は `restore-git` を使う。
- `agent-vm sync [--inspect]`: ログ取り込みと Git 面検査をその場で実行する（`--inspect` は読取のみ）。
- 初回準備の途中停止や VM 内手動 `chezmoi apply` による設定ずれは `agent-vm rm` で作り直す。

## 7. 注意事項

- **VM セッション中はホストで対象リポジトリの `git` を実行しない**: Git 面検査は起動・終了時のみのため、セッション中は未検査の改変設定が動き得る。タイトル `[vm:<machine>] <repo>` が目印である。
- **VM 利用後にホストで開く前の確認**: 終了コード 3 が守るのは `.git` 面のみである。`.claude/`・`.mcp.json`・`CLAUDE.md`・`.envrc`・`.vscode/tasks.json` 等は自動検査されない。ホストで開く前に `git status --ignored` と `git diff` で確認する。
- `agent-vm env adopt <machine>` は孤立 env が同一リポジトリ由来か検証しないため、引き継ぎは自身で判断する。
- macOS クリップボード画像は直接貼れないため、リポジトリ内へ保存してパスで渡す。
- VM の `~/.gitconfig` は `pushInsteadOf` のみ SSH とし取得は匿名 HTTPS のままとする。private リポジトリの取得は `git@github.com:` を明示する。VM では APM スキル導入が失敗しても WARNING 扱いで続行する。
- **golden machine（`agent-vm-golden`）へ手動で入らない**（入った場合は `agent-vm golden rm`）。作成時の「no headless shell」警告は想定どおり。上流更新取り込みは `agent-vm golden refresh`、`claude` 本体の更新は `agent-vm golden rm` を使う。
- 1 worktree で差し替える `node_modules` の上限は 500 パッケージである。

## 8. 後片付け

- `agent-vm list`（一覧）、`agent-vm gc`（消失リポジトリのマシン一括削除）、`agent-vm rm [repo]`（明示削除）
- `agent-vm golden refresh`（golden machine の更新）、`agent-vm golden rm`（golden machine の削除）
- 侵害のおそれがある場合や認証失効時は、claude.ai と ChatGPT のセッション管理画面から該当マシンのセッションを取り消す。そのうえで `agent-vm rm <repo>` を実行する（認証はマシン単位で独立）。
