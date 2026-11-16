---
name: disk-cleanup
description: macOS のディスクの空きが足りないときに、消してよいものを探して消す。容量が足りない、ディスクを空けたい、と頼まれたときに使う。特定のファイルを 1 つ消すだけの依頼や、repo の中の生成物の整理には使わない。
disable-model-invocation: true
---

# ディスクの空きを作る

## 利用者の方針

- Claude Desktop は使っているので、`~/Library/Application Support/Claude/vm_bundles` を含めて消さない
- iOS 関連（Xcode の iOS DeviceSupport、シミュレータ、DerivedData）は、直近で使う予定がなければ消してよい。使うときに再ダウンロードする

## 手順

1. `df -h /System/Volumes/Data` で空きを記録する。効果はこの値の前後の差で測る
2. `du -xhd1` で大きい順に見る。対象は `~`、`~/Library` とその下の `Caches`・`Application Support`・`Group Containers`・`Developer` である。`~/.local/share`、`~/worktrees`、`~/workspace` も見る
3. 候補を下の表で分け、消すものを AskUserQuestion で選んでもらう。再ダウンロードになるもの、作業が失われうるものは別の質問にする
4. 選ばれたものを消し、もう一度 `df` で測る。空きは数分かけて増えることがある

## 候補と消し方

| 対象                                                                          | 消す前に確かめること                                      | 消し方                                                                                                           |
| ----------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `~/worktrees/<repo>/`                                                         | なし（下の CLI が判定する）                               | 対象の外の cwd から、repo ごとに `git-worktree-cleanup --non-interactive`                                        |
| agent-vm の作業用 VM                                                          | `agent-vm list` で、最近使っていない repo の VM か        | その repo で `agent-vm rm`（確認の入力が要る）                                                                   |
| アプリの更新用キャッシュ（`~/Library/Caches/*.ShipIt`）、Chrome のキャッシュ  | なし                                                      | `rm -rf`                                                                                                         |
| Discord の `Cache` と古い `app-*`、`Application Support/Google/GoogleUpdater` | Discord は最新の `app-*` を残す                           | `rm -rf`                                                                                                         |
| VSCode 拡張の古い版                                                           | `~/.vscode/extensions/extensions.json` が参照していないか | 参照されていない版を `rm -rf`                                                                                    |
| Xcode                                                                         | 上の方針                                                  | iOS DeviceSupport と DerivedData を `rm -rf`、`xcrun simctl delete unavailable`                                  |
| パッケージのキャッシュ                                                        | なし                                                      | `~/.npm/_npx` と `~/Library/Caches/mise/npm` を `rm -rf`、`bun pm cache rm`、`pnpm store prune`、`mise prune -y` |
| docker                                                                        | `docker system df -v` の UNIQUE SIZE                      | `docker builder prune -af`                                                                                       |
| しばらく触っていない repo の `node_modules`                                   | 最後のコミットの日付                                      | 利用者に `! rm -rf <path>/node_modules` を実行してもらう                                                         |

次のものは残す。

- 未コミットの変更や、未 push のコミットがある worktree
- 今使っている版の拡張やランタイム。`~/.cache/codex-runtimes` のように 1 つしかないものを含む
- agent-vm の golden（`agent-vm-golden`）

## 表示どおりには空かないもの

`du` の値と、消して実際に空く量は一致しないことが多い。見積もりには `du` を使わず、消した後の `df` で確かめる。

- **APFS のクローン**: bun と pnpm は macOS で `node_modules` をクローンで作る。共有している相手が残っていれば、消しても空かない。2 repo の `node_modules` 約 1.4GB を消して、空きが変わらなかったことがある
- **ハードリンク**: Linux の bun は、キャッシュから `node_modules` へハードリンクを張る。リンク数が 1 のファイルだけが、消せば空く分である。`find <dir> -type f -links 1 -printf '%s\n'` の合計で見積もる
- **agent-vm の作業用 VM**: golden の clone なので、OrbStack の表示（7.2GB）より空く量はずっと小さい（1 台消して約 1GB 空いた）。golden とその中のキャッシュは、消しても 1 回きりで効果が小さいので触らない
- **docker のイメージ**: タグが多くても、レイヤーを共有していれば UNIQUE SIZE は小さい

## 詰まりやすいところ

- `node_modules` を含む `rm` は guard が止める。書き方を変えて回避せず、利用者に `!` で実行してもらう
- `git-worktree-cleanup` は、プロセスの cwd になっている worktree を残す。対象の repo の外から実行するか、本体の checkout から実行する
- zsh では `echo ======` が `=` 展開で失敗し、`&&` の後ろが実行されない。区切りには別の文字を使う
- `orb run` に長い複合コマンドを渡すと guard が解析できずに止める。短いコマンドに分ける
- Chrome のキャッシュのように、アプリが開いているファイルは、アプリを閉じるまで空かない。`lsof -nP +L1` で確かめられる
