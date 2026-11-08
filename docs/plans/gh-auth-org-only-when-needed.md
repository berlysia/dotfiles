# gh-auth が org agent を求めるのを、会社の org への操作だけにする

利用者の要望: 本当に org でなければならない場合にだけ、org を求めるようにしたい。トークンの振り分けと権限の境界を変えるので、Document Workflow で進める。

## 今の振り分け

`home/dot_local/share/gh-auth/route.ts` と `lib/owner.ts` の規則を表にした。

| 呼び出しが指す先 | 使うトークン                     | org agent が要るか |
| ---------------- | -------------------------------- | ------------------ |
| 自分（berlysia） | ghtkn（mine）                    | 要らない           |
| 会社の org       | org                              | 要る               |
| 他人のリポジトリ | default の PAT。承認があれば org | 要る               |
| 名指しなし       | default の PAT（例外は下記）     | 要る               |

名指しなしの例は `gh api user`、GraphQL、`gh search` である。例外として、カレントディレクトリの origin が自分で、読み取りのときだけ ghtkn を使う（コードの注記では spec K11）。

## 問題

- default の PAT も org agent が持っている（`agent.ts` の `Held = { org, default }`）。org agent がロックされていると、他人の公開リポジトリの読み取りのように org のトークンが要らない呼び出しまで止まる。
- 名指しなしの読み取りで使うトークンは、カレントディレクトリで mine か default に分かれる。2026-11-08 に dotfiles-feedback が `gh api user` を呼んで、自分のリポジトリの外では org agent を求めて止まった。dotfiles-feedback 側は、名指しする呼び出しに変えて直した（PR #662）。gh-auth の規則はそのまま残っている。
- 修正前の dotfiles-feedback は、origin が berlysia の worktree の中から実行しても、org agent を求めて失敗した。上の規則だけでは説明できない。dotfiles-feedback が gh に渡す環境変数を絞っていることが関係しているかもしれないが、調べていない。

## 検討する案

- A: default の PAT を org agent から分ける。org のロックで止まるのを、会社の org への操作だけにする。
- B: 名指しなしの読み取りは、カレントディレクトリにかかわらず mine で行う。会社のリポジトリでの作業中も、会社のデータを読む GraphQL が通るかを確かめる。
- C: 他人の公開リポジトリの読み取りを mine に回す。ghtkn の App のトークンで、App を入れていない公開リポジトリを読めるかを先に確かめる。

## 始め方

新しいセッションで、この文書と `home/dot_local/share/gh-auth/` を読んで research.md を書くところから始める。設計の記録は commit の本文にしか無いので、`git log --grep=gh-auth` で経緯を読む（K9、K11 などの番号はそこに出てくる）。
