# Claude Code Hook Scripts

このディレクトリには、Claude Code 用の TypeScript フックスクリプト実装を配置している。

## 主要な Hook 実装

### auto-approve.ts

権限設定に基づいてコマンドを自動承認／拒否するスクリプトである。

#### 機能

1. **危険なコマンドの検出**（`command-parsing.ts` の `checkDangerousCommand` で実装）
   - **ファイル操作**: `rm -rf`（変数展開／ルート指定）、`sudo rm`、`dd`、`mkfs`
   - **Git 操作**: `push --force/-f`、`reset --hard`、`clean -fd`、`branch -D`、`--no-verify`
   - **GitHub CLI**: `pr merge/close`、`issue close/delete`、`repo delete/archive`
   - **パッケージマネージャー**: `npm/pnpm/bun publish/unpublish/deprecate`
   - **その他**: パイプ経由のシェル実行、環境変数操作
   - **除外**: コマンド全文が read-only 先頭語の単一単純コマンド（`grep -e "..." file` 等）の場合、引数の綴りに対する危険判定を適用しない（条件は `lib/read-only-command.ts` 参照）。判定はコマンド全文に対して行うため、パイプやリスト内の read-only コマンドは除外されない。read-only 以外の先頭語（`echo "rm -rf /"` 等）の引数による誤検知は残る。
   - `deny-node-modules` も同一の判定を使用する。`find` / `less` / `more` / `ll` / `la` 先頭や複合コマンド内で削除語を含む場合は deny とする。

2. **パターンマッチング**
   - Allow/Deny リストの `Bash(p *)`（前方一致）と `Bash(p)`（完全一致）
   - allow と deny で入力の解釈が異なる（下記の「allow と deny の判定の分け方」参照）
   - Allow/Deny リストによる柔軟な制御

3. **ログ記録**
   - 詳細な分析結果をログファイルへ記録する

#### アーキテクチャ

モジュール化された TypeScript 設計により保守性と拡張性を確保している：

- **bash-parser.ts**: 複合コマンド（`&&`, `||`, `;`）の構造解析
- **command-parsing.ts**: コマンド抽出と危険コマンド検出（`checkDangerousCommand`）
- **pattern-matcher.ts**: Allow/Deny パターンとのマッチング処理
- **decision-maker.ts**: 最終的な承認／拒否の判定ロジック
- **centralized-logging.ts**: 分析結果のロギング

#### allow と deny の判定の分け方

- **allow**: `lib/safe-command-list.ts` の `scanSafeList` がコマンド全文を単純コマンドへ過不足なく分割できた場合のみ判定する。区切りは引用符外の `&&` `||` `;` `|` 改行である。`$(…)`・バッククォート・heredoc・サブシェル・`{ }`・バックグラウンドの `&`・`2>&1` `>/dev/null` `2>/dev/null` `</dev/null` 以外のリダイレクト・語頭の `#`・代入の前置・引数を実行する先頭語（`env` `xargs` `find` `timeout` `bash` 等）・宣言（`export` 等）を含む場合は分割せず、hook 側で判定しない（Claude Code 本体の許可ルールと PermissionRequest 層へ委ねる）。分割できた場合は、各単純コマンドが Layer 1・`sed -i` 推論・allow パターン（先頭からのアンカー付き照合）・組み込みの安全なコマンド（allow list が空でない場合の `sleep`）のいずれかに該当するときのみ allow とする。`git commit -m "$(cat <<'EOF' …)"` は hook でも本体の `Bash(git commit *)` でも自動承認されず確認が出る。
- **deny / ask**: `lib/deny-input.ts` の `prepareDenyInput`（内部で `lib/bash-parser.ts` の `extractCommandsStructured` を使用）が返す断片に対して評価する。断片は実行され得るテキストの上位集合（AST の実行単位。網羅を保証できない入力では全文および `;` `&` `|` 改行による粗い分割片も追加する）であり、allow の根拠には使わない。`deny-node-modules`・`document-workflow-guard`・`pattern-matcher` の deny も同一の断片を使う。deny 側の hook（`deny-node-modules`・`auto-approve` の deny 段・`document-workflow-guard`）は `prepareDenyInput` を通して読み込み、`cat` / `tee` がデータとして出力するだけの heredoc 本文を空にしてから判定する（条件は `lib/heredoc-data.ts` 参照。判定不能な形は本文を残す側へ倒す）。サブシェルなど複合文の全文綴りによる誤検知は残る。その他の hook と LLM evaluator は本文を含む全文を読む。許可ルール提案ツール（`lib/permission-analyzer.ts`）は上位集合を加える前の断片（`extractBaseCommands`）を使用する。
- 字句解析（引用符、`\`、`$` の形、語頭の `#`）は `lib/shell-lex.ts` に集約し、read-only 除外判定（`lib/read-only-command.ts`）と allow 分割で共有している。

#### 既知の限界

`Bash(p *)` の allow は先頭語と前方一致のみを検査する。以下は allow ルール設計上の制約であり hook では塞いでいないため、**引数でコマンドを実行する先頭語や任意スクリプトを実行する先頭語の allow ルールは追加しないこと**。

- `git` が別コマンドを実行またはファイル出力する形：`git -c alias.x='!…' x`、`git rebase --exec`、`git fetch --upload-pack`。フックの静的ルールは `-c` を通さないが、本体の allow ルール（`Bash(git commit *)` 等）が通す形はフックでは止めない。`git log` / `git diff` / `git show` の `--output=<path>` は Layer 1 にも該当する。
- 書き込みや状態変更：`tee`、`sort -o`、`printf -v`、`cd`（同一呼び出し内の後続コマンドの作業ディレクトリが変わる）
- 任意スクリプトの実行：`pnpm run`、`bun run`、`node --test`、`bunx prettier --plugin`
- `sed -i` 推論はスクリプト内容を検査しない。GNU sed の `e` / `w` は対象ファイルが Edit 許可に該当すれば allow になる（macOS の BSD sed に `e` はない）。
- 引数を実行する先頭語の拒否リストは網羅的ではない（`watch`、`parallel`、`setsid`、`stdbuf`、zsh の `noglob` 等）。影響するのは、それらの allow ルールを追加した場合のみである。
- 分割処理は zsh の `~[name]`（`zsh_directory_name` 関数が定義されていると実行される）を拒否しない。
- deny 側で捕捉できないケース：`curl … | bash` はパイプ両側が別断片になるためパイプのルールに該当しない。`export` / `declare`・`[[ ]]`・算術展開の外側テキストは断片に含まれない（内部の `$(…)` は含まれる）。`document-workflow-guard` は `&>`・`>&`・`&>>`・`3<>`・`2>`・`{fd}>` の出力先を書き込み先として認識しない。
- 一部の deny 側正規表現（`command-parsing.ts` と `permission-auto-approve.ts` の `rm` / `dd` / `git push` / `curl … | sh` ルール）は、長い空白の連続や `dd` / `curl` / `wget` の繰り返し入力でバックトラック時間が増大する。PreToolUse hook はタイムアウト（既定 600 秒）しても allow にはならず通常の許可フローへ進む。`deny-node-modules` の `standaloneSymlinkRemovalOperands` の空白トリム（`/^ +| +$/g`）も長い空白連続で二乗時間になる（`eslint` + 空白 500,000 個で約 100 秒）。

### document-workflow-guard.ts

Document Workflow の gate を実装系の書き込み（Write / Edit / MultiEdit / NotebookEdit / Bash）で強制する PreToolUse hook。matcher は `lib/guarded-tools.ts` の `GUARDED_TOOLS` と同期している。承認形式のプロンプト（`承認` / `approve` のみ等）を `CronCreate` / `ScheduleWakeup` で予約する操作も deny する（`lib/workflow-approval.ts` の `isApprovalShapedPrompt`）。

### pretool-guards.ts

fail-closed の PreToolUse guard（`document-workflow-guard`・`deny-node-modules`、`auto_approval` 無効時は `home-destruction-guard` も）を、`run-guard.sh` 経由の 1 つの bun プロセスで順に実行する。guard ごとに bun を起動し、同じ Bash コマンドのために web-tree-sitter の wasm を毎回初期化していたためである。settings の command は `run-guard.sh pretool-guards.ts <guard の .ts>...` の形で、実行する guard をファイル名で列挙する（`session.ts` は `document-workflow-guard.ts` を含む登録の matcher を監査する）。matcher は `GUARDED_TOOLS` とし、各 guard は `lib/pretool-guards.ts` の `GUARDS` が持つ元の matcher のツールでだけ実行する。guard の例外・スキーマ不一致・未知の引数・不正な入力はすべてブロック（exit 2）とし、単独の run-guard で異常終了したときと同じ扱いを保つ。出力は pretool-advisory と同じ規則でまとめる。

### delivery-policy-recorder.ts

`~/.local/bin/delivery-policy ask` が出力する 2 問への回答を、リポジトリごとの台帳 `~/.claude/state/delivery-policy/ledger.jsonl` に記録する PostToolUse(`AskUserQuestion`) hook。1 問目は到達点（`commit` / `push` / `pr` / `merge`）、2 問目はマージ方法（`via-pr` / `via-pr-checks-optional` / `no-pr` / `local`）である。`tool_response` のみを読み込み、hook 自身が cwd のリポジトリから再生成した 2 問と一致し、回答キーが 2 つかつ両方が選択肢に含まれる場合のみ 1 つの範囲へ統合して追記する。1 問目が `merge` のときだけ 2 問目で範囲が決まる。`via-pr` は `merge`、`no-pr` は `direct` となる。`via-pr-checks-optional` は `merge-checks-optional`、`local` は `local` となる。その他は 1 問目の値を採用し、記録後の応答に範囲の値を出力する。`merge-checks-optional` は、必須 check が 0 件の repo でも `delivery-policy merge` を通す範囲である。`direct` は `delivery-policy land <sha>` が判定する。`land` 自体は push せず、通過すると終了コード 32 でエージェントがフォアグラウンド実行する `git push` コマンドを出力する（終了コード 20 は範囲が `direct` 以外、30 は条件未達、40 は読み取り失敗）。subagent 呼び出し、AFK タイムアウト、自由記述、notes 付き、`gh` 失敗時は記録せず、理由を `[delivery-policy-recorder]` の 1 行で出力する。台帳への直接書き込みは `document-workflow-guard.ts` が拒否する（Write/Edit 系は実体パス、Bash はパスを含むコマンドで検知）。判定と台帳 I/O は `lib/delivery-policy.ts` に実装している。

### pretool-advisory.ts

fail-open の PreToolUse hook 7 本（`repeat-failure`・`skill-requires-gate`・`skill-guide-gate`・`block-tsx`・`block-mise-direct-exec`・`learnings-trigger`・`agent-board-inject`）を 1 つの bun プロセスで順に実行し、出力を Claude Code が並列 hook を合成するのと同じ規則（permissionDecision は deny > ask > allow、additionalContext と systemMessage は連結）でまとめて出力する。1 回の Bash で 7 本の bun を起動していたことが、並列セッション時の CPU とメモリの競合の主因だったためである。各 hook の matcher は `lib/pretool-advisory.ts` の `SUB_HOOKS` が持ち、settings では全ツール対象（matcher 空、timeout 10 秒）で 1 回だけ登録する。各 hook のファイルは単独でも従来どおり動き、`handle(raw)` を公開して dispatcher から呼ばれる。

sub-hook が例外・予算超過（既定 4 秒、`skill-requires-gate` は 2 秒）・出力なしで終わった場合は、その hook の分だけを捨てる（単独で失敗したときと同じ fail-open）。sub-hook の blocking error だけは exit 2 で呼び出しを止める。run-guard 経由の guard（fail-closed）はここに入れず、`pretool-guards.ts` にまとめる。`hook-timing` にはこの hook が 1 本として記録されるため、sub-hook ごとの所要時間は `$CLAUDE_LOGS_DIR/pretool-advisory.jsonl` に追記する。

### repeat-failure.ts

同一対象への呼び出しが 2 回連続で同じ失敗形態となった場合、3 回目の PreToolUse で方針見直しを促すメッセージをコンテキストへ注入する（呼び出し自体はブロックしない）。同じ失敗形態とは、2 回とも実行に至らなかった場合（hook・権限・auto mode による拒否）または 2 回とも同じ終了コードで Bash が失敗した場合を指す。PreToolUse・PostToolUse・PostToolUseFailure の 3 イベントを 1 定義で受ける（matcher は `Bash|Edit|Write|MultiEdit|NotebookEdit`）。Pre の記録に Post 結果が付かないまま 2 秒を超えた試行は未実行とみなす。対象は Bash ならコマンド文字列、ファイル系ならツール名とパスの組とし、いずれも sha256 で保持する。状態ファイルは `~/.claude/state/repeat-failure/` 配下にセッション・subagent の組および UTC 日付単位で分割して追記専用で管理し、判定時は当日と前日のファイル末尾 256 KiB ずつを参照する。注入メッセージにはツール名と終了コードのみを含め、パスやコマンドは含めない。入力検証エラー（Edit の「String to replace not found」等）は hook イベントが発火しないためカウント対象外である。`run-guard.sh` は経由せず、失敗時も何も出力せず終了コード 0 で終了する（内部エラーは同ディレクトリの `errors.log` に記録）。判定と状態管理は `lib/repeat-failure.ts` に実装している。

### block-mise-direct-exec.ts / agy-mise-guard.ts

`~/.local/share/mise/(shims|installs)/` の直接実行および `~/.safe-chain/shims`・`$PATH` より前に `mise` パスを置く `PATH=` 代入を止める PreToolUse hook である。Claude Code（`Bash`）は `block-mise-direct-exec.ts`、Antigravity（`run_command`）は `agy-mise-guard.ts` から共有モジュール `lib/mise-direct-exec-guard.ts` と symlink 安全ストア `lib/session-jsonl-store.ts` を呼び出す。`/mise/i` を含まないコマンドは早期リターンで通過させ、単一の read-only コマンド・引数参照・`command -v/-V`・`mise` CLI 本体（`mise exec` 等）・データ用 heredoc 本文・`safe-chain/shims` 前置済みまたは末尾追記の `PATH=` 代入は誤検知せず通過させる。初回検知時は `deny` で素のコマンド名を案内し、`PATH` 故障時の退避先として 5 分以内に同一コマンドを別 `callId` で再実行すると `~/.claude/state/mise-direct-exec/` に記録して 1 回だけ通過させる（Claude は `additionalContext` のみ付与し `permissionDecision` を出さず、Antigravity は `{"decision":"allow"}` で本体の承認ポリシーへ委譲する）。識別子欠落や状態 I/O 異常時は `ask` へフォールバックする。なお本ガードは非敵対的な誤用・習慣の矯正層であり、OS サンドボックスに代わるセキュリティ境界ではない。

### commit-sign-failure-ask.ts

コミットを生成する git コマンド（`commit` / `merge` / `cherry-pick` / `revert` / `rebase` / `pull` / `am`、`chezmoi update`）の署名失敗を出力文言（`fatal: failed to write commit object` 等）から検知し、署名を修復できず停止する状況であれば AskUserQuestion でユーザーへ確認するようコンテキストへ注入する。PostToolUse(`Bash|AskUserQuestion`)・PostToolUseFailure(`Bash`)・Stop を 1 定義で受ける。検知すると `~/.claude/state/commit-sign-failure/<session_id>` にマーカーを書き込み（subagent の失敗も同一 `session_id`）、メインループの Stop を 1 回だけ差し戻す。`--no-gpg-sign` は止めない。判定と文言は `lib/commit-sign-failure.ts` にあり、注入文言は固定でツール出力を含めない。

### permission-auto-approve.ts

PermissionRequest hook。Claude Code が確認を求める場面で静的ルールにより allow を返す（Layer 2a）。同じ PermissionRequest の LLM evaluator（`permission-llm-evaluator.ts`、Layer 2b）と並列に実行される。

- Bash は `auto-approve` と同じ `scanSafeList` で全文を分割でき、すべての単純コマンドが `SAFE_BASH_PATTERNS` または `cd <1 語>` に一致する場合のみ allow とする。一致箇所に英数字と `_ . / : = @ + , ~ -`・空白・タブ以外の文字（引用符、`\`、`$`、glob、リダイレクト等）が含まれる場合、またはシェルの語境界で終わらない場合（`npx vitest-evil`、`ls-evil`）は不一致とみなす（`git -c "a status" push` を `status`、`npx vitest-evil` を `vitest` と誤認しないため）。このため `pnpm test:unit` のようなコロン付きスクリプトの短縮形は allow せず、`pnpm run test:unit` のみ allow とする。代入の前置（`FOO=1 cmd`）と `env` も allow しない。
- `SAFE_BASH_PATTERNS` の `git` は、`git` 直後のグローバルオプションとして `-C <dir>` のみを許可する（`-c`、`--no-replace-objects` 等のロングオプション、`GIT_*` 代入の前置は不可）。`-C` の許可はグローバルの `safe.bareRepository=explicit` 設定に依存している。
- `SAFE_BASH_PATTERNS` は `auto-approve` の Layer 1 とは別集合であり、より広い範囲（git の書き込み系、`pnpm run`、`chezmoi apply` 等）をカバーする。PermissionRequest は本体が確認を出す場面でのみ走る層のため、PreToolUse の Layer 1 より広く設定している。
- allow しなかった理由は決定ログの `source` に記録する：`scan-demoted`（分割前のルールなら allow だった入力。他理由より優先）、`scan-null`（分割不能）、`scan-mismatch`（不一致の単純コマンドあり）、`scan-error`（例外）。
- 既知の限界：`SAFE_BASH_PATTERNS` は引数を検査しない（`git rebase`、`pnpm run`、`npm install` の postinstall、`chezmoi apply`、`mkdir` / `touch`）。`node --require=<file> --test` も通過する。`cd <dir>` 後の `pnpm test` は `<dir>` の `package.json` スクリプトを実行する。project-scope 判定は cwd 配下の `.sh` を引数検査なしで allow する。`/` を含まない `x.sh` は cwd のファイルとして判定するが、シェルは PATH から探索する（PATH に `.` がなければ実害はない）。Edit / Write のパス判定は cwd との前方一致であり `..` を正規化しない。

### 自動承認の hold（`lib/auto-approval-hold.ts`）

PreToolUse の `auto-approve`、PermissionRequest の 2a（`permission-auto-approve`）および 2b（`permission-llm-evaluator`）は、allow を返す直前に `assessAutoApprovalHold` で入力を検証する。hold 判定となった入力は allow せず、人間（または本体ルール）の判断へ委ねる。

- 設計方針：フックは本体の protected paths を緩和しない。本体が `ask` にするパス（`.git`、`.claude`、dot パス、`bunfig.toml`、chezmoi ソース内の git 設定等）をフックの allow で上書きしない。例外は実体を確認した linked worktree（`<repo>/.git/worktree/…`）内部のみで、そこでは `lib/write-protection.ts` の protected 名一覧（`CORE_PROTECTED_SOURCE` に出典と版を記載）で判定する。FS 失敗や解釈不能な入力は hold 側へ倒す。
- 1 と 2 の違い：PreToolUse と 2a では hold は allow を pass に落とすのみで deny / ask には触れない。2b では hold および `git` を名指すコマンドの skip は LLM を呼ばず、LLM の判定結果にかかわらず人間の確認へ残す。
- 決定ログの理由語彙（`decision` はいずれも `pass`）：`held: <理由>`（hold）、`skipped-llm: git-head` / `skipped-llm: git-env`（2b の skip）。2a で hold になった入力は通常の `uncertain`（`ask` 記録）と異なり `pass`（`held:`）として記録する。これは「人間に判断を残した」記録であり、`permission-analyzer` は allow 候補に含めない。
- Bash の判定：パース失敗、`$` / `` ` `` / `{` / `*` / `?` / `[` / `~` を含む語、`cd` / `pushd` / `popd`、短いオプションに連結したパス（`-o.claude/x`、`sed -i.bak` も含む）、書き込み先を実行時に決定するコマンド（`xargs`、`sh -c`、`eval`、action 付き `find`、エスケープ付き `printf` 等）、全文に dot パスの断片や protected 名が現れる形は hold とする。過剰に判定しても、本体の allow ルールが覆うコマンド（`Bash(git commit *)` 等）は確認なしで通過する。
- 書き込み系ツールは実際に書き込むフィールド（NotebookEdit は `notebook_path`、Edit / Write / MultiEdit は `file_path`）のみを参照する。他のパスキーが併用されている場合、`~` で始まる場合、相対パスの途中に `..` を含む場合は hold とする。
- Bash 判定はベストエフォートであり完全な境界ではない。字句判定はシェルの展開を追い切れず、レビューで新たなパターンが見つかり続ける。ルール追加は「フック固有の承認根拠から protected パスへの書き込みが自動承認される」と検証できた形に限定する。コマンド形式によらず書き込みを止める真の境界は OS サンドボックス（Claude Code の sandbox）である。dotfiles リポジトリでは作業自体（`chezmoi apply` によるホーム配布）がサンドボックスと競合するため、本リポジトリでは残余リスクを許容している。
- 残余リスク：
  - ラッパー越しに書き込み先を実行時決定するコマンド（`command sh -c …` 等）は、単純コマンド名のみを見る判定から漏れ得る（個別の形は未検証）。
  - インタプリタ（`python -c`、`node -e` 等）が実行時に文字列からパスを組み立てるケースは静的判定では見抜けない。防御できるのは本体の allow ルールが覆わない範囲に限られる。
  - 引用符で分割した `git`（`g''it`）は 2b の skip を抜けて LLM 評価に到達し得る（PreToolUse と 2a は `git` で始まる形のみ allow）。
  - `$`、`{`、`cd` を含む Bash は一律 hold となり、本体の allow ルールが覆わないものは確認が出る。
  - protected 名一覧にない機微な dot ディレクトリ（`~/.ssh` 等）でセッションを開始した場合、その内部の語には dot ルールが適用されない。

### 設定例

`.claude/settings.json`:

```json
{
  "permissions": {
    "allow": [
      "Bash(git status)",
      "Bash(git diff *)",
      "Bash(git log *)",
      "Bash(npm install *)",
      "Bash(pnpm install *)",
      "Edit(src/**)",
      "Read(**)"
    ],
    "deny": ["Bash(rm -rf *)", "Edit(.git/**)"]
  }
}
```

**注意**: パターン構文には `Bash(command *)` 形式を使用する。安全のため、`git *` や `npm *` のような広範なワイルドカードは避け、個別のサブコマンドを指定すること。

## 技術仕様

### 実行環境

- **Runtime**: Bun（推奨）または Node.js
- **Language**: TypeScript
- **Framework**: `cc-hooks-ts`（型安全な hook 定義）

### 依存関係管理

- **Package Manager**: bun
- **定義**: `~/.claude/package.json`（`~/.claude/` で `bun install`）

### Hook 設定

- **設定ファイル**: `~/.claude/settings.json` の `hooks`（chezmoi が分割設定から生成）
- **実行パス**: `{{ .chezmoi.homeDir }}/.claude/hooks/implementations/`

## テスト

```bash
# リポジトリルートから実行
bun run test        # unit テスト
bun run test:perf   # perf テスト
bun run test:heavy  # heavy テスト（git を起動するテストと負荷に弱いテスト）
bun run typecheck   # 型チェック
```

テストの書き方と構成は `tests/README_TESTING.md` を参照する。

## 開発

### 新しい Hook の追加

1. `implementations/` に TypeScript ファイルを作成する
2. `cc-hooks-ts` の `defineHook` を使用する
3. `.settings.hooks.json.tmpl` に設定を追加する
4. テストケースを `tests/unit/` に追加する

### 例: 新しい Hook 実装

```typescript
#!/usr/bin/env bun

import { defineHook } from "cc-hooks-ts";

export default defineHook({
  trigger: { PreToolUse: true },
  run: (context) => {
    const { tool_name, tool_input } = context.input;

    // validation logic here

    return context.success({
      messageForUser: "Hook executed successfully",
    });
  },
});
```

**注意**: `SessionStart` / `UserPromptSubmit` では `messageForUser` が `cc-hooks-ts` の `handleHookResult` に参照されず破棄される（この 2 イベントでは `additionalClaudeContext` のみが参照される）。これらのイベントでユーザーへ表示したい場合は `context.json({ event, output: { systemMessage } })` を使用する。`systemMessage` は UI に表示され Claude のモデル入力には入らない一方、`hookSpecificOutput.additionalContext` はモデル入力へ入る。

### hook 実装の落とし穴

- **`UserPromptSubmit` は subagent の完了通知でも発火する**: ユーザーの発言だけでなく、subagent の結果がメインループに届くたびにも実行される。「ユーザーが発言したらマーカーを削除する」設計にすると、subagent が残した状態をメインループが読む前に消してしまう。状態削除の契機は hook 自身が見届けられるイベント（AskUserQuestion の出力、Stop での差し戻し等）に置くこと。
- **コマンド失敗が `PostToolUseFailure` に来るとは限らない**: `git commit ...; git log` のように後続コマンドを繋ぐと終了コードは最後のコマンドのものになり、結果は `is_error: false` で `PostToolUse` に届く。失敗を検知する hook は `PostToolUseFailure` だけに頼らず、`PostToolUse` でも出力文言を確認する。

## ユーティリティ

### Hook telemetry

`~/.claude/settings.json` に登録される全 command hook は、chezmoi が `settings.json` を生成する段階（`run_onchange_update-settings-json.sh.tmpl` の jq マージ）で自動的に `hook-timer.sh` へラップされ、1 実行ごとの wall-clock 所要時間が `$CLAUDE_LOGS_DIR/hook-timing.jsonl`（既定 `~/.claude/logs/hook-timing.jsonl`）に 1 行 1 実行で追記される。テンプレート自体は変更しないため、新規フック追加時も自動的にラップされる。

Cursor CLI は Third-Party Imports 経由で同じ hooks を読み込むが、stdin 形式が Claude Code と異なる（`hook_event_name` が `preToolUse` などの camelCase、`cwd` / `session_id` / `transcript_path` 欠落、`Shell` ツール名）。`hook-timer.sh` は子プロセス起動前に `lib/normalize-hook-input.ts` で Claude 形式へ正規化する。Claude 本体のペイロードは無改変である。

記録する識別子は `session_id` / `tool_name` / `tool_use_id` / `source` / `prompt_id` の 5 つのみで、`source` と `prompt_id` は文字列のみ 64 文字で切り詰めて保持する（プロンプトやツール入出力は記録しない）。`source` の語彙はイベントごとに異なる（UserPromptSubmit は `user` / `schedule_wakeup` 等、SessionStart は `startup` / `resume` 等）ため、必ず `event` と組で解釈する。

計測対象は chezmoi が生成する `~/.claude/settings.json` の command hook のみであり、以下の 2 つは対象外である：

- **プラグインの `hooks/hooks.json`**（例：codex プラグインの SessionStart / SessionEnd / Stop）：`claude plugin` CLI が管理するキャッシュファイルであり、Claude Code のフック起動へ割り込む手段がない。遅延を疑う場合はトランスクリプト JSONL の `hook_success` attachment（`command` と `durationMs` を保持）で個別に確認する。**ただし `hook_success` は stdout/stderr が空でないフックしか記録されないため、記録がないことは高速であることを意味しない**。
- **プロジェクトの `.claude/settings.json`**：本リポジトリには `CLAUDE_CODE_REMOTE`（claude.ai/code の Web 環境）時のみ動作する SessionStart が 1 本あるが、その環境には `hook-timer.sh` が配備されない（配備は `chezmoi apply` による）ため、ラップするとフック自体が壊れる。

集計には `hook-timing` コマンド（`~/.local/bin/hook-timing`）を使用する：

```bash
hook-timing                          # 直近 24 時間
hook-timing --since 3d               # 直近 3 日
hook-timing --session <id前方一致>    # 特定セッションのみ
hook-timing --json                   # {byHook, blocking} を JSON で出力（jq での追加分析用）
```

出力は 2 つの表で構成される：

- **フック別**: label（`implementations/<name>.ts` から取得できない場合は `inline:` + コマンド先頭 40 文字）ごとの count / p50 / p95 / max / 合計 ms、および stderr 最大バイト数（出力肥大化の傾向を追う手がかり）。
- **イベント別のブロック時間**: 同一イベントのフックは並列実行されるため、1 回の発火でツール呼び出しが実際に待機した時間は、マッチした sync フックの duration の**最大値**（合計ではない）となる。この表の p50 / p95 / max はその最大値の分布、`topBottleneck` は最大値を最も多く占めたフックを示す。`async: true` のフックはツール呼び出しをブロックしないため対象外である。

## トラブルシューティング

### 実行エラー

1. プロジェクトルートから実行しているか確認する
2. 依存関係が正しくインストールされているか確認する
3. TypeScript の型エラーがないか確認する

### デバッグ

```bash
# 個別 hook の実行テスト
echo '{"tool_name": "Bash", "tool_input": {"command": "ls"}}' | bun implementations/auto-approve.ts

# 型チェック（TypeScript 7 native tsc。tsconfig.json 検出時はファイル直接指定不可のため引数なしで実行）
bunx tsc --noEmit
```
