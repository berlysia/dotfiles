# gh-auth: keyring に残った古い OAuth トークンを `keys gh revoke-old` で失効させる

gh-auth を導入する前に `gh auth login` で作成した OAuth トークンが、各環境の keyring に残存している。このトークンは `gho_` で始まり有効期限がなく、scope は repo・read:org・gist・admin:public_key である。wrapper が常に `GH_TOKEN` を渡すため現在は使用されていないが、漏洩すると無期限で悪用されうる。`keys gh` の usage には `revoke-old` が「plan-3 で予定」として記載されており、現状は exit 64 を返すのみである。

2026-11-09 に、BIXBITE 環境では手動で失効させてログアウトした。他の環境には残っている。

## 作るもの

`keys gh revoke-old` が、次の手順を 1 つのコマンドで実行する。

1. 本物の gh（`mise which gh`）で `auth token -h github.com` を読み取り、keyring にトークンが存在しなければ「already gone」と表示して終了する。
2. 該当トークン 1 件のみを `DELETE /applications/{client_id}/token` で失効させる。client id と secret は gh の公開値であり、`lib/oauth.ts` の定数を使用する。トークンは stdin と HTTP 本文のみを通し、画面には表示しない。
3. 本物の gh で `auth logout -h github.com -u <login>` を実行する。
4. ログアウトによって消える `git_protocol` を元の値に復元する。

人間のみが実行できるよう制限する（`isHuman`）。

## 気をつけること

- GitHub の設定画面（Authorized OAuth Apps → GitHub CLI）で Revoke してはならない。`keys gh login-org` の org トークンも同一の GitHub CLI OAuth App で発行しているため、まとめて失効してしまう。
- `gh auth logout` のみでは、GitHub 側のトークンが有効なまま残る。
- `gh auth logout` は `hosts.yml` の github.com 設定をまとめて削除する。BIXBITE ではこれにより `git_protocol` が ssh から https に変化した。
- 失効 API は成功時に 204、すでに存在しないトークンに対して 404 を返す。いずれの場合も次の手順へ進んでよい。

## 手で行うとき

実装が完了するまでは、各環境の Claude Code 外のターミナルで以下を 1 行ずつ実行する。

```
G=$(mise which gh)
```

client id と secret は、配備先の `lib/oauth.ts` の定数から読み取る。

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
