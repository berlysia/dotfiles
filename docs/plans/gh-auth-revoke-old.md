# gh-auth: keyring に残った古い OAuth トークンを `ghk revoke-old` で失効させる

gh-auth を入れる前に `gh auth login` で作った OAuth トークンが、各環境の keyring に残っている。このトークンは `gho_` で始まり、期限が無く、scope は repo・read:org・gist・admin:public_key である。wrapper は常に `GH_TOKEN` を渡すので使われていないが、漏れれば期限なしで使えてしまう。`ghk` の usage には `revoke-old` が「plan-3 で予定」として載っており、今は exit 64 を返すだけである。

2026-11-09 に、BIXBITE の環境では手で失効させてログアウトした。ほかの環境には残っている。

## 作るもの

`ghk revoke-old` が、次の手順を 1 つのコマンドで行う。

1. 本物の gh（`mise which gh`）で `auth token -h github.com` を読み、keyring にトークンが無ければ「already gone」で終わる。
2. そのトークン 1 つだけを、`DELETE /applications/{client_id}/token` で失効させる。client id と secret は gh の公開の値で、`lib/oauth.ts` の定数を使う。トークンは stdin と HTTP の本文だけを通し、表示しない。
3. 本物の gh で `auth logout -h github.com -u <login>` を実行する。
4. ログアウトで消える `git_protocol` を、元の値に戻す。

人だけが実行できるようにする（`isHuman`）。

## 気をつけること

- GitHub の設定画面（Authorized OAuth Apps → GitHub CLI）で Revoke してはいけない。`ghk login-org` の org トークンも同じ GitHub CLI の OAuth App で発行しているので、まとめて失効する。
- `gh auth logout` だけでは、GitHub 側でトークンが有効なまま残る。
- `gh auth logout` は `hosts.yml` の github.com の設定をまとめて消す。BIXBITE では `git_protocol` が ssh から https に変わった。
- 失効の API は、成功で 204、すでに無いトークンで 404 を返す。どちらも次の手順へ進んでよい。

## 手で行うとき

作るまでは、各環境の Claude Code の外のターミナルで次を 1 行ずつ実行する。

```
G=$(mise which gh)
```

client id と secret は、配備先の `lib/oauth.ts` の定数から読む。

```
ID=$(bun -e 'import { GH_OAUTH_CLIENT_ID as i } from "'"$HOME"'/.local/share/gh-auth/lib/oauth.ts"; console.log(i)')
```

```
SEC=$(bun -e 'import { GH_OAUTH_CLIENT_SECRET as s } from "'"$HOME"'/.local/share/gh-auth/lib/oauth.ts"; console.log(s)')
```

```
"$G" auth token -h github.com -u berlysia | jq -Rc '{access_token: .}' | curl -sS -o /dev/null -w '%{http_code}\n' -u "$ID:$SEC" -X DELETE -H 'Accept: application/vnd.github+json' --data @- "https://api.github.com/applications/$ID/token"
```

```
"$G" auth logout -h github.com -u berlysia
```

```
"$G" config set git_protocol ssh -h github.com
```
