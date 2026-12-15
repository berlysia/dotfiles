# agent-learnings の共有（2 台・2 宛先の運用）

2 台の端末で `agent-learnings` の学びを共有し、業務用と個人用を別々の保存先へ分離する手順書である。常駐ワーカーや cron は使わず、セッション開始・終了時の hook が裏で `agent-learnings share sync` を起動する。

`agent-learnings share` は宛先（destination）ごとに独立した outbox と cache を持つ。手動実行では `collect` と `send` は別操作であり、`process` も指定端末の inbox を採用して受信するだけで、収集や端末 ID 生成は行わない。

## 自動の sync

SessionStart（前回起動から 30 分以上経過時）と SessionEnd の hook が `agent-learnings share sync` を detached で起動する。通信が有効な宛先ごとに `collect` → `send` → `process` → `receive` を順に実行する。

- 途中の段が失敗しても後続の段を続ける。`process` が成功した場合は受信も兼ねる。
- 各段は宛先の lock を個別に取る。別操作と重なった段は未完了（終了コード 2）として残り、次回 sync で再試行される。
- 自動 sync 内では `process` の人間判定を外すが、`agent-learnings share process` の直接実行には引き続き人間の実行が要る。
- 結果は宛先配下の `sync-state.json` に記録する。失敗が 24 時間以上続く宛先は SessionStart 時に 1 行で通知する。
- worker セッションでは起動しない。`CLAUDE_HOOKS_DISABLE_SHARE_SYNC=1` で停止できる。

## 保存場所と構成

学びの本文と変更理由（`collection-journal/<transactionId>.json`）はまずローカルストアへ同一コミットで保存する。共有への送信は、このコミットから生成した event を outbox 経由で送る。

- `~/.local/share/agent-learnings/`: ローカルの学びと `collection-journal/`・`collection-proposals/` を置く。端末 ID は `.state/agent-collection-machine-id` に保存する。
- `~/.config/agent-collection/`: `config.json`（宛先・認証・route、v1）と `no-sync.json`（送信対象外 source、端末ローカル）。
- `~/.local/share/agent-collection/<destinationId>/`: `pending/`・`sent/`・`rejected/`（送信状態）と `cursor/` を置く。`cache/`（共有世代）、`lock/`、`sync-state.json` も同配下にある。

リモートは固定ブランチ構成をとる。各端末は `agent-learnings/inbox/<machine UUID>` に自身の event のみを置く。中央処理は確定済みの学び・receipt・alias・tombstone を `agent-learnings/catalog` へ 1 コミットで公開する。共有 ID は `<destinationId>:L-<12桁hex>` で扱う。

## 設定と認証

`config.json` は全体受理か全体拒否で扱い、未知の version・重複 ID・同順位競合・不正パス・symlink は送信を止める。トークン値は設定やログへ書かず、環境変数名または `ghtkn` を使う。

```json
{
  "version": 1,
  "learningsEnabled": true,
  "destinations": [
    {
      "id": "personal",
      "feedbackRepo": "github.com/berlysia/dotfiles-feedback",
      "learningsRepo": "github.com/berlysia/dotfiles-feedback",
      "authProfile": "personal"
    },
    {
      "id": "company-a",
      "feedbackRepo": null,
      "learningsRepo": "github.com/example-company/agent-learnings",
      "authProfile": "company-a"
    }
  ],
  "authProfiles": {
    "personal": {
      "kind": "ghtkn",
      "host": "github.com",
      "expectedLogin": "berlysia"
    },
    "company-a": {
      "kind": "token-env",
      "host": "github.com",
      "expectedLogin": "automation-user",
      "tokenEnv": "COMPANY_A_LEARNINGS_TOKEN"
    }
  },
  "routes": [
    {
      "sourceRepo": "github.com/example-company/product-a",
      "destination": "company-a"
    }
  ]
}
```

- **route 判定**: 正規化した `origin` に対し、`no-sync` → `sourceRepo` → `sourceOwner` → `github.com/berlysia` 既定の順で決める。通信は `learningsEnabled: true` のときのみ動く。
- **`token-env` と `ghtkn`**: `token-env` は指定変数 1 つのみを `GH_TOKEN`（GHE は `GH_ENTERPRISE_TOKEN`）として渡す。`ghtkn` は `tokenEnv` 不要で、`keys gh unlock mine` で開いた agent から直前に 1 回だけ App トークンを取る。agent 閉鎖時は終了コード 2 で止まり、待機のみは `keys gh wait mine` を使う。どちらも別経路へフォールバックせず、書き込み前に private・本人性・host・owner・権限（WRITE/MAINTAIN/ADMIN）を検証する。`learningsRepo` は `feedbackRepo` と同一リポジトリでも衝突しない。
- **`no-sync.json`**: `{ "version": 1, "repos": ["github.com/example-company/product-a"] }` の形式で端末ごとに置く。配布物には含めない。パース不能時も送信停止とする。

## 最初の有効化

`--apply` を付けない `migrate` は dry-run となり、現在リポジトリの active な学びのみを対象とする（退避済みは `--archive` 指定時のみ）。各操作で出力件数を確認し、`held` がある状態を送信済みとみなさない。

1. 端末 A で `agent-learnings init` を実行し、設定配置後に `agent-learnings share route` で宛先を確認する。
2. `agent-learnings share migrate` で件数を確認し、想定どおりなら `agent-learnings share migrate --apply` を実行する。
3. `agent-learnings share collect --dry-run` で件数を確認する。初回のみ `agent-learnings share collect --initial-import` で outbox を生成する。
4. `agent-learnings share send` で自身の inbox ブランチへ送信する（`pending/` から `sent/` へ移動）。
5. 人間が `agent-learnings share process` を実行して全 inbox ブランチを処理し catalog を公開する（特定端末のみは `--machine <UUID>`）。
6. 端末 B で `agent-learnings share receive` と `agent-learnings show` を実行し、`<destination>:L-…` 表示を確認する。`--grep` と `--destination` も同一ビューを参照する。

## 共有の学びを修正する

共有 cache は直接編集せず、宛先付き ID と現在の revision を指定した提案 event を作り、`collect` → `send` → `process` → `receive` で反映する。

```sh
agent-learnings share propose <dest>:L-… --revision=<現在> --title=<見出し> --body=<本文>
agent-learnings share withdraw <dest>:L-… --revision=<現在>
agent-learnings share restore <dest>:L-… --revision=<現在>
agent-learnings share merge --source=<dest>:L-… --target=<dest>:L-… --source-revision=<現在> --target-revision=<現在> --apply
```

古い revision への提案は `conflict` として拒否され、時刻による自動勝敗決定はしない（`agent-learnings share conflicts` で確認）。統合した旧 ID は alias として解決され、`sourceRepo` をまたぐ統合は拒否する。共有 ID への `remove`・`tag` は提案として保存し、ローカル ID への操作はローカル限定のままである。

## status・終了コード・復旧

`agent-learnings share status` は route・宛先・catalog 世代・最後の受信失敗を表示する。`accepted`・`conflict`・`rejected`・`deferred`・`pending`・`sent`・旧設定の保留件数も分けて表示する。終了コードは `0`（完了・正常な空）、`1`（引数・初期設定拒否）、`2`（lock・通信・認証・検証・競合の未完了）、`3`（ローカル保存後の永続化失敗）で、2 と 3 は失敗扱いとする。

| 症状               | 確認事項                          | 次の操作                                          |
| ------------------ | --------------------------------- | ------------------------------------------------- |
| `send` が `held`   | `share status` と由来・`no-sync`  | 設定を直して同一 event を再度 `send` する         |
| `process` が競合   | `share conflicts` の現行 revision | 現行 revision 前提で新しい提案を作る              |
| `receive` が失敗   | `status` の失敗理由と cache 世代  | 通信・認証を直して再実行する（直前 cache は残る） |
| lock で停止        | 同一宛先を使用中の端末と PID      | 所有者確認まで待つ（経過時間で奪わない）          |
| catalog が容量超過 | `status` の catalog 世代と件数    | 自動解消しないため形式移行を検討する              |

outbox を失っても確定済みコミットの journal と proposal snapshot から同一 event ID で再生成できる。送信応答を失った場合はリモート hash 再読込まで `sent` にせず、`sent` 記録のみを失っても再送で重複採用は起きない。宛先変更後の `send` は新宛先のみ参照するため、旧宛先の保留は `status` で確認する（自動移行しない）。中央停止中もローカル操作と直前 cache の読み取りは続けられる。

## 制約と履歴の限界

- **履歴は消去できない**: `withdraw` で撤回しても tombstone を残すだけであり、リモート Git 履歴の書き換えや本文消去は行わない。過去の送信履歴を消す手段もない。
- **tombstone と再送判定情報**: 自動削除しないため、catalog の肥大化は形式移行で対処する。
- **期限付き（`until`）の学び**: 共有対象外である。送信後に手元で期限を付けても送信先の複製は期限なしで残るため、外す場合は `withdraw` する。
- **ローカルストアと送信範囲**: 移行後も元のローカルストアは残る。`.state`・transcript・無関係なローカル Git 履歴は送信しない。
