# ADR-0107: サーバとして使う私用の Mac でも、git の SSH 認証を ssh-route の ssh-agent に載せる

ADR-0083 が WSL 向けに決めた `keys ssh` を、サーバとして使う私用の Mac に広げる。GitHub への SSH 認証は launchd で動く `ssh-agent` が受け持ち、載せる鍵の用途は GitHub への接続だけに制限する。commit の署名は変えない。

## Status

accepted (2026-12-14)

## Context

この Mac では、git の SSH 認証を 1Password の agent が受け持ち、使うたびに画面での承認を求める。SSH でつないで使っている間は、画面の前に承認する人がいない。画面がロックされていると、署名は `communication with agent failed` か `agent refused operation` で失敗した。

2026-12-13 に、対象の Mac で次のことを確かめた。`ssh-agent`、`ssh-add`、`ssh-keygen` は macOS 付属のものを使った。

- 1Password から読み出した GitHub の認証鍵を、接続先を `github.com` に限って `ssh-agent` に載せた。この鍵で `ssh -T git@github.com` の認証に成功した。画面の承認は出なかった。ホスト鍵には、GitHub の API の `meta` が返す 3 種類を使った。
- 制限つきの鍵に `ssh-keygen -Y sign` で署名を求めると、agent は `agent refused operation` を返して拒んだ。制限のない鍵では署名できた。agent が持っていない鍵では、別の文言 `No private key found for public key` で失敗した。
- 期限を 600 秒にして載せた鍵は、スリープをはさんで 1271 秒後に消えていた。この間に Mac が起きていた時間は 104 秒だったので、期限はスリープ中も進む。
- GUI にログインしていない状態ですべての SSH 接続を切り、つなぎ直しても、launchd の `user/<uid>` に登録した常駐プロセスは同じ pid で動き続けていた。

## Decision

### K1: 対象は、サーバとして使う私用の Mac だけにする

`is_private_machine` が `true` で、`mac_role` が `server` の Mac を対象にする。gh-auth の常駐プロセスを `user/<uid>` に置く条件と同じである。それ以外の Mac は、今までどおり 1Password の agent を使う。

### K2: agent は launchd の `user/<uid>` で動かす

macOS 付属の `ssh-agent` を、label `com.berlysia.ssh-route.agent` の job として動かす。socket は `~/.cache/ssh-route/run/agent.sock` に固定する。

### K3: 鍵の用途を GitHub への接続だけに制限し、載せた後に確かめる

`keys ssh unlock` は、repo に固定した GitHub のホスト鍵を使い、接続先を `github.com` に限って鍵を載せる。載せた後、鍵ごとに署名を求め、agent が拒んだ場合だけ成功とする。拒んだことを確かめられなければ、すべての鍵を消して止まる。

### K4: `github.com` への接続だけを、この agent に向ける

`git-ssh-route` は `ssh -G` で接続先を調べ、`github.com` のときだけ固定 socket を使う。ほかの接続先では、引数と環境を変えない。

鍵がないときの動作は、gh-auth のサインイン方法の判定に合わせる。画面の前で使っていると判定すれば 1Password の agent に任せる。それ以外では画面に承認を出さずに失敗し、`keys ssh unlock` を案内する。

### 決定しないこと

- SSH だけでつないでいるときの commit の署名は決めない。画面の前では、今までどおり 1Password で署名できる。
- `ssh.github.com` の 443 番ポートを使う接続は対象にしない。

## Consequences

- 鍵の期限内は、同じ利用者で動くプロセスが、AI を含めて、承認なしで GitHub に push できる。範囲は、その認証鍵で書けるすべてのリポジトリになる。期限と `keys ssh lock` で抑える。
- GitHub がホスト鍵を替えると、repo に固定したファイルを更新するまで接続できない。更新の手順は `docs/ssh-route.md` に書いてある。
- macOS の更新で `agent refused operation` の文言が変わると、K3 の確認が通らず、`keys ssh unlock` は鍵を載せずに止まる。
