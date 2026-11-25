# ADR-0015: Document Workflow の帳簿を機構側に移し、operator guide と機構仕様を分離する

## Status

accepted (2026-09-10)

`workflow.md` の上限（決定 7 の ≤12KB）は、ADR-0032 により 13KB に改訂された。

Decision 9 の自己延長段（周の round 数 3〜5）で着地の見込みがないときに人間に確認する経路は、ADR-0043 により改訂された（人間に確認せず、理由の種類を記録して延長する）。

Decision 9 の全体（ラウンド予算の段、自己延長、reframer による延長）は、ADR-0090 により置き換えられた（2026-11-15）。現在、レビューは 1 文書 1 round であり、次の round を起こせるのは人間が認めた `--extend` のみである。

## Context

Opus 5 を Document Workflow の下で動かすと、計画フェーズが総ターンの 70〜98% を占め、レビューが収束せず、必須 step が抜け、ゲートが閉じたまま固着するか逆に素通りする、という報告が続いた。2026-09-10 に `~/.claude/projects/**/*.jsonl` の 1,075 セッションを横断計測し、Opus 5 のメインループでワークフローが実働した 26 セッションを Fable 5 の 2 セッションと比較した。観測された失敗は 8 パターンに分かれる（`git show 52dc6fd447:docs/plans/document-workflow-overhaul/research.md` §2）。

- 環境固有（Fable でも同率以上）: 「〜します」と宣言してツールを呼ばずにターンを閉じる（8/12 セッション、ユーザー催促 24 回）、レビュー非収束と文書肥大（hook 1 本の修正で計画文書 448KB、Round 11）、hook 出力の再注入（`plan-review-automation` が 1 セッションで 439 回 ≈ 150k tokens 出力された一方、実レビューは 35 回）
- Opus 5 固有: plan/spec を `python3 - <<'PY'` で書き換える強い選好がある（plan 編集の 13〜86%、Fable は 0〜7%）。これが `Write|Edit|NotebookEdit` にしか掛からない PostToolUse hook 群と、固定コマンド列しか見ない guard の Bash 分類器に噛み合い、「文書を書くとレビュー自動化が発火せず、実装は逆に素通りする」双方向の破綻を生んでいた。さらに deny 文は固定文で原因を示さず、ハイフン 1 つの書式差で数日固着した例もあった

根本原因は次の 2 点である。第 1 に、ADR-0001〜0013 で機構が積層的に追加される中で、hash 転記・marker 記入・Reviewer Outputs・triage marker・Executive Summary といった帳簿管理をモデルの手作業に載せ続けた。第 2 に、常時ロードされる `workflow.md`（36KB）の大半がモデルの行動指示ではなく機構仕様になっていた。各コンポーネントは `empirical-prompt-tuning` で個別に収束判定されていたが、繰り返し・逸脱の系列（同じ hook 出力を 185 回受け取る、Bash で編集する、deny が 3 連続する）は評価対象外だった。

## Decision

設計の全文は `git show 52dc6fd447:docs/plans/document-workflow-overhaul/spec.md`（K1〜K10）にある。ここでは決定の骨子を記す。

### 1. 帳簿は `workflow-cli` が書き、reviewer の実行は台帳で裏付ける（K5）

`workflow-cli {status,round,stamp,triage}` が Review Status 行・auto-review marker（hash / design-hash / parent-spec-hash）・`## Reviewer Outputs (Round N)` 骨格・intent-triage marker を書き込む。モデルは hash を転記しない。`stamp` は `reviewer-run-recorder`（PostToolUse `Agent`）が `<wfDir>/reviewer-runs.log` に記録した必須 reviewer の起動証跡が揃わない場合、非 0 で終了する。CLI は Approval 行に触れる変更を拒否する（承認は人間のみという ADR-0001 の原則は不変である）。

### 2. 文書変更の検知は tool 経路でなく内容 hash で行う（K1）

`workflow-bash-sync`（PostToolUse `Bash`）が wfDir 内の spec.md / plan.md / plan-N.md の hash を per-doc cache と比較し、変化した文書に対して `plan-review-automation` と同じ推奨を出力する。判定の実体は 1 箇所にまとめ、両 hook が同じ判定を呼ぶ。subagent 由来の Bash（`agent_id` あり）は早期 return する。実測で subagent Bash は親の 4 倍発火しており、このゲートがないと 79s/セッションの追加コストになる。

### 3. gate 閉時の書換は tripwire で事後検知し、インタプリタ書込は狭い条件で事前 deny する（K2/K3）

承認前に repo 内ファイルが変わると、`workflow-bash-sync` が `git status` の rolling baseline 差分で検知し、`off-plan-writes.log` に記録して通知する（200ms 予算。超過した場合は `.tripwire-disabled` を残して一度だけ通知する）。加えて `python|node|bun|deno` の inline script に書き込み指標があり、書き込み先が scratch root 外か証明不能な場合は guard が保守的に deny する。scratch root の判定は segment 境界比較で行い、wfDir 内パスは scratch から除外する（台帳を最安の unblock 手段として書き換えさせないためである）。

### 4. deny は診断にし、判定 regex と hash 正規化は変えない（K4）

deny 理由を「どの条件が不成立か・見つかった status 行・期待する厳密形・次の 1 手」に置き換える。診断ロジックは guard と `workflow-cli status` が共有する。ハイフン欠落などの近似行は寛容 regex で**表示専用**に拾い、判定用の厳密 regex と hash の正規化は一切変更しない。

### 5. レビュー推奨は (文書, round) ごとに 1 回、以後は pointer。round ≥ 2 は差分で再レビューする（K6/K10）

推奨全文は文書の `## Reviewer Outputs (Round N)` 数が cache の記録を超えた最初の変更でのみ出力し、それ以外は ≤160B の pointer とする。`spec-plan-self-audit` と `spec-plan-placeholder-scan` は「書き込み後の文書が complete かつ hash が変わった」場合のみ発火する。

round ≥ 2 の再実行対象は、`logic-validator` + 前 round で非 pass の reviewer + 前 round にいなかった必須 reviewer とし、推奨・`round` 骨格・`stamp` が同じ判定を共有する。残りの reviewer は骨格に `pass (carried from Round N)` と記載する。前 round がない・verdict が空欄・blocker がある・`round --full` のいずれかに該当する場合は全員対象に戻す。`stamp` が要求するのは再実行対象のうち必須 reviewer の分のみとし、内容選定 reviewer は推奨するものの必須にはしない（差分 round が full round より厳しくならないようにするためである）。

### 6. 宣言だけで止まる Stop を差し戻す（K7）

`resume-incomplete-work` に分岐を追加し、wfDir に research.md があり、かつ最終行が宣言語尾で人間待ちの語を含まない場合、既存の持続カウンタ（上限 2）の範囲で `decision: block` する。

### 7. `workflow.md` を operator guide に絞り、機構仕様を skill に分離する（K8/K9）

`~/.claude/rules/workflow.md` は、モデルが行動する順に沿った ≤12KB のガイドへ書き直す。SSoT marker 区間（`<!-- ssot:*-reviewers:start/end -->`）は残し、drift テストを維持する。hash 3 種の意味・DOCUMENT_WORKFLOW_DIR 引き継ぎ・S3 移行手順・carry-forward の責務分離・mechanical-lane 4 条件・ISO 25010 ガイド・`workflow-cli` 仕様は `.skills/document-workflow-reference/SKILL.md` へ分離する。

ADR-0005/0006/0009 由来の不変条件テストは、機構が文書化され発見可能であることを守るものなので、参照先をスキルへ向け直した。verdict 語彙は `pass/needs-work/blocker` に統一し、内部設計コードの hook 出力への漏れを除去した。reviewer のカタログはローカル agent 定義を持つものに限定する（定義のない performance / code-simplicity は、観点が不要と判断したのではなく除外した。戻す場合は agent 定義を先に作成する）。

### 8. 本 ADR の位置づけ

ADR-0001（human-only approval、hook enforcement）、ADR-0003（enforce 既定）、ADR-0006（二層 hash 連鎖）、ADR-0009（mechanical-lane は amendment）、ADR-0013（wfDir は session_id 導出）はいずれも維持する。本 ADR はそれらの上に「帳簿と検知を機構側へ移す」層を追加する amendment であり、supersede しない。`docs/plans/workflow-guard-followups.md` の課題 A/B/D は tripwire と Bash 対称化で事後検知の対象となり、課題 D（Bash 経由の spec/plan 編集が hook を迂回する問題）は解消した。

### 9. ラウンド予算は機構が数え、延長の承認者ごとに段階を分ける

周（最後の `verdict=pass` marker からカウントしたラウンド）のラウンド数によって段階を決める。0〜2 は制限なし、3〜5 はモデル判断の `--self-extend`、6〜8 は reframer 判断の `--reframer-extend`、9 以上は人間の `--extend` のみとし、`round` は段階を超えると拒否する。周の起点は `stamp` が marker に書く `round=N` であり、承認後の再レビューは新しい周になる。6 と 9 は予算 3 の刻みに揃えた設計値であり、収束分析に基づく値ではない。延長は `round-extensions.log` に承認者列（`human` / `self` / `reframer`）つきで記録し、`--extend` は「人間の指示」の意味のまま残す。

- 「着地見込み」（blocker なし / Key Decisions を変えずに修正できる / 指摘が狭まっている）はプロンプト上の基準とし、機械判定しない。機械的に拒否するのは `--self-extend` / `--reframer-extend` と `--full` の併用のみである。
- 6 round で着地しない周は、問題の変形を選択肢に含めた検討を `review-reframer`（上位モデル、frontmatter の `model:` 1 行でのみ指定）に任せる。Agent ツールの引数や CLI のフラグ・案内文にモデル名は書かない。reframer の推奨が (b) 変形 / (c) 現状で承認 / (d) 取り下げの場合は、スコープ・承認・オーダーそのものに関わるため、モデルも reframer も選ばず人間へ回す。周内の相談は 1 回とする。
- reframer の結果は文書外の `<wfDir>/reframer-review.<doc>` に記録する。文書内の節にすると `stamp` 後の追記で文書 hash が変わり、hash の正規化に節の除去を追加する必要が生じるためである。
- `--reframer-extend` は、記録ファイルの最後の節と、`reviewer-run-recorder` が記録した `review-reframer` の起動記録で裏付ける。
- plan.md / plan-N.md の `## Files` が prose のみの場合、full round の推奨に追加 reviewer を付けない。必須 reviewer の構成と差分再レビューのルールは変えない。

## 却下した代替案

- **状態を文書外の JSON に移す白紙案**（K5）: guard の判定・テスト・進行中成果物が文書内 marker を読む前提であり、全経路の書き換えになる。marker を CLI が書けば転記ミスは消えるため、白紙案の利益はほぼ得られる。
- **既存の PostToolUse Bash hook（`command-logger` 等）に fold する**（K1）: それらは `async: true` であり、`additionalContext` を運べない。
- **書き込み先が証明できない限り deny**（K3）: 解析用スクリプトを誤 deny し、deny を誤読して言い換え再送する失敗（P4）を再生産する。narrow な事前 deny と tripwire の二層で取りこぼしを拾う。
- **`Review Status` を hash の正規化対象に加える**（K4）: 既承認文書の hash が動き、旧 normalizer で承認済みの進行中成果物が自己ロックする（S3 型移行が必要になる）。
- **`Plan Status` でレビュー推奨をゲートする**（K6）: 実測では complete 化がセッションの 5% 時点で起きており、以後の 95% で節約効果がゼロだった。
- **`stamp` の Round 1 baseline に wfDir の mtime を使う**: cache / baseline / 台帳自身の書き込みで mtime が前進し、直前の正当な reviewer 実行を弾く。そのため session 全体の窓とした。
- **追加 reviewer の blocker で全員再実行に戻す**（予算）: 1 ラウンドあたりの reviewer を減らす方向であり、「ラウンド数を減らす」こととは軸が異なる。
- **予算を 9 に上げて文言だけで運用する / reframer 判断の延長に上限を設けない**: 前者は延長の事実も承認者も残らず、文言だけの予算は 3/9 文書で破られていた。後者はモデル / reframer の判断だけで回り続ける経路に歯止めがなくなる。
- **Agent ツールの `model` 引数でモデルを指定する**: モデル名が各所に散らばる。
- **非 pass 数で収束を測る**: 差分再レビューでは数が構造的に減るため、計器として粗い。

## Consequences

- モデルは hash を転記せずに済み、deny の原因と次の 1 手を読めるようになる。Bash で文書を書いてもレビュー自動化が動作し、reviewer 未起動のまま pass を書けない。推奨の再注入は約 87% 減る見込みである。
- **受容したリスク**:
  - `Approval Status: approved` の書き込みはプロンプト統制のままとする（研究で自己承認 0/20、単一ユーザー環境）。
  - reviewer 台帳は session 単位であり文書単位ではない（過剰許容側の fail-open。再評価トリガーは「台帳通過後に無関係文書へ verdict が付いた事例 1 件」）。
  - tripwire は ignore 済みパス・repo 外・nested repo・`git` 不在が盲点である（主ゲートは guard）。
- carried の再検証は機械判定しない。Key Decisions や白紙案を変える修正で `--full` を使うかは operator の規律に任せ、回帰の見張りとして `logic-validator` を毎 round 実行する。
- `stop-reflection` の `messageForUser` は Stop での到達先を実機確認するまで変更しない。intent-triage marker の guard 必須化は warn 表示に留め、deny 昇格の再評価トリガーは「warn 後に triage なしで承認へ進んだ事例 2 件」とする。
- **ラウンド予算の受容した限界（重要度順）**:
  1. 人間抜きで Round 7〜9 を進める根拠は記録ファイルと起動記録だが、記録ファイルはメインループが書く。推奨の書き換え、空に近い入力での起動、別文書向けの起動、節の書き直し、台帳の偽造は検知できない。承認依頼の Executive Summary に記録ファイルのパスと要約を載せることを必須とし、人間の確認経路とする。
  2. `human` 行は人間の承認を証明しない。`stamp --verdict pass` は各 reviewer の verdict 行と突き合わせないため偽の pass はありうるが、レビューを打ち切って人間の承認に回す向きに働くため、「人間に見せずに回り続ける」経路にはならない。
  3. 着地見込みの判定は機械検証しない。
  4. reason 形式の確認は目視とする。
  5. Round 7〜9 は「Fable が判断するならさらにセルフエクステンドを選んでも良い」というユーザー指示を、続行の判断に限って reframer に委ねると解釈したものであり、当初のオーダー本文「6 ラウンドまで」を超える。
  6. 上位モデルを当てる効果は未検証である。理由の主軸はユーザー指示と、6 round の修正に引きずられない新しいコンテキストで枠組みを見直させる点にある。
- **ラウンド予算の再評価トリガー**（周は到達した最大の段階で 1 つに分類する）:
  - 自己延長止まりの周が Round 6 までに pass せず reframer に回った例が 2 件（自己延長の上限を見直す）
  - reframer 判断の周が Round 9 までに pass しなかった例が 2 件（reframer 判断の延長をやめるか上限を見直す）
  - 人間の指示に対応しない reason が 1 件、または非 pass が残るのに pass marker が付いた事例が 1 件
  - reason 形式を外れた例が 1 件（形式の機械検査を導入する）
  - reframer を起動できず人間に回った例が 2 件（エージェント定義のモデル指定を見直す）
  - 記録ファイルと reframer の出力が食い違った例が 1 件（`--reframer-extend` を廃止する）
  - 正当な記録があるのに `--reframer-extend` が拒否された例が 2 件（検査を減らす）
- reviewer 台帳は記録された `subagent_type` の plugin 名前空間を外して照合するため、同名の plugin agent の実行も当該 reviewer としてカウントする（受容した挙動。完全一致にすると `stamp` にも影響する）。

## Amendments

### 2026-09-24: 差分再レビューを機構に揃える

K6 は「round ≥ 2 は前 round で非 pass の reviewer だけ再確認」と定めていたが、K5 の `stamp` は毎 round 必須 reviewer 全員の証跡を要求し、推奨テキストも「ALL を並列実行」と指示していたため、毎 round 全員が実行されていた（CPK-C108 の 1 文書で 6 round、reviewer 延べ約 40 回。Round 4〜6 はいずれも 7 名中 needs-work が 1 名以下だった）。推奨・骨格・`stamp` が同じ判定を共有する形に揃えた。変更後の決定は Decision 5 にある。

### 2026-09-28: ラウンド予算を機構に移し、prose 変更では追加レビュアーを付けない

差分再レビューの導入後も検証フェーズは長かった。reviewer 台帳のある 7 セッション・9 文書を調べたところ、新しい実質指摘があった文書の割合は Round 1 で 8/8、Round 2 で 5/8、Round 3 で 3/7、Round 4 以降で 0/4 だった。K6 の「Round 3 で未収束なら人間へエスカレーション」は推奨文の文言のみで、3/9 文書が Round 4 以降に進んでいた。reviewer は全員 sonnet で、reviewer の入力トークンはセッション総コストの概ね 12〜27% にとどまり、支配変数はラウンド数だった。

また追加 reviewer が本文のキーワード 1 つで選ばれ、`SKILL.md` を 1 ファイル修正するだけの plan にも architecture / security / resilience が推奨されていた。ラウンド数の機構化は Decision 9 の段階に引き継がれ、`## Files` が prose のみなら追加 reviewer を付けないルールと、ローカル agent に置き換えたカタログは Decision 5・7 にある。

### 2026-10-01: 自己延長を Round 6 まで、reframer 判断の延長を Round 9 まで認め、問題変形は人間に回す

予算 3 を超えるたびに人間の許可を待つと、着地寸前の周でも停止してしまう。ユーザーの判断として、着地見込みがあればモデルが Round 6 まで自分で延長してよく、それでも着地しなければ問題の変形を選択肢に含めた検討を上位モデルのサブエージェントに任せ、その判断が「現在の枠組みのまま続行」なら Round 9 まで延長してよいとした。上記の観測「Round 4 以降で新しい実質指摘があった文書は 0/4」は把握したうえで、その逆向きに上限を広げている。標本は 4 と小さいため、Consequences の再評価トリガーで観測する。段階と記録の仕組みは Decision 9 にある。

## References

- `git show 52dc6fd447:docs/plans/document-workflow-overhaul/research.md` — 失敗パターン P1〜P8 と根本原因
- `git show 52dc6fd447:docs/plans/document-workflow-overhaul/spec.md` — K1〜K10、Risks
- `git show 52dc6fd447:docs/plans/workflow-review-budget/` — ラウンド予算の観測（集計レポートを含む）
- `git show 52dc6fd447:docs/plans/round-budget-reframer/` — 段階的延長と reframer の計画
- `docs/plans/workflow-guard-followups.md` — 課題 A/B/D の扱い
- `docs/decisions/0001-document-workflow.md`, `0006-document-workflow-two-layer.md`, `0013-workflow-dir-session-derivation.md`
