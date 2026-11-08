# dotfiles-feedback の残件（2026-11 のトリアージ）

2026-11-08 に dotfiles-feedback の 34 件をトリアージした。そのうち、設計の判断が要るため直さなかった件をここに置く。番号は berlysia/dotfiles-feedback の Issue 番号で、`L` の付く件は GitHub にまだ届いていない手元の件（id を併記）である。

## Codex reviewer を haiku が中継する作りを改める

- 対象: L3（20261107T122734Z-4ae7f9831a16）、L5（20261107T193023Z-7ab5dac1c77a）
- 現状: `executor: codex` の reviewer 定義は、引数を haiku に正規表現で照合させてから `reviewer-codex-run.ts` を起動する。正しい引数が `bad-arguments` で拒否される。返答の形式が手順と違うことも、起動の約半数で起きた。`^/[A-Za-z0-9._/-]+$` は `_` と大文字を受け付けるので、L5 の「`_` が原因」という見立ては当たらない。
- 判断すること: 定義側の照合は引数の注入を防ぐために置いてある。スクリプト側の検査と単引用符の規則で足りるかを確かめてから外す。あわせて、CLI が報告をファイルに書き、haiku が返すのを 1 行だけにする案（L3 の案 A）を検討する。定義は 9 つあるので、Document Workflow で計画する。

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
- 補足: Claude Code の中では、`dotfiles-feedback triage` と `flush` は gh-auth の承認待ちで止まる（2026-11-08 に確認）。受け取り側の操作は、普段の端末で実行する。
