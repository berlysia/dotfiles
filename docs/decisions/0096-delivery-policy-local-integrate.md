# ADR-0096: 鍵が閉じていても止まらないよう、待つ時間を延ばし、外へ出ないローカル統合の範囲を足す

AI に任せた作業が、gh のトークンや SSH の鍵が閉じていても止まらないようにする。外へ出る操作は鍵が開くまで最大 24 時間待ち、台帳の範囲 `local` では外へ出ずにローカルの統合先へ fast-forward して止まる。unlock の期限は延ばさず、unlock 後に自動で push する仕組みは決めない。

## Status

accepted (2026-11-26)

## Context

- 利用者は、はじめ unlock の 450 分の上限を調整できるようにしたいと考えた。続けて「そもそも github や ssh に関与せずに作業を進められるような設定ができればタスクを任せたまま放置できる、のか？」と問うた（2026-11-26）。
- GitHub のアクセストークンは 8 時間で失効する。gh-auth の agent はその 10 分前に止まり、450 分はここから来る。延ばしても、トークンの方が先に失効する。
- 利用者は続けて「wait のタイムアウトは伸ばしたいし、lock されていたら、利用者に unlock を求めるなら wait しておけと指示を出すようにまずしておきたい。そのうえで、no-pr(direct) であっても git に push するので止まる、が起きるっぽい。ローカルオンリー direct が必要かも」と述べた（2026-11-26）。
- 範囲 `direct` でも、`land` は GitHub を読み、続く push は SSH を使う。どちらかが閉じていると、作業は push の手前で止まる。
- git の挙動（git 2.x、2026-11-26 に使い捨ての repo で確認）:
  - 別の worktree が checkout している branch へは、`git fetch . <sha>:refs/heads/<b>` も `git push . <sha>:<b>` も更新を拒否し、ref を変えない。
  - `git fetch . <sha>:refs/heads/<b>` は、fast-forward でない更新を `(non-fast-forward)` として拒否する。
  - `git update-ref refs/heads/<b> <new> <old>` は、別の worktree が checkout している branch でも警告を出さずに書き換え、exit 0 で終わる。その worktree の作業ツリーと HEAD は食い違う。
- 利用者の決定（2026-11-26）:
  - ローカルの統合は「ローカルの default または作業中心のブランチに統合、push は後で」とする。
  - 統合先は作業ごとに違う（「作業ブランチは作業ごとに違う可能性があるね……」）。そのため、オーダーで指定した branch を優先し、なければ作業 branch を作ったときに記録した分岐元を使う。
  - 統合先が別の checkout で checkout 中なら、その作業ツリーに未コミットの変更がないときだけ、作業ツリーごと進める。

新規にした理由: ADR-0046 は台帳と `direct` の判定を、ADR-0077 と ADR-0083 は鍵の置き場と期限を扱うが、鍵が閉じている間の作業の進め方を扱っていない。

## Decision

### K1: 待つ時間を 24 時間にそろえ、鍵を求める案内で待ち方も示す

- `ghk wait`、`sshk wait`、`delivery-policy wait-unlock` は、最大 1440 分まで待つ。待つ処理は開閉だけを見て、トークンや鍵を受け取らない。
- `sshk unlock --lifetime` の上限は 480 分のままにする。鍵の期限は待つ時間とは別に決まる。
- 人に unlock を求める案内には、AI が background で待つための `ghk wait` または `sshk wait` を添える。

### K2: 範囲 `local` は push せずに、ローカルの統合先へ fast-forward して止まる

- 台帳の範囲に `local` を足す。到達点 `merge` に、merge の方法 `local` を答えたときに記録する。`local` では push、PR、merge、`land` をしない。
- `delivery-policy integrate <sha> [<branch>]` が統合する。GitHub は読まない。統合先は引数を優先し、なければ git config `branch.<作業 branch>.integrate`（repo の local の設定だけを読む）を使う。どちらもなければ止まる。
- `git-worktree-create` は、新しい作業 branch の分岐元が branch のとき、その名前を `branch.<作業 branch>.integrate` に記録する。
- 統合先がどこにも checkout されていなければ、`git fetch . <sha>:refs/heads/<統合先>` で進める。`git update-ref` は使わない。
- 統合先が別の checkout で checkout 中なら、その checkout で fast-forward の merge を行う。行うのは、未コミットの変更（untracked を含む）がないときだけである。merge は ignored のファイルを上書きしない。

### 決定しないこと

- unlock 後に、AI が `local` で統合したものを自動で push する仕組みは決めない。必要になれば `direct` の判定を通す形で別の ADR で決める。
- 統合先が origin より進んだまま push されない状態を、害が出た時点で知らせる方法は決めない。`integrate` の成功行に差と push のコマンドを出すところまでを実装で決め、足りなければ `docs/plans/` に課題として記録する。

## 却下した代替案

- unlock の期限を延ばす: GitHub のトークンが 8 時間で失効するため、延ばしても止まる。
- `local` を作らず `commit` で止める: 作業ごとに統合先が違う。また、前の作業が統合されないので、次の作業をその上に積めない。放置している間に作業を積み重ねられない。
- 統合先を repo ごとに台帳へ記録する: 統合先は作業ごとに違う（利用者の発言）。
- `git update-ref` で統合する: checkout 中の branch も警告を出さずに書き換え、その作業ツリーと HEAD が食い違う。
- 統合先が checkout 中なら常に止まる: この repo の本体 checkout は普段 default branch を checkout しているので、ほぼ毎回止まる。

## Consequences

- `local` を知らない CLI は、台帳に `local` の行が 1 行でもあると台帳全体を不正とみなして止まる。古い CLI に戻すときは、利用者が台帳から `local` の行を消す。
- 統合で別の checkout の作業ツリーが変わる。この repo では本体 checkout が chezmoi の apply 元なので、次の apply に統合した内容が入る。
- 24 時間待つ background の処理が、セッションごとに残りうる。

## References

- ADR-0046: 済んだ作業の範囲を利用者の回答から台帳に記録し、merge はラッパーが条件を確かめて行う
- ADR-0077: gh のトークンは使える範囲で分け、org を求めるのは使う org が対象のときだけにする
- ADR-0083: WSL の git の SSH 認証は Linux の ssh-agent に載せ、署名は人が承認するエージェントにだけ出す
- `.skills/delivery-policy/SKILL.md`（`local` と `direct` の手順）
