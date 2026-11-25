# document-workflow-guard の後続課題

`document-workflow-guard` の env 非依存化（ADR-0013）の調査中に見つかった、本体スコープ外の課題である。コード位置はファイル名と関数名で指し、着手時に現行コードで再確認する。

## 課題 A: `&>` / `&>>` によるゲート回避

`document-workflow-guard.ts` のリダイレクト対象抽出は、`&` で始まるトークンを一貫して除外する。

- `isRedirectionToken` は `/^(?:\d*>>?|\d*>\|)$/` にマッチするトークンのみをリダイレクトとして認識する
- 分離形では、次トークンが `&` で始まると対象抽出から除外される（`!next.startsWith("&") && !isStderrRedirection(token)`）
- インライン形（`file>path` のように 1 トークンにまとまった形）では、`!inline[3].startsWith("&")` が同様に `&` 始まりを除外し、加えて `inline[1] !== "2"` で `2>` 系の fd 番号を持つものを一律除外する
- `isStderrRedirection` は `/^2(>>?|>\|)$/` にマッチするトークンを stderr リダイレクトとして扱う

`!startsWith("&")` は `2>&1` / `>&2` のような fd 複製構文を誤検知しないための load-bearing なチェックであり、単純に除外すると正当な構文が偽陽性 deny になる。gate 閉時の repo 内ファイル変更は tripwire（rolling `git status` baseline）が事後検知して `off-plan-writes.log` に記録するが、分類器自体は変わっておらず、事前 deny としての抜け穴は残る。

## 課題 B: 複合コマンド構文によるゲート回避

`lib/bash-parser.ts` の `extractCommandsStructured` は、tree-sitter でパースした `result.commands` を「入力全体と一致する 1 件」と「それ以外」に分離し、後者のみを `individualCommands` として返す。`if` / `while` / 関数本体のような複合コマンドの内側のコマンドは、`parsingMethod: "tree-sitter"` のまま `individualCommands` から漏れうるため、複合コマンド内部に隠れたリダイレクトが対象抽出から漏れる可能性がある。`lib/bash-parser.ts` には `if_statement` / `while_statement` の処理があり、すでに修正済みの可能性もあるため、着手時に再現して確認する。事後検知は課題 A と同じ tripwire が担う。

## 課題 C: 非 Bash 経路の「対象不明 → allow」と、matcher に載らないツールが評価されないこと

- `document-workflow-guard.ts` は `getTargetFilePath` が対象パスを取得できなかった場合、無条件で allow する（`if (!targetPath)` の分岐）
- 評価対象が `lib/guarded-tools.ts` の `GUARDED_TOOLS` と `.settings.hooks.json.tmpl` の matcher の交差に限定されており、この集合にないツールは呼び出し自体が評価を通過しない

Write/Edit の `file_path` 欠落はツール入力スキーマ違反であって抽出失敗ではなく、原因クラスが Bash 経路と異なるため、Bash 経路の対処とは分けて扱う。

## 課題 E: `CLAUDE_TEST_CWD` の採用条件の限定と production からの除去

production コードで `process.env.CLAUDE_TEST_CWD` を読むファイル数は文書ごとに食い違っていた。着手時に `git grep CLAUDE_TEST_CWD -- home/dot_claude/hooks ':!*/tests/*'` でカウントし直し、その結果を SSoT とする。

機構の表現に注意する。「`isOutsideProject` を全 allow に倒す」とは記載しない。`isOutsideProject` は `resolve(cwd, expandTilde(path))` を偽 cwd 基準で解決するため、**相対パスのターゲットは偽 cwd 配下＝「プロジェクト内」と判定される**。全面解除の実体は、偽 cwd によって `resolveWorkflowDir` の基準ごとすり替わり、`wfPaths.research` が不在になって `isWorkflowActive` が偽になることである（副次的に、リポジトリ内の**絶対パス**ターゲットは「プロジェクト外」と判定されて allow される）。K11 が塞いだものより強力な kill-switch が同じ surface に残っている。

`NODE_TEST_CONTEXT` による gating を共有ヘルパにすると、新しい実装が古い lib を経由してしまう期間が生じる。着手時は「lib 追加のみの段」を先に置く two-phase にするか、各 hook へ複製するかを先に決定する。

## 課題 F: 死んだコードの削除

対象は `lib/workflow-paths.ts` の派生関数（`getPlanPath` 等）、`getWorkflowDir` / `getWorkflowDirRelative` のシム 2 本、`@public` の JSDoc タグ（fallow は標準で尊重する）である。強制力がない理由は以下の 3 点である。

1. `fallow` が CI に組み込まれていない（`.github/` に `fallow` の記述がない）。
2. `workflow-paths.test.ts` が関連関数群を一括 import しているため、テストが死んだコードを緑のまま保護している。その結果、`bunx fallow dead-code` はシム 2 本も派生関数も報告しない。
3. `home/.chezmoiscripts/run_after_gc.sh.tmpl` が最大週 1 回 `bunx fallow dead-code` をローカル実行するが、報告のみでゲートではない。終了コードは 0（clean）、1（検出あり）、それ以外（実行失敗）に書き分けて出力する。

## 課題 G: GC が guard を無言で disarm する経路

- GC（`home/.chezmoiscripts/run_after_gc.sh.tmpl`）は `find "$SESSIONS_DIR" -mindepth 1 -maxdepth 1 -type d -mtime +7 -exec rm -rf {} +` で**セッション dir 自身の mtime のみ**を参照する。dir の mtime はエントリの追加・削除でしか更新されないため、7 日以上休止した進行中 workflow を「内部ファイルを編集しながら再開する」形で操作しても、削除対象のまま残る。
- 寿命は「7 日ちょうど」ではなく **7 日以上・上限なし**である。同スクリプトの `INTERVAL_DAYS=7` と `$HOME/.claude/.last-gc` による頻度ゲートがあり、さらに `run_after_` のため `chezmoi apply` を実行しなければ発火しない。
- これは「guard の無言 disarm」を引き起こす。`isWorkflowActive` はファイル存在判定のみであり、ファイル存在が唯一の arming スイッチである。GC の `rm -rf` は、最安の自己解除である `rm <wfDir>/research.md` と同じ効果を誰の操作もなく自動で引き起こし、承認状態・`off-plan-writes.log`・`plan-review.cache.json` も同時に削除される。
- 隣接する 2 件も同じ課題に含める。1 つは `isOutsideProject` への `~/.claude/hooks/` denylist 案である（実装コストは小さいが、`isOutsideProject` の他の呼び出し元への影響評価が別途必要である）。もう 1 つは `CLAUDE_ENV_FILE` への書き込みであり、`session.ts` は値を `shellSingleQuote` でエスケープして書き込む仕様になっている。

## 課題 H: 「guard の実行状態を可視化する」後続 spec

まだ設計されていない。3 つの責務（長期間実行されていないことの検出 / `env-rejected`・`unresolvable` の再通知 / armed・deactivated の状態遷移告知）をまとめて扱う。ADR-0013 側には判断と 1-2 行の要約のみを配置しているため、**証拠一式はここが唯一の所在になる**。

### 1. 否定済みの設計空間

追記型 sink の候補 4 案は実測で否定されている。理由は以下の 2 点である。

- `finally` で書き込む上書き型スタンプは、例外を連発している最中でも「健全」と報告する（実行された事実と結果を分離できていない）
- machine-global な単一レコードは、別プロジェクトの活動を自プロジェクトの活動と誤読する

### 2. 設計の起点

「実行の証拠を **per-project** に、**結果次元付き**で、**atomic** に残す」。再利用候補は `session.ts` の projectHash 導出（`context.input.cwd` の `/` を `-` に置換して先頭の `-` を除去する形式）である。

### 3. `unresolvable` と `env-rejected` の可視性は非対称で、無言なのは後者である

- `unresolvable`: `document-workflow-guard.ts` が**毎ツール呼び出しで** `systemMessage` を返し、加えて `session.ts` が起動時にも出力する。
- `env-rejected`: 出力するのは `session.ts`（SessionStart の 1 回のみ）と `compaction-testament.ts` であり、セッション途中で読み手が見落とすと再通知がない。
- したがって後続 spec が扱うべき再通知の主対象は `env-rejected` である。`unresolvable` については逆に「毎回出続けること」が正常時に鳴る警告として読み手に無視を学習させないかを検討対象とする。両者は別方向の課題であり、ひとまとめに「再通知が必要である」とは記載しない。

### 4. 未解決の設計課題

状態遷移の告知（armed / deactivated）は未実装である。未解決の点は以下の 2 つである。

- 判定媒体を wfDir 内に配置すると GC / `git clean` で dir ごと削除されて状態が読めなくなる（課題 G と同根）
- `cp -a` によるセッション引き継ぎで、前セッションの行が混入する

## 課題 I: `plan-review.cache.json` が git 追跡下のディレクトリに落ちる

`plan-review-automation.ts` は `const planDir = dirname(absoluteTargetPath);` でキャッシュ位置を決定し、containment 検査を行わない。対象判定は `lib/workflow-paths.ts` の `getWorkflowDocumentType` が **basename のみ**を参照している。

- 再現: git 追跡下の `plan.md` または `spec.md`（例: `home/dot_claude/templates/spec.md`）を Write/Edit すると、同じディレクトリに `plan-review.cache.json` が生成される。`git check-ignore` にも掛からないため `git status` に現れ、誤コミットされうる。
- `rules/workflow.md` の Session Artifact Retention は「実装計画（未着手・途中）は `docs/plans/` に移動」と指示しているため、`plan-N.md` のファイル名のまま移送すると同じ事故が発生する（かつ guard は wfDir スコープのためそのファイルを workflow 文書として認識しない）。`docs/plans/` 配下に spec/plan を凍結コピーすると hook が反応して cache を生成するため、コミット前に削除する運用が必要である。

原因の切り分けと対処方針の検討は未完了である。

## 課題 J: `CronCreate` で予約したプロンプトの「承認」を approval-recorder が利用者の入力として扱う

`document-workflow-guard` は `CronCreate` / `ScheduleWakeup` の PreToolUse で、承認形式の `prompt` を deny する（ADR-0023 の「改訂（2026-10-03）」節）。記録機構（approval-recorder）自体は変更していない。残課題を以下にまとめ、測定の詳細は ADR-0023 が参照するテーブル（M0〜M4）として残す。

- 未調査の入口: `RemoteTrigger`（クラウドの別セッションで実行されるため本セッションの recorder には届かないという推論のみで未実測）、Monitor の通知（プロンプトとして届く際に本文が「承認」のみになるか未実測）、Bash から `claude` を起動する経路（R4 と同じ Bash 迂回）。これらを塞いだとは主張しない
- hook-timer の `source` / `prompt_id` の射影は残してある。Claude Code を更新して再測定する際、`source` に値が入ったかを確認する手段がこれだけであるためである
- 再訪の契機: spec K7（承認の発話判定）を改訂するとき、Claude Code の UserPromptSubmit 入力に出どころフィールドが文書化されたとき、Claude Code を更新して以下の測定をやり直すとき

### 測定（Claude Code 2.1.287）

hook-timer が入力の `source` / `prompt_id` を記録する（文字列のみを 64 文字で切り詰める）。予約の試行では承認が記録されないよう存在しない文書名を付けた（`承認 plan-99.md`）。M0 のみ素の「承認」とし、すべての試行を承認待ち 0 件で実施した。

| 試行 | 経路                                         | hook 入力の `source` | `prompt_id` | recorder の分岐                                    | transcript の行（後で読んだもの）                                   |
| ---- | -------------------------------------------- | -------------------- | ----------- | -------------------------------------------------- | ------------------------------------------------------------------- |
| M0   | ユーザーがターミナルで「承認」と入力（対照） | 値なし               | あり        | ユーザーの入力（「承認を待っている文書が無い」）   | `promptSource: queued` / `turnOrigin: human` / `origin.kind: human` |
| M1   | `CronCreate` 1 回限り                        | 値なし               | あり        | ユーザーの入力（「plan-99.md は…満たしていない」） | `system` / `scheduled` / `scheduledTaskId` あり                     |
| M2   | `/loop 1m`（`CronCreate` の繰り返し）        | 値なし               | あり        | ユーザーの入力                                     | `system` / `scheduled` / `scheduledTaskId` あり                     |
| M3   | `ScheduleWakeup`                             | 値なし               | あり        | ユーザーの入力                                     | `system` / `scheduled` / `scheduledTaskId` あり                     |
| M4   | `ScheduleWakeup`（承認形式でない `J-probe`） | 値なし               | あり        | （発話でないため recorder は無言）                 | `system` / `scheduled` / `scheduledTaskId` あり                     |

- 「値なし」の根拠: hook-timer の記録は `null` であり、同じ発火の approval-recorder は `stderr_bytes: 0` だった。cc-hooks-ts は `source` を picklist で検証するため、文字列以外の値であれば parse に失敗して stderr へ出力される。よって値そのものが存在しない。なお hook 入力の `source` と transcript の `promptSource` は別の語彙である
- 2.1.287 では、ユーザーが入力したプロンプトと予約発火プロンプトの間で、hook 入力の `source` に差がない（いずれも値なし）。cc-hooks-ts 2.1.281 の型にある `loop_wakeup` / `schedule_wakeup` はこのバージョンでは届かない
- `prompt_id` はすべての経路で hook 入力に含まれ、transcript 行の `promptId` と一致した
- transcript 行は予約とユーザー入力を区別する（`turnOrigin: scheduled` と `human`、`origin.kind: human` の有無、`scheduledTaskId` の有無）。ただし UserPromptSubmit hook の実行時点では、いずれの経路でも当該行がファイル全体に存在しなかった。したがって UserPromptSubmit hook からはこの区別を読み取れない
- `ScheduleWakeup` は、発火後に次の `ScheduleWakeup` を呼ばずにターンを閉じると、同じ prompt で約 20 分後に自動で再予約される。`ScheduleWakeup` に「承認」を 1 回渡すと、同じ文面が繰り返し発火しうる。停止するには `ScheduleWakeup` に `stop: true` を渡す
- 推論（未実測）: 予約経路で承認待ちが 1 件あれば、素の「承認」は記録される。上記 4 経路はいずれも記録側の分岐（ユーザー入力）に入ったためである
- PreToolUse 時点では当該プロンプトの transcript 行を読み取れた（実測 1 件、ユーザー入力経路のみ。予約発火後の PreToolUse では未測定）。公式ドキュメント（hooks の `transcript_path`）は、transcript が非同期に書かれ hook 発火時点で最新メッセージを含まない場合があると記載しており、この挙動は保証されない

### AskUserQuestion で承認を受ける案の測定

model が入力の `answers` に値（`A`）を先に入れて AskUserQuestion を呼び出し、ユーザーには「質問が出たら B を選ぶ」と伝えた。

| 時点                                          | 見えた `answers`  | 出典                                                               |
| --------------------------------------------- | ----------------- | ------------------------------------------------------------------ |
| model の tool_use 入力                        | `A`               | transcript                                                         |
| PreToolUse / PermissionRequest の hook の入力 | `A`（model の値） | `~/.claude/logs/decisions.jsonl`（auto-approve の 3 層とも `ask`） |
| ツールの結果（`toolUseResult`）               | `B`               | transcript                                                         |

- `answers` を先に入れても質問 UI は表示され、結果はユーザーが選択した `B` になった。ただし PreToolUse と PermissionRequest 時点の hook には model が入れた値が見えるため、この時点で回答を読んで承認を記録すると model が承認を偽造できる
- 推論（未実測）: PostToolUse の `tool_response.answers` はユーザーの回答（`B`）である。hook 入力自体は記録していない
- 未確認事項: PermissionRequest が UI なしで通過する場合（hook が `allow` を返す、bypassPermissions モード）に、model の値がそのまま結果になるか。公式ドキュメントには、AskUserQuestion はどのモードでも自動承認されず、PreToolUse が `allow` のみを返しても不十分で `updatedInput` と組にする必要があると記載されている。UI をスキップできるのは hook が `answers` を自前で返すときであり、その値は model の入力ではなく hook が書き込んだ値になる、というのはドキュメントからの推論である

## 課題 K: 二層の plan-N の条件が診断で ✓/✗ の行にならない

`diagnoseGate`（`lib/workflow-gate.ts`）は、二層の plan-N の条件（未承認、`parent-spec-hash` 不一致）を ✓/✗ の行にせず `note` のみで示す。`workflow-gate.test.ts` の不変条件テストは「✗ 行か `note:` 行があり、satisfied と言わない」までを保証しており、note の文言が本当の原因を名指ししているかは検証しない。

判定を診断から導く構造（`evaluateTarget = decide(diagnose(...))`）は `GateDiagnosis` を plan-N 単位に作り直す必要があるため、判定と診断のずれが research.md の 1 条件だけだった間はコストに見合わず不採用とした。着手条件は、別の条件で判定と診断がずれたときである。

## 課題 L: 承認行の値が空のとき、hash の正規化が次の行を落とす

- 再現: `computeDocumentHash(content, SPEC_NORMALIZERS)` は、承認行が `- Approval Status:`（値なし）または空白のみの場合、次の行を hash 計算から除外する。そのため、次の行だけが異なる 2 つの文書が同じ hash になる。

  | 承認行                            | 次の行が `LINE-A` | 次の行が `LINE-B` |
  | --------------------------------- | ----------------- | ----------------- |
  | `- Approval Status: pending`      | `3ff5ee5089d0`    | `9345699391c4`    |
  | `- Approval Status:`              | `ddc8b939f327`    | `ddc8b939f327`    |
  | `- Approval Status: `（空白のみ） | `ddc8b939f327`    | `ddc8b939f327`    |

- 原因: `home/dot_claude/hooks/lib/document-hash.ts` の正規化 `c.replace(/^(- Approval Status:)\s*.*$/m, "$1")` において、`\s*` が改行にマッチする。値が空だと行末の改行を越え、続く `.*` が次の行まで取り込んでしまう。
- 推論（未実測）: 承認の迂回には悪用しにくい。承認が記録されると承認行に `approved` が入り次の行が hash 計算に戻るため、記録済み hash と一致せず gate が閉じる。また、テンプレートどおりの文書では承認行の次が空行と marker であるため実害は出ない。
- 承認行を書き換える側（`lib/workflow-marker.ts` の `setApprovalStatusLine`）の正規表現は `/^- Approval Status:.*$/m` で `\s*` を含まない。そのため値が空の文書を承認しても次の行は消えず、次の行が除外されるのは hash 正規化側のみである。
- 修正案: `\s*` を `[ \t]*` に変更する。
- 再訪の契機: hash 正規化を変更すると承認済みの進行中文書がすべて deny されるため、reference スキルの「S3 デプロイ移行手順」を伴う作業になる。他の理由で正規化を変更するタイミングで合わせて修正する。

## 課題 M: SessionStart の監査の行が画面に出ない

SessionStart の監査行が画面に表示されず、AskUserQuestion の PostToolUse 登録も `/hooks` の表示に出なかった。監査関数を直接呼び出すと guard と recorder の両方が covers を返し、recorder も実際に記録した。`systemMessage` の 2 行目以降が表示されていない可能性があるが、未確認である。

## 課題 N: 承認の質問の識別と題を、配備後の実機で確かめる

ADR-0023 の 2026-10-23 改訂で、承認の質問文に作業の識別（作業ツリー名と workflow id）を、選択肢の説明に文書の題を含めた。単体テストと heavy テストでは CLI の出力を recorder に渡して記録できることまで確認済みだが、以下の 2 点は実機でしか検証できない。

- 任意の日本語の題を含む質問が、`tool_response.questions` にそのまま返るか（クライアントによる正規化・trim・長さ上限の有無）
- CLI が参照する `CLAUDE_CODE_SESSION_ID` と、hook 入力の `session_id` が一致するか

確認手順: マージして `chezmoi apply` を実行した後、新規起動したセッションで最初に `ask-approval` の質問により承認する際、質問文に作業ツリー名と id が、選択肢の説明に題が表示されることを目視確認する。そのうえで `[approval-answer-recorder]` が「承認として記録した」と返すことを確認する。

期待と異なる場合: recorder は「承認の質問の形と違う」と返して記録しないが、`approve <文書名>` と入力すれば記録できるため承認は失われない。原因が題（description）と識別（質問文）のいずれかを切り分けるため、題のない文書（H1 を削除した plan.md）で質問を出し直して比較する。そのうえで、題を出さない形または識別を出さない形へ戻すかをユーザーに相談する。両者は独立しているため、片方のみを戻せる。

あわせて残す既存の面: 委任の質問（2 問目）の説明が、spec の `## Scope` の行を射影せずに補間している。この改訂以前からの仕様であり変更していない。

**削除条件**: 実機で 1 回、識別と題が表示されて記録されたとき。期待と異なった場合は、戻す判断を ADR-0023 の Amendments に追記してから削除する。

## 課題 O: 中身の変わらない改訂にも、人の再承認を求める

ユーザーの問題意識（2026-10-24）: 「こんな内容に承認いらんやろ」。二層モードで、以下の 2 場面において人の再承認を求めた。

- spec を改訂するとすべての plan-N の `parent-spec-hash` が古くなる。改訂範囲と無関係で実装も完了済みの plan-N であっても、その plan-N の Files に含まれるファイルへの書き込みが deny になる。このセッションでは、実装済み plan のコメント言い換えのために plan の再レビュー（round 延長付き）と再承認が必要になった
- 承認質問の回答に一言を添える（例: 文書名に続けて別の質問への回答を書く）と、recorder は承認として記録しない。同じ質問を出し直して文書名だけを選択してもらう必要があった

考えられる修正方法（いずれも未検討）:

- spec の改訂が変更した節と plan-N の担当 K-id が重ならない場合は、`parent-spec-hash` の付け直しを機械的に行う
- 実装完了済みの plan-N の Files への書き込みのうち、コメントと test 名のみの変更は deny ではなく warn にする
- 承認質問の回答に承認対象の文書名が含まれていれば記録する（添えられた文は通常の発言として扱う）

**削除条件**: 修正方法を決定して ADR に記載したとき、または修正しないと決定して理由を ADR に記載したとき。
