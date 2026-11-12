# ADR-0085: agent-collection の認証に ghtkn の App token を使う種類を足す

agent-collection の auth profile に `kind: "ghtkn"` を足した。個人の宛先の feedback と学びは、`ghk unlock mine` で開いた ghtkn agent から App token を受け取る。利用者の確認なしで送れる。

## Status

accepted (2026-11-12)

## Context

- 学びの共有を運用に移すにあたり、利用者は個人の宛先を `github.com/berlysia/dotfiles-feedback` にした（feedback と同じ repo。feedback は Issue、学びは Git の branch を使う）。token は「ユーザーへの確認なしに使えてほしい」という要件だった（2026-11-12）。
- それまでの auth profile は `token-env` だけで、token を環境変数から読んだ。設定に personal を書くと、feedback も gh-auth に任せる経路から環境変数の経路に切り替わる。
- 1Password から毎回読む方法は、ロック解除の確認が出るため要件を満たさない。
- ghtkn の App（`berlysia-ghtkn`）は berlysia の全 repo に入っていて、`contents: write` と `issues: write` を持つ。agent は `ghk unlock mine` の後、寿命の上限まで確認なしで token を返す（ADR-0077）。
- 学びの送信は git の https で、`http.extraheader` に token の値が要る。gh wrapper は token を外へ返さないので、wrapper に任せる形では git の認証が失敗する。

## Decision

### K1: 種類 `ghtkn`

設定の形は `{ "kind": "ghtkn", "host": "github.com", "expectedLogin": "<login>" }` である。host は `github.com` だけを受け付け、ほかの key があれば設定全体を拒否する。

### K2: 取得

`GHTKN_BACKEND=agent` で `ghtkn get` を起動し、stdout の 1 行を token とする。子の環境は HOME、PATH、XDG の変数だけにし、`GH_TOKEN` 系とデバッグの変数を渡さない。stdin は閉じ、2000 ms で打ち切る。結果は呼び出しごとの resolver の中でだけ保持する。1 回の CLI 実行と 1 回の hook 起動で、ghtkn を起動するのは profile ごとに 1 回までである。

### K3: 失敗と復旧

失敗は 3 つに分ける。

- agent のロック: `credentials-locked`
- agent の未起動: `credentials-agent-down`
- それ以外（token が無い、時間切れ、出力の形が違う）: `credentials-unavailable`

ghtkn が無いときは `gh-missing` とする。どれも `ghk unlock mine` を案内する。未起動のときは agent の起動を先に案内する。ほかの profile、gh-auth の経路、git の credential helper へは切り替えない。

### K4: 取得の時機と同じ token

token は、宛先の検証と通信の直前に取得する。`status`・`route`・`migrate`・`collect` では取得しない。検証と git の送信は同じ resolver を使い、検証した token と同じ値で送る。検証に失敗すれば git を起動しない。

### 却下した案

- ログインシェルで token を環境変数に export する。実装は変わらないが、Claude Code の Bash を含むすべての子プロセスに値が見える。
- 学びにも gh wrapper の経路を使う。gh の呼び出しは成功するが、git の送信は token の値が無いので失敗する。gh だけ wrapper に任せると、検証と送信で資格情報が別物になる。

### 決定しないこと

- 会社の宛先の認証。今回は設定していない。
- 期限つきの学びの共有。ADR-0084 の K5 のまま送らない。期限を後から付けても、送った複製は送り先に残る。

## Consequences

- ghtkn agent が閉じている間は、個人の宛先への feedback と学びの通信が止まる。SessionStart の dotfiles-feedback の行と `share` の出力が `ghk unlock mine` を案内する。
- App は berlysia の全 repo に書き込める。誤った宛先へ書かないよう、送信の前に repo が private であること、owner、権限を確かめる検査（`token-env` と同じ）を残す。
