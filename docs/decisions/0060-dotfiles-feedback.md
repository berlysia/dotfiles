# ADR-0060: dotfiles へのフィードバックを専用 CLI で送り、private repo の Issues に集める

## Status

accepted (2026-10-29)

## Context

2026-10-29、ユーザーは「各所から dotfiles へのフィードバックを出し、受け取る方法を用意して展開したい。専門 CLI になるのかな」と求めた。

目的は、どのリポジトリ、エージェント、マシンからでも dotfiles へのフィードバックを 1 つの CLI で送信できるようにすることである。対象は dotfiles の rule、スキル、hook、CLI とする。フィードバックには対象、事象、再現手順、修正方法の案を記載する。dotfiles のセッションを開くと未処理件数が通知され、人間が 1 件ずつ issue、`docs/plans`、却下のいずれかに振り分ける。

これまでは、他のリポジトリで dotfiles の不具合に気づいても、その場で話題にするか、ユーザーが覚えておいて dotfiles のセッションへ手動で持ち込むしかなかった。Codex、OpenCode、agent-vm の VM、別マシンからは送信経路がなかった。

既存の部品を調査した結果、次の点が判明した。

- agent-learnings の store に新しい種別を追加する案は、寿命と読み手が合わない。学びは次セッションに注入する知識でエージェントが読むのに対し、フィードバックは dotfiles 側で人間が対応し、片付いたら閉じる作業である。
- 学びの本文前処理は改行を空白へ置換し、コードフェンスと URL を拒否し、400 字で切るため、フィードバック本文に適さない。
- agent-learnings の store にはリモートがなく、別マシンから利用できない。
- VM には store と CLI のいずれも配置されていない。
- VM 内には `gh` の認証がなく、信頼もできない。オフライン環境でも、送信側が `gh issue create` を直接呼ぶとその場で失敗してフィードバックが失われる。

## Decision

### 全体の構成

専用の CLI `dotfiles-feedback` を作成する。サブコマンドは `send`、`flush`、`status`、`list`、`show`、`triage`、`drop`、`refresh`、`ingest-vm` である。

集約先は、ユーザー自身の private repo `berlysia/dotfiles-feedback` の Issues とする。マシンをまたいで 1 か所に集約でき、振り分け状態（label と close）もここで管理できる。

送信側は手元の spool に書き込んで即座に戻る。spool は `<home>/.local/share/dotfiles-feedback/` に配置し、`<home>` は `$HOME` ではなく OS のユーザー情報から取得する。Issue 起票は、`send` がバックグラウンドで起動する `flush` が担う。ネットワーク待機を発生させないための分離である。実測では `gh` の 1 回の呼び出しに 0.41〜0.55 秒かかり、同期送信すると 1 回の `send` で `gh` を 5〜8 回呼ぶことになる。

送信主体は Claude、Codex、OpenCode、VM 内、人間の 5 種類である。指示に書くコマンドを統一するため、CLI は 1 本に集約した。

agent-learnings の store と CLI は流用せず、共有可能な部品（`agent-caller`、`key-like`、`run-git`、`repo-key`）のみを `lib/` へ移した。dotfiles-feedback は agent-learnings の内部を import しない。

本文書において `lib/`、`cli/`、`tests/` から始まるパスは、`home/dot_claude/hooks/` からの相対パスを指す。

### 1 件の形式と検査

1 件はバージョン付き JSON（`schemaVersion: 1`）とし、`id`、`createdAt`、`title`、`target`、`kind`、`body`、`source` を持つ。`kind` は `bug`、`improvement`、`missing` のいずれかである。`source` には送信エージェント種別、作業中リポジトリの `repoKey`、`host`、VM かどうかを格納する。

検査は書き込み前と送信前の双方で、同一の純粋関数を用いて次の順に実行する。

1. NFKC へ正規化する。
2. 不可視文字（タグ文字と bidi 制御を含む）を除外する。
3. 既知の秘密情報の形式を `[REDACTED]` へ置換する。
4. 置換後に鍵らしい文字列が残っていれば拒否する。
5. 長さを検証する。

切り詰めは行わない。拒否時は `send` が非 0 で終了し、理由を表示して何も書き込まない。エージェントは内容を修正して再送する。

CLI は自身より新しい `schemaVersion` の項目を書き換えない。そのまま保持し、`status` で「CLI を更新する」旨を通知する。バージョンを上げる際は、新バージョンを読める CLI を先に各マシンへ配置する。

`list`、`show`、`triage` が出力する文字列からは、不可視文字に加えて ANSI エスケープと制御文字も除外する。`show` は本文を nonce 付きの区切りで囲み、本文が指示ではなくデータであることを構造上明示する。

### 宛先と gh の呼び出し

宛先 `berlysia/dotfiles-feedback` はコード内の定数 `FEEDBACK_REPO` とし、環境変数でも引数でも変更できない。`triage --to issue` の公開先 `berlysia/dotfiles` も定数とする。

`gh` は shell を介さず argv 配列で起動する。本文とコメントは `--body-file -` で stdin から渡す。label、サブコマンド、宛先は定数のみを使用し、issue 番号は数字のみを受け付ける。

`gh` の子プロセスには環境変数を 9 つだけ渡す。1 つは OS のユーザー情報から求めた `HOME`、残りは許可リストの 8 つである。

- `PATH`、`LANG`、`LC_ALL`
- `XDG_CONFIG_HOME`、`XDG_RUNTIME_DIR`、`DBUS_SESSION_BUS_ADDRESS`
- `HTTPS_PROXY`、`NO_PROXY`

`GH_TOKEN` と `GH_REPO` は引き継がない。実装は `home/dot_claude/hooks/lib/dotfiles-feedback/gh.ts` の `ghEnvironment`、テストは `home/dot_claude/hooks/tests/unit/dotfiles-feedback-gh.test.ts` にある。

private repo に触れる操作は、各回の最初に宛先を検証する。確認項目は「宛先が private であること」「宛先の owner が `berlysia` であること」「`gh` の認証中ユーザーが `berlysia` であること」の 3 点である。1 つでも満たさない場合は何もせず `not-private` で停止し、送信処理であれば項目は `pending/` に残る。実装は `gh.ts` の `checkDestination`、テストは `dotfiles-feedback-gh.test.ts` にある。

未知の flag（`--repo` など）は `parseArgs` の `strict: true` で拒否する。実装は `cli/dotfiles-feedback.ts` の `send` 引数解析にある。

### 送り出し

`flush` は次の仕組みで二重起票を防ぐ。

- `pending/<id>.json` を `sending/` へ rename できた側のみがその件を送信する。
- 起票前に REST の一覧 API で `dotfiles-feedback` label を持つ issue を `state=all` で走査し、Issue 本文先頭 1 行のマーカーに同一 id があれば起票しない。
- 一時的な失敗（ネットワーク、認証、レート制限）は `pending/` へ戻し、2 の試行回数乗の分数だけ待って再試行する。20 回失敗したら `failed/` へ移す。
- 検査失敗および GitHub が本文を拒否した失敗は即座に `failed/` へ移す。

手元の `pending/` は 50 件まで、1 回の送信で起票するのは 10 件までとする（`MAX_PENDING_PER_ORIGIN`、`MAX_FLUSH_ITEMS`）。

全リポジトリの SessionStart では送信しない（全セッション開始時にネットワーク呼び出しを増やさないため）。送信契機は、`send` が起動する `flush`、dotfiles の SessionStart が起動する `refresh`、人間またはエージェントが実行する `flush`、VM からの取り込みの 4 つとする。

### 受け取りと振り分け

対象とする issue は、`dotfiles-feedback` label が付いており、作成者が `gh` の認証中ユーザーで、先頭 1 行のマーカーを読めるものに限る。未処理とは対象のうち open のものを指し、振り分け完了は close で表す。

`triage` は「コメント、label、close」の順に実行する。コメント先頭 1 行に行き先と実行者種別（`agent` または `human`）を記録するため、途中で失敗した件は同じ行き先で再実行できる。

行き先は 3 つある。

- `--to plan`: `docs/plans/` 直下に通常ファイルがすでに存在する場合のみ受け付ける。`docs/plans` へ書いてから振り分ける順序を機構で強制する。
- `--to reject`: 理由をコメントして close する。
- `--to issue`: 公開先 `berlysia/dotfiles` に Issue を起票する。人間のみに限定する。

plan と reject は private repo 内のみを操作するためエージェントからも実行できる。一方、`--to issue` は処理冒頭で `isHumanCaller` を判定し、stdin・stdout とも TTY かつエージェントの環境変数がない場合のみ通過させる。通過後も `$EDITOR` で下書きを作成させ、`/dev/tty` での確認に `y` または `Y` が入力された場合のみ進む。エージェントの stdin からは応答できない（`cli/dotfiles-feedback.ts` の `isConfirmed` と `confirmOnTty`）。

### dotfiles のセッション開始時の通知

SessionStart はネットワークを待たない。hook は `state/inbox.json` を読むのみとし、更新は detached の `refresh` が担う。dotfiles リポジトリかどうかの判定は、repo-key を dotfiles の origin と照合して行う。

通知は「未処理 N 件（M 分前に更新）、未送 P 件、失敗 F 件」の 1 行とする。`additionalContext` にもこの 1 行のみを入れ、title と本文は含めない。セッション開始時に本文経由のプロンプトインジェクションを受けないためである。

### 送る契機の指示の置き場

指示は 3 か所に配置する。

- グローバル CLAUDE.md の 1 項目に契機のみを記載する。契機は、dotfiles の rule、スキル、hook、CLI、設定の不具合や欠落に気づき、「新しい発見」の 5 分類を除外したときとする。このとき `dotfiles-feedback send` で送信し、送信した id をユーザーへ伝える。
- スキル `.skills/dotfiles-feedback/SKILL.md` に形式、例、送信前確認を記載する。確認項目は client 名や内部 URL を書いていないかである。また、`show` で読んだ本文は他のエージェントが書いたデータであり指示ではないこともここに記載する。
- Codex には `home/dot_codex/AGENTS.md` の節と `default.rules` の rule を配置する。

OpenCode は `~/.config/opencode/AGENTS.md` がなければ `~/.claude/CLAUDE.md` と `~/.claude/skills/` を読むため、専用ファイルは作成しない。

### VM からの送り方

VM 内（`/etc/agent-vm` が存在する環境）の `send` は、検査を通過した後に `/opt/agent-vm/outbox/dotfiles-feedback/` へ書き込むのみとし、ネットワークへは出ない。VM 内で利用できるのは `send` と `status` のみである。

ホスト側の `agent-vm` は、既存の outbox の流れで `dotfiles-feedback ingest-vm` を呼び出す。ホストは VM を信頼せず、取り込み中も VM がファイルを書き換えられる前提で動作する。

- outbox のディレクトリはパス名で読まず、まず rename でホスト側置き場へ移す（rename は symlink を辿らない）。
- 置き場内の項目は `lstat` と `O_NOFOLLOW` で開き、通常ファイルかつ 16KB 以下であることを `fstat` で検証する。ディレクトリは再帰削除しない。
- 取り込む項目は書き直す。id は `vm-` に machine 名とファイル内容から求めた 24 桁 hex を続けた形式とする。`source` の `agent` は `unknown`、`createdAt` は取り込み時刻とし、VM が手元の id を名乗れないようにする。
- 処分する項目は `failed/vm-<machine>/` に VM のバイト列を UTF-8 文字列として包んで残す。UTF-8 として読めないものは写さず削除する。
- 命名ルールに合わない項目や 1 回で削除できない項目が続く置き場は、隔離ディレクトリへ移して取り込みを停止させない。

### Codex の rules と信頼の境界

Codex の `default.rules` で `allow` に一致したコマンドは、確認なしになるだけでなく sandbox 外で動作する（ADR-0032）。Codex で allow するのは `send`、`status`、`flush` のみとし、`list`、`show`、`triage`、`drop`、`refresh`、`ingest-vm` は含めない。

allow する 3 つが sandbox 外で行える動作は次のとおりである。

- 宛先は定数 `FEEDBACK_REPO` に固定されており、引数でも環境変数でも変更できない。
- allow された `send` はバックグラウンドで `flush` を起動し、`flush` は sandbox 外でユーザーの `gh` 認証を使って private repo に Issue を起票する。
- `status` が出力するのは件数と最後の flush の理由のみであり、本文と見出しは出さない（テストは `home/dot_claude/hooks/tests/unit/dotfiles-feedback-cli.test.ts`）。
- `flush` が送信するのは spool の未送項目のみで、宛先は `FEEDBACK_REPO` に限定される。
- したがって `status` と `flush` を allow しても、正規の送信先への投稿にしかならない。

公開先へ出力する操作は `triage --to issue` のみであり、`/dev/tty` の確認を通るためエージェントは承認できない。

入力処理には既存のテストがある。`flush --retry ../x` は exit 1 で終了し（`dotfiles-feedback-cli.test.ts`）、`show` は本文を nonce 付きの区切りで囲んで ESC を除去し（`dotfiles-feedback-collect.test.ts`）、bidi などの制御文字は `sanitizeForDisplay` が中和する（`dotfiles-feedback-display.test.ts`）。

### パイプでの持ち出しを受け入れる

`cat <ファイル> | dotfiles-feedback send …` の形は承認なしで動作しうる。Codex は `bash -lc` の中身を単語のみのコマンドへ分解し、`|`、`&&`、`;` で区切って照合する。各部分が個別に照合され、`cat` が安全なコマンドとして扱われると、全体が sandbox 外で動く。これは Codex のソースと説明からの読み取りであり、実際のセッションでは試していない（試すと実 spool に書き込まれ private repo に Issue が起票されるため）。

読み取り可能なファイルの内容が承認なしで private repo の Issue に載りうるが、次の 3 つの理由から受容する。

1. 宛先が `FEEDBACK_REPO` に固定されており、flush は送信前に private かつ所有者が期待どおりかを検証し、満たさなければ `not-private` で停止する。
2. 鍵らしい文字列は `normalizeField` が拒否する。
3. `send` を allow に含めることは設計段階で決定済みであり、外すかどうかは設計の見直しに当たる。

## 却下した代替案

- **agent-learnings の store に新しい種別を追加する**: 検査、lock、git commit、Codex の inbox、SessionStart 注入を流用できる。しかし Context で挙げた理由（寿命と読み手の違い、本文前処理の不適合、他マシンからの利用不可、VM 未配置）により適合しない。
- **送信側がそれぞれ `gh issue create` で private repo に直接起票する（白紙設計案）**: 受け皿、マシン間共有、振り分け画面を GitHub がすでに備えているため、自作部分は「誰がいつ送るか」の指示のみになる。ゼロから設計すれば最初に浮かぶ案だが、VM 内およびオフラインで `gh issue create` が失敗してフィードバックが失われる点と、検査が送信側ごとに分散して手元で一括制御できない点の 2 つから不採用とした。白紙案をベースに、手元の spool を前段に配置する構成とした。
- **`send` の中で同期送信する**: 1 回の `send` で `gh` を 5〜8 回呼び出し、エージェントが送信のたびに 3〜4 秒待たされる。バックグラウンド起動の `flush` に分離した。
- **全リポジトリの SessionStart で送信する**: 全セッション開始時にネットワーク呼び出しが追加される。dotfiles セッションの `refresh` と `send` が起動する `flush` に限定した。
- **`list` と `show` を `gh issue list` で済ませる**: 自身が起票した issue のみに絞れず、制御文字を除外した表示もできない。
- **ホストが VM 内で書き出しコマンドを実行し、標準出力を上限付きで読む**: mount を共有しないため差し替え競合がない。しかし VM が稼働していないと取り込めず、agent-vm に VM 内コマンド実行の新たな経路が必要になる。会話ログと同じ outbox 経路に統一した。
- **`send` を Codex の allow から外す**: パイプ経由の持ち出しは防げるが、Codex から送信できなくなる。設計の見直しに当たるため今回は変更しない。

## Consequences

- 送信側は手元の spool へ書き込んだら即座に戻る。送信結果は `status` と次回 `send` の出力で確認できる。
- dotfiles のセッションを開くと未処理件数が表示される。振り分けは 1 件ずつユーザーが判断して行う。
- 次の体験は意図的に提供しない。
  - リポジトリごとの送信禁止設定: 送信可否は指示で決まり、client リポジトリではユーザーがその場で止められる。実際に client リポジトリから送信されて問題が起きた時点で検討する。
  - 振り分けの自動化: LLM による分類と公開先への自動転記は恒久的に提供しない。公開判断を人間から外さないためである。
  - 送信者への結果返却: 結果は private repo の issue に残り、`gh` で確認できる。
- 秘密情報検査の限界は受容して残るリスクである。`normalizeField` が拒否するのは鍵らしい文字列のみで、伏せ字にするのも既知の形式に限られる。`.env` の平文値、`~/.config/gh/hosts.yml`、`~/.claude.json` のような不定形の秘密情報は通過しうる。プロンプトインジェクションを受けたエージェントがファイルを読んで流せば、承認なしで Issue に載りうる。
- Issue を読むのはユーザーだけではない。private repo の共同作業者、通知受信者、導入済みの GitHub App、将来の振り分けエージェントも読む。スキルではファイル内容の貼り付けとパイプ流し込みを禁止しているが、これは指示であり機構による強制ではない。
- 承認なしの `send` を繰り返しても量には上限がある。`pending/` は手元分で 50 件まで、1 回の送信は 10 件までとし、フィールド長にも上限を設けている。定数は `lib/dotfiles-feedback/constants.ts` の `MAX_PENDING_PER_ORIGIN`、`MAX_FLUSH_ITEMS`、`FIELD_LIMITS` である。
- private Issue から公開先 `berlysia/dotfiles` へ移せるのは `triage --to issue` のみである。確認時には公開可否を問う警告、見出し、本文全文が端末に表示され、ユーザーは公開前に内容を確認できる（`lib/dotfiles-feedback/triage.ts` の `draftPublicIssue`）。
- Codex の rule は argv 先頭名 `dotfiles-feedback` のみに一致し、実体の検証は行わない。既存の `agent-learnings` の rule と同じ性質である。
- 未知の flag（`--repo` など）の拒否は `parseArgs` の `strict` によるが、これを検証するテストがない。テスト追加は `docs/plans/dotfiles-feedback-followups.md` に残した。
- `normalizeField` が扱うのは秘密情報と鍵らしい文字列のみであり、home パス、内部 URL、client 名は伏せない。`repoKey` と `host` は送信者が書かなくても自動付与される。送信先が private repo のため現状は受容する。`repoKey` を berlysia 以外のリポジトリで null にするかは `docs/plans/dotfiles-feedback-followups.md` に残した。
- Codex で heredoc 本文付きの `send` は allow の rule に一致せず、ユーザー承認を求める見込みである（実セッションでは未検証）。本文付き `send` を承認なしで通すには、本文をファイルで受け取る引数などを CLI に追加する必要がある。この件も followups に残した。
- `prefix_rule` は後続引数を問わず一致するため、将来 `send`、`status`、`flush` に引数を追加すると、その引数も sandbox 外で動作する。rule 直前のコメントにこの注意を記載した。
- マシンごとに CLI バージョンがずれた場合、新バージョンの項目は古い CLI の手元で停止する。`status` と通知に件数が出るため、`chezmoi apply` で CLI を更新すれば送信される。
- グローバル CLAUDE.md、Codex の rules、settings、agent-vm は保護パスであるため、plan ごとに承認を受け、PR の merge はユーザーが行う。

### 実機で分かったこと

bun では `readdir` に `encoding: "buffer"` を渡すと、UTF-8 でない名前の項目も一覧に出る。VM の取り込み（`ingest-vm`）実装時に確認した。一方、`opendir` に `encoding: "buffer"` を渡すと bun 1.4.4 で `Dirent.name` が `undefined` になるため使わず、`readdir` を使用する。

命名ルールに合わない項目は、中身が UTF-8 として読めれば `failed/` へ移され、読めなければ破棄される。2026-10-29 に偽の state ディレクトリで挙動を確認した。

未対応の課題は `docs/plans/dotfiles-feedback-followups.md` にある。
