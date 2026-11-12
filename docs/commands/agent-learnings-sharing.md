# agent-learnings の共有（2 台・2 宛先の運用）

この手順書は、2 台の端末で `agent-learnings` の学びを共有する利用者向けである。会社の学びと個人の学びを別の保存先に分け、片方の内容がもう片方の保存先・履歴・注入へ出ないようにする。操作はすべて手元の端末で明示的に実行する。常駐する worker や cron は無い。

`agent-learnings share` の操作は、保存先（destination）ごとに独立した outbox と cache を持つ。自動送信は無く、`collect` と `send` は別の操作である。`process` も、指定した端末の inbox を採用して受信するだけで、ローカルの変更を集めたり端末 ID を作ったりしない。

## 保存場所と流れ

学びの本文と変更理由は、まずローカルの store に commit する。`add` や `update` などの書き込みは、本文と同じ commit に `collection-journal/<transactionId>.json`（変更理由）を入れる。共有への送信は、この commit から作った event を outbox に置き、Git で送る。ローカルの store の履歴そのものは送らない。変更記録は `collection-journal/`、提案は `collection-proposals/` に保存する。端末 ID の保存先は `.state/agent-collection-machine-id` である。

| 場所                                                        | 内容                                             |
| ----------------------------------------------------------- | ------------------------------------------------ |
| `~/.local/share/agent-learnings/`                           | ローカルの学び・変更記録・提案・端末 ID          |
| `~/.config/agent-collection/config.json`                    | 宛先・認証 profile・source との対応（version 1） |
| `~/.config/agent-collection/no-sync.json`                   | 送らない source の一覧（ローカル限定の方針）     |
| `~/.local/share/agent-collection/<destinationId>/pending/`  | まだ送っていない event                           |
| `~/.local/share/agent-collection/<destinationId>/sent/`     | 送信に成功した event の記録（採用とは別）        |
| `~/.local/share/agent-collection/<destinationId>/rejected/` | 送信時に拒否した event                           |
| `~/.local/share/agent-collection/<destinationId>/cursor/`   | 端末ごと・source ごとの走査位置                  |
| `~/.local/share/agent-collection/<destinationId>/cache/`    | 最後に検証した共有の世代                         |
| `~/.local/share/agent-collection/<destinationId>/lock/`     | 同じ宛先を同時に触らないための lock              |

remote の branch は固定である。端末は `agent-learnings/inbox/<machine UUID>` に自分の event だけを置く。中央の処理は `agent-learnings/catalog` に確定した学び・receipt・alias・tombstone を 1 commit で公開する。`machine UUID` は共有対象の書き込みや実収集時などに初めて保存する値で、hostname ではない。共有 ID は `L-` と 12 桁の hex で、表示と操作は常に `<destinationId>:<ID>` の組で行う。

## 設定と認証

設定は全体を受理するか、まったく受理しないかのどちらかである。未知の version、重複した ID、同じ順位で競合する対応、不正なパス、symlink の設定は送信を止める。token の値を設定やログへ書かない。値は環境変数に置き、設定には変数名だけを書く。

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

宛先の判定は、実行している repo の origin を厳密に正規化してから行う。優先順位は、no-sync、sourceRepo の完全一致、sourceOwner の host/owner 一致、`github.com/berlysia` の既定（個人）の順である。個人と判定されることと、学びの通信が有効であることは別で、通信は `learningsEnabled: true` のときだけ行う。未設定は無効として扱い、ローカルの機能はそのまま動く。

`token-env` の profile は、`host`、`expectedLogin`、資格情報を渡す環境変数名 `tokenEnv` を持つ。認証に使う値は、その変数から選んだ 1 つだけを `GH_TOKEN`（GitHub Enterprise は `GH_ENTERPRISE_TOKEN`）として子プロセスへ渡す。他の token 変数は継承しない。資格情報が無ければ停止し、legacy の経路、keychain、別 profile へ fallback しない。`expectedLogin` は組織の owner と違ってよい。書き込みの前に、宛先が private であること、本人性、host、owner、権限（WRITE/MAINTAIN/ADMIN）を確かめる。

自分の repo を宛先にするなら、`ghtkn` の profile も使える（ADR-0085）。値を環境変数に置かず、`ghk unlock mine` で開いた ghtkn agent から App token を受け取る。agent が開いている間は確認なしで送れる。`learningsRepo` は `feedbackRepo` と同じ repo でもよく、feedback は Issue、学びは Git の branch に置くので両者は衝突しない。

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

`ghtkn` の profile は、宛先の検証と通信の直前に token を 1 回だけ取得し、検証と送信に同じ値を使う。`status`・`route`・`migrate`・`collect` では取得しない。agent が閉じていれば送らずに止まり（終了コード 2）、`next:` の行で `ghk unlock mine` を案内する。待つだけなら `ghk wait mine` を使う。別の profile や gh-auth の経路へは切り替えない。

`no-sync.json` はローカルの方針で、remote からは制御しない。正規形の repo だけを書く。

```json
{ "version": 1, "repos": ["github.com/example-company/product-a"] }
```

解析できない `no-sync.json` も送信の停止として扱う。このファイルは端末ごとに置き、配布物には含めない。

## 最初の有効化

既存のローカルの学びを共有へ移す作業は、明示の dry-run から始める。`migrate` は既定が dry-run で、何も書かない。既定の対象は現在の repo の active な学びだけで、退避済みの学びは `--archive` を付けたときだけ対象になる。適用してもローカルの store は残り、2 回目の dry-run は候補 0 件になる。

次の順で、A の端末から始める。`<destination>` は `personal` などの宛先 ID である。

1. `agent-learnings init` を実行し、`agent-learnings` の store を用意する。
2. 設定を置き、`agent-learnings share route` で、いまの repo の宛先判定を確かめる。
3. 両端末の UUID を store の `.state/agent-collection-machine-id` で確認する。未作成なら、共有対象の学びを保存するか、手順 5 の実収集で作成されてから確認する。
4. `agent-learnings share migrate` を実行し、候補と保留の件数を見る。内容が想定どおりなら `agent-learnings share migrate --apply` を実行する。
5. `agent-learnings share collect --dry-run` を実行し、outbox に書く予定の件数を見る。初回だけ `agent-learnings share collect --initial-import` を付け、確定した journal から outbox を作る。
6. `agent-learnings share send` を実行し、自分の inbox branch へ送る。送信後、`pending/` から `sent/` へ移る。
7. `agent-learnings share process --machine <A の UUID> --machine <B の UUID>` を人が実行する。両方の inbox が処理され、catalog が公開される。`--machine` を省略した場合、自分以外の端末は処理しない。
8. B の端末で `agent-learnings share receive` を実行し、最後に検証した catalog を cache に置く。
9. B で `agent-learnings show` を実行し、共有の学びが `personal:L-…` の形で出ることを確かめる。`agent-learnings show --grep=<語>` と `agent-learnings show --destination=<destination>` も同じ有効ビューを使う。

成功した次の段階へ進む前に、各操作の出力の件数を確かめる。`collect` は「書いた」「既存」「保留」を分けて出し、`send` は「sent」「held」「rejected」「failed」を分けて出す。`held` がある状態を送信済みとして扱わない。

## 共有の学びを直す

共有された学びの本文は、共有 cache を直接編集しない。人が宛先つきの ID と現在の revision を指定し、提案として 1 つの event に保存する。提案はローカルの本文と共有 cache を変えない。反映には、いつもの `collect`、`send`、`process`、`receive` の順を踏む。

本文や trigger の訂正:

```sh
agent-learnings share propose <destination>:L-… --revision=<現在> --title=<見出し> --body=<本文>
```

撤回:

```sh
agent-learnings share withdraw <destination>:L-… --revision=<現在>
```

撤回した項目の復帰（tombstone の revision を指定）:

```sh
agent-learnings share restore <destination>:L-… --revision=<現在>
```

2 項目の明示的な統合:

```sh
agent-learnings share merge --source=<destination>:L-… --target=<destination>:L-… --source-revision=<現在> --target-revision=<現在> --apply
```

撤回は tombstone を残し、古い revision を前提にした提案は競合として拒否される。`conflict` は現行の revision を残したまま `agent-learnings share conflicts` と `status` に出る。時刻の新しさで勝敗は決めない。統合した旧 ID は alias として残り、読み取りは canonical ID に解決してから tombstone を調べる。所属（sourceRepo）をまたぐ統合は拒否する。

共有 entry に対する既存の `remove` や `tag` は、ローカルだけの変更に見せず提案として保存し、受付 ID を返す。既存のローカル ID への `remove` は今までどおりローカルの操作である。

## status と復旧

`agent-learnings share status` は、route の判定、宛先、catalog の世代、最後の受信の失敗を表示する。accepted/conflict/rejected/deferred の件数、pending、sent、旧設定から保留した transaction も分けて示す。token の値や本文の一括表示はしない。`process` の採否は、送信の `sent` とは別の `accepted` として数える。

終了コードは、0 が完了または正常な空、1 が引数や初期設定の拒否、2 が lock・通信・認証・catalog 検証・競合などで未完了、3 がローカル保存後の永続化失敗である。2 と 3 は成功として扱わない。`collect` は一部の event を保留しても 0 を返すため、終了コードだけでなく件数と理由も確かめる。

| 症状                         | 確認                                                           | 次の操作                                                                                 |
| ---------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `send` が held を出す        | `share status` と、その event の由来（source repo と no-sync） | 方針か設定を直してから、同じ event をもう一度 `send` する。pending は残っている          |
| `process` が conflict を出す | `share conflicts` で event と現在の revision                   | 現行 revision を前提にした新しい提案を出す                                               |
| `receive` が失敗する         | `status` の最後の受信の失敗と cache の世代                     | 通信と認証を直して `receive` をやり直す。失敗しても直前の cache は残る                   |
| lock で止まる                | 同じ宛先を使っている端末と PID                                 | 所有者を確認できるまで待つ。時刻だけで lock を奪わない                                   |
| catalog が容量超過になる     | `status` の catalog の世代と件数                               | 自動では解消しない。tombstone と再送の判定情報は自動削除しないため、形式の移行を検討する |

outbox を失っても、確定した commit の journal と proposal snapshot から同じ event ID で作り直せる。送信の応答を失ったときは、remote の hash を読み直して確認するまで `sent` にしない。一方、送信成功後、手元の `sent` 記録だけを失った場合は、再送で同じ event が増えることはなく、受信側の採用も重複しない。

宛先変更後の `send` は新しい宛先の pending だけを見る。旧宛先に pending が残っていても「送る event が無い」で 0 を返しうるため、`status` の journal の保留も確かめる。旧 event を新宛先へ自動では移さない。

中央の処理を止めている間も、ローカルの `add`・`update`・`show` と、最後に検証した cache の読み取りは続く。`process` は新しい event を採用できないが、保留と失敗を status に残す。

## 履歴の限界

撤回しても remote の履歴から本文は消えない。Git の履歴は強制更新しない。期限（`until`）つきの学びは共有しないが、送った後で手元の学びに期限を付けても、送り先の複製は期限なしで残る。送り先からも外すには `withdraw` で撤回する。tombstone と再送の判定情報は自動で消さないため、増え続ける分は将来の形式移行で扱う。元のローカル store は残るが、`.state`、transcript、無関係なローカル Git の履歴は送らない。過去の送信履歴を後から消す手段は用意していない。
