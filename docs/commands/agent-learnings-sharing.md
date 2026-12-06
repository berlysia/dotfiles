# agent-learnings の共有（2 台・2 宛先の運用）

この手順書は、2 台の端末で `agent-learnings` の学びを共有するユーザー向けである。業務用の学びと個人の学びを別の保存先に分離し、片方の内容がもう片方の保存先・履歴・注入へ漏れないように運用する。通信はセッションの開始時と終了時に hook が `agent-learnings share sync` を裏で起動して行う。常駐ワーカーや cron は使用しない。

`agent-learnings share` の操作は保存先（destination）ごとに独立した outbox と cache を持つ。個別に実行する場合、`collect` と `send` は別操作である。`process` も指定した端末の inbox を採用して受信するだけで、ローカル変更の収集や端末 ID の生成は行わない。

## 自動の sync

SessionStart と SessionEnd の hook が `agent-learnings share sync` を detached で起動する。SessionStart は最後の起動から 30 分以上経過している場合に限る。sync は通信が有効な宛先ごとに `collect` → `send` → `process` → `receive` を順に実行する。

- 段が失敗しても後の段を続ける。`process` が成功した場合は、その中の受信で `receive` を兼ねる。
- 各段は宛先の lock を個別に取る。別の sync や手動の操作と重なった段は未完了（終了コード 2）として残り、次の sync で再実行される。
- `process` の人の判定は sync の中でだけ外す（利用者の判断 2026-12-06）。`share process` を直接実行する場合は今までどおり人の実行を要する。
- 結果は `~/.local/share/agent-collection/<destinationId>/sync-state.json` に記録する。失敗が 24 時間以上続いた宛先は、SessionStart の文脈に 1 行で知らされる。
- agent-learnings の worker のセッションでは起動しない。`CLAUDE_HOOKS_DISABLE_SHARE_SYNC=1` で止められる。

## 保存場所と流れ

学びの本文と変更理由はまずローカルストアへコミットする。`add` や `update` などの書き込みは、本文と同一コミットに `collection-journal/<transactionId>.json`（変更理由）を含める。共有への送信は、このコミットから生成した event を outbox に配置して Git で送る（ローカルストアの履歴自体は送信しない）。変更記録は `collection-journal/`、提案は `collection-proposals/` に保存する。端末 ID の保存先は `.state/agent-collection-machine-id` である。

| 場所                                                        | 内容                                               |
| ----------------------------------------------------------- | -------------------------------------------------- |
| `~/.local/share/agent-learnings/`                           | ローカルの学び・変更記録・提案・端末 ID            |
| `~/.config/agent-collection/config.json`                    | 宛先・認証プロファイル・source の対応（version 1） |
| `~/.config/agent-collection/no-sync.json`                   | 送信対象外 source の一覧（ローカル限定の方針）     |
| `~/.local/share/agent-collection/<destinationId>/pending/`  | 未送信の event                                     |
| `~/.local/share/agent-collection/<destinationId>/sent/`     | 送信成功済み event の記録（採用とは別）            |
| `~/.local/share/agent-collection/<destinationId>/rejected/` | 送信時に拒否された event                           |
| `~/.local/share/agent-collection/<destinationId>/cursor/`   | 端末ごと・source ごとの走査位置                    |
| `~/.local/share/agent-collection/<destinationId>/cache/`    | 最後に検証した共有世代                             |
| `~/.local/share/agent-collection/<destinationId>/lock/`     | 同一宛先への同時操作を防ぐ lock                    |

リモートのブランチ構成は固定である。各端末は `agent-learnings/inbox/<machine UUID>` に自身の event のみを配置し、中央処理が `agent-learnings/catalog` に確定済みの学び・receipt・alias・tombstone を 1 コミットで公開する。`machine UUID` は共有対象の書き込みや実収集時に初回生成・保存される値であり、hostname ではない。共有 ID は `L-` + 12 桁の hex であり、表示と操作は常に `<destinationId>:<ID>` の組で行う。

## 設定と認証

設定ファイルは全体を受理するか完全に拒否するかのいずれかとする。未知の version、重複 ID、同順位で競合するルール、不正なパス、symlink の設定は送信を停止させる。トークン値は設定やログへ記載せず、環境変数に置いて設定には変数名のみを記述する。

```json
{
  "version": 1,
  "learningsEnabled": true,
  "destinations": [
    {
      "id": "personal",
      "feedbackRepo": "github.com/berlysia/dotfiles-feedback",
      "learningsRepo": "github.com/berlysia/learnings",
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
      "kind": "token-env",
      "host": "github.com",
      "expectedLogin": "berlysia",
      "tokenEnv": "PERSONAL_LEARNINGS_TOKEN"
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

宛先の判定は、実行中リポジトリの `origin` を厳密に正規化したうえで行う。優先順位は `no-sync`、`sourceRepo` 完全一致、`sourceOwner` の `host/owner` 一致、`github.com/berlysia` の既定（個人）の順である。個人向けと判定されることと通信が有効であることは別であり、通信は `learningsEnabled: true` の場合のみ行う（未設定時は無効扱いとなり、ローカル機能のみ動作する）。

`token-env` プロファイルは `host`、`expectedLogin`、資格情報の環境変数名 `tokenEnv` を持つ。認証には指定変数から取得した 1 つの値のみを `GH_TOKEN`（GitHub Enterprise では `GH_ENTERPRISE_TOKEN`）として子プロセスへ渡し、他のトークン変数は継承しない。資格情報がない場合は停止し、レガシー経路・キーチェーン・別プロファイルへフォールバックしない。`expectedLogin` は組織の owner と異なってよい。書き込み前には宛先が private であること、本人性、host、owner、権限（WRITE/MAINTAIN/ADMIN）を検証する。

自身のリポジトリを宛先にする場合は `ghtkn` プロファイルも使用できる（ADR-0085）。値を環境変数へ置かず、`keys gh unlock mine` で開いた ghtkn agent から App トークンを取得する。agent が開いている間は確認なしで送信できる。`learningsRepo` は `feedbackRepo` と同一リポジトリでもよく、feedback は Issue、学びは Git ブランチを使用するため衝突しない。

```json
{
  "id": "personal",
  "feedbackRepo": "github.com/berlysia/dotfiles-feedback",
  "learningsRepo": "github.com/berlysia/dotfiles-feedback",
  "authProfile": "personal"
}
```

```json
{
  "personal": {
    "kind": "ghtkn",
    "host": "github.com",
    "expectedLogin": "berlysia"
  }
}
```

`ghtkn` プロファイルは宛先検証と通信の直前にトークンを 1 回のみ取得し、検証と送信で同一値を使用する（`status`・`route`・`migrate`・`collect` では取得しない）。agent が閉じている場合は送信せず終了コード 2 で停止し、`next:` 行で `keys gh unlock mine` を案内する。待機のみ行う場合は `keys gh wait mine` を使用する。別プロファイルや `gh-auth` 経路へは切り替えない。

`no-sync.json` はローカル限定の方針であり、リモートからは制御しない。正規化済みリポジトリ名のみを記述する。

```json
{ "version": 1, "repos": ["github.com/example-company/product-a"] }
```

パースできない `no-sync.json` も送信停止として扱う。このファイルは端末ごとに配置し、配布物には含めない。

## 最初の有効化

既存のローカルの学びを共有へ移行する作業は、明示的な dry-run から開始する。`migrate` は既定で dry-run となり何も書き込まない。既定の対象は現在リポジトリの active な学びのみであり、退避済みの学びは `--archive` 指定時のみ対象となる。適用後もローカルストアは残り、2 回目の dry-run は候補 0 件になる。

以下の手順で端末 A から開始する（`<destination>` は `personal` 等の宛先 ID）。

1. `agent-learnings init` を実行し、`agent-learnings` のストアを初期化する。
2. 設定ファイルを配置し、`agent-learnings share route` で現在リポジトリの宛先判定を確認する。
3. `agent-learnings share migrate` を実行し、候補と保留の件数を確認する。想定どおりであれば `agent-learnings share migrate --apply` を実行する。
4. `agent-learnings share collect --dry-run` で outbox への書き出し予定件数を確認する。初回のみ `agent-learnings share collect --initial-import` を付けて確定済み journal から outbox を生成する。
5. `agent-learnings share send` を実行して自身の inbox ブランチへ送信する。送信後、`pending/` から `sent/` へ移動する。
6. 人間が `agent-learnings share process` を実行する。宛先リポジトリにある全 inbox ブランチ（`agent-learnings/inbox/<UUID>`）を処理し、処理済み端末を 1 行で出力してから catalog を公開する（push 権限を持つ人の inbox はすべて対象。特定端末のみ処理する場合は `--machine <UUID>` を指定する。ADR-0086）。
7. 端末 B で `agent-learnings share receive` を実行し、最後に検証した catalog を cache に保存する。
8. 端末 B で `agent-learnings show` を実行し、共有の学びが `personal:L-…` 形式で表示されることを確認する。`agent-learnings show --grep=<語>` および `agent-learnings show --destination=<destination>` も同一の有効ビューを参照する。

次のステップへ進む前に、各操作の出力件数を必ず確認する。`collect` は「書いた」「既存」「保留」を、`send` は「sent」「held」「rejected」「failed」を分けて出力する。`held` がある状態を送信済みとみなさないこと。

## 共有の学びを修正する

共有された学びの本文は、共有 cache を直接編集しない。人間が宛先付き ID と現在の revision を指定し、提案として 1 つの event に保存する。提案はローカル本文も共有 cache も変更しない。反映には通常どおり `collect` → `send` → `process` → `receive` の順を踏む。

本文やトリガーの訂正：

```sh
agent-learnings share propose <destination>:L-… --revision=<現在> --title=<見出し> --body=<本文>
```

撤回：

```sh
agent-learnings share withdraw <destination>:L-… --revision=<現在>
```

撤回済み項目の復帰（tombstone の revision を指定）：

```sh
agent-learnings share restore <destination>:L-… --revision=<現在>
```

2 項目の明示的な統合：

```sh
agent-learnings share merge --source=<destination>:L-… --target=<destination>:L-… --source-revision=<現在> --target-revision=<現在> --apply
```

撤回は tombstone を残し、古い revision を前提とした提案は競合として拒否される。`conflict` は現行 revision を維持したまま `agent-learnings share conflicts` と `status` に表示され、時刻の新しさによる自動勝敗決定は行わない。統合した旧 ID は alias として残り、読み取り時は canonical ID へ解決してから tombstone を参照する。所属（`sourceRepo`）をまたぐ統合は拒否する。

共有エントリに対する既存の `remove` や `tag` はローカル限定の変更に見せず提案として保存し、受付 ID を返す。既存のローカル ID への `remove` は従来どおりローカル操作である。

## status と復旧

`agent-learnings share status` は route 判定、宛先、catalog 世代、最後の受信失敗を表示する。`accepted` / `conflict` / `rejected` / `deferred` の件数、`pending`、`sent`、旧設定から保留された transaction も分けて表示する（トークン値や本文の一括表示はしない）。`process` の採否は送信の `sent` とは別の `accepted` として集計する。

終了コードは以下のとおりである：

- `0`: 完了または正常な空
- `1`: 引数または初期設定の拒否
- `2`: lock・通信・認証・catalog 検証・競合などによる未完了
- `3`: ローカル保存後の永続化失敗

2 と 3 は成功として扱わない。`collect` は一部 event を保留しても 0 を返すため、終了コードだけでなく件数と理由も確認する。

| 症状                           | 確認事項                                                     | 次の操作                                                                          |
| ------------------------------ | ------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `send` が `held` を出す        | `share status` と該当 event の由来（source repo と no-sync） | 方針または設定を修正してから同一 event を再度 `send` する（pending は残っている） |
| `process` が `conflict` を出す | `share conflicts` で event と現在の revision                 | 現行 revision を前提にした新しい提案を作成する                                    |
| `receive` が失敗する           | `status` の最後の受信失敗と cache 世代                       | 通信・認証を修正して `receive` を再実行する（失敗しても直前の cache は残る）      |
| lock で停止する                | 同一宛先を使用中の端末と PID                                 | 所有者を確認できるまで待つ（経過時刻のみで lock を奪わない）                      |
| catalog が容量超過になる       | `status` の catalog 世代と件数                               | 自動解消しない。tombstone と再送判定情報は自動削除しないため、形式移行を検討する  |

outbox を失っても、確定済みコミットの journal と proposal snapshot から同一 event ID で再生成できる。送信応答を失った場合はリモートの hash を再読込して確認するまで `sent` にしない。一方、送信成功後に手元の `sent` 記録のみを失った場合、再送しても同一 event は増えず受信側の採用も重複しない。

宛先変更後の `send` は新宛先の pending のみを参照する。旧宛先に pending が残っていても「送る event がない」として 0 を返し得るため、`status` の journal 保留も確認する。旧 event は新宛先へ自動移行しない。

中央処理を停止している間も、ローカルの `add`・`update`・`show` および最後に検証した cache の読み取りは継続できる。`process` は新規 event を採用できないが、保留と失敗を status に残す。

## 履歴の限界

撤回してもリモート履歴から本文は消去されない（Git 履歴の強制更新は行わない）。期限（`until`）付きの学びは共有対象外だが、送信後に手元の学びに期限を付けても送信先の複製は期限なしで残るため、送信先からも外す場合は `withdraw` で撤回する。tombstone と再送判定情報は自動削除しないため、肥大化分は将来の形式移行で対応する。元のローカルストアは残るが、`.state`・transcript・無関係なローカル Git 履歴は送信しない。過去の送信履歴を後から消去する手段は提供していない。
