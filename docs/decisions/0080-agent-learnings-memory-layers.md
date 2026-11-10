# ADR-0080: agent-learnings の記憶を、索引・archive・出典・定期の見直しで整える

agent-learnings の起動時の注入を、見出しと id の索引にした。上限を超えた学びは archive に移し、学びごとに出典の区間を残し、7 日ごとに transcript と照らす見直しを worker に加えた。データの置き場とモデル API の送り先は変えず、マシン間の同期は決めずに別の文書に分けた。

## Status

accepted (2026-11-10)

## Context

利用者は記事 "The components of agent memory"（2026-11-06）を精査し、現状の記録管理システムと比べて取り入れたいと述べた。記事の要点は次のとおり。

- 記憶は 4 層（transcript、memory notes、representations、injected context）からなる。injected context は小さく保ち、索引にする。誤ったメモは全セッションに運ばれる
- dreaming は、オフラインで transcript と照らしてメモを直し、重複をまとめる。変わりやすい情報に絞る
- 規則には「なぜ正しいと分かったか」を添える。画面から読めることは記憶しない
- 4 つの agent が同じファイルに書くと、事実の 28% が消えた。1 ページを 1 つの agent だけが書く形にする

変更前の agent-learnings は次の状態だった。

- 起動時に学びの本文を区分ごと 8KB まで流し、dotfiles は 33 件中 16 件が省略されていた
- 41 件目を追加すると、古い学びが知らされずに消え、退避先が無かった。利用者は「消さなくてもいい気がした」と述べた
- 根拠（evidence）は store の commit 本文にしか残らず、学びから出典を辿れなかった
- 学びが古くなっても、誰も見直さなかった

新規にした理由: ADR-0032 は store と worker の書き込み範囲、ADR-0042 は場面ごとの注入、ADR-0076 は common の投票を決めた。起動時の注入の形、上限超えの退避、出典、定期の見直しは、どの ADR も決めていない。

## Decision

記事の 4 層と dreaming の考え方に沿って、マシンの中だけで整える。データの置き場は今の store から動かさず、外への送り先も増やさない。見直しは、今の worker と同じモデル API に、同じ縮約と伏せ字を通した transcript を送る。

### K1: 起動時の注入を索引にする

SessionStart で出す学びの選び方は ADR-0042 のまま（`on` の無い学びと `session` の学びだけ）。変えるのは出し方で、選ばれた学びは見出しと id だけを出す。`on` 付きの場面の注入は今どおり本文を出す。本文は `show --id` で読む。区分ごとの 8KB 上限は残す。

### K2: 上限を超えた学びは消さず archive に移す

上限で外れた entry の本体（見出し・meta・本文）を、同じ store の `archive/` に追記する。add、worker の op 適用、common への昇格のどの場合でも同じにする。active のファイルと archive は 1 回の commit で書き、archive の書き込みが失敗したら active も書かない。archive は注入の対象にせず、`show --archived [--grep=…]` で引ける。archive から戻す操作は作らない。上限 40 件は変えない。

### K3: entry の meta に出典と時刻を持たせ、形式のバージョンを上げる

- 追加する meta は次のとおり。`src` は session id の先頭 8 桁と、worker が縮約に渡した transcript のバイト位置の始まりと終わり。`why`（evidence、200 字まで）、`checked`、`doubt`、`dup`
- `updated` は日付から UTC の秒までの時刻にする。format 1 の日付だけの値は、その日の 00:00:00 として読み、次に書くときに新しいバージョンで書き直す。古い CLI は既存のバージョン検査で read-only になる
- `src` と `why` は「最後に本文を変えた根拠」を指す。worker は呼び出しが読んだ区間と evidence、CLI は環境のセッション id か `--why`、Codex の inbox は出典なし、昇格は元の entry から引き継ぐ
- 本文を変える操作では、`src` と `why` を付け直し、`checked`・`doubt`・`dup` を消す。古い本文への判定を新しい本文に残さないためである。`on` だけの変更や seen の加算では変えない
- `why` は meta 行に入るので、書く前に `"; "` を「、」に直し、HTML コメントの記号を取り除く

### K4: 定期の見直し（dreaming）を worker の別の仕事として加える

- 範囲: 「元の根拠と照らして合っているか」と「同じファイルにある、意味の重複」だけを扱う。後から起きた出来事で古くなったかは、毎回の SessionEnd の抽出が扱う
- 対象: SessionEnd が起きたセッションの repo のファイルの entry だけ（ADR-0032 の書き込み範囲）。common、repo の外、PreCompact では実行しない
- 時機: 状態ファイルに repo ごとの終えた時刻、試した時刻、続けて失敗した回数を持つ。終えてから 7 日以上たつと実行し、失敗したら 24 時間は試さず、3 回続けたら `status` に出す。通常の抽出の job の後に別の手順として実行し、成否は job に影響しない
- 候補: `src` の 8 桁が手元の transcript のファイル名とちょうど 1 つ一致し、区間がファイルに収まる entry。区間ごとにまとめ、`checked` の無い entry を含むまとまりを先に選び、1 回に 1 まとまり 20 件まで
- 呼び出し: モデルは 1 回だけ。送るのは、選んだ区間に worker と同じ縮約と伏せ字をかけた text、候補、同じファイルの他の entry の見出しと本文の先頭 200 字。ツール無し、hook 無し、費用の上限は 0.5 USD。呼び出しの間は lock を持たず、応答の後に読み直して、見せた時と違う entry の判定は捨てる
- 応答: 候補の id ごとに 1 つの判定（`ok`・`fix`・`doubt`・`dup`）。形が違うものが 1 つでもあれば全体を捨てて失敗とする。判定から op を作るのは見直しのコードだけで、`review` op は `checked`・`doubt`・`dup` だけを書く
- 書き込み: `ok` は `checked` を進め、`fix` は根拠つきで本文を直し（`seen` は増やさず `on` は渡し直す）、`doubt` と `dup` は印を付ける。重複はまとめず、人が既存の CLI で決める。1 回の commit で書く
- 印: 起動時の索引と `show` で、`doubt` は「要確認」、`dup` は「重複の疑い: <相手の id>」と付く
- transcript の縮約は、実際に読み始めた位置を返し、読む終わりの位置を任意の引数で受け取る。何を残すかの規則は変えない

### 決定しないこと

- マシン間の同期、リポジトリ外の学び、common のマシン間共有は決めない。`docs/plans/agent-memory-sync.md` に移し、そこで決める
- 話題ごとの知識の層（wiki）と Notion への書き出しは決めない。wiki で差が出るのは複数文書をまたぐ質問で、単一文書では差が無かった（記事）。同期の後に、`docs/plans/agent-memory-sync.md` の続きとして判断する
- 20 件、7 日、24 時間、3 回は仮の値で、見直しの記録にある費用を見て、実装の判断で決め直す
- 1 回で複数のまとまりを見るかは決めない。確認済みのまとまりが再び見直されない問題とあわせ、見直しの記録にある費用を見て、実装の判断で決める

## 却下した代替案

- **差分最小案**: 上限の 40 件を 100 件に上げ、起動時の 8KB を広げる。injected 層を小さくする記事の方針に反し、知らされずに消える問題と、誤った学びが全セッションに運ばれる問題が残る
- **白紙設計案**: 記憶を追記専用の op ログにし、Markdown は導出する。transcript を元の記録として、出典を必ず付ける。既存の 382 commit と 9 repo を変換する bootstrap が要り、誤ると戻しにくい。読み口も全部書き換えになる。複数のマシンが書くようになって必要になった時点で、各ファイルを変換すれば作れる

## Consequences

- 同期を後回しにした理由: common のマシン間の投票は、ADR-0076 の単一 store の投票を複数のマシンへ移すもので、設計が定まっていなかった。利用者は、同期を別に分け、common の同期を後回しにすることを選んだ。この ADR は、同期に依存しない部分である
- R1: 索引だけになり、agent が本文を読まずに済ませうる。場面の注入は本文を出し続ける。`status` の `reads:` で `show --id` の回数を見て、2 週間後に読まれていなければ索引の書き方を見直す
- R2: バージョンを上げると、古い CLI が残るマシンは read-only になる。chezmoi apply でそろえる
- R3: 見直しの費用は 20 件と 7 日、費用上限で抑え、見直しの記録に残す
- R4: 見直しが本文を誤って書き換えうる。検証済み op として store の commit に残り、`git revert` で戻せる。根拠が見つからないものは消さず、印を付けるだけにする
- R5: archive は際限なく増えうる。起動時に読まないので、注入の大きさには影響しない。大きさは `status` に出し、問題になったら決める
- R6: 過去の transcript をモデルに送るが、送り先・縮約・伏せ字は今の worker と同じで、新しい種類のデータは出ない。伏せ字は既知の形の秘密だけを消す best-effort である（ADR-0032）
- R7: transcript は Claude Code の保持期間で消えるので、古い entry ほど候補から外れる。受け入れる。`status` に候補数と対象外の数を出す
- R8: 移行直後は `src` を持つ entry が無く、最初の見直しは対象 0 件になる。意図どおりである
- `doubt` が長く残る場合は、実害が出るまで扱わず、`status` の件数で見る
- `src` に transcript の先頭行の hash は追加しない。見直しは、縮約が返す実際の始まりと `src` の始まりの一致で、transcript の差し替えを検知する

## References

- `docs/decisions/0032-agent-learnings-store.md`
- `docs/decisions/0042-agent-learnings-scene-injection.md`
- `docs/decisions/0076-agent-learnings-common-voting.md`
- `docs/plans/agent-memory-sync.md`
- 記事: https://www.anthropic.com/research/components-of-agent-memory
