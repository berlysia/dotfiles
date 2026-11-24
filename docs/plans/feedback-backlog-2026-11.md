# dotfiles-feedback の残件（2026-11 のトリアージ）

2026-11-08 に dotfiles-feedback の 34 件を、2026-11-24 に 23 件をトリアージした。そのうち、設計の判断が要るため直さなかった件をここに置く。番号は berlysia/dotfiles-feedback の Issue 番号で、`L` の付く件は GitHub にまだ届いていない手元の件（id を併記）である。

## workflow-cli の round の基準時刻を文書ごとに持つ

- 対象: #73
- 現状: `home/dot_claude/hooks/cli/workflow.ts` の `appendRoundBaseline` は `.round-baseline` に round 番号と時刻だけを書き、`readRoundBaselineTime` は round 番号が一致する最新の時刻を読む。二層モードで plan-1.md と plan-2.md の Round 1 を並行させると、後から打った `round` が先の文書の基準をずらし、先の文書の `sync` が reviewer を 0 件と数え、`stamp` が拒否される。stamp の拒否で気づけ、レビューの登録をやり直せば戻る。
- 判断すること: 行に文書名の列を足し、列の無い旧行をどの文書にも当てはまる行として読むか。ADR-0037 の `.round-baseline` の扱いと合わせる。回帰テストは、2 文書の同じ Round 1 を始め、両方のレビューを終え、それぞれの `sync` と `stamp` が通ることを確かめる。

## テストの時間の上限を満たすために検証を外さない

- 対象: #72
- 現状: `scripts/os-only-tests.mjs` は、macOS で通るが時間の上限を超える gh-auth の 10 ファイルを、OS に対応しないテストと同じ表で macOS から外している。`tests/ope-op-select.test.mjs` の並列数は d8c57b0f9 で直った。
- 判断すること: 時間を理由に外す行を、OS に対応しない行と別の表に分けるか。外した範囲を実行の出力に出すか。`rules/code-quality.md` の Time Budget に、上限を満たすためにテストを外さないと書くか。

## 期限つきの学びの並びと追い出し

- 対象: #88 の提案 2 と 3（提案 1 の日付の表示は入れた）
- 現状: `render.ts` の並びは seen と updated の順で、期限を見ない。`ops.ts` の `evictEntries` も期限を見ない。ADR-0084 は期限切れの除外を決めたが、有効な期限の扱いは決めていない。
- 判断すること: 期限つきを先頭に並べ、追い出しから外すか。期限つきで上限が埋まったときの扱い。ADR-0084 に追記するか新しい ADR にするか。

## CI が動かない間の管理者権限の merge

- 対象: #89
- 現状: ADR-0046 は `--admin` を却下し、K5 で保護の迂回を禁じている。台帳の行（`delivery-policy.ts` の `{ v: 1, repo, scope, at }`）に期限の欄は無い。CI の予算切れの間は、PR ごとに利用者が許可を出している。
- 判断すること: ADR-0046 の却下を覆すか。覆すなら、台帳の行の `v` を上げて期限の欄を足し、必須チェックが 0 ステップで失敗したことを API から判定できるかを先に確かめる。手元のテストを流した証跡の扱いも決める。

## 会社の repo で見つけた dotfiles の件を CLI から送る

- 対象: #85 の後半（送り直しの手順は `dotfiles-feedback` skill に書いた）
- 現状: `checkItemRoute` は item の `source.repoKey` から宛先を引くので、宛先の設定に無い org の repo で `send` した件は保留のまま残る。
- 判断すること: `send` に dotfiles 宛ての指定を足し、repoKey を記録しない条件で個人用の宛先へ送るか。本文から固有の情報を抜く責任をどこに置くか。

## WorktreeRemove で無視ファイルが消える

- 対象: #82 の残り（再開できない件は 216485474 で直った）
- 現状: `claude-worktree.ts` の `removeWorktree` は、未 commit の変更を `refs/claude-worktree/<branch>/<UTC 時刻>` に退避してから worktree を消す。`.env` のような無視ファイルは秘密を git の object に書かないために退避せず、消える（b770a0169 の constraint）。消えたことを知らせる表示も、戻す手段も無い。
- 判断すること: 無視ファイルがあるときに、消す前に一覧を出すか、利用者に確かめるか。秘密を git に書かずに残す置き場を作るか。

## compaction-testament を worktree 隔離のセッションで使えるようにする

- 対象: #29、#30
- 現状: `compaction-testament.ts` は遺言の置き場と書き込みの検知を、開始時の checkout の workflow dir に固定している。隔離のセッションではそこへ書けず、compact の後に遺言が復元されない。この欠陥は、起きても気づきにくい。
- 判断すること: 置き場を共有の checkout に置くか worktree に置くかを決める。#30 の rule の追記は、隔離中に `!` で実行したコマンドが本体の checkout を変えられるかを確かめてから書く。

## ai-usage の観測に出どころを残す

- 対象: #49
- 現状: `home/dot_local/share/ai-usage/history.ts` の observations の表に、出どころの列が無い。後から出どころを補うことはできない。
- 判断すること: schema の移行、Mod からの取り込み、`--json` の出力をどう変えるかを決める。ADR-0069 に追記する。

## 設計のテンプレートに、操作の流れを模す段を足す

- 対象: #53
- 現状: `home/dot_claude/templates/spec.md` に、日々の操作を順にたどって確かめる節が無い。
- 判断すること: その節を必須にするか任意にするか。reviewer の観点に足すかどうか。

## japanese-document-gate の帰属と読み込みの量

- 対象: #27、#35
- 現状: #27 では、`attributeBashWrites` が Bash の実行中に hash が変わった文書をすべて自分のセッションに追跡する。このため、別のセッションの編集で push が止まる。#35 の記録先は ADR-0047 K2 で決着しているが、gate が発火したときにスキルの読み込みでどれだけトークンを使うかは測っていない。
- 判断すること: 公開の判定を push の差分に絞るか、帰属を cwd の worktree に絞るかを決める。#35 は、先に 1 回の発火で読む量を測る。

## git-worktree-cleanup が使用中で止まる理由を出す

- 対象: #31
- 現状: `is_in_use` の分岐が、PID と無視ファイルの一覧を出す前に KEEP を返す。
- 判断すること: macOS と Linux の両方で PID とコマンド名を集める方法を決める。

## delegation の完了通知と pending の一覧

- 対象: #37
- 現状: `delegation` には pending の行を一覧する subcommand が無い。subagent の完了通知がどこで出るかは、まだ確かめていない。
- 判断すること: 一覧の出力の形と、通知から委譲の行を特定する方法を決める。

## dotfiles-feedback の flush と失敗の記録

- 対象: L8（20261108T032151Z-d62b1d15c608）、L7 の後半（20261108T031954Z-4f796c68c430）
- 現状: 手で実行した `flush` も再試行の `nextAt` を守るので、原因を直した直後に流しても何も送られない。直近の失敗の message は `last-flush.json` に残らない。
- 判断すること: 手で実行したことをどう見分けるか（引数を足すか、起動元で判定するか）を決める。message をどこまで保存するかを決める。保存した message に秘密が含まれないことも確かめる。
