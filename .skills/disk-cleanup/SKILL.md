---
name: disk-cleanup
description: macOS のディスク空き容量が不足しているときに、削除可能な対象を探して削除する。容量が足りない、ディスクを空けたい、一時的に大きく空けたい、と依頼されたときに使う。特定のファイルを 1 つ削除するだけの依頼や、repo 内の生成物の整理には使わない。
disable-model-invocation: true
---

# ディスクの空きを作る

## 利用者の方針

- Claude Desktop を使用しているため、`~/Library/Application Support/Claude/vm_bundles` を含めて削除しない
- iOS 関連（Xcode の iOS DeviceSupport、シミュレータ、DerivedData）は、直近で使う予定がなければ削除してよい。利用時に再ダウンロードする

## 手順

1. `df -h /System/Volumes/Data` で空き容量を記録する。効果はこの値の前後の差で測る
2. `du -xhd1` でサイズの大きい順に確認する。対象は `~`、`~/Library` とその配下の `Caches`・`Application Support`・`Group Containers`・`Developer` である。`~/.local/share`、`~/worktrees`、`~/workspace` も確認する
3. 候補を下のテーブルで分類し、削除する対象を AskUserQuestion でユーザーに選んでもらう。再ダウンロードが必要なものと、作業内容が失われうるものは別の質問に分ける
4. 選ばれた対象を削除し、再度 `df` で測定する。空き容量の増加には数分かかることがある

## 一時的に大きく空けるとき

「もっと大きく」「一時的に」と頼まれたら、あとで入れ直せるものまで候補を広げる。手順は上と同じで、次の 3 つを加える。

1. **先に大物を見る**: `~` の外にもある。`xcrun simctl runtime list` と、`/System/Volumes/Data/System/Library/AssetsV2` の `du -xhd1` を確認する。シミュレータのランタイムは 1 つで約 8GB ある
2. **実際に空く量で並べる**: `bun ~/.claude/skills/disk-cleanup/scripts/reclaimable.ts <dir>...` が、ディレクトリごとに `du` の値と、消して空く量を出す。`node_modules` は `find ~/workspace ~/worktrees ~/.local/share/chezmoi -name node_modules -type d -prune` で集める。クローンの共有先も一緒に消すと、表示より多く空く
3. **戻し方を添えて選んでもらう**: 質問の選択肢ごとに、空く量、消している間に使えなくなるもの、戻すコマンドを書く

| 対象                       | 消す前に確かめること                                                                    | 消し方                                                                    | 戻し方                                                            |
| -------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| シミュレータのランタイム   | `Duplicate of` と出るものは使われていない。`Ready` のものは、iOS の開発を近くするか聞く | `xcrun simctl runtime delete <UUID>`。消した後に一覧を取り直す            | `xcodebuild -downloadPlatform iOS`                                |
| dotfiles の `node_modules` | 更新のたびに古い版が `.bun` に残る                                                      | ユーザーに、削除と `bun install --frozen-lockfile` を続けて実行してもらう | 同左                                                              |
| 各 repo の `node_modules`  | lockfile があり、dev server などが動いていない                                          | ユーザーに `! /bin/rm -rf <path>/node_modules` を実行してもらう           | その repo のパッケージマネージャーで、lockfile を固定して install |

ランタイムを消すと、それまで一覧に出ていなかった別の版が現れることがある。選んでもらった版と違うので、消す前にもう一度聞く。

`simctl` の一覧から消えても、`AssetsV2` の実体が残り、空き容量が増えないことがある。`du` と `df` で確かめ、残っていれば「まだ空いていない」と伝える。システムが管理する場所なので、直接は消さない。

## 候補と消し方

| 対象                                                                          | 削除前の確認事項                                          | 削除方法                                                                                                         |
| ----------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `~/worktrees/<repo>/`                                                         | なし（下の CLI が判定する）                               | 対象の外の cwd から、repo ごとに `git-worktree-cleanup --non-interactive`                                        |
| agent-vm の作業用 VM                                                          | `agent-vm list` で、最近使っていない repo の VM か        | その repo で `agent-vm rm`（確認入力が必要）                                                                     |
| アプリの更新用キャッシュ（`~/Library/Caches/*.ShipIt`）、Chrome のキャッシュ  | なし                                                      | `rm -rf`                                                                                                         |
| Discord の `Cache` と古い `app-*`、`Application Support/Google/GoogleUpdater` | Discord は最新の `app-*` を残す                           | `rm -rf`                                                                                                         |
| VSCode 拡張の古い版                                                           | `~/.vscode/extensions/extensions.json` が参照していないか | 参照されていない版を `rm -rf`                                                                                    |
| Xcode                                                                         | 上の方針                                                  | iOS DeviceSupport と DerivedData を `rm -rf`、`xcrun simctl delete unavailable`                                  |
| パッケージのキャッシュ                                                        | なし                                                      | `~/.npm/_npx` と `~/Library/Caches/mise/npm` を `rm -rf`、`bun pm cache rm`、`pnpm store prune`、`mise prune -y` |
| docker                                                                        | `docker system df -v` の UNIQUE SIZE                      | `docker builder prune -af`                                                                                       |
| しばらく触っていない repo の `node_modules`                                   | 最後のコミットの日付                                      | ユーザーに `! /bin/rm -rf <path>/node_modules` を実行してもらう                                                  |
| macOS のゴミ箱（`~/.Trash`）                                                  | `ls -A ~/.Trash` の一覧をユーザーに示す                   | `osascript -e 'tell application "Finder" to empty trash'`                                                        |
| gomi のゴミ箱（`~/.local/share/Trash`）                                       | `gomi --prune=0d --dry-run=text` の一覧                   | `gomi --prune=0d -f`。ほかの対象をすべて削除した後に行う                                                         |

次の対象は残す。

- 未コミットの変更や未 push のコミットがある worktree
- 現在使用中のバージョンの拡張機能やランタイム。`~/.cache/codex-runtimes` のように 1 つしかないものを含む
- agent-vm の golden（`agent-vm-golden`）

## 表示どおりには空かないもの

`du` の値と、削除後に実際に増える空き容量は一致しないことが多い。見積もりには `du` ではなく `scripts/reclaimable.ts` を使い、結果は削除後の `df` で確認する。

- **APFS のクローン**: bun と pnpm は macOS で `node_modules` をクローンとして作成する。共有先が残っていれば、削除しても空き容量は増えない。2 repo の `node_modules` 約 1.4GB を削除して、空き容量が変わらなかった事例がある
- **ハードリンク**: Linux の bun は、キャッシュから `node_modules` へハードリンクを張る。リンク数が 1 のファイルだけが、削除により空き容量が増える分である。`find <dir> -type f -links 1 -printf '%s\n'` の合計で見積もる
- **agent-vm の作業用 VM**: golden のクローンであるため、OrbStack の表示（7.2GB）より実際に空く量は大幅に小さい（1 台削除して約 1GB 空いた）。golden とその中のキャッシュは、削除しても 1 回きりで効果が小さいため触らない
- **docker のイメージ**: タグが多くても、レイヤーを共有していれば UNIQUE SIZE は小さい

## 詰まりやすいところ

- `node_modules` を含む `rm` は guard が停止する。書き方を変えて回避せず、ユーザーに `!` で実行してもらう
- `git-worktree-cleanup` は、プロセスの cwd になっている worktree を残す。対象 repo の外から実行するか、本体の checkout から実行する
- zsh では `echo ======` が `=` 展開で失敗し、`&&` の後ろが実行されない。区切りには別の文字を使う
- Bash の `rm` は gomi に置き換えられているため、`rm -rf` したファイルは gomi のゴミ箱へ移るだけで、空き容量は増えない（キャッシュ類を消した後に 51MB から 5.4GB へ増えた事例がある）。gomi のゴミ箱の整理を最後に回す
- `~/.local/share/Trash` は deny ルールで読めず、`rm` も使わない。`gomi --prune` は `-f` を付けないと確認で止まり、`yes |` や `!` からの実行でも `Operation canceled.` で終わる
- agent-vm の作業用 VM は、`agent-vm list` に記録が残っていても OrbStack 上の実体が消えている場合がある。`orb list` で実体を確かめ、実体がなければ容量は空かないので候補から外す
- `orb run` に長い複合コマンドを渡すと guard が解析できずに停止する。短いコマンドに分ける
- Chrome のキャッシュのように、アプリが開いているファイルは、アプリを閉じるまで空き容量が増えない。`lsof -nP +L1` で確認できる
