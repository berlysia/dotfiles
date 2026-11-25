# ADR-0085: agent-collection の認証に ghtkn の App token を使う種類を足す

agent-collection の auth profile に `kind: "ghtkn"` を追加した。個人宛先の feedback と学びは、`ghk unlock mine` でアンロックした ghtkn agent から App token を取得し、ユーザーの確認なしで送信できる。

## Status

accepted (2026-11-12)

## Context

- 学びの共有を運用へ移すにあたり、ユーザーは個人宛先を `github.com/berlysia/dotfiles-feedback` に定めた（feedback と同一リポジトリ。feedback は Issue、学びは Git branch を使用する）。token は「ユーザーへの確認なしに使えてほしい」という要件だった（2026-11-12）。
- 従来の auth profile は `token-env` のみで、token を環境変数から読み込んでいた。設定に personal を記述すると、feedback も gh-auth 任せの経路から環境変数経路へ切り替わる。
- 1Password から毎回読み込む方式は、ロック解除の確認が入るため要件を満たさない。
- ghtkn の App（`berlysia-ghtkn`）は berlysia の全リポジトリに導入されており、`contents: write` と `issues: write` を持つ。agent は `ghk unlock mine` の後、寿命の上限まで確認なしで token を返す（ADR-0077）。
- 学びの送信は git の https で行い、`http.extraheader` に token 値が必要である。gh wrapper は token を外部へ返さないため、wrapper に任せる方式では git 認証が失敗する。

## Decision

### K1: 種類 `ghtkn`

設定形式は `{ "kind": "ghtkn", "host": "github.com", "expectedLogin": "<login>" }` とする。host は `github.com` のみを受け付け、他の key が含まれる場合は設定全体を拒否する。

### K2: 取得

`GHTKN_BACKEND=agent` を指定して `ghtkn get` を起動し、stdout の 1 行を token として取得する。子プロセスの環境変数は HOME、PATH、XDG 系のみに絞り、`GH_TOKEN` 系とデバッグ変数は渡さない。stdin は閉じ、2000 ms でタイムアウトさせる。取得結果は呼び出しごとの resolver 内でのみ保持する。1 回の CLI 実行および 1 回の hook 起動につき、ghtkn の起動は profile ごとに 1 回までとする。

### K3: 失敗と復旧

失敗は次の 3 種に分類する。

- agent のロック: `credentials-locked`
- agent の未起動: `credentials-agent-down`
- それ以外（token 不在、タイムアウト、出力形式不正）: `credentials-unavailable`

ghtkn が存在しない場合は `gh-missing` とする。いずれも `ghk unlock mine` を案内し、未起動時は agent の起動を先に案内する。他の profile、gh-auth 経路、git の credential helper へのフォールバックは行わない。

### K4: 取得の時機と同じ token

token は宛先検証と通信の直前に取得する。`status`・`route`・`migrate`・`collect` では取得しない。検証と git 送信は同一の resolver を使い、検証済み token と同じ値で送信する。検証に失敗した場合は git を起動しない。

### 却下した案

- **ログインシェルで token を環境変数に export する**: 実装は変わらないが、Claude Code の Bash を含むすべての子プロセスから値が見えてしまう。
- **学びにも gh wrapper 経路を使う**: gh 呼び出しは成功するが、git 送信は token 値がないため失敗する。gh のみ wrapper に任せると、検証と送信で資格情報が別物になる。

### 決定しないこと

- 会社の宛先の認証（今回は設定しない）。
- 期限付きの学びの共有。ADR-0084 の K5 のとおり送信しない。後から期限を付けても、送信済みの複製は送り先に残るためである。

## Consequences

- ghtkn agent が閉じている間は、個人宛先への feedback と学びの通信が停止する。SessionStart の dotfiles-feedback 行と `share` の出力で `ghk unlock mine` を案内する。
- App は berlysia の全リポジトリへ書き込める。誤った宛先へ書き込まないよう、送信前にリポジトリが private であること、owner、権限を検証する検査（`token-env` と同一）を維持する。
