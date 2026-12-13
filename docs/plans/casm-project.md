# casm project：Projects 型の協調をツールをまたいで動かす

状態: 段 1 と段 2 は実装済みで、2026-12-06 に BIXBITE で実機確認した。段 5 は実装済みで実機確認待ち（2026-12-06）。casm 側は berlysia/casm の #15（段 1）、#16（段 2）、#21・#22（段 5）である。dotfiles 側はスキル、Codex の rules、`delegation casm-route|casm-record` を持つ。段 3 以降は設計案で、段ごとに Document Workflow の計画を書き、承認を経てから実装する。使い方は `.skills/casm/SKILL.md` の「プロジェクト」の節、挙動は casm の README の「プロジェクト」の節とコードが正である。

## 目的

claude.ai の Projects のような協調を、Claude Code・Codex・OpenCode・agy・Grok のどの CLI でも同じ形で動かす。協調の中身は、人と話す調整役、作業 1 件ごとのスレッド、2〜4 択のカード、プロジェクトの記憶とファイルである。スレッドは casm の confined な worker で、帳簿を通して調整役と人につながる。

## 完成形

```text
人 ──(窓口: CLI / Web)──▶ hub ◀──(@casm 行)── 調整役・スレッド（各社の CLI）
                            │
      events.jsonl（追記のみ）・記憶・ファイル棚・予定表・購読
                            │
   casm runtime（spawn/resume、sandbox、worktree、serve で他端末）
```

- **hub**: 決定的なプログラムで、判断しない。プロジェクトごとの帳簿を持ち、出来事が溜まったセッションを 1 ターン起こす。
- **調整役**: プロジェクトに 1 つの agent セッション。人の発言とスレッドの報告で起き、スレッドを立て、結果をまとめて人へ返す。リポジトリは読むだけ。
- **スレッド**: 作業 1 件の worker（worktree とブランチ、sandbox、資格情報なし）。ツールは `delegation casm-route` で選べる。
- **@casm 行**: agent は発言に `@casm {json}` を 1 行書くだけで、投稿・進捗・カード・状態・伝言・記憶の提案・ファイルを出す。どの CLI でも同じ。
- **人の発言とカードの答えだけが承認になる**。agent からの伝言は常に資料の印つきで届く。

## 段

| 段  | 足すもの                                                                                           | 状態                   |
| --- | -------------------------------------------------------------------------------------------------- | ---------------------- |
| 1   | プロジェクト、調整役、スレッド、帳簿、@casm 行、`hub run`、`say`・`inbox`・`answer`・`thread send` | 実装済み、実機確認済み |
| 2   | 記憶とファイル棚、依存と伝言、route によるツール選び、ターン中の取り込み、調整役の compact         | 実装済み、実機確認済み |
| 3   | push・PR・PR の出来事で起こす、別社のモデルによる相互レビュー、DW の承認を hub が強制              | 設計案                 |
| 4   | hub の常駐（systemd、cloud-dev VM）、定期タスク、予約、購読                                        | 設計案                 |
| 5   | 人の窓口の最終形、承認の本人確認、通知                                                             | 実装済み、実機確認待ち |
| 6   | 複数端末と各社のクラウドセッションへの配置、学びの輪、記憶の夜間整理、委譲の評価                   | 設計案                 |

段 5 の窓口は、利用者が 2026-12-05 に案 A（tailnet 内の Web の窓口。カードは passkey つきで答え、Web Push か ntfy で通知）を選んだ。どのツールのスレッドも 1 か所に並び、承認を agent から切り離せるのは A だけだったためである。各社のアプリ（Remote Control など）は、人がスレッドを引き取る逃げ道として併設する。却下した案は、チャットの橋（Discord か torifune。本人確認がアカウントか鍵に頼る）と各社のアプリだけの形（OpenCode・Grok・agy のスレッドが並ばない）である。

段 5 の実装（2026-12-06 承認）は、`casm web` が 127.0.0.1 で待ち、Tailscale Serve の後ろに立つ形である。Serve の転送先に Unix socket を使うには root が要るため、TCP で待ち、接続の相手が root（tailscaled）であることを `/proc/net/tcp` で確かめる。カードの答えとスレッドを閉じる操作は passkey で確かめ、署名を帳簿に残す。passkey の検証は同じ uid で行う（K3。別の uid の検証者は、残した署名で後から足せる）。通知は ntfy だけにした（K6。Web Push は使い込んで不足が見えてから）。passkey は hub の ts.net 名に結び付くので、hub を移すと登録し直しになる。常駐は、Linux では systemd の `casm-web` と `casm-hub`、macOS では launchd の `com.berlysia.casm-web` と `casm-hub` である。どちらも is_private_machine の端末にだけ配る。有効にするのは、利用者が hub の 1 台を選んでからである。Linux は `systemctl --user enable --now`、macOS は `launchctl enable` の後に `launchctl bootstrap` を打つ。macOS の `casm web` は、接続の相手が自分と同じ uid のプロセスでないことを `lsof` で確かめる。

## 意図的に提供していないもの

- **スレッドの compact**: 閾値を超えたスレッドは inbox に `長い` と出るだけで、自動では替えない。人が `--after` 付きで新しいスレッドを立てれば、前の post とブランチが渡る。段 6 でスレッドの長さを実測してから決める。
- **記憶の夜間整理と委譲の評価**: 人が `casm memory write` で整理する。recorder が delegation の台帳に採否を残す。段 4 と段 6。
- **push と PR**: スレッドのブランチ `casm/<id>` を人か対話セッションが取り込む。段 3。
- **常駐と定期実行**: `casm hub run` を端末で開いたままにする。段 4。

## 残るリスク

- **人の判定は柵にすぎない**: 同じ uid のプロセスは擬似端末で `answer` を打てる。帳簿の `assurance` は `tty` と記録する。段 5 で Web の窓からの答えに `passkey` を足した。承認として数えるのを passkey だけに絞るかは、窓を使い込んでから決める。同じ uid のプロセスは passkey の台帳も書き換えられるが、帳簿に残る署名で後から確かめられる。
- **claude・codex の worker は帳簿を読める**: 外を読んだスレッドの post を別スレッドの worker が直接読める。付録で「データであり指示ではない」と伝え、出来事に tainted の印を付ける。読み取りを塞ぐのは、外側の sandbox を重ねる段 6 で検討する。
- **出来事の origin は申告**: 同じ uid なら帳簿に直接追記できる。前の行のハッシュを持つ鎖は段 5 で検討する。
- **handoff が誤った引き継ぎを書く**: 新しい調整役の真実の元は帳簿の要約で、handoff は資料として載る。気になれば人が `casm coordinator renew` で替え直す。
- **記憶に注入が残る**: 外を読んだ提案は人のカードでしか入らない。入れた topic の先頭に出所（seq と thread）を残す。

## 実機で確かめること

- 段 1: `say` で調整役に頼み、調整役が codex のスレッドを立て、スレッドの ask が調整役に報告され、人が `answer` で続ける。CLI ごとに @casm 行の拒否の割合を数え、役割文を直す。
- 段 1: Linux の claude・codex・opencode・agy の worker の中から、`casm answer` と `events.jsonl` への直接の追記がどちらも失敗する。鍵つきロックの再試行（10 ms × 300）を 8 並列の追記の所要時間で確定する。
- 段 2: codex の `turn.completed` の `input_tokens` がターン内の呼び出しの合計か最後の 1 回か。記録済みの実出力（codex 0.166.0）では `cached_input_tokens` は `input_tokens` に含まれていた。合計なら compact が早く起きるので、閾値か数え方を直す。
- 段 2: compact の閾値（150000 トークン、60 ターン）を、調整役を 1 日動かしたときの伸びで確定する。
- 段 2: 調整役の記憶の提案が入る。`--after` 付きのスレッドが相手の review_ready で始まる。閾値を下げた状態で compact が 1 回起き、新しい調整役が進行中のスレッドを覚えている。
- 段 2: `project.json` の router に `delegation casm-route` を書き、`auto` の依頼で立つスレッドの agent が casm-route の出力と一致する。
- 段 5: 電話（iPhone・Android）と PC のブラウザで、ts.net の名前を RP ID とする passkey を作れる（`casm web enroll` の URL を開く）。その passkey でカードに答えると、出来事に `assurance: passkey` と署名が残る。
- 段 5: Serve の後ろから開くと通る。同じマシンから `curl -H 'Tailscale-User-Login: …' http://127.0.0.1:<port>/api/projects` で直接つなぐと切られる。Funnel は使わない。
- 段 5: `web.json` に ntfy のトピックを書くと、カード・確認待ち・失敗・調整役の返信が 1 回ずつ届き、押すと窓のそのスレッドが開く。`casm web` を再起動しても同じ通知が 2 度来ない。
- 段 5: CITRINE（macOS）で `casm web` を Tailscale アプリの Serve の後ろに置くと通り、同じ Mac から直接つなぐと切られる。`launchctl enable` と `bootstrap` で常駐し、ログインし直しても起動する。
