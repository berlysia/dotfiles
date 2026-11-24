# dotfiles-feedback の残件（2026-11 のトリアージ）

2026-11-08 に dotfiles-feedback の 34 件を、2026-11-24 に 23 件をトリアージした。#73 は ADR-0093、#72 は `SLOW_ON` の表、#79 は #838、#85 は #840、#88 は #839 で片付いた。#82 の無視ファイルの消失と #89 の管理者権限の merge は、利用者が今の挙動と ADR-0046 を保つと決めたので外した。そのうち、設計の判断が要るため直さなかった件をここに置く。番号は berlysia/dotfiles-feedback の Issue 番号で、`L` の付く件は GitHub にまだ届いていない手元の件（id を併記）である。

## `round` が追加の reviewer の `workflow-review:` の行を出さない

- 対象: ADR-0093 の続き（2026-11-24 に見つけた）
- 現状: `workflow-cli round` は、常駐の reviewer の分だけ `workflow-review:` の行を出す。plan-review-automation の hook が内容から足す reviewer（security-vulnerability-analyzer など）の行は出ないので、モデルが同じ形の行を手で組み立てている。
- 判断すること: `round` が hook と同じ推奨を計算して行を出すか、hook の案内に round の番号の分かる行を出すか。

## `workflow-test-evidence` が証跡を受け付けなかった理由を出さない

- 対象: 2026-11-24 に見つけた
- 現状: `workflow-test-evidence plan.md -- node --import <git 管理下の preload> --test <scratchpad のテスト>` で落ちる記録を残しても、`stamp` は `test evidence missing` を返した。`bun test <scratchpad のテスト>` で記録し直すと通った。引数に git 管理下のファイルが混じると、新しく書いたテストの証跡と認めない、と推測しているが確かめていない。
- 判断すること: 受け付けなかった記録について、どの条件を満たさなかったかを `stamp` か `workflow-test-evidence` が出すか。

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
