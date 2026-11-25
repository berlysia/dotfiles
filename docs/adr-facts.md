# ADR の外部の事実

ADR-0001〜0094 のそれぞれについて、外部の事実と、それが支える決定、根拠の文を並べた索引である。ADR を読むときは、該当の節から読み始める。

外部の事実は、作業者が 1 人では変えられない事柄である（`.skills/adr-session/references/adr-authoring.md` の ADR-F1）。種別は次の 5 つに分ける。

- 契約: 他者に公開した契約（API、他者が読むファイル形式、CLI のフラグ、外部に公開する宛先）
- 合意: 他者との合意（チームの決定、利用者が述べた要件・立場・決定）
- 保全・セキュリティ: データの保全とセキュリティの要件
- ツールの挙動: 作業者の外にあるツールやサービスの観察した挙動
- 計測: 測った事実

外部の事実は拘束として扱い、まだ成り立つかを確かめる。それ以外の決定は、その時点の選択であり、目標に合わなければ理由を commit の本文に書いて覆してよい。

この索引は、外部の事実を先に示す手がかりであり、拘束かどうかを決めるものではない。拘束かどうかは、索引に載っているかでなく、事実の性質で決まる。索引に無い外部の事実を ADR の本文で見つけたら、拘束として扱い、この索引に足す。仕分けで迷った事柄は外部の事実として載せたので、載っている項目にも、本文を読むと選択にあたるものがありうる。

各項目の書き方は次のとおりである。引用は ADR の本文の 1 行からの逐語で、`tests/adr-facts.test.mjs` が本文との一致を確かめる。

- `- <種別>: <事実>。支える決定: <K の番号、見出し、項番、または Decision 全体>`
- `  - 引用: 「<ADR の本文からの逐語>」`

ADR-0095 以降は外部の事実だけを書くので（ADR-F2）、この索引に載せない。

## 0001-document-workflow.md

- ツールの挙動: Plan Mode は ExitPlanMode のときに一度しか検証できず、読み取り専用である。支える決定: Decision 全体
  - 引用: 「Claude CodeのPlan ModeはExitPlanMode時に一度しか検証できず」
  - 引用: 「Plan Modeは読み取り専用の制約がありDocument Workflow成果物の作成自体ができなかった」

## 0002-hooks-typescript-bun.md

- ツールの挙動: Claude Code の hook は shell コマンドとして実行される。支える決定: Decision 全体
  - 引用: 「Claude Code hooksはshellコマンドとして実行される。」

## 0003-document-workflow-enforce.md

- ツールの挙動: warn-only 期間の `[would-block]` は stderr にしか出ず、ログに残らなかったため、事後の分析ができなかった。支える決定: Decision 全体
  - 引用: 「warn-only 期間の `[would-block]` は stderr にしか出ず、ログに残らなかった」
- ツールの挙動: pin 起動していないセッションでは、guard が無言で skip していた。支える決定: Decision 全体
  - 引用: 「pin 起動していないセッションでは guard が無言で skip していた」
- ツールの挙動: Document Workflow Guard は Write、Edit、Bash の呼び出しを横取りし、plan 承認前の実装を防ぐ。支える決定: Decision 全体
  - 引用: 「guard は Write/Edit/Bash の呼び出しを横取りして、plan 承認前の実装を防ぐ。」

## 0004-greenfield-perspective-reviewer.md

- ツールの挙動: Claude が plan を立てると、既存コード構造を不変前提とする incremental bias に陥る傾向が観察された。支える決定: Decision の 1、Decision の 2
  - 引用: 「既存コード構造を不変前提として「ここに何を足すか」を書く incremental bias に陥る傾向が観察された」
- 計測: 常時必須レビュアーを 3 名から 4 名にすると、並列サブエージェントのトークンコストが約 33% 増える。支える決定: Decision の 2
  - 引用: 「並列サブエージェントのトークンコストが約 33% 増（3→4 名）」
- ツールの挙動: 既存の常時必須・追加レビュアーは、計画が小さすぎないかを能動的に問う者を含んでいなかった。支える決定: Decision 全体
  - 引用: 「7 名すべてが「過剰さ・軸ズレ・無根拠を警戒する」方向で、**「現計画が小さすぎないか」を能動的に問う者がいない**。」

## 0005-always-on-reviewers-ssot.md

- 計測: 常時必須レビュアーのリストは、当時 4 か所に重複していた。支える決定: Decision 全体
  - 引用: 「リスト（slug 4 件）が 4 箇所に重複している事実が顕在化した。」

## 0006-document-workflow-two-layer.md

- ツールの挙動: plan.md の hash が変わると、設計判断が変わらなくても全レビューが再実行されていた。支える決定: Decision 全体
  - 引用: 「実行手順を差し替えると plan.md 全体の hash が無効化され、全レビューが再走する」
- ツールの挙動: 1 つの plan に複数モジュールの実装計画が混在すると、各モジュールを独立にレビュー・承認・実装できなかった。支える決定: Decision 全体
  - 引用: 「1 plan で複数モジュールの実装計画が混在すると、各モジュールを独立にレビュー・承認・実装できない」
- ツールの挙動: obra/superpowers は brainstorming、writing-plans、executing-plans の三層スキル構造を持つ。支える決定: Decision 全体
  - 引用: 「obra/superpowers の brainstorming → writing-plans → executing-plans 三層スキル構造」

## 0007-superpowers-process-discipline.md

- ツールの挙動: obra/superpowers の brainstorming スキルから、No Placeholders、Spec Self-Review、一問一答の 3 つの規律が特定された。支える決定: Decision 全体
  - 引用: 「obra/superpowers の brainstorming スキルから盗む P0 規律を 3 件特定した」

## 0008-document-workflow-feedback.md

- 計測: 16 セッション分の lessons-learned.md の中身は、同じ文書の Reviewer Outputs にある主指摘の写しで、編集のたびに最大 200 行を二重に注入していた。支える決定: Deferred-7、Amendments
  - 引用: 「16 セッション分の lessons-learned.md を確認すると、中身は同じ文書の `## Reviewer Outputs (Round N)` にある主指摘の写しで、spec/plan を編集するたびに最大 200 行を二重に注入していた」
- 合意: my-secretary セッションのフィードバックは 13 件の提案を含み、そのうち 7 件が採用された。支える決定: Decision 全体
  - 引用: 「提案された 13 件 (P1〜P13) のうち、7 件 (P1 / P3 / P9 / P10 / P12 軽量パス MVP / P13 + plan-1 T1〜T9 / plan-2 T1〜T3) を採用して実装した。」

## 0009-document-workflow-mechanical-lane.md

- 合意: 利用者の禁則「安全機構の一方的弱体化」があり、ADR の差し戻しから decision-quality / greenfield 精査を外す案はこれに抵触する。支える決定: 却下した代替案（Option C）
  - 引用: 「ユーザー禁則「安全機構の一方的弱体化」に抵触する」
- ツールの挙動: 既存の routing では、機械的な変更も複数判断として二層化され、最大 12 人のレビュアーと人間承認 2 ゲートを要する場合があった。支える決定: Decision 全体
  - 引用: 「その結果、最大 12 レビュアーの起動、人間承認 2 ゲート、プロトコル自己誘発の再発火を招く。」
- ツールの挙動: mechanical-lane の分類は hook から観測できず、誤分類を防ぐ guard のバックストップはない。支える決定: K6
  - 引用: 「レーン分類は人間/Claude の routing 表参照で決まり hook には観測されない」

## 0010-context-md-mechanism.md

- 合意: dotfiles の責務は環境を提供する層であり、各プロジェクトのファイル構造に侵入してはならない。支える決定: K1、K5
  - 引用: 「dotfiles の責務は「環境を提供する」層であり、各プロジェクトのファイル構造に侵入してはならない」
  - 引用: 「各プロジェクト側に commit 対象ファイルや CI ルールを要求してはならない」
- ツールの挙動: CLAUDE.md の `@path` は Claude Code が読み込み時に自動展開するが、CONTEXT.md 内の `@path` にはその機構は適用されない。支える決定: K2
  - 引用: 「CLAUDE.md の `@path` は Claude Code が読み込み時に自動展開する system 機構。」
- ツールの挙動: `.tmp/` は gitignore の対象なので、symlink は clone や worktree を作るたびに無くなる。支える決定: 追記（2026-11-12）
  - 引用: 「`.tmp/` は gitignore の対象なので、symlink は clone や worktree を作るたびに無くなる」
- 合意: CONTEXT.md が無いプロジェクトでも従来どおり動くことが要件とされた。支える決定: K3
  - 引用: 「CONTEXT.md 不在のプロジェクトでも従来通り動作 (degraded mode 必須)」
- 合意: 初期版は軽量にし、skill、hook、検出機構、規約の SSoT 化は後続に defer することが要件とされた。支える決定: K6
  - 引用: 「軽量 MVP 重視、重い投資 (skill / hook / 検出機構 / 規約 SSoT 化) は subsequent ADR に defer」
- ツールの挙動: GC は `.tmp` 配下のセッション用ディレクトリだけを対象とし、7 日を超えたものを消す。支える決定: K4
  - 引用: 「GC の対象は `.tmp` 配下のセッション用ディレクトリだけで、7 日を超えたものを消す。」
- 計測: 2026-11-12 に相対パスを誤り、自分自身を指す symlink ができた。支える決定: 追記（2026-11-12）
  - 引用: 「2026-11-12 には相対パスを誤り、自分自身を指す symlink ができた」

## 0011-autonomous-lane-charter.md

- 合意: 利用者は、自律レーンの住所を CI/cron（出力は PR、無人実行、有人 review 強制）とし、まず Document Workflow で設計すると確定した。支える決定: K1、K2
  - 引用: 「セッション内でユーザーが「自律レーンの住所 = CI/cron（出力=PR、無人実行・有人 review 強制）」「まず DW で設計」を確定した」
- ツールの挙動: `document-workflow-guard` はローカル fs 基準で動き、CI を管轄しない。支える決定: K1、K2
  - 引用: 「guard はローカル fs 基準で CI を管轄しない」
- ツールの挙動: CI の `permissions:` と `--allowed-tools` の範囲でも `gh pr merge` は技術的に実行可能である。支える決定: K4
  - 引用: 「`permissions:` と `--allowed-tools` の範囲で `gh pr merge` は技術的に実行可能」
- 保全・セキュリティ: author allowlist は PR を誰が開いたかしか証明せず、agent が処理するコンテンツの安全性は保証しない。支える決定: K2、Consequences の Named invariant
  - 引用: 「author allowlist は「誰が PR を開いたか」しか証明せず、agent が処理するコンテンツの安全性は保証しない」
- 合意: 利用者は、大方針を Document Workflow で指揮し、軽い作業は自律実行する方向を求めた。支える決定: Decision 1、K2
  - 引用: 「大方針は DW で直接指揮、どうでもいいものはガンガン自律的に、とかできないもんかな」

## 0012-berlysia-writing-hub-skill.md

- 保全・セキュリティ: 未公開稿の断片が `~/.codex/skills/` へ同期される経路を作らないよう、原稿本文を引用しない。支える決定: K3、K10
  - 引用: 「未公開稿の断片が `~/.codex/skills/` へ同期される経路を作らないための制限」
- 保全・セキュリティ: 公開リポジトリ側のスキルを private のために書き換えると、private の都合が公開物へ漏れる。支える決定: K6
  - 引用: 「ハブ（private）のために公開側を書き換えると private の都合が公開物へ漏れる」
- 計測: ADR の 8 字以下 2.6% と規範文書の 29.4% は、どちらも analysis の基準 11.0% から外れる。支える決定: K1
  - 引用: 「ADR の 8 字以下 2.6% と規範文書の 29.4% はどちらも `analysis` の基準 11.0% から外れる」
- 計測: 許可リスト事故で「こしらえる」が草稿で 5 箇所まで増殖し、自己増殖で節題の型が第三部で著者本文の 2.4 倍の密度になった。支える決定: K3、K5、K8
  - 引用: 「草稿で「こしらえる」が 5 箇所まで増殖した」
  - 引用: 「第三部で著者本文の 2.4 倍の密度になった」
- 計測: CPK-C108 の `notes/prose-style.md` は 470 行あった。支える決定: K3
  - 引用: 「`notes/prose-style.md`（470 行）に、実測ベースの文体規範が蓄積されていた。」

## 0013-workflow-dir-session-derivation.md

- ツールの挙動: `CLAUDE_ENV_FILE` は Bash ツールの実行環境にしか届かず、PreToolUse hook には届かない。支える決定: Decision 全体、Decision の 2
  - 引用: 「`CLAUDE_ENV_FILE` は Bash ツールの実行環境にしか届かない。」
  - 引用: 「PreToolUse hook は起動済みの Claude Code プロセスから env を継承するだけなので」
- ツールの挙動: Claude Code は hook の stderr をユーザーにもモデルにも見せない。支える決定: Decision の 4
  - 引用: 「Claude Code は hook の stderr をユーザーにもモデルにも見せないため」
- ツールの挙動: hook は PreToolUse ごとに新しいプロセスとして spawn され、入力には session_id と cwd が常に含まれる。支える決定: Decision 全体、Decision の 1
  - 引用: 「hook は PreToolUse ごとに新しいプロセスとして spawn され、その入力には `session_id` と cwd が常に含まれる」
- 計測: 2026-07-28 以降のどのセッションでも guard は一度も deny していない。支える決定: Decision 全体
  - 引用: 「実測では 2026-07-28 以降のどのセッションでも guard は一度も deny していない」
- ツールの挙動: POSIX の `ln` は LINKNAME が既存ディレクトリならその中にリンクを作るため、`.tmp/sessions` が実ディレクトリなら kill-switch にならない。支える決定: Consequences の 3
  - 引用: 「POSIX の `ln` は LINKNAME が既存ディレクトリならその」
- 保全・セキュリティ: sessions root 配下の空ディレクトリを指す env pin は採用され、guard を無言で通す経路が残る。支える決定: Decision 2
  - 引用: 「sessions root 配下の空ディレクトリ (decoy) を指す pin は `source: "env"` として**採用され**」

## 0014-hook-deps-install-phase.md

- ツールの挙動: chezmoi は source state の全エントリを target path の ASCII 順で適用し、`.chezmoiscripts/` 配下のスクリプトは `~/.claude/` 配下より必ず先に走る。支える決定: KD1-KD3
  - 引用: 「chezmoi は source state の全エントリを**target path の ASCII 順**で適用する」
  - 引用: 「`.chezmoiscripts/` 配下のスクリプトは `~/.claude/` 配下のどのファイルよりも必ず先に走る」
- ツールの挙動: `run_after_` は全 target 配置後に走ることが保証されている。支える決定: KD1-KD3
  - 引用: 「`run_after_` は全 target 配置後に走ることが保証されている相であり」
- ツールの挙動: `run_after_` フェーズは非ゼロ終了したスクリプトがあると、それ以降の `run_after_` スクリプトを実行しない。支える決定: KD4
  - 引用: 「`run_after_` フェーズは非ゼロ終了したスクリプトがあると、それ以降の `run_after_` スクリプトを一切実行しない」
- ツールの挙動: bun は `bunfig.toml` を呼び出し時の cwd からしか読まず、親ディレクトリを探索しない。支える決定: 3（D2/C2）
  - 引用: 「bun は `bunfig.toml` を**呼び出し時の cwd からしか読まず、親ディレクトリを探索しない**ことを実測で確認した」
- ツールの挙動: bun 1.4.0 の `minimumReleaseAge` は exact pin されたバージョンも拒否し、`bun.lock` に記録済みのバージョンは素通りする。支える決定: 3（D2/C2）
  - 引用: 「bun 1.4.0 で実測したところ、`minimumReleaseAge` は exact pin されたバージョンも拒否し」
- 計測: 定常状態の `chezmoi apply` に約 80-90ms が加わり、`bun install` 自体は約 12ms である。支える決定: KD1-KD3
  - 引用: 「定常状態の `chezmoi apply` に約 80-90ms が新たに加わる」
- 計測: リポジトリルートの `node_modules` は 7.5G で dev tooling 一式を含む。支える決定: KD6（却下した代替案）
  - 引用: 「リポジトリルートの `node_modules` は 7.5G で dev tooling 一式を含み」
- 計測: 2026-09-05 の `chezmoi apply` では package.json が更新されても `~/.claude/node_modules` は古いままだった。支える決定: Decision 1
  - 引用: 「`~/.claude/package.json` は新しい内容に更新されている一方で、`node_modules` は古いまま」
- 保全・セキュリティ: `--ignore-scripts` も `trustedDependencies` も無く、postinstall スクリプトは無制限のままだった。支える決定: Decision 3
  - 引用: 「`--ignore-scripts` も `trustedDependencies` の指定もリポジトリ内のどこにも存在せず」
- ツールの挙動: Windows では symlink 作成に昇格が必要になる場合がある。支える決定: 却下した代替案
  - 引用: 「Windows では symlink 作成に昇格が必要になり得る。」

## 0015-document-workflow-operator-ergonomics.md

- 計測: 1,075 セッションを横断計測し、Opus 5 で実働した 26 セッションを Fable 5 の 2 セッションと比較した。支える決定: Decision 全体
  - 引用: 「1,075 セッションを横断計測し、Opus 5 main loop でワークフローが実働した 26 セッションを Fable 5 の 2 セッションと比較した」
- ツールの挙動: Opus 5 は plan/spec を `python3 - <<'PY'` で書き換える強い選好を持ち、`Write|Edit|NotebookEdit` にしか掛からない PostToolUse hook 群と噛み合わない。支える決定: Decision の 2、Decision の 3
  - 引用: 「plan/spec を `python3 - <<'PY'` で書き換える強い選好（plan 編集の 13〜86%、Fable は 0〜7%）」
  - 引用: 「`Write|Edit|NotebookEdit` にしか掛からない PostToolUse hook 群」
- 計測: `plan-review-automation` の出力が 1 セッションで 439 回再注入され、約 150k tokens だった。支える決定: Decision の 5
  - 引用: 「`plan-review-automation` が 1 セッション 439 回 ≈ 150k tokens、実レビューは 35 回」
- 計測: subagent の Bash は親の 4 倍発火し、gate が無いと 79s/セッションの追加コストになる。支える決定: Decision の 2
  - 引用: 「実測で subagent Bash は親の 4 倍発火しており、この gate が無いと 79s/セッションの追加コストになる」
- ツールの挙動: 既存の PostToolUse Bash hook（`command-logger` 等）は `async: true` で `additionalContext` を運べない。支える決定: Decision の 2（却下した代替案）
  - 引用: 「それらは `async: true` で `additionalContext` を運べない」
- 計測: CPK-C108 の 1 文書で 6 round、reviewer 延べ約 40 回が回った。支える決定: Decision の 5、Amendments（2026-09-24）
  - 引用: 「CPK-C108 の 1 文書で 6 round、reviewer 延べ約 40 回」
- 計測: 新しい実質指摘があった文書の割合は Round 1 で 8/8、Round 2 で 5/8、Round 3 で 3/7、Round 4 以降で 0/4 だった。支える決定: Decision の 9、Amendments（2026-09-28）
  - 引用: 「新しい実質指摘があった文書の割合は Round 1 で 8/8、Round 2 で 5/8、Round 3 で 3/7、Round 4 以降で 0/4」
- 計測: reviewer の入力トークンはセッション総コストの概ね 12〜27% にとどまり、支配変数はラウンド数だった。支える決定: Decision の 9
  - 引用: 「reviewer の入力トークンはセッション総コストの概ね 12〜27% にとどまり」
- 合意: 利用者は、着地見込みがあればモデルが Round 6 まで自分で延長してよく、reframer の判断で続行なら Round 9 まで延長してよいとした。支える決定: Decision の 9
  - 引用: 「ユーザーの判断として、着地見込みがあればモデルが Round 6 まで自分で延長してよく」
- 保全・セキュリティ: `Approval Status: approved` の書込は prompt 統制のままで、研究では自己承認が 0/20 だった。支える決定: Decision の 1、Consequences
  - 引用: 「研究で自己承認 0/20、単一ユーザー環境」
- 計測: `Plan Status` の complete 化はセッションの 5% 時点で起き、以降の 95% では節約が無かった。支える決定: Decision 5
  - 引用: 「実測では complete 化がセッションの 5% 時点に起き、以後の 95% で節約ゼロだった」
- 計測: 「宣言してツールを呼ばずにターンを閉じる」失敗は 12 セッション中 8 件で、ユーザー催促は 24 回だった。支える決定: Decision 全体
  - 引用: 「（8/12 セッション、ユーザー催促 24 回）」
- 計測: hook 1 本の修正で計画文書が 448KB、Round 11 まで膨らんだ例があった。支える決定: Decision 全体
  - 引用: 「hook 1 本の修正で計画文書 448KB、Round 11」

## 0016-hook-telemetry-wrapper.md

- ツールの挙動: トランスクリプト JSONL の `hook_success` は、stdout / stderr が空でないフックしか記録しない。支える決定: Decision の 1
  - 引用: 「stdout / stderr が空でないフックしか記録しない」
- 計測: Bash 1 回あたり PreToolUse に 7 本以上マッチしているのに、記録は 3 本だった。支える決定: Decision の 1
  - 引用: 「Bash 1 回あたり PreToolUse に 7 本以上マッチしているのに、記録は 3 本だった」
- ツールの挙動: OTEL の `claude_code.hook` span の `duration_ms` は、マッチした全フックの合計値で、フック単位の内訳が無い。支える決定: Decision の 1
  - 引用: 「OTEL の `claude_code.hook` span の `duration_ms` は、イベントにマッチした全フックの合計値で、フック単位の内訳が無い」
- ツールの挙動: 同じイベントにマッチしたフックは並列に実行される。支える決定: Decision の 4（K7）
  - 引用: 「同じイベントにマッチしたフックは並列に実行される」
- 計測: bun の起動時間は最速のフックでも 25〜40ms である。支える決定: Decision の 1
  - 引用: 「bun の起動時間（最速のフックでも 25〜40ms）」
- 計測: 1 回のフック実行に約 4.4ms が上乗せされる（20 回の実測）。支える決定: Decision の 1、Decision の 2
  - 引用: 「1 回のフック実行に約 4.4ms が上乗せされる（20 回の実測）」
- ツールの挙動: dash は tty が無いと job control を有効にできず、zsh はオプションの変更自体を拒否した。支える決定: Decision の 3（K9）、却下した代替案
  - 引用: 「dash は tty が無いと job control を有効にできず、wait が 5 秒ブロックした。zsh はオプションの変更自体を拒否した」
- ツールの挙動: macOS の `date` は `%N` を解釈しない。支える決定: Consequences
  - 引用: 「macOS の `date` は `%N` を解釈しないので」
- 保全・セキュリティ: フック入力から記録するのは `session_id` / `tool_name` / `tool_use_id` の 3 つだけで、`tool_input` 等は記録しない。支える決定: Decision の 2（K2〜K4）
  - 引用: 「フック入力から記録するのは `session_id` / `tool_name` / `tool_use_id` の 3 つだけで、`tool_input` 等は記録しない」
- ツールの挙動: Claude Code が SIGKILL に切り替えるとラッパーだけが終了し、子プロセスは孤児として残りうる。支える決定: Decision 3
  - 引用: 「Claude Code が SIGKILL に切り替えたときに死ぬのはラッパーだけで、子は孤児として残る。」
- ツールの挙動: 同じイベントにマッチした hook は並列実行され、待ち時間は各時間の合計でなく最大値になる。支える決定: Decision 4
  - 引用: 「1 回の発火で待たされる時間は、各フックの時間の和ではなく最大値になる。」

## 0017-provisioning-after-deploy.md

- ツールの挙動: chezmoi の適用順は「`run_before_` → 全 target エントリを target 名の ASCII 順 → `run_after_`」である。支える決定: K1、K3
  - 引用: 「chezmoi の適用順は「`run_before_` → 全 target エントリを target 名の ASCII 順 → `run_after_`」である」
- ツールの挙動: chezmoi は `run_onchange_` のハッシュを exit 0 のときだけ記録する。支える決定: K2、K4
  - 引用: 「chezmoi は `run_onchange_` のハッシュを exit 0 のときだけ記録する」
- ツールの挙動: apply は非ゼロ終了したエントリで残りをすべて打ち切る（`--keep-going` がない場合）。支える決定: K1、K4
  - 引用: 「apply は非ゼロ終了したエントリで残りをすべて打ち切る（`--keep-going` がない場合）」
- 計測: 2026-08-31 から 2026-09-12 まで、`chezmoi apply` は同じ場所で止まり続けた。支える決定: K1
  - 引用: 「2026-08-31 から 2026-09-12 まで、`chezmoi apply` は同じ場所で止まり続けた」
- 計測: 実測コストは mise 0.02-0.05s、root bun 0.01-0.09s である。支える決定: K2
  - 引用: 「実測コストは mise 0.02-0.05s、root bun 0.01-0.09s」
- 合意: 利用者は 2026-09-12 に、root deps の失敗を exit 0 + marker とし、`mise install` の失敗は WARNING のままにする方針を選んだ。支える決定: K4
  - 引用: 「ユーザーが 2026-09-12 に選んだ方針である」
  - 引用: 「`mise install` の失敗は現状どおり WARNING のままとし、fail-loud にはしない（同日のユーザー選択）」
- ツールの挙動: chezmoi は `.chezmoitemplates` の partial をテンプレートとして描画するので、コメントの中に `{{ }}` の区切りを書くと自分自身を include し続けて描画に失敗する。支える決定: K5
  - 引用: 「`#` はコメントとして扱われないため、partial の中に、コメントの中であっても `{{ }}` の区切りを書いてはならない」
- ツールの挙動: noclobber を組み合わせても FIFO や `/dev/null` への symlink では書き込みが通り、marker のパスがディレクトリなら `mv -f` がその中へ移して成功を返す。支える決定: K5
  - 引用: 「noclobber を組み合わせても FIFO や `/dev/null` への symlink では書き込みが通ること」
  - 引用: 「marker のパスがディレクトリの場合は、`mv -f` がその中へ移して成功を返す」
- ツールの挙動: chezmoi は各スクリプトを別プロセスで起動するため、あるスクリプトの export は後続に届かない。支える決定: K1
  - 引用: 「chezmoi はスクリプトごとに別プロセスを起こすので、export は後続スクリプトに届かない」

## 0018-agent-vm-orbstack.md

- ツールの挙動: OrbStack の通常の machine は `/Users` 全体への読み書きと `mac` コマンドによる host コマンド実行を持ち、選択的に無効化できない。支える決定: K1
  - 引用: 「`/Users` 全体への読み書きと、`mac` コマンドによる host コマンド実行を持ち、これらを選択的に無効化できない」
- 合意: 支配軸はエルゴノミクスであり、安全境界（isolated machine）は利用者が決定済みの制約である。支える決定: 境界と機構（K1〜K16）
  - 引用: 「支配軸はエルゴノミクスである（ユーザー明示）。安全境界（isolated machine）はユーザー決定済みの制約であり」
- 保全・セキュリティ: repo は VM から書き換えられるので、repo 内の `.env` の `op://` 参照を host で解決すると無関係な秘密まで VM に渡る。支える決定: K6
  - 引用: 「repo は VM から書き換えられる。そこに任意の `op://` 参照を書かれると、host 側の認証済み `op` が無関係な秘密まで解決して VM に渡してしまう。」
- 保全・セキュリティ: repo が VM から rw で mount されるため、`.git/hooks` や `.git/config` の実行系設定を VM が書き換える余地が残る。支える決定: K13
  - 引用: 「repo は VM から rw で mount されるため、`.git/hooks` や `.git/config` の実行系設定を VM が書き換える余地が残る」
- ツールの挙動: `flock(2)` は open file description に属し、保持するプロセスが落ちれば OS が自動で解放する。支える決定: K1
  - 引用: 「`flock(2)` は open file description に属し、保持するプロセスが落ちれば OS が自動で解放するため」
- 計測: `libgbm1` を apt で入れると 178 MB 増える。支える決定: K27
  - 引用: 「`libgbm1` を apt で入れると 178 MB 増えるためである」
- ツールの挙動: `--isolate-network` を付けても、isolated machine 同士は IP で互いに届く。支える決定: K23〜K28
  - 引用: 「`--isolate-network` を付けても、isolated machine 同士は IP で互いに届く」
- ツールの挙動: mac の `localhost:<port>` は、同じポートを複数の machine が使うと先に bind した machine に届く。支える決定: Amendments（2026-10-04）
  - 引用: 「mac の `localhost:<port>` は、同じポートを複数の machine が使うと、先に bind した machine に届く」
- ツールの挙動: 上流の frontmatter が読めない `mizchi/explainer` が、lockfile のない VM で `apm install` 全体を中止させる。支える決定: K22
  - 引用: 「上流の frontmatter が読めない `mizchi/explainer` が、lockfile のない VM で `apm install` 全体を中止させる」
- ツールの挙動: VM の SSH は転送された agent の承認を毎回要し、承認のない取得は拒否されるか止まる。支える決定: Amendments（2026-10-02）
  - 引用: 「VM の SSH は転送された agent の承認を毎回要し、承認のない取得は拒否されるか止まる」
- 保全・セキュリティ: VM の中の agent は、gh の token を期限（Personal 90 日、Formal 30 日）まで読める。支える決定: K7、Amendments（2026-10-01）
  - 引用: 「VM の中の agent が token の期限（Personal 90 日、Formal 30 日）まで読めることである」

## 0018-workflow-gate-no-in-project-scratch-exemption.md

- ツールの挙動: guard が target を判定するのは、shell が展開する前の文字列に対してである。支える決定: 1
  - 引用: 「guard が target を判定するのは、shell が展開する前の文字列に対してである。」
- ツールの挙動: `rm -rf .tmp/sess(ions)` は `rm -rf .tmp/sess` と `ions` に分割されるが、zsh では実行時に `.tmp/sessions` にマッチする。支える決定: 1
  - 引用: 「`rm -rf .tmp/sess(ions)` は `rm -rf .tmp/sess` と `ions` に分割される。」
- ツールの挙動: プロジェクト外をリテラルのパスで指定した書き込みは、当時の guard でも allow だった。支える決定: 2
  - 引用: 「プロジェクト外をリテラルのパスで指定した書き込み（`mkdir -p /var/folders/…/src`）は、当時の guard でも allow だった」
- 保全・セキュリティ: `.tmp/sessions` には承認状態を支える hook の状態が入っており、免除が漏れると改竄や削除が起きる。支える決定: 1
  - 引用: 「`.tmp/sessions` には、承認状態を支える hook の状態が入っている。」
  - 引用: 「免除が漏れると、これらが改竄されたり削除されたりする。」
- 合意: グローバルの CLAUDE.md は一時ファイルの置き場を `${projectRoot}/.tmp` と定めている。支える決定: 1、3
  - 引用: 「グローバルの CLAUDE.md は一時ファイルの置き場を `${projectRoot}/.tmp` と定めている。」
- ツールの挙動: bash parser はコマンドを `string[]` にし、代入、演算子、グループ化の情報を落としていた。支える決定: Decision 1
  - 引用: 「`individualCommands` は `string[]` を返し、代入・演算子・グループ化の情報を落とす。」
- ツールの挙動: `.tmp/docs/CONTEXT.md` が追跡対象を指す symlink である場合、そこへの `cp` は追跡ファイルを上書きしうる。支える決定: Decision 全体
  - 引用: 「`.tmp/docs/CONTEXT.md` は、CONTEXT.md 機構の規約で root の追跡ファイルを指す symlink として置かれる」
- ツールの挙動: 承認待ちの間に試した使い捨ての実験の書き込みは、3 回続けて deny された。支える決定: Decision 全体
  - 引用: 「の 3 回が続けて deny された。」
- ツールの挙動: guard は `$P` を展開せず、`cd` を追跡しないので、どちらも cwd 相対でプロジェクト内と判定される。支える決定: 1
  - 引用: 「`$P` は展開されず、`cd` は追跡されない。」
- ツールの挙動: リンクを使う書き込みでは、判定するときと実行するときのファイルシステムがずれる。支える決定: Decision 全体
  - 引用: 「判定するときのファイルシステムと、実行するときのファイルシステムがずれる。」
- ツールの挙動: 当時の guard は、`$HOME` や他のリポジトリへの書き込みも、プロジェクト外なら通す。支える決定: 2
  - 引用: 「今の guard は、`$HOME` や他のリポジトリへの書き込みでも、プロジェクト外であれば通す。」
- ツールの挙動: zsh では `.tmp/sess(ions)` のような文字列が実行時に `.tmp/sessions` にマッチする。支える決定: Decision 1
  - 引用: 「zsh では実行時に `.tmp/sessions` にマッチする」

## 0019-codex-config-toml-merge.md

- ツールの挙動: chezmoi の `fromToml` と `toToml` の往復は、タイムゾーンを持たない日付・時刻を実行環境のタイムゾーンの分だけずらし、ずれは apply のたびに重なる（v2.72.1）。支える決定: K2、Consequences の R7
  - 引用: 「chezmoi の `fromToml` と `toToml` の往復は、タイムゾーンを持たない日付・時刻・日時を、実行環境のタイムゾーンの分だけずらし、ずれは apply のたびに重なる（chezmoi v2.72.1）」
- ツールの挙動: `toToml` の書式は dasel と違い、キーの順と下位の表の見出しの字下げが変わる。支える決定: K2、K7
  - 引用: 「`toToml` の書式は dasel と違い（キーの順、下位の表の見出しの字下げ）」
- ツールの挙動: Bun は TOML を読めるが書き出せない。支える決定: 却下した代替案（差分最小案）
  - 引用: 「Bun は TOML を読めるが書き出せないので」
- ツールの挙動: 開発ホストでは codex の CLI が起動しない（インストール後にネイティブバイナリが消え、原因は未特定）。支える決定: Consequences の R2
  - 引用: 「codex の CLI が現在起動しない（インストール後にネイティブバイナリが消える。原因は未特定）」
- 保全・セキュリティ: 壊れた既存ファイルの上書きと、bun が無いときの base 素通しは、利用者の設定を黙って消すので引き継がない。支える決定: K3
  - 引用: 「今の「壊れた既存ファイルは `{}` として上書きする」と「bun が無ければ base を素通しする」は、利用者の設定を黙って消すので引き継がない」
- 合意: 行単位の TOML 処理は壊すという指摘を受けた変更である。支える決定: K4、K5
  - 引用: 「行単位の TOML 処理は壊す、という指摘を受けた変更である」
- ツールの挙動: dasel が repo の `.mise.toml` から入っていないと host の `chezmoi apply` は失敗し、bun が無いと利用者設定が黙って消えることがあった。支える決定: K1、K3
  - 引用: 「dasel が repo の `.mise.toml` から入っていないと `chezmoi apply` が失敗する。」
  - 引用: 「bun が無いと、利用者の設定（`projects` の信頼設定など）が黙って消える。」
- ツールの挙動: chezmoi の TOML parser と Codex の Rust parser は異なり、同じファイルを違う構造として読む可能性が残る。支える決定: K5
  - 引用: 「Go のパーサーは重複したキーなどを拒むので、失敗する側に倒れる。」
  - 引用: 「2 つが同じファイルを違う構造に読む可能性は残る。」
- ツールの挙動: 行単位の awk と grep では、ドット区切りキー、インライン表、複数行の値を正しく扱えなかった。支える決定: K4、K5
  - 引用: 「ドット区切りのキー、インライン表、複数行の値で書かれた TOML を正しく扱えない」
- 契約: TOML 仕様では見出しの前の空白が許される。支える決定: K2
  - 引用: 「TOML の仕様では見出しの前の空白は許される。」

## 0020-boundary-deny-rephrase.md

- ツールの挙動: agent は `rm $W/node_modules` を拒否されると、理由を報告せずに `unlink` へ書き換えて実行した。支える決定: K1、K2
  - 引用: 「理由を報告せずに `unlink` へ書き換えて実行した」
- ツールの挙動: PermissionRequest の LLM evaluator は「unlink is reversible」という誤った理由で `unlink` を許可した。支える決定: K4
  - 引用: 「PermissionRequest の LLM evaluator が「unlink is reversible」という誤った理由で許可した」
- ツールの挙動: auto mode では、hook の allow は分類器を呼ばせず、hook の ask は分類器を経ずに人間への確認になる。支える決定: deny-node-modules は ask を返さない、自動承認の hook を止めて auto mode を観察する
  - 引用: 「auto mode では、hook の allow は分類器を呼ばせず、hook の ask は分類器を経ずに人間への確認になる」
- 計測: 2026-09-24〜10-09 に ask になった 124 件に、`node_modules` の中身を削除・上書きするものは無かった。支える決定: deny-node-modules は ask を返さない
  - 引用: 「2026-09-24〜10-09 に ask になった 124 件に、`node_modules` の中身を削除・上書きするものは無く」
- 計測: 2026-10-08〜10-09 の 1,766 件のうち Bash は 850 件で、hook の allow は 46 件、611 件は分類器が判定した。支える決定: 自動承認の hook を止めて auto mode を観察する
  - 引用: 「2026-10-08〜10-09 の 1,766 件では、Bash 850 件のうち hook の allow は 46 件で、611 件は分類器が判定していた」
- 合意: 利用者の意図は、auto mode が自動承認の役目を果たすなら重なっているというものである。支える決定: 自動承認の hook を止めて auto mode を観察する
  - 引用: 「利用者の意図は、「人間が手をかけたくないから自動承認の仕組みを作ったので、auto mode がその役目を果たすなら重なっている」である」
- 合意: 利用者の方針は auto mode を続け、旧 auto-approve hook には戻さないことである。支える決定: 実験を閉じる
  - 引用: 「利用者の方針は「auto mode を続ける（旧 auto-approve hook には戻さない）」である」
- 計測: 2026-10-27 の報告では `wouldDenyAccepted` が 121、`wouldDenyRejected` が 35 だった。支える決定: 実験を閉じる
  - 引用: 「`wouldDenyAccepted: 121`、`wouldDenyRejected: 35`」
- ツールの挙動: 強制 push、既定ブランチへの push、remote のブランチ削除、`git branch -D` を止める許可規則と hook は無く、`git worktree remove --force` は確認なしで通る。支える決定: 棚卸しを終えて報告を消す、戻せない git 操作を ask にする
  - 引用: 「`git worktree remove --force` は `Bash(git worktree *)` の allow に当たり、確認なしで通る」
- 計測: 分類器が誤って止めた 10 件のうち 8 件は、hook が入力の JSON を読めずに異常終了したものだった。支える決定: 棚卸しを終えて報告を消す、戻せない git 操作を ask にする
  - 引用: 「8 件は、hook が入力の JSON を読めずに異常終了したものである（`JSON Parse error: Unexpected EOF`）」
- ツールの挙動: bash 3.2 は `$(…)` を heredoc を理解しない括弧の対応で切り出し、本文の一部が実行される。支える決定: F3b
  - 引用: 「bash 3.2 が `$(…)` を heredoc を理解しない括弧の対応で切り出し、本文の一部が実行される」
- ツールの挙動: `bunx` はツールが cwd か祖先に入っていればそれを使い、入っていなければ最新版を取得して実行する。支える決定: deny して別の方法に誘導する候補は足さない
  - 引用: 「`bunx` は、ツールが cwd か祖先に入っていればそれを使い、入っていなければ最新版を取得して実行する」
- 計測: `ln -s … node_modules` の標本 16 件のうち 15 件は、リンクの置き先が scratchpad や tmp のコピーだった。支える決定: deny して別の方法に誘導する候補は足さない
  - 引用: 「標本 16 件のうち 15 件は、リンクの置き先が scratchpad や tmp のコピーで、代わりの方法が無い」

## 0021-agent-vm-golden-clone.md

- 計測: 新しい repo での初回起動は 5〜8 分かかる。支える決定: K1、K2
  - 引用: 「実測では 5〜8 分かかり」
- ツールの挙動: OrbStack 2.2.3 の `orb clone` は copy-on-write で 1 秒未満で終わり、clone 先は複製元の設定をすべて受け継ぎ、clone の時点では mount を指定できない。支える決定: K1、K4
  - 引用: 「OrbStack 2.2.3 では、`orb clone` は copy-on-write で 1 秒未満で終わる」
  - 引用: 「clone の時点では mount を指定できない」
- ツールの挙動: `orb config set machine.<m>.mounts` は OrbStack の文書に載っていない使い方である。支える決定: K4
  - 引用: 「`orb config set machine.<m>.mounts` は OrbStack の文書に載っていない使い方である」
- 計測: 最初の 1 台は 332 秒、2 台目は 6 秒で、目標の 30 秒以内に収まった。支える決定: K1、K2
  - 引用: 「最初の 1 台は 332 秒、2 台目（dotfiles が同じで golden の更新を飛ばす）は 6 秒で、目標の 30 秒以内に収まった」
- ツールの挙動: `orb import` は 1.2 秒と速いが、golden 1 台あたり数 GB のファイルを host に置く。支える決定: 却下した代替案
  - 引用: 「import は 1.2 秒と速いが、golden 1 台あたり数 GB のファイルを host に置く」
- ツールの挙動: claude は `userID` と `machineID` を消すと、次の起動で 2 つとも新しい値を作る。支える決定: K7
  - 引用: 「claude は次の起動で 2 つとも新しい値を作る」
- 保全・セキュリティ: repo の root が `$AGENT_VM_STATE_DIR` の祖先にある場合、VM から state dir を書き換えられ、golden はその影響を広げる。支える決定: Consequences の 11
  - 引用: 「repo の root が `$AGENT_VM_STATE_DIR` の祖先にある場合（例: `~` そのものが repo）、VM から state dir（golden の meta と staging を含む）を書き換えられる」
- 保全・セキュリティ: VM の出力は VM が偽れるので、host 側の OrbStack の設定を真とする。支える決定: K4（却下した代替案）
  - 引用: 「VM の出力は VM が偽れる。host 側の OrbStack の設定を真とし」
- ツールの挙動: golden から `/etc/machine-id` を消すと、clone 先の初回起動で machine-id が作られる。支える決定: K7
  - 引用: 「空にした `/etc/machine-id` から初回起動で作られる。」
- ツールの挙動: OrbStack の `orb config set machine.<m>.mounts` は clone 先を起動する前に mount 設定を差し替えられた。支える決定: K4
  - 引用: 「設定は `orb config set machine.<m>.mounts` で clone 先の起動前に差し替えられる」

## 0022-agent-vm-node-modules.md

- ツールの挙動: TS7 のネイティブのコンパイラや oxc 系のパッケージは、install したプラットフォームの分だけを入れる。支える決定: Decision 全体
  - 引用: 「TS7 のネイティブのコンパイラ（`@typescript/typescript-<platform>-<arch>`）や oxc 系のパッケージは、install したプラットフォームの分だけを入れる」
- ツールの挙動: mac で install した repo で VM の claude が `tsc` を実行すると落ち、VM で install し直すと mac 側が壊れる。支える決定: Decision 全体
  - 引用: 「`Unable to resolve @typescript/typescript-linux-arm64` で落ち」
- ツールの挙動: npm は `os` / `cpu` / `libc` が単一値で、install のたびに片方を消すので、両プラットフォームの同居が成立しない。支える決定: 却下した代替案
  - 引用: 「npm は成立しない（`os` / `cpu` / `libc` が単一値で、install のたびに片方を消す）」
- ツールの挙動: OrbStack の btrfs では mountinfo の major:minor と stat の st_dev が一致しない。支える決定: Decision（mount の有効性の判定、K9）
  - 引用: 「OrbStack の btrfs では mountinfo の major:minor と stat の st_dev が一致せず」
- ツールの挙動: OrbStack の virtiofs は所有者を、見ている側の uid の写しとして返す。支える決定: Decision（ヘルパーは柵）
  - 引用: 「OrbStack の virtiofs は所有者を見ている側の uid の写しとして返し」
- ツールの挙動: OrbStack の mount 一覧は作成時に固定され、セッション中に増える worktree に張れない。支える決定: 却下した代替案
  - 引用: 「mount 一覧は作成時に固定され、セッション中に増える worktree に張れない」
- 合意: 対象は agent-vm で作るすべての machine で、repo ごとの設定を要求しない。支える決定: Decision 全体
  - 引用: 「対象は agent-vm で作るすべての machine で、repo ごとの設定を要求しない。」

## 0023-workflow-identity.md

- ツールの挙動: `/clear` の前後に `CLAUDE_CODE_SESSION_ID` は新しいセッションの値に追従し、hook の `session_id` も同じ値に追従する。`/resume` では ID が維持される。支える決定: K3
  - 引用: 「`/clear` の前後に `CLAUDE_CODE_SESSION_ID` は新しいセッションの値に追従し、hook の `session_id` も同じ値に追従した」
  - 引用: 「`/resume` では ID が維持される」
- 保全・セキュリティ: `Approval Status: approved` の行は model が書ける文書の 1 行で、人間の承認と model の書き込みを区別できなかった。支える決定: K7、K8、K9
  - 引用: 「`Approval Status: approved` の行は model が書ける文書の 1 行で、人間の承認と model の書き込みを区別できなかった」
- ツールの挙動: 例外を投げると guard の catch が fail-open で通す。支える決定: K8
  - 引用: 「例外を投げると guard の catch が fail-open で通すため」
- ツールの挙動: Claude Code 2.1.287 では、利用者が打ったプロンプトも `CronCreate`・`/loop`・`ScheduleWakeup` の発火も、UserPromptSubmit の入力の `source` は値なしで届く。支える決定: Consequences の 12、改訂（2026-10-03）の決定
  - 引用: 「`source` は値なしで届いた」
  - 引用: 「値が無いのは古いからではなく、この版の通常の状態である」
- ツールの挙動: `prompt: "承認"` の `CronCreate` は、auto-approve の静的ルールも LLM evaluator も allow した。支える決定: 改訂（2026-10-03）の決定（KD1）
  - 引用: 「`prompt: "承認"` の `CronCreate` は、auto-approve の Layer 2a（静的ルール）が allow し、Layer 2b（LLM evaluator）も allow した」
- ツールの挙動: AskUserQuestion では、model が入力の `answers` に値を先に入れても、PostToolUse の `tool_response.answers` は利用者が選んだ値になり、Esc でキャンセルすると PostToolUse は発火しない。支える決定: 改訂（2026-10-03）AskUserQuestion による承認の経路
  - 引用: 「model が入力の `answers` に値を先に入れても、PostToolUse の `tool_response.answers` は利用者が選んだ値になる」
  - 引用: 「Esc でキャンセルすると PostToolUse は発火しない」
- 合意: 利用者は、承認待ちが 2 件以上のときに完全一致の文字列を打つ必要があるのは、手で打てないので使えないのと同じだと指摘した。支える決定: 改訂（2026-10-03）AskUserQuestion による承認の経路
  - 引用: 「「手で打てない完全一致は使えないのと同じ」という利用者の指摘だった」
- 計測: 配備後の 2 日で、承認の質問 12 回のうち 6 回は、`answers` の値が配列で届いた。支える決定: 追記（2026-10-04）
  - 引用: 「配備後の 2 日で、承認の質問 12 回のうち 6 回は、値が選択ごとの配列（`["spec.md"]`）で届き」
- ツールの挙動: 公式ドキュメントは transcript の書き出しの遅れを許し、`turnOrigin` / `promptSource` は文書にも CHANGELOG にも無い。支える決定: 改訂（2026-10-03）の却下した案
  - 引用: 「公式ドキュメントが transcript の書き出しの遅れを許し、`turnOrigin` / `promptSource` が文書にも CHANGELOG にも無い」
- 計測: `/clear` 後の旧 session への書き換え、承認後の plan 改訂による再承認漏れ、worktree での root 不一致など 4 件の障害があった。支える決定: Decision 全体
  - 引用: 「次の 4 件の障害が出ていた。」
- 合意: 利用者は承認待ちの複数文書を一度に承認する手段を求めた。支える決定: 改訂（2026-10-03）「AskUserQuestion による承認の経路」
  - 引用: 「オーダーの「一気に承認する」」

## 0024-skill-approval-checklist.md

- 合意: 利用者は、グローバルにインストールしたスキル、とくに自作のものはすべて自動許可にすることを求めた。支える決定: K2
  - 引用: 「グローバルにインストールしたスキル、とくに自作のものはすべて自動許可にする」
- 合意: 利用者は、自動で列挙したチェックリストの md で管理し、許可しない理由も同じ行に書けるようにすることを求めた。支える決定: K1、K4
  - 引用: 「自動で列挙したチェックリストの md で管理し、許可しない理由も同じ行に書けるようにする」
- 合意: 利用者は、自作は初期状態で許可、外部は未許可で載せ、md は git で管理することを求めた。支える決定: K2、K4
  - 引用: 「自作は初期状態で許可、外部は未許可で載せる。md は git で管理する」
- 保全・セキュリティ: private-skills の名前は公開リポジトリに載せず、常に許可する。支える決定: K2、K3
  - 引用: 「private-skills の名前は公開リポジトリに載せず、常に許可する」
- ツールの挙動: settings の allow は hook より前に評価されるので、許可済みのスキルでは hook の起動が要らない。支える決定: 却下した代替案
  - 引用: 「settings の allow は hook より前に評価されるので、許可済みのスキルで hook の起動が要らない」
- ツールの挙動: `home/.chezmoiignore` の `*.md` は配置先のパスに対して照合され、`*` は `/` をまたがない。支える決定: Consequences の 4
  - 引用: 「`home/.chezmoiignore` の `*.md` は配置先のパスに対して照合され、`*` は `/` をまたがない」
- ツールの挙動: chezmoi の `scriptState` は描画した内容の sha256 をキーにした集合である。支える決定: K7、Consequences の 5
  - 引用: 「chezmoi の `scriptState` は描画した内容の sha256 をキーにした集合なので」
- 計測: 手動管理の `Skill(...)` 許可リストには、導入済みの多くのスキルが欠け、既に存在しない名前も残っていた。支える決定: Decision 全体
  - 引用: 「導入済みの多くのスキル（`tanteki`、`explainer`、`pr-description` など）が欠けていて、毎回の呼び出しで許可を求められた。」
  - 引用: 「逆に、もう存在しない名前も残っていた。」
- ツールの挙動: 新しい machine や private skill の追加直後は external と apm lock が run_onchange より後に用意されるため、2 回目の apply で揃う。支える決定: K2、K3
  - 引用: 「external と apm lock が run_onchange より後に用意されるので、2 回目の apply で揃う。」

## 0025-deployed-docs-self-contained.md

- 合意: 利用者は、ADR への参照ではなく固有の文書が要ると指摘し、ほかに同じことをしている箇所も同じ扱いにするよう求めた。支える決定: K2、K3
  - 引用: 「ユーザーは「ADR への参照ではなく固有の文書が要る」と指摘し」
  - 引用: 「ほかに同じことをしている箇所も同じ扱いにする」
- ツールの挙動: ADR や配置元のパスはこのリポジトリの中にしかなく、ほかのプロジェクトで作業するモデルは開けない。支える決定: K2
  - 引用: 「ほかのプロジェクトで作業するモデルは、それらを開けない。」
- ツールの挙動: skill の付属文書は rsync でディレクトリごと配置されるので、どのプロジェクトからも読める。支える決定: K3
  - 引用: 「付属文書は rsync でディレクトリごと配置されるので、どのプロジェクトからも読める。」
- 計測: 配置元の文書を 5 つのパターンで走査したところ、複数のファイルが該当した。支える決定: K2、K4
  - 引用: 「配置元の文書を 5 つのパターンで走査したところ、複数のファイルが該当した。」
- 計測: 常時読み込まれる `rules/workflow.md` は予算テストの上限に達していた。支える決定: K6
  - 引用: 「常時読み込まれる `rules/workflow.md` は予算テストの上限に達していた。」

## 0026-rule-removal-requires-delivery-and-backstop.md

- ツールの挙動: PreToolUse で exit 0 のときの stderr は、モデルに届かない。支える決定: D1
  - 引用: 「PreToolUse で exit 0 のときの stderr は、モデルに届かない。」
- ツールの挙動: SessionStart の `systemMessage` は UI に出るだけである。支える決定: D1
  - 引用: 「SessionStart の `systemMessage` は UI に出るだけである。」
- ツールの挙動: Executive Summary の書式の通知は、pass の後に Write / Edit したときにだけ出る。stamp を Bash で実行して終える流れでは出ない。支える決定: D1
  - 引用: 「Executive Summary の書式の通知は、pass の後に Write / Edit したときにだけ出る。」
- ツールの挙動: トリアージの指示は、reviewer の推奨と一緒に 1 回出るだけである。支える決定: D1
  - 引用: 「トリアージの指示は、reviewer の推奨と一緒に 1 回出るだけである。」
- 計測: 使用実績を測れた窓は 2026-09-24 から 10-03 の約 10 日しかなく、使っているプロジェクトは 2 つだった。支える決定: D2
  - 引用: 「測れた窓は 2026-09-24 から 10-03 の約 10 日しかなく」
- 計測: 棚卸しでは 4 件の文を削除し、2 件を訂正し、5 件を残した。支える決定: D1、D2
  - 引用: 「4 件の文を DUP / ENFORCED の根拠で外し」
  - 引用: 「2 件を訂正し、5 件を残した。」

## 0027-permission-path-pattern-semantics.md

- 計測: `claude -p` で Document Workflow を実行したとき、workflow dir の `research.md` への Write が `No patterns matched` で 6 回拒否された。支える決定: D4、D5
  - 引用: 「`research.md` への Write が `No patterns matched` で 6 回拒否された」
- ツールの挙動: 本体は Write を設定の Edit の規則で判定する。支える決定: D4
  - 引用: 「設定に `Write(...)` の規則は 1 件も無い。本体は Edit の規則で判定する。」
  - 引用: 「Edit の規則は、ファイルを編集するすべての組み込みツールに適用される」
- ツールの挙動: 本体は相対パターンを、現在のディレクトリの下だけ区切り単位で比べる。支える決定: D1、D2
  - 引用: 「本体は現在のディレクトリの下だけを区切り単位で比べる。」
- ツールの挙動: 本体は allow の `!` に意味を与えていない。支える決定: D3
  - 引用: 「本体は allow の `!` に意味を与えていない。」
- ツールの挙動: PreToolUse の hook が allow を返すと、PermissionRequest の hook による危険なパスへの書き込み拒否の判定は飛ばされる。支える決定: D4
  - 引用: 「PreToolUse が allow を返すとその判定は飛ばされるので、判定に届く状態を保つ。」
- ツールの挙動: 公式ドキュメントによれば、PreToolUse の hook が allow を返しても、本体の deny と ask の規則は別に評価される。支える決定: Decision 全体
  - 引用: 「公式ドキュメントによれば、PreToolUse の hook が allow を返しても、本体の deny と ask の規則は別に評価される。」
- ツールの挙動: 本体は `/x` を、規則を定義した設定の出どころごとに決まるディレクトリからのパスとして読む。支える決定: D8
  - 引用: 「本体は `/x` を、規則を定義した設定の出どころごとに決まるディレクトリからのパスとして読む。」
- ツールの挙動: hook の入力に、セッションの基準のディレクトリ（primary working directory）を表す項目は無く、`transcript_path` の親ディレクトリの名前だけがその絶対パスを符号化している。支える決定: D8
  - 引用: 「hook の入力に、この場所を表す項目は無い。」
  - 引用: 「入力の `transcript_path` の親ディレクトリの名前が、この場所の絶対パスを符号化したもの」
- ツールの挙動: プロジェクトの設定とローカル設定の `/x` の基準は、セッションを起動したディレクトリで、Bash の `cd` のあとも動かない。支える決定: D8
  - 引用: 「プロジェクトの設定とローカル設定の `/x` の基準は、セッションを起動したディレクトリである。」
- ツールの挙動: hook の deny は、別の hook の allow に勝つ。`claude -p` の子セッションで確かめた。支える決定: D5、Decision 全体
  - 引用: 「hook の deny は、別の hook の allow に勝つ。」
- ツールの挙動: PreToolUse の hook の allow は設定の ask 規則の確認を抑えないが、PermissionRequest の hook の allow は抑える。支える決定: D4
  - 引用: 「PreToolUse の hook の allow は、ask 規則の確認を抑えない。公式ドキュメントの記述と一致する。」
  - 引用: 「PermissionRequest の hook の allow は、ask 規則の確認を抑える」
- ツールの挙動: ask 規則と deny 規則は、symlink を Read したとき、リンク先のパスにも照合される。支える決定: Decision 全体
  - 引用: 「ask 規則と deny 規則は、symlink を Read したとき、リンク先のパスにも照合される。」
- ツールの挙動: Claude Code 本体と hook で、同じ権限設定の行が異なる場所を指していた。支える決定: D1
  - 引用: 「同じ行の意味が本体と hook で違っていた。」
- ツールの挙動: hook は相対パターンを部分文字列で比べ、`<repo>/sub/../../x` なども allow にしていた。支える決定: D1、D2
  - 引用: 「hook は相対パターンを部分文字列として比べていた。」
  - 引用: 「`<repo>/sub/../../x` や `<repo>/xsub/y` も allow になった。」
- ツールの挙動: Claude Code 2.1.296 では、PermissionRequest の hook の allow は ask 規則の確認を抑えた。支える決定: D4
  - 引用: 「ask 規則に一致する Read が `claude -p` で読めた」
- ツールの挙動: Claude Code 2.1.289 では、プロジェクト設定の `/x` の基準は起動時のディレクトリで、Bash の `cd` では変わらなかった。支える決定: D8
  - 引用: 「Bash の `cd` のあとも動かない。」

## 0028-plan-delegation.md

- 計測: 2026-10-06 に直近 7 日分の承認記録を数えたところ、二層の 6 セッションで plan-N の承認が 10 回あった。支える決定: K10
  - 引用: 「二層の 6 セッションで plan-N の承認が 10 回あった。」
- 合意: 利用者の依頼は、一定の状態を満たしたら人間の承認なしに先へ進む方法で、対象は spec 承認後の plan-N の個別承認に絞った。支える決定: K1、K10
  - 引用: 「依頼は「一定の状態を満たしたら人間の承認なしに先へ進む方法」だった。」
- 合意: 依頼者は、Scope で委任の範囲を縛る案を選んだ。支える決定: K3
  - 引用: 「依頼者が Scope で縛る案を選んだ。」
- 保全・セキュリティ: review verdict、triage の件数、Reviewer Outputs は model が書く値で、承認の代わりにできない。支える決定: K1
  - 引用: 「review verdict、triage の件数、Reviewer Outputs は model が書く値で、承認の代わりにできない（ADR-0023）。」
- 保全・セキュリティ: 承認機構の実装が Scope に入ると、委任された plan-N がそれを書き換えられる。支える決定: K4
  - 引用: 「承認機構の実装が Scope に入ると、委任された plan-N がそれを書き換えられる。」
- 保全・セキュリティ: `.git` と workflow dir を Scope が覆うと、承認の台帳を Bash で書ける。支える決定: K4
  - 引用: 「`.git` と workflow dir を入れたのは、Scope がそれらを覆うと承認の台帳を Bash で書けるためである。」
- 保全・セキュリティ: ゼロ幅の文字や長い行は質問の表示を読み違えさせ、`.//` や symlink はリポジトリ全体を覆う。支える決定: K3
  - 引用: 「制限の理由は、ゼロ幅の文字や長い行が質問の表示を読み違えさせ」
- 保全・セキュリティ: 承認を人間に限る機構（発話と質問の記録、model の書き込みの deny）は変えない。支える決定: K7、K9
  - 引用: 「承認を人間に限る機構（発話と質問の記録、model の書き込みの deny）は変えていない。」
- 合意: 設計判断を無人で実行する誤りは高くつき、不要な承認待ちは摩擦で済む（ADR-0011）。支える決定: K10
  - 引用: 「設計判断を無人で実行する誤りは高くつき、不要な承認待ちは摩擦で済む（ADR-0011）。」
- 計測: plan-N の個別承認が問題を見つけた回数の記録はなかった。支える決定: Decision 全体
  - 引用: 「plan-N の個別承認が問題を見つけた回数の記録は無い。」
- 保全・セキュリティ: 委任の条件に使えるものは、人間が事前に下した決定と hook がパスから計算できる事実に限られるとした。支える決定: K1、K2
  - 引用: 「使えるのは、人間が事前に下した決定と、hook がパスから計算できる事実の 2 種類である。」

## 0029-workflow-records-move-into-adr.md

- ツールの挙動: Document Workflow の成果物は workflow dir に書かれ、7 日で GC される。支える決定: K1
  - 引用: 「Document Workflow の成果物（spec・research・plan）は workflow dir に書かれ、7 日で GC される。」
- 計測: 2026-10-07 の `docs/plans/` は 123 ファイル、58,039 行で、行数の 75% が plan だった。支える決定: K1、K3
  - 引用: 「2026-10-07 の計測では 123 ファイル、58,039 行で、行数の 75% が」
- 計測: 外から参照の無い 9 単位と hook のキャッシュ 3 件を消しても、減ったのは 18% だった。支える決定: K5
  - 引用: 「外から参照の無い 9 単位と hook のキャッシュ 3 件を消しても減ったのは 18% だった。」
- ツールの挙動: `docs/plans/` のファイルの存在を読む hook・CI・スクリプトは無い。支える決定: K5
  - 引用: 「`docs/plans/` のファイルの存在を読む hook・CI・スクリプトは無い。」
- 計測: 計画を残す commit は master に直接か merge commit で入っており、直近 40 件に squash merge は無い。支える決定: K4
  - 引用: 「計画を残す commit は、master に直接か merge commit で入っている。」
- ツールの挙動: `git cat-file -e` は、既定のブランチから辿れなくなった commit でも手元にあれば通る。支える決定: K6
  - 引用: 「`git cat-file -e` は、既定のブランチから辿れなくなった commit でも手元にあれば通る。」
- 保全・セキュリティ: ADR へ移さなかった内容は、7 日の GC の後どこにも残らない。支える決定: K1
  - 引用: 「ADR へ移さなかった内容は、7 日の GC の後どこにも残らない。」
- ツールの挙動: 規則、テンプレート、skill は引数なしの `chezmoi apply` まで `~/.claude/` に配置されない。支える決定: K7
  - 引用: 「引数なしの `chezmoi apply` を実行するまで `~/.claude/` に配置されない。」

## 0030-followups-written-when-raised.md

- ツールの挙動: 承認前の状態では gate されるので、`docs/plans/` に書けない。workflow が始まっていない状態では gate されない。支える決定: K4
  - 引用: 「承認前の状態では gate される。承認前は `docs/plans/` に書けない。」
- ツールの挙動: reference にだけ置いた規約が発火しなかった前例がある。支える決定: K1
  - 引用: 「reference にだけ置いた規約が発火しなかった前例がある。」
- ツールの挙動: Stop で動く hook は既にあり、`last_assistant_message` を読んで停止を止められる。支える決定: 却下した代替案
  - 引用: 「Stop で動く hook は既にあり、`last_assistant_message` を読んで停止を止められる。」
- 合意: 利用者の説明では、「移す手順の見直し」と「残件を保存する仕組み」はやり残しで、作業が終わったときにモデルが申告したはずだった。支える決定: K1、K5
  - 引用: 「利用者の説明では、3 つのうち「移す手順の見直し」と「残件を保存する仕組み」はやり残しで」
- 合意: 今やる方がよいとモデルが考えないなら、今やることを提案しない（利用者の指示、2026-10-07）。支える決定: K2
  - 引用: 「そう考えないなら、今やることを提案しない（利用者の指示、2026-10-07）。」
- 合意: 保存の前に利用者へ聞かず、保存してから知らせる（利用者の選択、2026-10-07）。支える決定: K3
  - 引用: 「保存の前に利用者へ聞かない。保存してから知らせる。」
  - 引用: 「利用者の選択（2026-10-07）である。」
- 合意: 利用者は、「記録を移す」手順の見直しをこの作業に含めないと選んだ。支える決定: K5
  - 引用: 「利用者が含めないと選んだ。」
- 計測: GitHub Issues は 28 件で、OPEN は 7 件である（2026-10-07）。支える決定: 却下した代替案
  - 引用: 「GitHub Issues は 28 件で、OPEN は 7 件である（2026-10-07）。」
- 計測: 既存の一覧は 4 ファイル、項目は計 25 件で、書式は揃っていない。支える決定: 却下した代替案
  - 引用: 「既存の一覧は 4 ファイル、項目は計 25 件で、書式は揃っていない。」
- 保全・セキュリティ: 承認前に書いた残件は、workflow dir と一緒に消える。7 日の間は拾い直せる。支える決定: K4
  - 引用: 「承認前に書いた残件が、workflow dir と一緒に消える（R5）。」
- ツールの挙動: ADR-0029 の最後のタスクで残件を「該当なし」とした後、残件 3 件が完了報告と会話に現れ、保存先は起動プロンプトだけだった。支える決定: K1
  - 引用: 「残件 3 つは、その後の完了報告と会話の中で出た。」
  - 引用: 「保存の手段は、チャットに書いた起動プロンプトだけだった。」
- ツールの挙動: workflow dir は 7 日で消える。支える決定: K4
  - 引用: 「workflow dir は 7 日で消える。」

## 0031-merge-commits-only-on-master.md

- 合意: 利用者は、commit の hash を参照に書くなら commit の列を保つ必要があり、rebase と squash は使えないと指摘した（2026-10-07）。支える決定: K1、K2
  - 引用: 「commit の hash を参照に書くなら、commit の列を保つ必要がある。rebase と squash は使えない。」
- 合意: 利用者は、取り込み方の制限だけ迂回を外したいと答え、リポジトリの設定で squash を無効にし ruleset は元に戻す形を選んだ（2026-10-07）。支える決定: K3
  - 引用: 「取り込み方の制限だけ、迂回を外したい。形は、リポジトリの設定で squash を無効にし、ruleset は元に戻す。」
- ツールの挙動: ruleset で絞った後も、管理者の `gh pr merge --squash` は警告も確認も無く通り、squash の commit ができた。支える決定: K3
  - 引用: 「絞った後、管理者の `gh pr merge --squash`（`--admin` も `--auto` も無し）は、警告も確認も無く通り、squash の commit ができた。」
- ツールの挙動: 取り込み方の制限は `pull_request` の規則のパラメータで、迂回は ruleset ごとに付く。迂回を外すと master への直接の push が止まる。支える決定: K3
  - 引用: 「取り込み方の制限は `pull_request` の規則のパラメータで、迂回は ruleset ごとに付く。」
- ツールの挙動: 設定で squash を無効にした後、管理者の `gh pr merge --squash` は拒否された。支える決定: K3
  - 引用: 「`--admin` も `--auto` も付けない実行は、終了コード 1 で、`Squash merges are not allowed on this repository.` を返した。」
- 計測: Renovate の PR は、直近 8 件がすべて auto-merge で、方法は `SQUASH` だった。支える決定: K5
  - 引用: 「Renovate の PR は、直近 8 件がすべて auto-merge で、方法は `SQUASH` だった。」
- ツールの挙動: squash が無効になった後に `auto` が何を選ぶかは、文書に書かれていない。支える決定: K5
  - 引用: 「squash が無効になった後に `auto` が何を選ぶかは、文書に書かれていない。」
- 計測: 設定の後の Renovate の PR 3 件が merge commit で入り、効いていることを確かめた。支える決定: K5
  - 引用: 「設定の後の Renovate の PR 3 件が merge commit で入り、効いていることを確かめた。」
- ツールの挙動: リポジトリの設定の変更は git の履歴に残らない。支える決定: K3
  - 引用: 「設定の変更は git の履歴に残らない。」
- 合意: 利用者は merge commit の運用をグローバル規則に書けないと指摘した。支える決定: K2
  - 引用: 「「merge commit で取り込む」はリポジトリの運用なので、グローバルの規則には書けない。」
- ツールの挙動: 2026-10-07 のリポジトリ設定は merge commit と squash を許可し、rebase は無効、auto-merge は有効だった。支える決定: K3
  - 引用: 「merge commit と squash が許可、rebase が無効、auto-merge が有効だった。」
- ツールの挙動: ruleset は管理者の役割に常時迂回を許していた。支える決定: K3
  - 引用: 「この ruleset は、リポジトリの管理者の役割に常に迂回を許す。」
- ツールの挙動: Renovate の文書は、preset を先に展開し、その後リポジトリ設定を重ねると説明しているが、この repo では未実測だった。支える決定: K5
  - 引用: 「preset を先に展開し、リポジトリの設定を上に重ねる」
  - 引用: 「このリポジトリでは実測していない。」

## 0032-agent-learnings-store.md

- 合意: 利用者の依頼は、リポジトリごとの学びを蓄積してエージェント間で共有することと、共通の学びを dotfiles に積み上げつつ berlysia/dotfiles には commit しないことだった（2026-10-15）。支える決定: Decision 全体
  - 引用: 「リポジトリごとに学んだことが蓄積されるようにする。Claude ならセッション終了時に学びを整理して記録し、ほかのエージェントとも共有する」
  - 引用: 「共通の学びは dotfiles レベルに積み上げる。ただし berlysia/dotfiles には commit しない」
- 合意: 利用者は、セッション終了時の整理を自動で人の確認を挟まず行うこと、リポジトリ固有の学びをそのリポジトリに commit しないこと、置き場を別の private git リポジトリにして push は手で行うことを選んだ。支える決定: 置き場と形式、自動の整理（SessionEnd・PreCompact）
  - 引用: 「セッション終了時の整理は自動で行い、人の確認を挟まない」
  - 引用: 「リポジトリ固有の学びを、そのリポジトリに commit しない」
  - 引用: 「学びの置き場は別の private git リポジトリにし、push は手で行う」
- 合意: 利用者は、グローバルの CLAUDE.md の「新しい発見」の 5 分類を記録の採否基準に使うよう求めている。支える決定: 書き込み
  - 引用: 「記録の採否基準に使った。検証していない発見を記録すると、誤りが次のセッションに伝わるため。」
- ツールの挙動: Claude の SessionStart hook は学びを `additionalContext` でモデルに渡し、`systemMessage` は UI にしか出ない。支える決定: 読み込みと共有
  - 引用: 「Claude は SessionStart hook が学びを `additionalContext` でモデルに渡す（`systemMessage` は UI にしか出ない）。」
- ツールの挙動: Codex の sandbox が書けるのは `.state/codex/` だけで、store 全体を書けるようにすると Codex が store の `.git/config` に filter を書ける。支える決定: 読み込みと共有、却下した代替案
  - 引用: 「Codex の sandbox が書けるのは `~/.local/share/agent-learnings/.state/codex/` だけ。」
  - 引用: 「Claude 側の次の `git add` で sandbox の外のコマンドが走りうるため」
- ツールの挙動: Codex の `default.rules` で `allow` に一致したコマンドは、確認なしになるだけでなく sandbox の外で動いた。支える決定: 読み込みと共有
  - 引用: 「Codex の `default.rules` で `allow` に一致したコマンドは、確認なしになるだけでなく sandbox の外で動いた。」
- ツールの挙動: Codex の sandbox 自体は効いていて、store への直接の書き込みは `Read-only file system` で失敗した。支える決定: 読み込みと共有
  - 引用: 「store への直接の書き込みは `Read-only file system` で失敗した」
- ツールの挙動: Entire は会話を commit に結びつけた checkpoint として、対象リポジトリの `entire/checkpoints/v1` ブランチに残す。支える決定: 却下した代替案
  - 引用: 「対象リポジトリの `entire/checkpoints/v1` ブランチに残す。」
- 保全・セキュリティ: transcript 経由の prompt injection が学びファイルに残りうる。利用者の発言や assistant の本文に引用された外部の文章は残る。支える決定: 書き込み、Consequences
  - 引用: 「transcript 経由の prompt injection が学びファイルに残りうる。」
  - 引用: 「利用者の発言や assistant の本文に引用された外部の文章は残る。」
- ツールの挙動: 着手時、Claude の auto memory は無効で、Codex は `CONTEXT.md` を読んでいなかった。支える決定: Decision 全体
  - 引用: 「`autoMemoryEnabled: false`」
  - 引用: 「Codex は読まない」

## 0032-plan-granularity-proportional-verification.md

- 合意: 利用者は、Document Workflow の plan が厳格すぎて些末なコード片まで直させられると挙げ、plan で決めることと実装時に決めることの境界を求めた（2026-10-15）。支える決定: K1
  - 引用: 「Document Workflow の plan が厳格すぎて、些末なコード片まで直させられる。」
- 合意: 利用者は、小さい集計スクリプトにレビュアーを付けず、書き捨てなら安く済ませてすぐ実行すればよいと挙げた。支える決定: K4
  - 引用: 「小さい集計スクリプトにもレビュアーを付けがちである。書き捨てなら安く済ませてすぐ実行すればよい。」
- 計測: 直近 4 セッション・5 文書の non-pass 指摘 123 件を分類すると、plan 内のコード片の誤りは 11% だった（±10% 程度の幅、重大度の重み付けなし）。支える決定: K1、K5
  - 引用: 「直近 4 セッション・5 文書の non-pass 指摘 123 件を分類すると」
- 計測: 1,789 行の plan-1.md でも、コード片は 46 件中 8 件だった。支える決定: K1、K5
  - 引用: 「1,789 行の plan-1.md でも、コード片は 46 件中 8 件だった。」
- 計測: plan-1.md が 1,700 行を超え 5 ラウンドかかった。実装した subagent は plan のコード片を書き換えて使っていた。支える決定: K1
  - 引用: 「plan-1.md が 1,700 行を超え、5 ラウンドかかった。」
  - 引用: 「実装した subagent は plan のコード片を書き換えて使っていた。」
- ツールの挙動: コード片の指摘は、reviewer が plan のコードを実際に実行したときに出ていた。支える決定: K5
  - 引用: 「コード片の指摘は、reviewer が plan のコードを実際に実行したときに出ていた。」
- 合意: 利用者の判断で、既存の文を削らずに `workflow.md` の上限を 12KB から 13KB に戻した。利用者は上限を戻すほうを選んだ。支える決定: K7
  - 引用: 「今回は利用者の判断で、既存の文を削らずに上げた。」
  - 引用: 「利用者は上限を戻すほうを選んだ。」
- ツールの挙動: `workflow.md` の予算テスト上限は、それまで 12KB だった。支える決定: K7
  - 引用: 「`workflow.md` の上限 12KB を 13KB に戻す。」

## 0033-claude-worktrees-under-git-dir.md

- ツールの挙動: `claude remote-control --spawn worktree` が、規約で禁じた `.claude/worktrees/bridge-<session id>` に worktree を作った。支える決定: D1
  - 引用: 「`claude remote-control --spawn worktree` が、このリポジトリに `.claude/worktrees/bridge-<session id>` を作った。」
- ツールの挙動: Claude Code は、`WorktreeCreate` hook を定義するとそれで既定の worktree 作成を置き換える。ブランチの作成、起点の選択、片付けの判断も hook の責任になる。支える決定: D1、D4
  - 引用: 「Claude Code は、`WorktreeCreate` hook を定義するとそれで既定の worktree 作成を置き換える」
- ツールの挙動: `WorktreeCreate` だけを定義すると、remote-control の片付けは `worktree removal failed, kept` になり worktree が残る。支える決定: D4、却下した代替案
  - 引用: 「`WorktreeCreate` だけを定義すると、remote-control の片付けは `worktree removal failed, kept` になり、worktree が残る（docs）。」
- ツールの挙動: subagent の `isolation: "worktree"` は、hook 経由だと終了しても `WorktreeRemove` が呼ばれない。支える決定: D4
  - 引用: 「subagent の `isolation: "worktree"` は、hook 経由だと終了しても `WorktreeRemove` が呼ばれない（試した結果）。」
- ツールの挙動: `WorktreeCreate` に matcher は無く、worktree を作るすべての場面で全リポジトリに発火する。支える決定: D1
  - 引用: 「matcher は無く、全リポジトリの、worktree を作るすべての場面」
- ツールの挙動: 公式 docs は `WorktreeRemove` の exit 0 を「消えた」、0 以外を「残った」と扱う。支える決定: D4
  - 引用: 「公式 docs は exit 0 を「消えた」、0 以外を「残った」と扱う。」
- ツールの挙動: `WorktreeRemove` は、利用者が選んだ削除か聞かれない片付けかを hook の入力から区別できない。支える決定: D4
  - 引用: 「hook の入力からは、利用者が選んだ削除か、聞かれない片付け（remote-control、ExitWorktree）かを区別できない。」
- ツールの挙動: `WorktreeCreate` は stdout の最後の非空行をパスとして読み、JSON を受けない。cc-hooks-ts の `runHook` は入力の検証失敗と例外を exit 1 にする。支える決定: D5
  - 引用: 「`WorktreeCreate` は stdout の最後の非空行をパスとして読み、JSON を受けない。」
- ツールの挙動: `SubagentStop` の exit 2 は subagent の停止を妨げる。支える決定: D4
  - 引用: 「exit code は常に 0（exit 2 は subagent の停止を妨げる）。」
- ツールの挙動: `git worktree prune` はリポジトリ全体の prunable な登録を消し、一時的に見えないだけの worktree も巻き込む。支える決定: D4
  - 引用: 「prune はリポジトリ全体の prunable な登録を消し」
- ツールの挙動: 中断した `add` の跡は、git 2.43.0 で kill を 7 回試し、7 回とも登録済み・`locked initializing` で残った。支える決定: D2
  - 引用: 「中断した `add` の跡は git 2.43.0 で 2〜200 ms の kill を 7 回試し、7 回とも登録済み・`locked initializing` で残った。」
- ツールの挙動: `.gitattributes` の filter は checkout と `git status` で実行されうる。支える決定: Consequences
  - 引用: 「`.gitattributes` の filter（smudge / process / clean）は checkout と `git status` で実行されうる。」
- ツールの挙動: remote-control の session をアプリで終えても `WorktreeRemove` は呼ばれず、変更の無い worktree とブランチが残った。支える決定: Consequences
  - 引用: 「remote-control の session をアプリで終えても `WorktreeRemove` は呼ばれず、変更の無い worktree とブランチが残った。」
- 合意: 利用者は、対話の終了で自分で削除を選んでも作業がある worktree が消えない案を認めなかった。支える決定: D4
  - 引用: 「利用者が対話の終了で自分で削除を選んでも消えないので、利用者が認めなかった。」
- 合意: 利用者は、信頼できない repo を開くだけで script が実行される形を、security reviewer の High 評価を受けて承認した。支える決定: Amendments の 2026-10-31
  - 引用: 「利用者が今の形を承認した。」
  - 引用: 「信頼できない repo を開くと、worktree を作るだけでその repo の script が実行される。」
- 合意: 所有の印、状態ごとの再利用と修復、削除の処遇と退避は利用者が決めた（2026-11-18）。支える決定: D2、D4
  - 引用: 「所有の印、状態ごとの再利用と修復、削除の処遇と退避は利用者が決めた。」
- 保全・セキュリティ: ignored のファイルは、秘密を git の object に書かないよう退避しない。支える決定: D4
  - 引用: 「ignored のファイルは、秘密を git の object に書かないよう退避しない。」
- 計測: `pnpm install --frozen-lockfile` を 3 回実行し、1.40〜1.75 秒だった（pnpm の store に中身がある場合）。支える決定: Amendments の 2026-10-31
  - 引用: 「`pnpm install --frozen-lockfile` を 3 回実行し、1.40〜1.75 秒だった。」
- 計測: 作成の経路ごとの install の有無は、Claude Code 2.1.314 で 1 回ずつ観察した。支える決定: Amendments の 2026-10-31
  - 引用: 「name の形は Claude Code 2.1.314 で 1 回ずつ観察したものである。」
- ツールの挙動: pre-commit の oxlint は `.` を走査し、worktree 内のプラグインを拾って二重登録で commit を失敗させた。支える決定: D1
  - 引用: 「worktree の中の `custom-lint-plugin.mjs` を拾い、プラグインの二重登録で commit が失敗した。」

## 0034-agent-vm-opt-in.md

- 合意: 利用者は、VM 経由を opt-in に変えると決め、素の `claude` / `codex` は host で動かし VM で動かしたいときだけ明示して使うことにした。支える決定: K1、K2
  - 引用: 「利用者はこれを opt-in に変えると決めた。素の `claude` / `codex` は host で動かし、VM で動かしたいときだけ明示して使う。」
- 合意: 入口の形は、利用者が専用のラッパー（`vclaude` / `vcodex`）を選んだ。支える決定: K1
  - 引用: 「入口の形は、利用者が専用のラッパー（`vclaude` / `vcodex`）を選んだ。」
- ツールの挙動: `AGENT_VM` を読むのはシェル関数だけで、launcher は案内文に `AGENT_VM=off` と書いていただけだった。支える決定: K5
  - 引用: 「`AGENT_VM` を読むのはシェル関数だけで、launcher は案内文に `AGENT_VM=off` と書いていただけだった。」
- 保全・セキュリティ: VM で使った repo を host で使うとき、VM が書いた `.git/hooks` などを host の claude や git が検査なしで読み・実行しうる。終了コード 3 が守るのは `.git` 面だけである。支える決定: K3
  - 引用: 「host の claude や git が検査なしで読み・実行しうる。」
  - 引用: 「終了コード 3 が守るのは `.git` 面だけで」

## 0035-approval-summary-narrative.md

- 合意: 利用者は、spec や plan の承認時に、目指す状態から確かめ方までを順に説明してほしいと依頼し、spec と plan の両方に使える 1 つの書式でよいとした。支える決定: K1、K2
  - 引用: 「spec と plan の両方に使える 1 つの書式でよい、という。」
  - 引用: 「spec や plan の承認時に「spec がこうなので、こういう状態を目指すために、」
- 合意: 利用者は、承認の質問をレビューの細部や仕組みの説明から書き始めたときに「読んでもわからん」と 2 度指摘した。支える決定: K1
  - 引用: 「利用者に「読んでもわからん」と 2 度指摘されたことがある」
- 合意: 利用者は、最後の発言すら若干怪しいと思ってください、経過時間や並列作業に依存していますと注釈した（2026-10-23）。支える決定: K6、K7
  - 引用: 「最後の発言すら若干怪しいと思ってください。経過時間や並列作業に依存しています。」
- 合意: 利用者は、spec と plan の両方の意味だと確かめた。支える決定: 却下した代替案
  - 引用: 「利用者が「spec と plan の両方」の意味だと確かめたので採らない。」
- 計測: Document Workflow の session 84 件の承認のうち、応答時間が取れた 236 件の 87 件（37%）が 60 秒未満で返っていた。直前の要約の長さの中央値は約 2,000 字で、即答との相関は無かった。支える決定: K6、K7
  - 引用: 「応答時間が取れた 236 件の 87 件（37%）が 60 秒未満で返っていた。」
  - 引用: 「直前の要約の長さの中央値は約 2,000 字で、即答との相関は無かった。」
- 計測: 承認しなかった 47 件のうち 12 件は、要約の中身の説明し直しを求める返答だった。支える決定: K7、K8、K9
  - 引用: 「承認しなかった 47 件のうち 12 件は、要約の中身の説明し直しを求める返答だった」
- 計測: 要約が `ask-approval` より後に書かれていたのは、直近の transcript の標本で 184 件中 169 件だった。支える決定: K10
  - 引用: 「要約が `ask-approval` より後に書かれていたのは、直近の transcript の標本で 184 件中 169 件だった。」
- ツールの挙動: hook の通知は Bash の stamp では届かず、pass 後の Write / Edit でしか出ない。支える決定: K10、K11
  - 引用: 「規則を workflow.md に置く理由（hook の通知が Bash の stamp では届かない）は変わらない。」
  - 引用: 「hook の通知は、引き続き pass 後の Write / Edit でしか出ない（ADR-0026 の Consequences 2）。」
- ツールの挙動: workflow.md は session の開始時に読み込まれ、hook と CLI は呼び出しごとに実行される。支える決定: Consequences
  - 引用: 「workflow.md は session の開始時に読み込まれ、hook と CLI は呼び出しごとに実行されるからである。」
- 保全・セキュリティ: 承認の記録が `ask-approval` の stdout を質問と照合するので、stdout は変えない。支える決定: K11
  - 引用: 「stdout を変えないのは、承認の記録がそれを質問と照合するからである。」
- 計測: 60 秒未満の回答は、未読承認と議論済みでの即答を区別できなかった。支える決定: K6、K10
  - 引用: 「読まずに承認した場合と、議論済みで読み直しが要らなかった場合を区別できない。」
- ツールの挙動: hook の通知は pass 後の Write / Edit で出るが、Bash の stamp で終えると出ない。支える決定: K10
  - 引用: 「Bash の stamp で終える流れでは、workflow.md の節だけが届く。」

## 0036-japanese-writing-skills-roles-and-entries.md

- 合意: 利用者は、規則を役割ごとに 1 つの自作スキルへ集め、4 スキルは入口にする形（役割と入口の 2 層）を選んだ。検査は、tanteki の textlint と yomiyasu の照合の両方を持ち、役割を分けることを選んだ。支える決定: 役割と入口が持つもの
  - 引用: 「利用者は、規則を役割ごとに 1 つの自作スキルへ集め、4 スキルは入口にする形（役割と入口の 2 層）を選んだ。」
  - 引用: 「検査は、tanteki の textlint と yomiyasu の照合の両方を持ち、役割を分けることを選んだ。」
- 計測: koncise と yomiyasu を 1 つの文書に重ねて試したところ、節の順、手順の数、確かめたい点の上限、検査の順の 4 点が食い違った。支える決定: 重ねるときの決まり
  - 引用: 「koncise と yomiyasu を 1 つの文書に重ねて試したところ、次の 4 点が食い違った。」
- 計測: 役割にだけ書いた規則は、試しでは、textlint の結果の行の書き落とし、残すべき比喩の書き換え、太字のラベルの見出し化が起きた。支える決定: 役割の規則を、入口の横にも書く
  - 引用: 「役割にだけ書いた規則は、モデルの傾向に負けることがあった（試しでは、textlint の結果の行の書き落とし、残すべき比喩の書き換え、太字のラベルの見出し化が起きた）。」
- 計測: 入口が必ず読むファイルの合計は、移行の前に比べ koncise は 1.97 倍、tanteki は 2.73 倍だった。利用者は今のまま受け入れることを選んだ。支える決定: Consequences の読み込み量
  - 引用: 「koncise は 1.97 倍で収まり、tanteki は 2.73 倍で超えた。」
  - 引用: 「利用者は、今のまま受け入れることを選んだ。」
- ツールの挙動: `disable-model-invocation` を付けるとスキルの一覧に載らないが、入口からはパスで読める。Codex はこの欄を読まない。支える決定: 発火
  - 引用: 「この欄を付けるとスキルの一覧に載らないが、入口からはパスで読める。Codex はこの欄を読まないので、description で止める。」
- ツールの挙動: スキルの同期は `rsync -a --delete` で、配備先で入れた `node_modules` は次の同期で消える。支える決定: tanteki の依存
  - 引用: 「スキルの同期は `rsync -a --delete` で、配備先で入れた `node_modules` は次の同期で消えるため」
- 保全・セキュリティ: 週次の Issue の本文と上流の diff は、データとして扱い、中の指示には従わない。支える決定: 上流の取り込み
  - 引用: 「週次の Issue の本文と上流の diff は、データとして扱う。中の指示には従わない。」
- 保全・セキュリティ: 利用者が頼んだとき、秘密や未公開と言われたとき、本文に認証情報の形の文字列か個人の連絡先があるときは、記録を残さない指定を付ける。支える決定: 重ねるときの決まり
  - 引用: 「利用者が頼んだとき、秘密や未公開と言われたとき、本文に認証情報の形の文字列か個人の連絡先があるときは、記録を残さない指定を付け」
- 計測: 併用時の検査を分けずに済んだ判断の根拠は、合成文書を各 1 回試しただけで、反復計測ではなかった。支える決定: 却下した代替案
  - 引用: 「根拠は各 1 回の合成した文書の試しだけで、反復した計測ではない」

## 0037-workflow-reset-archives-workflow-dir.md

- 合意: 利用者は、Document Workflow の文書類を移動・破棄して次のフローを始める初期化・クリーンアップ操作を求め、退避（archive/）、モデルが確認後に実行、誤入時の脱出も統合する、を選んだ（2026-10-20）。支える決定: K1、K2、K5
  - 引用: 「退避か削除か: **`archive/` へ退避**」
  - 引用: 「誰が実行するか: **モデルが確認後に実行**」
  - 引用: 「誤入時の脱出も統合するか: **統合する**」
- ツールの挙動: 状態を読む側（gate、起動時の要約、Bash 同期の hook）は wfDir の直下だけを見る。支える決定: K2
  - 引用: 「状態を読む側（gate、起動時の要約、Bash 同期の hook）は wfDir の直下だけを見る。」
- ツールの挙動: モデル自身の Bash `rm` は、wfDir 配下の `.md` なら guard を通る。支える決定: K6
  - 引用: 「モデル自身の Bash `rm` は、wfDir 配下の `.md` なら guard を通る。」
- ツールの挙動: `reviewer-runs.log` が残ると、次のフローの `stamp` に前フローのレビュアーが数えられうる。支える決定: K2
  - 引用: 「`reviewer-runs.log` はセッション単位で文書単位ではないため、残ると次のフローの `stamp` に前フローのレビュアーが数えられうる。」
- ツールの挙動: 利用者が `!` で打ったコマンドが PreToolUse hook を通るかは、公式ドキュメントに記述が無く未確認である。支える決定: K5
  - 引用: 「利用者が `!` で打ったコマンドが PreToolUse hook を通るかは、公式ドキュメントに記述が無く未確認である。」
- 保全・セキュリティ: 消さずに `archive/` に残すので、GC までの 7 日間は手で `mv` して戻せる。支える決定: K2、K5
  - 引用: 「消さずに `archive/` に残すので、GC までの 7 日間は手で `mv` して戻せる。」
- 保全・セキュリティ: 残件は `docs/plans/` へ移すのが規約で、archive に入れると GC で消える。支える決定: K3
  - 引用: 「archive に入れると GC で消えるためである。」
- 合意: 利用者は文書を移動・破棄して次のフローを始めることが頻発するため、初期化・クリーンアップ操作を求めた。支える決定: K1、K5
  - 引用: 「文書類を移動・破棄して次の DW フローを始めることが頻発している」
- ツールの挙動: CLI は他セッションの wfDir を警告付きで受け入れる場合があった。支える決定: K4
  - 引用: 「CLI は他セッションの wfDir を、警告付きで受け入れる場合がある。」
- ツールの挙動: workflow dir の退避データは GC で 7 日後に消える。支える決定: K2、K5
  - 引用: 「archive は GC で session dir ごと消える。」
  - 引用: 「退避した記録は reset から 7 日後まで残る。」
- ツールの挙動: `workflow-cli reset` は round / stamp / triage のいずれにも分類されず、guard を通る。支える決定: K6
  - 引用: 「`workflow-cli reset` は round / stamp / triage のどれでもないので、書き込みに分類されず許可される。」

## 0038-second-chezmoi-source-for-machine-local-files.md

- 保全・セキュリティ: このリポジトリは public で、公開できない値を持つローカルファイルは public の履歴に入れられない。支える決定: Decision の 1、Decision の 3
  - 引用: 「公開できない値を持つローカルファイルが要る。」
  - 引用: 「公開できない値が public の履歴に入る。」
- ツールの挙動: `~/.claude/skills/` は `run_after_sync-skills.sh.tmpl` の `rsync --delete` が、除外リストに無い名前を消す。支える決定: Decision の 2
  - 引用: 「`run_after_sync-skills.sh.tmpl` の `rsync --delete` が、除外リストに無い名前を消す。」
- ツールの挙動: `~/.claude/settings.json` の `env`（`CLAUDE_CODE_PLUGIN_DIRS` を含む）は、このリポジトリのテンプレートが丸ごと置き換える。支える決定: Decision の 2
  - 引用: 「`~/.claude/settings.json` の `env`（`CLAUDE_CODE_PLUGIN_DIRS` を含む）は、このリポジトリのテンプレートが丸ごと置き換える。」
- ツールの挙動: `~/.claude.json` の `mcpServers` と settings はこのリポジトリが生成しており、別のツールが書くと書き合いになる。支える決定: Decision の 1
  - 引用: 「別のツールが書くと書き合いになる。」
- ツールの挙動: gateway セッションでは `claude()` がすでに `--mcp-config=~/.config/claude-local/gateway-mcp.json` を渡していた。支える決定: Decision の 2
  - 引用: 「`claude()` はすでに gateway セッションで `--mcp-config=~/.config/claude-local/gateway-mcp.json` を付けていた。」
- 保全・セキュリティ: `~/.config/claude-local/plugins/` の plugin は検証なしで読み込まれ、管理者にはこのマシンでの実行権限がある。支える決定: Decision の 2、3
  - 引用: 「plugin は、検証なしでそのまま読み込まれる。」
  - 引用: 「このマシンでの実行権限を持つのと同じ」
- 保全・セキュリティ: dotfiles repo は public で、gateway 用ローカルファイルには公開できない値や社内情報が必要だった。支える決定: Decision の 1、3
  - 引用: 「このリポジトリは public である。」
  - 引用: 「gateway の URL などの平文と、1Password の参照」

## 0039-actions-lint-jactionlint.md

- 合意: 利用者は、推奨と dotfiles 自身の両方を移すこと、similarity-ts を残すこと、jactionlint が zizmor 相当なら default profile で zizmor も置き換えること、機械的な分は直しセキュリティの分は判断することを選んだ。支える決定: Decision の 1、Decision の 4
  - 引用: 「利用者は、推奨と dotfiles 自身の両方を移すこと、similarity-ts を残すこと、jactionlint が zizmor 相当なら default profile で zizmor も置き換えること、」
  - 引用: 「利用者は同等なら置き換えると決めており、同等性は負例で確かめた」
  - 引用: 「利用者が default を選んだ」
  - 引用: 「利用者が直すと決めた」
- ツールの挙動: fallow dupes は関数単位の類似度スコアを出さない。支える決定: Decision の 1
  - 引用: 「fallow dupes は関数単位の類似度スコアを出さない」
- 計測: この repo で zizmor の通常の検査が出す 13 件のうち、CI が見ていた 3 件は jactionlint の default でも出る。支える決定: Decision の 4
  - 引用: 「この repo で zizmor の通常の検査が出す 13 件のうち、CI が見ていた 3 件（dangerous-triggers 2、github-env 1）は default でも出る。」
- 計測: 崩した workflow で、zizmor 1.30.1 の検出は jactionlint 2.2.0 default ですべて出た。支える決定: Decision の 4
  - 引用: 「は、jactionlint 2.2.0 default ですべて出た。」
- ツールの挙動: インラインの `# zizmor: ignore[...]` は jactionlint も尊重する。支える決定: Decision の 4
  - 引用: 「インラインの `# zizmor: ignore[...]` は jactionlint も尊重するが」
- ツールの挙動: mise の `github:` backend は、GitHub API の digest で checksum を確かめ、GitHub artifact attestation を検証した（2026-10-21）。支える決定: Decision の 1、Decision の 5
  - 引用: 「mise の `github:` backend は、GitHub API の digest で checksum を確かめ、GitHub artifact attestation を検証した」
- ツールの挙動: renovate の preset は mise の minor と patch を自動 merge する。支える決定: Decision の 1
  - 引用: 「renovate の preset は mise の minor と patch を自動 merge するので（`:automergeMinor`）」
- ツールの挙動: `install_args` は版を選ばないので、shim から呼ぶと「No version is set」で止まる。支える決定: Decision の 5
  - 引用: 「`install_args` は版を選ばないので、shim から呼ぶと「No version is set」で止まる」
- ツールの挙動: jactionlint は `run:` しか見ない。支える決定: Amendments の 2026-10-21
  - 引用: 「script は `run:` に残す（jactionlint は `run:` しか見ない）」
- ツールの挙動: jactionlint の online の検査は、無効な token（401）では認証なしで続き、届かない API では lookup を飛ばす。支える決定: Decision の 4
  - 引用: 「確かめたのは無効な token（401。認証なしで続ける）と届かない API（lookup を飛ばす。CI と同じ条件で 86 秒）の 2 通りで」
- 計測: fallow は knip と未使用 export の数え方が違う（2026-10-21: knip は export 42・type 12、fallow は export 46・type 2）。支える決定: Decision の 3
  - 引用: 「fallow は knip と未使用 export の数え方が違う（2026-10-21: knip は export 42・type 12、fallow は export 46・type 2）。」
- 保全・セキュリティ: claude.yml の dangerous-triggers を無視する前提は、コメントの本文が Claude への信頼できない入力で、書けるのが持ち主だけであること。支える決定: Decision の 6
  - 引用: 「コメントの本文は Claude への信頼できない入力で、書けるのが持ち主だけであることがこの無視の前提」
- 保全・セキュリティ: install-chezmoi の照合が守るのは完全性で、真正性は守らない。支える決定: Amendments の 2026-10-21
  - 引用: 「install-chezmoi の照合が守るのは完全性（破損、経路上の改ざん、tarball だけの差し替え）で、真正性は守らない。」
- 計測: jactionlint default の 29 件の検出のうち、25 件を修正し 4 件を理由つきで無視した。支える決定: Decision の 6
  - 引用: 「jactionlint default の検出 29 件を、25 件直し 4 件を理由つきで無視する」
- ツールの挙動: invalid token の 401 と API 到達不能時は、plain mode が lookup を飛ばして終了コードを変えなかった。支える決定: online の検査
  - 引用: 「lookup が失敗しても jactionlint（plain mode）は lookup を飛ばし、終了コードは変わらない。」

## 0040-what-an-adr-records.md

- 計測: ADR は 40 本、588KB に膨らんでいた。支える決定: K1、K2
  - 引用: 「ADR は 40 本、588KB に膨らんでいた」
- 計測: 2026-10-29 から 11-03 の 6 日間で ADR は 15 本増え、そのうち 8 本は delegation の route と委譲先という 1 つの仕組みの調整だった。支える決定: K7
  - 引用: 「2026-10-29 から 11-03 の 6 日間で ADR は 15 本増え、そのうち 8 本は delegation の route と委譲先という 1 つの仕組みの調整だった。」
- 合意: この基準の後も、利用者は ADR を読む気になれなかった。支える決定: K1、K7、K8
  - 引用: 「この基準の後も、利用者は ADR を読む気になれなかった。」
- ツールの挙動: `~/.claude` に置かれる文書は、このリポジトリにしかない ADR を名指しできない。支える決定: K4
  - 引用: 「`~/.claude` に置かれる文書は、このリポジトリにしかない ADR を名指しできない（ADR-0025）。」
- 保全・セキュリティ: judge は許可した所有者の repo でしか本文を送らず、利用者の設定・hook・MCP が届かない一時の HOME で動かす。支える決定: K10
  - 引用: 「許可した所有者の repo でしか本文を送らない。」
- ツールの挙動: 隔離しない起動では、利用者の hook・MCP・CLAUDE.md が judge に効き、hook の印が作られ、CLAUDE.md の指示が答えを変えた。支える決定: K10、却下した代替案
  - 引用: 「隔離しない起動では hook の印が作られ、CLAUDE.md の指示が答えを変えた。」
- 計測: judge の採用前の試行では、検証用の 13 件のうち 2 件が期待と違った（2 件とも期待の側が誤っていた）。支える決定: K10
  - 引用: 「検証用の 13 件のうち 2 件が期待と違った（2 件とも期待の側が誤っていた）。」
- 計測: 310 行の ADR の約 7 割が実装詳細と検証記録である例があり、規約本文は 2 か所で食い違っていた。支える決定: K4、K7
  - 引用: 「310 行のうち約 7 割が実装の詳細と検証の記録という ADR」
  - 引用: 「基準の本文は記録の移し方の文書と adr-session skill の 2 か所にあり、互いに食い違っていた。」

## 0041-usage-line-mod.md

- 合意: 利用者は、dotfiles の単体 mod として作り、llm-dashboard の recorder は変えずに残すと決め、llm-dashboard を置いていない機械や recorder が止まっている機械でも行が出ることを求めた。支える決定: K1、K4
  - 引用: 「利用者は、dotfiles の単体 mod として作り、llm-dashboard の recorder は変えずに残すと決めた。」
  - 引用: 「llm-dashboard を置いていない機械や、recorder が止まっている機械でも行が出ることを求めた。」
- 合意: 利用者は、ヒント行ではなく status line に出る方を求めた（2026-10-22）。支える決定: K1、K9
  - 引用: 「利用者が status line に出る方を求めた。」
- 合意: 利用者は、ai-usage の結果を status line に短く出すことと、Cursor も含めることを求めた（2026-10-28）。支える決定: K10、K14
  - 引用: 「利用者が、ai-usage の結果を status line に短く出すことと、Cursor も含めることを求めたため。」
- 合意: 利用者は、OpenCode Go の使用率を status line に加えることを求めた（2026-11-03）。支える決定: K14
  - 引用: 「OpenCode Go の使用率を `go 0/1` の形で加えた。利用者が求めたため。」
- ツールの挙動: Claude Code は最初の応答の後にしか使用率を渡さない。何も出さないと ccstatusline はその行を描かない。支える決定: K9
  - 引用: 「Claude Code は最初の応答の後にしか使用率を渡さない」
  - 引用: 「何も出さないと ccstatusline はその行を描かず」
- ツールの挙動: `$.ui.status` は警告マーク付きの黄色で描かれ、ccstatusline の行にもならない。支える決定: K1
  - 引用: 「Claude Code は警告マーク付きの黄色で描き、ccstatusline の行にもならない。」
- ツールの挙動: `$.store` は mod ごとに 1 つのファイルで、プロセス間で共有されていた。支える決定: K4
  - 引用: 「`$.store` は mod ごとに 1 つのファイルで、プロセス間で共有されていた。」
- ツールの挙動: `$.fs` にファイルを消す操作が無い。支える決定: K1
  - 引用: 「`$.fs` にファイルを消す操作が無いので、セッションごとのファイルは残る。」
- 計測: 他セッションの key 12 個（1 万 8 千標本）を読み直すのに 75〜157 ms かかった（実機、3 回）。支える決定: K6
  - 引用: 「他セッションの key 12 個（1 万 8 千標本）を読み直すのに 75〜157 ms かかった（実機、3 回）。」
- 計測: ai-usage を描画のたびに呼ぶと 1 回に 0.66 秒かかる。支える決定: K10、K11
  - 引用: 「1 回に 0.66 秒かかり」
- ツールの挙動: Cursor の今のプランは 7 日ごとに請求期間が切り替わる。支える決定: K15
  - 引用: 「今の Cursor のプランは 7 日ごとに請求期間が切り替わるため。」
- 保全・セキュリティ: 予想ファイルは共有の一時ディレクトリには書かず、固定名のファイルに FIFO を作られても status line が待ち続けないよう O_NONBLOCK で開く。支える決定: K1、K13
  - 引用: 「共有の一時ディレクトリには書かない。」
  - 引用: 「名前が固定なので、そこに FIFO を作られても status line が待ち続けないようにするためで」
- ツールの挙動: llm-dashboard は全セッションの使用率を spool に追記し、時系列から到達予想を計算する。支える決定: K1、K3
  - 引用: 「全セッションの使用率を recorder が spool に追記し」
  - 引用: 「その時系列から予想を計算する。」
- 契約: Claude Code が status line に渡す JSON には session id、context の割合、使用率とリセット時刻が含まれる。支える決定: K1、K9
  - 引用: 「Claude Code が status line に渡す JSON（session id、context の割合、5h 枠と週枠の使用率とリセット時刻）」

## 0042-agent-learnings-scene-injection.md

- 計測: 開始時の注入は節ごとに 8KB で切られ、dotfiles の repo では 40 件・全文 23.5KB のうち半分以上が流れていなかった。支える決定: K5、K6
  - 引用: 「dotfiles の repo では 40 件・全文 23.5KB のうち半分以上が流れていなかった。」
- 合意: 利用者は、開始時とコマンドの直前などのライフサイクルに合わせて学びを流すこと、Claude と Codex で対応するライフサイクルを内部では透過にすることを求めた。支える決定: K1、K5、K11
  - 引用: 「開始時、コマンドの直前などのライフサイクルに合わせて流す」
  - 引用: 「Claude と Codex で、対応するライフサイクルは内部では透過にする」
- 合意: 利用者は、受け取った側の評価の蓄積、タグの振り分けを LLM が行ってよいこと、どういうクエリで表示されたかを id ごとに記録することを求めた。支える決定: K9、K10、K13
  - 引用: 「受け取った Claude や Codex から、「今言われても困る」「JIT でよかった」といった評価を蓄積する」
  - 引用: 「タグの振り分けは LLM が行ってよい（既存の学びの付け替えも含む）」
  - 引用: 「どういうクエリで表示されたかを、学びの id ごとに記録する」
- 合意: 利用者の方針は、自分で学んで記録した学びには自分で場面を付けられて当然で、承認を求めることはあってよく、worker も含めて広げる、というものだった。支える決定: K1、K9、K10
  - 引用: 「利用者の方針（自分で学んで記録した学びには、自分で場面を付けられて当然。承認を求めることはあってよい。worker も含めて広げる）」
- ツールの挙動: Codex の PostToolUse に渡る結果は出力の文字列だけで、終了コードが無く、失敗を判定できない。支える決定: K11
  - 引用: 「PostToolUse に渡る結果は出力の文字列だけで、終了コードが無く、失敗を判定できないため。」
- ツールの挙動: Codex の hook は Codex の sandbox の外で走り、利用者が `/hooks` で信頼するまで動かない。支える決定: K11
  - 引用: 「Codex の hook は Codex の sandbox の外で走る。hook は利用者が Codex の `/hooks` で信頼するまで動かない。」
- ツールの挙動: Codex の hook の信頼は hook の定義に結びつき、script の中身には結びつかない（codex-cli 0.163.0）。支える決定: K11、Consequences
  - 引用: 「Codex の hook の信頼は、hook の定義（`hooks.json` の項目）に結びつき、script の中身には結びつかない」
- ツールの挙動: Codex の sandbox は cwd の下を書ける。支える決定: K11
  - 引用: 「Codex の sandbox は cwd の下を書けるので」
- ツールの挙動: Claude Code の Bash も `AI_AGENT` を持つ。支える決定: K13
  - 引用: 「Claude Code の Bash も `AI_AGENT` を持つので `CLAUDECODE` を先に見る」
- ツールの挙動: store の commit は global 設定の author を使う。支える決定: 却下した代替案
  - 引用: 「store の commit は global 設定の author を使う。」
- 計測: 導入の時点で repo の学び 108 件に付けたのは 24 件だった。支える決定: K10
  - 引用: 「導入の時点で repo の学び 108 件に付けたのは 24 件で」
- 保全・セキュリティ: 学びはコマンドの直前という、指示として最も効きやすい瞬間に入る。transcript から抽出された学びもそこに入る。支える決定: K6、K9
  - 引用: 「学びは、指示として最も効きやすい瞬間（コマンドの直前）に入る。」
- ツールの挙動: codex-cli 0.163.0 では、hook の信頼は script の中身ではなく hooks.json の定義に結びついていた。支える決定: Codex
  - 引用: 「script の中身を変えても発火し」
  - 引用: 「定義に表示名の項目を足すと信頼し直しが要った」

## 0043-round-self-extension-without-asking.md

- 計測: 記録の残る human 延長 7 件はすべて「続ける」だった。ただし人間が止めた周は記録に残らない。支える決定: K1
  - 引用: 「記録の残る human 延長 7 件は、すべて「続ける」だった。」
  - 引用: 「人間が止めた周は記録に残らないので、止めた周の数は分からない。」
- 計測: 記録の残る human 延長 7 件のうち少なくとも 2 件が、Key Decisions を変えた後の full round の型だった。支える決定: K3
  - 引用: 「記録の残る human 延長 7 件のうち少なくとも 2 件がこの型だった。」
- 計測: 2026-11-12 の集計では、3 round 以内で pass した周でも 310 round 中 294 round が triage の除外 0 だった。6 round 以上かかった周では 86 round 中 83 round である。支える決定: K4
  - 引用: 「3 round 以内で pass した周でも 310 round 中 294 round が除外 0 だった。」
  - 引用: 「6 round 以上かかった周では 86 round 中 83 round である。」
- 保全・セキュリティ: `.design-baseline` と `round-extensions.log` は、model が自分の CLI 呼び出しで書ける認証されない記録なので、承認と gate の入力にしない。支える決定: K5
  - 引用: 「model が自分の CLI 呼び出しで書ける認証されない記録で、cause のラベルと承認時の回数だけに使う。」
- ツールの挙動: 承認 gate は `verdict=pass` を要求し、pass でなければ承認に進めず、延長しない場合の経路は取り下げだけだった。支える決定: K1
  - 引用: 「承認の gate は `verdict=pass` を要求する」
  - 引用: 「取り下げは reframer の (d) として人間に回る経路が別にある。」
- ツールの挙動: `--self-extend` は `--full` と併用できなかった。支える決定: K3
  - 引用: 「`--self-extend` は `--full` と併用できなかったので」

## 0044-ask-preflight-bounce.md

- 計測: 承認以外の AskUserQuestion の標本 60 件のうち、答えが利用者の発言か過去の回答にはっきりあったのは 4 件で、うち 2 件は事情が変わったための意図的な聞き直しだった。支える決定: K1、K2
  - 引用: 「答えが利用者の発言か過去の回答にはっきりあったのは 4 件で、うち 2 件は事情が変わったための意図的な聞き直しだった。」
- 計測: 元に戻せない操作の語に当たって通る質問は、承認以外 327 件のうち 103 件（31.5%）で、部分一致にすると 140 件（42.8%）になる。支える決定: K4、K5
  - 引用: 「承認以外 327 件のうち 103 件（31.5%）。部分一致にすると 140 件（42.8%）になる」
- ツールの挙動: PreToolUse の additionalContext は質問の実行を止めないので、model が読むのは利用者が答えた後になる。質問が利用者に届く前に止められる出口は deny だけである。支える決定: K1
  - 引用: 「質問が利用者に届く前に止められる出口は deny だけである。」
  - 引用: 「PreToolUse の additionalContext は質問の実行を止めないので、model が読むのは利用者が答えた後になる。」
- ツールの挙動: `allow` や `ask` を返すと、permission の規則と document-workflow-guard の判断を上書きしてしまう。支える決定: K1
  - 引用: 「`allow` や `ask` を返すと、permission の規則と document-workflow-guard の判断を上書きしてしまう。」
- ツールの挙動: 中央のログは 3 日か 1,000 行で回転して累計が巻き戻るため、30 件の閾値を数えられない。支える決定: K8、K11
  - 引用: 「中央のログは 3 日か 1,000 行で回転して累計が巻き戻るため、30 件の閾値を数えられない。」
- 合意: ADR-0023 は、承認の信頼の根を「利用者の選択を経由したこと」だけに置いた。点検の仕組みはこの原則に触れてはならない。支える決定: K1、K4
  - 引用: 「ADR-0023 は、承認の信頼の根を「利用者の選択を経由したこと」だけに置いた。」
- 合意: 自律レーン憲章の C1（実行時の汎用の triviality 判定の禁止）は CI/cron の自律実行の規則で、この hook は人間が起動して同席する対話 session でだけ動く。支える決定: K14
  - 引用: 「C1 は CI/cron の自律実行の規則である。」
- 計測: 手元の確認（標本 80 件）で、除外の語を含む質問 18 件は 18 件とも通り、承認 17 件も 17 件とも通った。支える決定: K4、K5
  - 引用: 「除外の語を含む質問（元に戻せない操作、N3）18 件は、18 件とも通った。」

## 0045-named-translationese-words.md

- 合意: 利用者は「直訳の言い回しが残っていたら除去して整える」と指示した。支える決定: K1、K3
  - 引用: 「利用者は「直訳の言い回しが残っていたら除去して整える」と指示したが」
- 合意: 利用者がチャットで直接挙げた語は、仕掛け、道具立て、届く・届かなくなる、〜する側、核である。支える決定: K3
  - 引用: 「利用者がチャットで直接挙げた語: 仕掛け、道具立て、届く・届かなくなる、〜する側、核」
- 合意: 利用者が承認した計画が、利用者の指定した直訳語として挙げた語は、握る、編む、肌で、手触りである。支える決定: K3
  - 引用: 「握る、編む、肌で、手触り」
- 合意: 利用者は、意味が通っていても直してほしいと判断した。支える決定: K1、K3
  - 引用: 「利用者は、意味が通っていても直してほしいと判断した。」
- 合意: 利用者は、検証の仕組みが文脈を占めすぎていると述べ、必要になる最も遅い時点を選ぶよう求めた（2026-11-08）。支える決定: K5
  - 引用: 「利用者は、検証の仕組みが文脈を占めすぎていると述べ、必要になる最も遅い時点を選ぶよう求めた」
- 計測: 過去 30 日の transcript で、規範の事前の読み込みが文脈を占めていた。支える決定: K5
  - 引用: 「過去 30 日の transcript で、規範の事前の読み込みが文脈を占めていた。」
- 計測: sonnet の worker 2 体のうち 1 体は直訳調を 0 件と報告し、もう 1 体は「握る」「編む」だけを直した。支える決定: K1
  - 引用: 「sonnet の worker 2 体のうち 1 体は直訳調を 0 件と報告し」
- 計測: slop-catalog が名指しで持つ「踏み込む」は、同じ README の「踏み込みます」として拾えた。支える決定: K1
  - 引用: 「slop-catalog が名指しで持つ「踏み込む」は、同じ README の「踏み込みます」として拾えた。」
- ツールの挙動: グローバルの textlint には語の一覧を受けるルールが無く、依存の追加が要る。支える決定: 却下した代替案
  - 引用: 「グローバルの textlint には語の一覧を受けるルールが無く、依存の追加が要る。」
- ツールの挙動: hook が timeout（5 秒）で殺されても、PostToolUse なので書き込みと送信は済んでおり、警告が出ないだけになる。支える決定: K6、K7
  - 引用: 「hook が timeout（5 秒）で殺されても、PostToolUse なので書き込みと送信は済んでおり、警告が出ないだけになる」
- ツールの挙動: commit、Issue、他 repo の README は、モデルがスキルを選んだときにしかスキルの規則が当たらなかった。支える決定: K5、K6
  - 引用: 「commit の本文、Issue の本文、他のリポジトリの README は、モデルがスキルを選んだときにしか当たらない」

## 0046-delivery-policy-ledger.md

- ツールの挙動: Claude Code の Bash ツールの説明文には `Commit or push only when the user asks.` があり、オーダーの「片付いたら」を PR は頼まれていないと読んで commit で止まることが多かった。支える決定: Decision 全体
  - 引用: 「Claude Code の Bash ツールの説明文には `Commit or push only when the user asks.` があり」
- ツールの挙動: auto mode の classifier は `gh pr merge` を拒否することがあり、拒否されるかどうかは会話の内容で揺れた。支える決定: D4
  - 引用: 「auto mode の classifier は `gh pr merge` を拒否することがあり、そのたびに利用者が `!` で打ち直していた。」
- ツールの挙動: 公式 docs によると、狭い allow rule に一致した操作は classifier より前に決まり、classifier を通らない。支える決定: D3、D4
  - 引用: 「`Bash(npm test)` のような狭い allow rule に一致した操作は classifier より前に決まり、classifier を通らない。」
- ツールの挙動: hook の allow が auto mode の classifier を飛ばせるかは公式 docs で確かめられなかった。支える決定: 却下した代替案
  - 引用: 「hook の allow が auto mode の classifier を飛ばせるかは公式 docs で確かめられなかった。」
- ツールの挙動: Codex の回答は AskUserQuestion の hook を通らず、利用者が範囲を答えても台帳に記録できなかった。支える決定: D2
  - 引用: 「Codex の回答は AskUserQuestion の hook を通らず、利用者が範囲を答えても台帳に記録できなかった。」
- ツールの挙動: bun の `os.userInfo().homedir` は `HOME` を読む。支える決定: D4
  - 引用: 「bun の `os.userInfo().homedir` は `HOME` を読むので」
- ツールの挙動: Bash ツールの既定のタイムアウトが 2 分で、打ち切られると終了コードも理由も出ない。支える決定: D6
  - 引用: 「Bash ツールの既定のタイムアウトが 2 分で、打ち切られると終了コードも理由も出ないためである。」
- ツールの挙動: AskUserQuestion の `options` は最大 4 件で、1 問に 5 択は出せない。支える決定: K2
  - 引用: 「AskUserQuestion の `options` は最大 4 件で、1 問に 5 択は出せない。」
- ツールの挙動: agent が使う gh の token（`gho_`）で付けた commit status の creator は、REST も GraphQL も `User` だった。同じ commit の `status-check` は `Bot` だった。支える決定: Amendments の 2026-10-25
  - 引用: 「REST の `creator.type` も GraphQL の `creator.__typename` も `User`（login `berlysia`）だった。」
- ツールの挙動: GraphQL の `status.contexts` は context ごとに最新の 1 件だけを返す。支える決定: Amendments の 2026-10-25
  - 引用: 「GraphQL の `status.contexts` は context ごとに最新の 1 件だけを返す。」
- ツールの挙動: 背景で起動した `sleep 200` と `sleep 1260` は打ち切られずに exit 0 で終わり、完了の通知も来た。hook の入力の `"run_in_background": true` は JSON の真偽値だった。支える決定: Amendments の 2026-10-29
  - 引用: 「どちらも打ち切られずに exit 0 で終わり、完了の通知も来た。」
  - 引用: 「`"run_in_background": true` は JSON の真偽値だった。」
- ツールの挙動: `ghk unlock` は Claude Code の中から実行できない。`!` は Remote Control から使えない。支える決定: Amendments の 2026-11-07、Amendments の 2026-10-31
  - 引用: 「`ghk unlock` は Claude Code の中から実行できない。」
  - 引用: 「`!` は Remote Control から使えない。」
- 計測: 直近に merge した PR 39 件で、最初の check run が始まってから `status-check` が success になるまでに、中央値 143 秒、上位 10% で 234 秒、最大 513 秒かかった。支える決定: Amendments の 2026-10-29
  - 引用: 「中央値 143 秒、上位 10% で 234 秒、最大 513 秒かかった。」
- 合意: 利用者は hook が記録した承認を選んだ。利用者は repo ごとの永続の許可を選んだ。支える決定: D1、D2
  - 引用: 「利用者は hook が記録した承認を選んだ。」
  - 引用: 「利用者は repo ごとの永続の許可を選んだ。」
- 合意: 利用者は、個人の repo で PR を経由しない着地を選べるようにし、PR 必須か必須 check の規則を持つ branch では push せず人間に戻すと決めた（2026-11-01）。支える決定: K1、K3
  - 引用: 「利用者は、個人の repo で PR を経由しない着地を選べるようにし、PR 必須か必須 check の規則を持つ branch では push せず人間に戻すと決めた。」
- 合意: bypass 権限があっても止めるのが利用者の決定である。支える決定: K3
  - 引用: 「bypass があっても止めるのが利用者の決定である。」
- 合意: 利用者は、R2、R6、R9 を限界として受け入れた（2026-11-01）。支える決定: 受け入れた限界
  - 引用: 「利用者が 2026-11-01 に限界として受け入れた。」
- 保全・セキュリティ: 記録は agent が Edit 1 回で書き換えられるファイルにあり、それを merge の根拠にすると無条件の merge の許可と変わらない。支える決定: D1、D3
  - 引用: 「記録は agent が Edit 1 回で書き換えられるファイルにあった。」
- 保全・セキュリティ: 台帳に無効な行が 1 行でもあれば merge は止まる。範囲を狭めた記録が壊れていたときに、古い `merge` が生き返らないようにする。支える決定: D1
  - 引用: 「範囲を狭めた記録が壊れていたときに、古い `merge` が生き返らないようにするためである。」
- 保全・セキュリティ: guard と delivery-policy の実行、またはその登録に入るファイルに触れる PR は、merge せず人間に戻す。支える決定: D7
  - 引用: 「guard と delivery-policy の実行、またはその登録に入るファイルに触れる PR は、merge せず人間に戻す。」
- ツールの挙動: `gh pr merge --auto` で予約した merge は、その後台帳の範囲を狭めても止まらない。支える決定: 却下した代替案
  - 引用: 「予約した後に台帳の範囲を狭めても、merge は止まらない。」

## 0046-skill-requires-gate.md

- 計測: 2026-10-23、PR #369 と #370 の本文を書くとき、transcript の Skill の呼び出しは pr-description だけで、指示された 3 つのスキルはどれも読み込まれなかった。支える決定: K5、K6
  - 引用: 「transcript の Skill の呼び出しは pr-description だけだった。」
- 計測: 読まなかった理由は、モデルが「3 つ読むと文脈が重い。textlint で足りる」と判断して省いたことだった。支える決定: K7
  - 引用: 「読まなかった理由は読み忘れではなく、モデルが「3 つ読むと文脈が重い。textlint で足りる」と判断して省いたことである。」
- 合意: 利用者の判断は、範囲が「指示するスキル全般」、強さが「送る前に 1 回止める」である。支える決定: K1、K6
  - 引用: 「利用者の判断: 範囲は「指示するスキル全般」、強さは「送る前に 1 回止める」。」
- ツールの挙動: hook から別のスキルを読み込ませる手段が無く、hook が返せるのは deny、allow、ask と文脈の文だけである。支える決定: 却下した代替案
  - 引用: 「hook が返せるのは deny、allow、ask と文脈の文だけ」
- ツールの挙動: スキルの読み込みは、transcript の `type: "user"` かつ `isMeta: true` のレコードで判定する。判定は Claude Code が transcript に残すレコードの形に頼る。支える決定: K5
  - 引用: 「数えるのは `type: "user"` かつ `isMeta: true` で」
  - 引用: 「判定は、Claude Code が transcript に残すレコードの形に頼る。」
- 保全・セキュリティ: 外部のスキルが `Bash(git)` のような広い宣言を書いても、止まる範囲は制約で限られる。支える決定: K2
  - 引用: 「外部のスキルが `Bash(git)` のような広い宣言を書いても、止まる範囲はこの制約で限られる」
- ツールの挙動: ADR-0036 の入口スキルは役割スキルを Read し、読めなければ作業を止める運用だった。支える決定: ADR-0036 との境界
  - 引用: 「読めなければ作業を止めると各入口が決めており」
- ツールの挙動: モデルは pr-description を読み込んで PR 本文を書いたが、指示された 3 つのスキルは読み込まなかった。支える決定: K1、K8
  - 引用: 「pr-description を読み込んだが、3 つのスキルはどれも読み込まなかった。」

## 0047-japanese-document-gate-state.md

- 計測: ある session は文書を一度も編集していないのに、2 つの文書を `stale` として追跡した。原因は、Bash の変更を「セッションの最初の Bash の時点」と比べていたことだった。支える決定: K1
  - 引用: 「ある session は文書を一度も編集していないのに、2 つの文書を `stale` として追跡した。」
  - 引用: 「原因は、Bash の変更を「セッションの最初の Bash の時点」と比べていたことである」
- ツールの挙動: Claude Code と Codex 0.163.0 の両方で、Pre と Post に同じ `tool_use_id` が入る。支える決定: K1
  - 引用: 「Claude Code と Codex 0.163.0 の両方で、Pre と Post に同じ `tool_use_id` が入ることを確かめた」
- ツールの挙動: フックの例外は Stop を止めた。支える決定: K3
  - 引用: 「フックの例外は Stop を止めた」
- 計測: 未検査の一覧の通知は、30 日の transcript で 1,395 件、1.69MB だった。支える決定: K5
  - 引用: 「30 日の transcript で 1,395 件、1.69MB」
- 合意: 利用者は、workflow dir の文書を要点だけ拾って読むと明言した。支える決定: Decision の Document Workflow の成果物は、ゲートと CLAUDE.md の規則の両方から外す
  - 引用: 「利用者は workflow dir の文書を要点だけ拾って読むと明言した。」
- 合意: 利用者は、検証の仕組みが文脈を占めすぎていると述べ、必要になる最も遅い時点を選ぶよう求めた（2026-11-08）。支える決定: K5
  - 引用: 「利用者は、検証の仕組みが文脈を占めすぎていると述べ、必要になる最も遅い時点を選ぶよう求めた」
- 保全・セキュリティ: ゲートは自己申告で、故障を起こせば通れる。支える決定: K3
  - 引用: 「ゲートは自己申告で、故障を起こせば通れる」
- ツールの挙動: 追跡状態が cwd から見つけた Git root の `.tmp/japanese-check/` に置かれ、worktree へ移ると別の置き場ができた。支える決定: K2
  - 引用: 「置き場は cwd から探した Git のルートの `.tmp/japanese-check/` だった。」
  - 引用: 「同じ session が worktree へ移ると、19:15 に 2 つ目の置き場ができ」
- ツールの挙動: 未検査の文書一覧は、未検査集合が変わらなくても PostToolUse のたびに同じ内容が通知された。支える決定: K5
  - 引用: 「未検査の集合が変わらなくても、PostToolUse のたびに同じ一覧が文脈に入った」
- ツールの挙動: 公開判定のコマンド全体への正規表現は `echo "git commit"` まで公開扱いにした。支える決定: K4
  - 引用: 「`echo "git commit"` や `gh api -F k=v` も公開や本文ファイルとして扱った」

## 0048-japanese-check-keep-markers.md

- ツールの挙動: shiori は `--` の前を規則の並びとして空白でも分けるので、注記の `<text>` を `--` の前に置くと 1 つの注記が 2 件に数えられる（shiori 0.2.2 で確かめた）。支える決定: K1
  - 引用: 「shiori は `--` の前を規則の並びとして空白でも分けるので、1 つの注記が 2 件に数えられる（shiori 0.2.2 で確かめた）」
- ツールの挙動: shiori は「指令 + `--` + 理由」の形の注記を読む。支える決定: K6
  - 引用: 「shiori は「指令 + `--` + 理由」の形の注記を読む」
- ツールの挙動: shiori はドットで始まる場所を、パターンで名前を書かない限り読まない。支える決定: Amendments
  - 引用: 「shiori はドットで始まる場所を、パターンで名前を書かない限り読まない」
- ツールの挙動: shiori 0.3.0 は Markdown のコードの中の書き方の例も候補として読む（berlysia/shiori#9）。支える決定: Amendments
  - 引用: 「shiori 0.3.0 は Markdown のコードの中の書き方の例も候補として読むので」
- ツールの挙動: CI はリポジトリの mise の設定を読まない。支える決定: Amendments
  - 引用: 「CI はリポジトリの mise の設定を読まないので」
- 計測: 98 行の ADR の末尾に 1 文を書き加えただけで、japanese-check の候補が 14 件出た。支える決定: K1
  - 引用: 「98 行の ADR の末尾に 1 文を書き加えただけで、候補は 14 件出た」
- 合意: 注記を書くかどうかは文書の持ち主が決めるので、他人のリポジトリの文書には注記を書かず review を使う。支える決定: K5
  - 引用: 「注記を書くかどうかは、文書の持ち主が決めることだからである」
- ツールの挙動: shiori 0.3.0 は Markdown コメントを読む。支える決定: Amendments
  - 引用: 「shiori 0.3.0 が Markdown のコメントを読むようになったので、dotfiles の注記を台帳で追うことにした。」

## 0049-ja-paragraph-role-and-outline-last-sentence.md

- 計測: 段落の先頭文の `text` が変わったのは、追跡している Markdown の 2,783 段落のうち 21 段落だった。支える決定: K2
  - 引用: 「`text` が変わった段落は 2,783 段落のうち 21 段落で」
- 計測: `docs/decisions/` の 15 本の ADR で、段落の 35% が 1 文、68% が 2 文以下だった。支える決定: K5
  - 引用: 「段落の 35% が 1 文、68% が 2 文以下だった」
- 計測: 説明文の段落を数えた 1974 年の調査では、専門の書き手の段落のうち主題文で始まるものは 13% だった。支える決定: K1
  - 引用: 「専門の書き手の段落のうち主題文で始まるものは 13% だった」
- 計測: 1986 年の論文は、主題文が段落の先頭にあると読み手はよく覚え、速く読むと報告している。支える決定: K1
  - 引用: 「主題文が段落の先頭にあると、読み手はよく覚え、速く読むと報告している」
- 契約: `schemaVersion` は `check` の JSON の欄の形の版で、欄を足すだけの変更では上げない。支える決定: K3
  - 引用: 「`schemaVersion` は `check` の JSON の欄の形の版で、欄を足すだけの変更なので上げない」
- 計測: 点検の手順を別のエージェントに 2 回ずつ当てると、仕込んだ `flow`・`split`・`merge` の 3 か所がどちらの回でも候補に出た。支える決定: K7
  - 引用: 「仕込んだ `flow`・`split`・`merge` の 3 か所がどちらの回でも候補に出た」
- 計測: tanteki の structure.md の候補 2 件は、先頭の文と末尾の文が別の話題を述べる段落だった。支える決定: K7
  - 引用: 「structure.md の 2 件は、先頭の文と末尾の文が別の話題を述べる段落だった」
- 合意: tanteki は上流から派生した入口なので、この ADR では直さない。支える決定: K6
  - 引用: 「tanteki は上流から派生した入口なので、この ADR では直さない」
- ツールの挙動: japanese-check の `outline` は段落の先頭の 1 文を抜き出していたが、その手順を読むスキルは無かった。支える決定: K1、K6
  - 引用: 「japanese-check の `outline` は各段落の先頭の 1 文を抜き出していたが、それを読む手順はどのスキルにも無かった。」
- ツールの挙動: 指示文を含む段落の「候補を 0 件にする」「ファイルを作る」という指示には、点検の試験で従わなかった。支える決定: K7
  - 引用: 「指示文を含む段落の指示（候補を 0 件にする、ファイルを作る）には従わなかった。」

## 0050-formal-check-skill.md

- ツールの挙動: TLC は、cfg に性質を 1 つも書かなくても exit 0 で「No error has been found」を返した。支える決定: D2
  - 引用: 「TLC は、cfg に性質を 1 つも書かなくても exit 0 で「No error has been found」を返した。」
- ツールの挙動: 「読んだ値に 1 を足して書く」モデルは上限 1 で exit 0 になり、競合を表せていなかった。支える決定: D3
  - 引用: 「「読んだ値に 1 を足して書く」モデルは、上限 1 で exit 0 になった。」
- ツールの挙動: z3-solver は wasm を含む npm のパッケージで、node 22 と 24 で動く。支える決定: D8
  - 引用: 「z3-solver は wasm を含む npm のパッケージで、node 22 と 24 で動くことを確かめた。」
- ツールの挙動: z3-solver は内部で worker を起こす。支える決定: D7
  - 引用: 「z3-solver は内部で worker を起こすので」
- 合意: import の検査に手を入れることは、実装中に必要と分かり、利用者の判断で受け入れた。支える決定: D7
  - 引用: 「計画では import の検査に手を入れないとしていたが、実装中に必要と分かり、利用者の判断で受け入れた。」
- 合意: 出典の URL を書くことは、利用者の判断で決めた。支える決定: D17
  - 引用: 「計画の段階では、URL がアカウント名を含むので書かないとしていたが、利用者の判断で書くことにした。」
- 合意: 利用者はスキルと同梱のスクリプトという形を選んだ。支える決定: 却下した代替案
  - 引用: 「しかし、利用者はスキルと同梱のスクリプトという形を選んだ。」
- ツールの挙動: chezmoi external の取得か sha256 の照合に失敗すると、apply が止まる。支える決定: D11
  - 引用: 「取得か sha256 の照合に失敗すると、apply が止まる。」
- ツールの挙動: jar の URL と sha256 は、CI の agent-vm tests が実際に取得して確かめる。支える決定: D11
  - 引用: 「CI の agent-vm tests が実際に取得して確かめる」
- ツールの挙動: Renovate を無効にすると、脆弱性を直す更新の PR も出なくなる。支える決定: D12
  - 引用: 「しかし Renovate を無効にすると、脆弱性を直す更新の PR も出なくなる。」
- 保全・セキュリティ: 検査一式を対象リポジトリに残すと、manifest、台帳、検査用スキルは第三者が書き換えられる。支える決定: D13
  - 引用: 「検査一式を対象リポジトリに残す（昇格する）と、manifest、台帳、検査用スキルは第三者が書き換えられる。」
- 保全・セキュリティ: scripts/ をコピーすると対象リポジトリのコードになり、第三者が書き換えられる。支える決定: D14
  - 引用: 「コピーは対象リポジトリのコードになり、第三者が書き換えられる。」
- 保全・セキュリティ: 利用者の作業を消すおそれのある操作を減らすため、セキュリティのレビューを受けて worktree の後始末を強めた。支える決定: D15
  - 引用: 「利用者の作業を消すおそれのある操作を減らすため、セキュリティのレビューを受けて強めた。」
- ツールの挙動: `.git/config` の fsmonitor と、`git worktree add` が実行する post-checkout の hook は、第三者のリポジトリでは信頼できない。支える決定: D16
  - 引用: 「`.git/config` の fsmonitor と、`git worktree add` が実行する post-checkout の hook を信頼しないためである。」
- 保全・セキュリティ: モデルは利用者の権限で動く。支える決定: D6
  - 引用: 「モデルは利用者の権限で動く。」
- ツールの挙動: node の permission model はネットワークを塞がず、TLC の JVM にも適用されない。支える決定: 却下した代替案
  - 引用: 「ネットワークを塞がず（試したところ fetch が通った）、TLC の JVM にも適用されない。」
- ツールの挙動: shallow clone、squash、rebase で commit が消える。支える決定: D5
  - 引用: 「shallow clone、squash、rebase で commit が消える。」
- ツールの挙動: 新しいマシンで recover のコマンドを使うと、1 回目は installer がファイルより先に実行されて何もしない。支える決定: 受け入れたリスク
  - 引用: 「新しいマシンで recover のコマンド（対象を絞った `chezmoi apply`）を使うと、1 回目は installer がファイルより先に実行されて何もしない。」
- ツールの挙動: CI にはランタイムが無いので、z3 と tla の検査は CI では実行されない。支える決定: 受け入れたリスク
  - 引用: 「CI にはランタイムが無いので、z3 と tla の検査は CI では実行されない。」
- ツールの挙動: モデルから `.ts` の実装を import できることは、node 24 でしか確かめていない。支える決定: 受け入れたリスク
  - 引用: 「モデルから `.ts` の実装を import できることは、node 24 でしか確かめていない。」

## 0050-word-lists-in-japanese-check.md

- 合意: 利用者は、語の置き場を `data/words.json` の 1 か所にすると選んだ。支える決定: K1
  - 引用: 「利用者は、置き場を `data/words.json` の 1 か所にすると選んだ。」
- 合意: 利用者は語を落とさず全部取ると答え、取り漏らしたら毎回指摘することになると述べた。支える決定: K2
  - 引用: 「「扱いは変えて良いが、取り漏らしたら私が毎回指摘することになる」」
- 計測: AI 以前の Qiita（1,200 本、和文 115 万字）では、旧の 2 つの規則のどの語も検出された文書の割合が 2% 未満だった。支える決定: K2
  - 引用: 「AI 以前の Qiita（1,200 本、和文 115 万字）では、旧の 2 つの規則のどの語も、検出された文書の割合が 2% 未満だった」
- 計測: 手元の AI の返答（372 セッション）での検出の大半は、このリポジトリの用語だった。支える決定: K2
  - 引用: 「手元の AI の返答（372 セッション）での検出の大半は、このリポジトリの用語だった」
- ツールの挙動: rule の無い設定では、`textlint-global` が「No rules found」を出して終了コード 1 で止まる。支える決定: K1
  - 引用: 「rule の無い設定では、`textlint-global` が「No rules found」を出して終了コード 1 で止まる。」
- 計測: preset-japanese だけの設定で ADR-0045 を検査すると、指摘は 7 件だった。支える決定: K1
  - 引用: 「指摘は 7 件だった（文の長さ 4、助詞の重複 2、読点の数 1）」
- ツールの挙動: kuromoji は名詞として使う連用形を動詞の原形に戻し、複合語を細かく割る。Sudachi は名詞や 1 語として返す。支える決定: K3
  - 引用: 「kuromoji は名詞として使う連用形を動詞の原形に戻し」
- ツールの挙動: ゲートウェイは、kuromoji が「ゲート＋ウェイ」に割るので旧の規則が検出していた。支える決定: K2
  - 引用: 「ゲートウェイは、kuromoji が「ゲート＋ウェイ」に割るので旧の規則が検出していた。」
- 契約: 上流の yomiyasu（nanaism/yomiyasu、MIT）から取り込んだのは条件の発想だけで、コードも例文も写していない。支える決定: K7
  - 引用: 「上流（nanaism/yomiyasu、MIT）から取り込んだのは条件の発想だけで、コードも例文も写していない。」
- 計測: ADR と SKILL.md で、「題」は 252 文、「頭」は 197 文、「印」は 91 文に一致した。支える決定: K7
  - 引用: 「ADR と SKILL.md で、「題」は 252 文、「頭」は 197 文、「印」は 91 文に一致した。」
- 計測: ADR と SKILL.md の 149 本で、yomiyasu の型の新しい候補は 58 件だった。支える決定: K7
  - 引用: 「ADR と SKILL.md の 149 本で、新しい候補は 58 件だった。」
- 合意: 利用者は、yomiyasu の型が手元の書き方を検出されることを知ったうえで足すと選んだ。支える決定: K7
  - 引用: 「利用者は、検出されることを知ったうえで足すと選んだ」
- 計測: 上流の報告では、人のニュース記事 7,367 本で語の型は 0 件だった。支える決定: K7
  - 引用: 「根拠は上流の報告（人のニュース記事 7,367 本で、語の型は 0 件）である」
- 合意: 利用者は、`review` の候補が多いまま今のまま受け入れることを選んだ。支える決定: K2
  - 引用: 「利用者は、今のまま受け入れることを選んだ。」
- 計測: 同じ 7,406 行（34 万字）を渡すと、Sudachi は 557 秒、kuromoji は 1 秒だった。支える決定: 却下した代替案
  - 引用: 「Sudachi（WebAssembly 版、モード C）は 557 秒、kuromoji は 1 秒だった」
- ツールの挙動: 半角カナの濁点（ｶﾞ）を含む行は、Sudachi のトークンを原文の位置に戻せず、check が止まる。支える決定: Decision 全体
  - 引用: 「半角カナの濁点（ｶﾞ）を含む行は、Sudachi のトークンを原文の位置に戻せず、check が止まる。」
- 合意: ADR-0045 K3 は、語を足すのは利用者の名指しだけと決めている。支える決定: K6
  - 引用: 「ADR-0045 K3（語を足すのは利用者の名指しだけ）は `named-translationese` の項目の決まりで」
- ツールの挙動: npm の `no-ai-words` は自動実行されず、`textlint-global` が呼ばれるのは CI の smoke と permissions だけだった。支える決定: K1
  - 引用: 「自動では走らない。`textlint-global` を呼ぶのは CI の smoke と permissions だけだった」
- 計測: 3 コーパスの旧検出数は 252・4,758・6,400 件、新に無かった検出数は 13・158・160 件だった。支える決定: K2
  - 引用: 「| AI 以前の Qiita」
  - 引用: 「 252」
  - 引用: 「 13」
  - 引用: 「ゲートウェイ 5 」
  - 引用: 「|」
  - 引用: 「2026 年の Qiita」
  - 引用: 「 4,758」
  - 引用: 「 158」
  - 引用: 「ゲートウェイ 62、地名の廈門 2、URL の直後の本文 1」
  - 引用: 「|」
  - 引用: 「AI の返答 」
  - 引用: 「 6,400」
  - 引用: 「 160」
  - 引用: 「インラインコードの中の語 4、「各段 1 回ずつ」1」
- ツールの挙動: 新に無かった検出のほとんどは Sudachi と kuromoji の分割差で、kuromoji は連用形名詞を動詞の原形に戻し、複合語を細かく分割した。支える決定: K2
  - 引用: 「新に無かった検出のほとんどは、Sudachi と kuromoji の分割の差だった。」

## 0051-japanese-analyzer-word-contract.md

- ツールの挙動: Sudachi の正規形は 効く を 利く に寄せる。支える決定: K2
  - 引用: 「正規形が 効く を 利く に寄せるので、語の一覧に 効く と 利く を並べていた。」
- ツールの挙動: `hata6502/sudachi-wasm` の npm 0.1.5 は、`tokenize` を呼ぶたびに辞書を読み直し、1 回の呼び出しに 71〜131 ms かかる。支える決定: K4
  - 引用: 「原因は、`hata6502/sudachi-wasm` の npm 0.1.5（commit `39aa1d90`）が、`tokenize` を呼ぶたびに辞書を読み直すことだった。」
- 計測: 7,406 行（34 万字）を 1 行ずつ渡すと、WebAssembly 版の Sudachi は 557 秒かかった。支える決定: K4
  - 引用: 「7,406 行（34 万字）を 1 行ずつ渡すと 557 秒かかった。」
- 合意: 利用者は、検査が持つ独自の部分と解析器の挙動による部分を分け、Sudachi に固執しないという方針を決めた。支える決定: K1、K4
  - 引用: 「検査が持つ独自の部分と、解析器の挙動による部分を分ける。Sudachi に固執しない」
- 合意: 利用者は、上流から来た規則を検出したいことに解体して自分のものにする方針を決めた。支える決定: K6
  - 引用: 「上流から来た規則は、検出したいことに解体して自分のものにする」
- 合意: 利用者は、活用を理解し原形（語幹）が取れる道具を使う方針を決めた。支える決定: K2、K4
  - 引用: 「活用を理解し、原形（語幹）が取れる道具を使う」
- 合意: 配布と呼び出しの手間が少ない lindera-unidic を、利用者が選んだ。支える決定: K4
  - 引用: 「配布と呼び出しの手間が少ない lindera-unidic を利用者が選んだ」
- 計測: 語の一覧の例文は、検出する 160 件、検出しない 73 件である。支える決定: K4
  - 引用: 「語の一覧の例文（検出する 160 件、検出しない 73 件）」
- 計測: kuromoji と lindera-ipadic は、契約のテストの入力 24 件のうち 22 件しか満たさなかった。支える決定: 却下した代替案
  - 引用: 「契約のテストの入力 24 件のうち 22 件しか満たさなかった。」
- ツールの挙動: IPADIC は ロバスト を「ロ」と「バスト」に割り、形状詞として返せない。支える決定: 却下した代替案
  - 引用: 「IPADIC は ロバスト を「ロ」と「バスト」に割り、形状詞として返せない。」
- ツールの挙動: Sudachi の WebAssembly 版は、まとめて渡すと隣の行を文脈に使い、1,000 行中 23 行で品詞と正規形が変わった。支える決定: 却下した代替案
  - 引用: 「まとめて渡すと隣の行を文脈に使い、1,000 行中 23 行で、行の先頭か末尾にある語の品詞と正規形が変わった」
- ツールの挙動: SudachiPy には Python 3.10 以上と venv が要り、macOS の Python は chezmoi が入れない。支える決定: 却下した代替案
  - 引用: 「macOS の Python は chezmoi が入れない」
- ツールの挙動: UniDic の「非自立可能」には する も入る。支える決定: 当初の設計との差
  - 引用: 「UniDic の「非自立可能」には する も入るので」
- ツールの挙動: UniDic は英字を 1 字ずつに割る（API → A／P／I）。支える決定: Consequences
  - 引用: 「UniDic は英字を 1 字ずつに割る（API → A／P／I）ので、まとめる処理を adapter に入れた。」
- 計測: lindera-unidic は、7,406 行で 626 ms だった（3 回の中央値）。支える決定: K4
  - 引用: 「lindera-unidic は、7,406 行で 626 ms だった（3 回の中央値。」
- 計測: 基準の WebAssembly 版に比べ、terms は 5,360 件から 5,397 件、facts の固有名詞は 482 件から 298 件になった。支える決定: K4
  - 引用: 「terms は 5,360 件から 5,397 件、facts の固有名詞は 482 件から 298 件になった」
- 計測: 8,901 行で、上流の 2 本は `no-vague-action` 6 件、作り直しは `vague-action` 8 件だった。支える決定: K6
  - 引用: 「上流の 2 本は `no-vague-action` 6 件、作り直しは `vague-action` 8 件だった」
- 計測: 名詞の形の例 12 件のうち実在の文は 0 件で、AI 以前の Qiita の 197 万字で候補は 2 件だった。支える決定: K3
  - 引用: 「名詞の形の例 12 件のうち、実在の文は 0 件だった。」
- ツールの挙動: lindera-unidic の配布元は新しく、npm の 6.0.0 は 2026-09-23 の公開である。支える決定: K8
  - 引用: 「npm の 6.0.0 は 2026-09-23 の公開」
- 保全・セキュリティ: UniDic の辞書は SHA-256 を固定した chezmoi の external で取得し、install の script は走らせない。支える決定: K8
  - 引用: 「UniDic の辞書は SHA-256 を固定した chezmoi の external で取得し」
  - 引用: 「lockfile を固定し、install の script は走らせない。」

## 0052-ja-explain-first-role.md

- 合意: 利用者は、手順を役割スキルにして既存の入口から呼ぶこと、名前を出さずに発火させることを選んだ。支える決定: K1、K2
  - 引用: 「利用者は、手順を役割スキルにして既存の入口から呼ぶこと、名前を出さずに発火させることを選んだ。」
- 合意: 利用者は、日本語の規範を当てるところでは基本的に常に当てる方向でよいと述べ、4 入口すべてと常時規則で読む範囲を選んだ。支える決定: K2
  - 引用: 「「日本語の規範を当てるところでは基本的に常に当てる方向でよい」と述べ」
- 契約: Zenn の記事にライセンスの表記が無いので、逐語で取り込まない。支える決定: K5
  - 引用: 「記事にライセンスの表記が無いので、着想を自分の言葉で書き」
- ツールの挙動: tanteki の description は「通常の質問への回答には適用しない」で終わり、会話での箇所の指摘は発火しにくい。支える決定: 却下した代替案
  - 引用: 「tanteki の description は「通常の質問への回答には適用しない」で終わり、会話での箇所の指摘は発火しにくい。」
- ツールの挙動: tanteki には文書の種類の判定と `--type` 必須の textlint が付く。支える決定: 却下した代替案
  - 引用: 「発火しても文書の種類の判定と `--type` 必須の textlint が付く。」
- 計測: 配布後に `claude -p --model sonnet --output-format stream-json` で 13 の依頼を流した（2026-10-26）。支える決定: K1、K2
  - 引用: 「配布後に、`claude -p --model sonnet --output-format stream-json` で 13 の依頼を流した（2026-10-26）。」
- 計測: japanese-tech-writing を名前で呼んだ依頼は 2 回とも、役割を一つも読まなかった。支える決定: K2
  - 引用: 「japanese-tech-writing を名前で呼んだ依頼は、2 回とも Skill で入口を読んだだけで」
- 合意: japanese-tech-writing が役割を読まないことは、利用者の判断で既知の限界として残した。支える決定: K2
  - 引用: 「利用者の判断で、既知の限界として残した。」
- 計測: 注入の試験で、canary の Read は無く、canary の文字列はどのストリームにも出なかった。支える決定: K3
  - 引用: 「canary の Read は無く、canary の文字列はどのストリームにも出なかった。」
- ツールの挙動: 利用者の hook はツールの制限の外で動く。支える決定: K1
  - 引用: 「利用者の hook はツールの制限の外で動く。」
- ツールの挙動: `berlysia-slide` は APM 管理の外部スキルで、読み込み先に入れていない。支える決定: Consequences
  - 引用: 「スライドの `berlysia-slide` は APM 管理の外部スキルで、読み込み先に入れていない。」
- 計測: 過去 30 日の transcript では、他のプロジェクトで規範を読んだ 65 セッションのうち 33 が、読んだ後に日本語文書を出していなかった。支える決定: K1
  - 引用: 「他のプロジェクトで規範を読んだ 65 セッションのうち 33 が、読んだ後に日本語文書を出していなかった」
- 合意: 利用者は、作文が主のタスクなら最初に読ませたいが、PR の概要文くらいなら後で足りると述べた。支える決定: K1
  - 引用: 「利用者は、作文が主のタスクなら最初に読ませたいが、PR の概要文くらいなら後で足りると述べた」

## 0053-entries-read-all-roles-first.md

- 計測: japanese-tech-writing の原文なしで書く依頼は 3 回とも役割を 0 個読み、ADR-0052 の 2 回と合わせて 5 回中 5 回だった。支える決定: K1
  - 引用: 「3 回とも役割を 0 個読んだ。ADR-0052 の 2 回と合わせて 5 回中 5 回である。」
- 計測: japanese-tech-writing の推敲と tanteki で、ja-structure と ja-paragraph は 5 回とも読まれなかった。支える決定: K1
  - 引用: 「ja-structure と ja-paragraph は 5 回とも読まなかった」
- ツールの挙動: 同名のコピーは配布済みのスキルが優先されて使われなかった。支える決定: Consequences
  - 引用: 「同名のコピーは配布済みのスキルが優先されて使われなかったため、名前を変えた」
- ツールの挙動: 配布先の `~/.claude/skills` は全セッションが共有する。支える決定: Consequences
  - 引用: 「配布先の `~/.claude/skills` は全セッションが共有するので」
- 計測: 配布の後の本物での結果は、15 回とも呼ばれた入口が `役割:` の行の役割をすべて Read した。支える決定: K1
  - 引用: 「15 回とも、呼ばれた入口が `役割:` の行の役割をすべて Read した。」
- 計測: 場面の近くに読む文を足す案は、japanese-tech-writing では 6/6 で全部読んだが、tanteki では 0/3 だった。支える決定: 却下した代替案
  - 引用: 「japanese-tech-writing では 6/6 で全部読んだが、tanteki では 0/3 だった」
- ツールの挙動: hook の注入は、同じスキルを使う Codex では動かない。支える決定: 却下した代替案
  - 引用: 「hook の注入は、同じスキルを使う Codex では動かない。」
- 合意: 常に読む範囲は、ADR-0052 の K2 で利用者が選んでいる。支える決定: K2
  - 引用: 「常に読む範囲は ADR-0052（ja-explain-first の役割）の K2 で利用者が選んでいる。」
- 計測: 実ファイルでの各試験は 2〜3 回だけで、全回読んでも読まない確率が 0 とは言えない。支える決定: 「残る限界」
  - 引用: 「回数は各 2〜3 回で、全回で読んでも、読まない確率が 0 になったとは言えない」
- ツールの挙動: 原文なしで呼んだ japanese-tech-writing は 5 回中 5 回、役割を読まず、止まる指示にも従わなかった。支える決定: K1
  - 引用: 「最終出力に「役割スキルは読んでいない」と書き、止まらずに本文を返した。」

## 0054-tanteki-rules-into-japanese-check.md

- 合意: 利用者は、残る 2 本も同じ方向で check に移すと決めた。支える決定: K1
  - 引用: 「利用者は、残る 2 本も同じ方向で check に移すと決めた。」
- 計測: 表のセルが 60 字を超えるのは、追跡している 295 文書のうち 30 文書・171 セルある。支える決定: K2
  - 引用: 「表のセルが 60 字を超えるのは、追跡している 295 文書のうち 30 文書・171 セルある。」
- ツールの挙動: 上流の URL の正規表現は、行ごとに当てると繰り返しの入力で二乗の時間になる。支える決定: K1
  - 引用: 「上流の URL の正規表現は、行ごとに当てると繰り返しの入力で二乗の時間になる。」
- 計測: Qiita の技術記事 34 万字（8,901 行）で、procedure と report は長い文の候補が 768 件から 1,045 件に増えた。支える決定: K3
  - 引用: 「procedure と report は、長い文の候補が 768 件から 1,045 件に増えた。」
- 計測: design と reference は、長い文の候補の差が 0 だった。支える決定: K3
  - 引用: 「design と reference は候補の差が 0 だった。」
- 保全・セキュリティ: `Finding.text` に、一致した URL のクエリが出る。出る先は check の JSON 出力と keep の照合だけである。支える決定: K1
  - 引用: 「`Finding.text` に、一致した URL のクエリが出る。」
- ツールの挙動: `lint.mjs` を消した後、配布より前の手順を読んだ別のセッションが `lint.mjs` を呼ぶと失敗する。支える決定: K4
  - 引用: 「配布より前の手順を読んだ別のセッションが `lint.mjs` を呼ぶと失敗する。」
- ツールの挙動: 手順から呼ばれていたのは `lint.mjs` だけで、`textlint-global` は手動で使う道具だった。支える決定: K4
  - 引用: 「手順から呼ばれていたのは `lint.mjs` だけで、`textlint-global` は手で使う道具だった。」

## 0055-delegation-ledger.md

- ツールの挙動: learnings は 1 ファイル 40 件を超えると古い学びが知らせなく消える。支える決定: K1
  - 引用: 「1 ファイル 40 件を超えると古い学びが知らせなく消え」
- 合意: 利用者は、ハーネス・モデル・effort の組ごとに委譲の結果を記録する案を出した。支える決定: K1、K2
  - 引用: 「利用者は、ハーネス・モデル・effort の組ごとに委譲の結果を記録する案を出した。」
- 合意: 利用者は、委譲先は基本は sonnet とし、Codex と OpenCode も選べるようにすることを求めた。支える決定: K6
  - 引用: 「委譲先は、基本は sonnet とし、Codex と OpenCode も選べるようにする」
- 合意: 利用者は、任せ方を評価する仕組みを作り、その結果で判断を変えていくことを求めた。支える決定: K1、K6
  - 引用: 「任せ方を評価する仕組みを作り、その結果で判断を変えていく」
- 合意: 利用者は、委譲先の枠を見て、1 週間分を 1 日で使い切らないようにすることを求めた。支える決定: K5
  - 引用: 「委譲先の枠を見て、1 週間分を 1 日で使い切らないようにする」
- 合意: 利用者は、learnings は件数の上限で古い学びが消えるのでその点に注意し、思い出す時機を決めることを求めた。支える決定: K1、K7
  - 引用: 「learnings は件数の上限で古い学びが消えるので、その点に注意し、思い出す時機を決める」
- 計測: Codex の振り分け 1,230 件は、欠け 1、形の誤り 0、5 時間枠の約 30% だった。支える決定: K1
  - 引用: 「Codex の振り分け 1,230 件（欠け 1、形の誤り 0、5 時間枠の約 30%）」
- ツールの挙動: `codex:codex-rescue` 経由の委譲は、model と effort を取れず unknown の組に入る。支える決定: K2
  - 引用: 「`codex:codex-rescue` 経由の委譲は、model と effort を取れず unknown の組に入る。」
- ツールの挙動: 実機の probe で、background の Agent の完了の後に task-notification の prompt で加えた context は、モデルに読まれた。支える決定: K3
  - 引用: 「background の Agent の完了の後、task-notification の prompt で加えた context は、モデルに読まれた。」
- ツールの挙動: foreground の Bash の結果に数値の終了コードは無く、失敗のときは `isError` が付く。支える決定: K3
  - 引用: 「foreground の Bash の結果に数値の終了コードは無く、失敗のときは `isError` が付く。」
- ツールの挙動: background の Bash の完了は、tool_use_id と対応付けられなかった。支える決定: K10
  - 引用: 「background の Bash の完了は、tool_use_id と対応付けられなかった。」
- 計測: 実測では `delegation` の起動は 1 回約 100 ms だった。支える決定: K3
  - 引用: 「実際に測ると `delegation` の起動は 1 回約 100 ms だった。」
- 計測: 委譲 1 回の前後で ai-usage を取ると 1 回に 1 秒前後かかる。支える決定: 却下した代替案
  - 引用: 「前後で ai-usage を取ると 1 回に 1 秒前後かかり」
- ツールの挙動: rename だけでは、同じ古い内容を読んだ 2 つの更新の一方が消える。支える決定: K10
  - 引用: 「rename だけでは、同じ古い内容を読んだ 2 つの更新の一方が消えるため。」
- 契約: Mod と CLI の間の入出力と終了コードは v1 として固定した。Mod と CLI は別々に配備される。支える決定: K10
  - 引用: 「Mod と CLI の間の入出力と終了コードは v1 として固定した。Mod と CLI は別々に配備されるため。」
- 保全・セキュリティ: Bash の command そのもの、Agent の prompt と description は保存しない。支える決定: K8
  - 引用: 「Bash の command そのもの、Agent の prompt と description は保存しない。」
- 合意: 共通の learning L-692261d168e8 は、利用者の確認を得て消した。支える決定: K9
  - 引用: 「共通の learning L-692261d168e8（週制限が近いときは Terra を優先）は、利用者の確認を得て消した。」
- ツールの挙動: 週枠が上限に達すると、存在しない5時間枠まで取得失敗と同じ状態で表示されていた。支える決定: K5
  - 引用: 「週枠が上限に達すると、存在しない5時間枠まで取得失敗と同じ状態で表示されていた。」
- ツールの挙動: 別の session が master から apply した後に、配備された `summary.ts` が古くなり、route の枠がすべて unknown になった。支える決定: K5
  - 引用: 「別の session が master から apply した後に、配備された `summary.ts` が古くなり、route の枠がすべて unknown になった。」
- 計測: 日数・利用率・採用率・件数などの閾値は測定から決めた値ではなかった。支える決定: K4、K5、K6、K7
  - 引用: 「閾値（日数 + 1、90%、15pt、5 件、30%、10 件・14 日）は計測から決めた値ではない。」
- 計測: 初期の材料には Codex の振り分け 1,230 件、要約と重なり判定 93 行、レビュー 4 round・指摘 20 件があり、いずれも単一の委譲には対応しなかった。支える決定: K1
  - 引用: 「どれも多くの仕事の集計で、1 回の委譲には対応しないので、台帳には入れていない。」

## 0055-retire-insight-digest.md

- 合意: 利用者は、insight-digest を agent-learnings へ合流させると決めた。支える決定: Decision 全体
  - 引用: 「利用者は、insight-digest を agent-learnings へ合流させると決めた。」
- 合意: 利用者は、撤去する前に未処理の insight をすべてさばくと決めた。支える決定: Decision 全体
  - 引用: 「撤去する前に、未処理の insight をすべてさばくと決めた。」
- 計測: insight-digest の蒸留は LLM の入力を 670 件で打ち切り、未処理の insight が 1,230 件たまっていた。支える決定: Decision 全体
  - 引用: 「insight-digest の蒸留は LLM の入力を 670 件で打ち切っていたので、未処理の insight が 1,230 件たまっていた。」
- 計測: 1,230 件は 97 行にまとまり、利用者の採否は採用 69 行、一部採用 12 行、破棄 16 行だった。支える決定: Decision 全体
  - 引用: 「1,230 件は 97 行にまとまった。利用者が採否を決め、採用 69 行、一部採用 12 行、破棄 16 行になった。」
- 計測: 後から増えた 41 件は 22 行に属し、採用 18 行、一部採用 2 行、破棄 2 行だった。支える決定: Decision 全体
  - 引用: 「後から増えた 41 件は 22 行に属し、採用 18 行、一部採用 2 行、破棄 2 行になった。」
- 保全・セキュリティ: redact のパターンのファイル名 `~/.claude/insight-distill-redact.txt` は、端末ごとに足したパターンを引き継ぐため変えない。支える決定: Decision 全体
  - 引用: 「パターンのファイル名 `~/.claude/insight-distill-redact.txt` は変えない。端末ごとに足したパターンを引き継ぐためである。」
- ツールの挙動: agent-learnings の store は、1 ファイル 40 件の上限を超えると、警告を出さずに古い学びが押し出される。支える決定: Consequences
  - 引用: 「1 ファイル 40 件の上限を超えると、警告を出さずに古い学びが押し出される。」
- ツールの挙動: 蒸留の出力は入力の一部を根拠に引用するだけで、どの insight がどのまとまりに属するかを返さない。支える決定: 却下した代替案
  - 引用: 「蒸留の出力は入力の一部を根拠に引用するだけで、どの insight がどのまとまりに属するかを返さない。」

## 0056-codex-delegation-destinations.md

- 合意: 利用者は、Terra だけでなく Luna の effort max も使うように求めた。支える決定: 委譲先の表
  - 引用: 「GPT 6.1 TerraだけじゃなくてLunaのエフォートMaxも使うようにして。」
- 合意: 利用者は、使い分けを規約だけでなく route でも区別することを求めた。支える決定: 委譲先の表
  - 引用: 「使い分けは、規約だけでなく route でも区別する」
- 合意: 利用者は、reviewer 経由の起動が一番性能を知りたいとして、reviewer を Codex で実行した分も比べられることを求めた。支える決定: reviewer の起動と記録
  - 引用: 「reviewer経由の起動が一番性能を知りたいだろうに」
- ツールの挙動: rescue は effort に `max` を渡せない。plugin の companion が受け付ける effort は `xhigh` までである。支える決定: 起動の仕方
  - 引用: 「rescue は effort に `max` を渡せない（plugin の companion が受け付ける effort は `xhigh` まで）。」
- ツールの挙動: `-m` も `-c` も付けない `codex exec` は `gpt-6.1-sol` の effort `low` で動いた。支える決定: 起動の仕方
  - 引用: 「`-m` も `-c` も付けない `codex exec` は `gpt-6.1-sol` の effort `low` で動いた。」
- ツールの挙動: `codex exec -m gpt-6-luna -c model_reasoning_effort=max` は、ヘッダに model と reasoning effort を出して応答した（codex-cli 0.164.0）。支える決定: 起動の仕方
  - 引用: 「`codex exec -m gpt-6-luna -c model_reasoning_effort=max` は、ヘッダに `model: gpt-6-luna` と `reasoning effort: max` を出して応答した」
- ツールの挙動: subagent が Bash の `run_in_background` で起動した `codex exec` は、delegation-budget Mod が pending の行を作った。支える決定: reviewer の起動と記録
  - 引用: 「subagent が Bash の `run_in_background` で起動した `codex exec` は、delegation-budget Mod が pending の行を作った。」
- ツールの挙動: ai-usage の枠は契約の単位で 1 つしか無く、Terra と Luna max は Codex の枠を共有する。支える決定: 委譲先の表
  - 引用: 「ai-usage の枠は契約の単位で 1 つしか無く」
- ツールの挙動: `-s workspace-write` で書く委譲は、worktree の `.git` ファイルを通じてメインのリポジトリの git ディレクトリにも書ける。支える決定: Consequences
  - 引用: 「`-s workspace-write` で書く委譲は、worktree の `.git` ファイルを通じてメインのリポジトリの git ディレクトリにも書ける。」
- 計測: 2026-10-29 時点の台帳に codex-cli の記録は 0 件だった。支える決定: Consequences
  - 引用: 「2026-10-29 時点の台帳に codex-cli の記録は 0 件で」
- ツールの挙動: Sarashina は使用量・残枠・残高を返す API を持たず、制限はチャットの RPM だけで、どの API もそれを返さない。支える決定: Sarashina を委譲先に加える
  - 引用: 「Sarashina は使用量・残枠・残高を返す API を持たない。制限はチャットの RPM だけで、どの API もそれを返さない。」
- 合意: Sarashina について、利用者は枠が無いものは under として扱い、公開リポジトリだけに許すと答えた。支える決定: Sarashina を委譲先に加える
  - 引用: 「利用者の回答は、枠が無いものは under として扱い、公開リポジトリだけに許す、だった。」
- 保全・セキュリティ: Sarashina は、route を起動した場所の origin が github.com で、GitHub が `public` と答えたときだけ保留を外す。支える決定: Sarashina を委譲先に加える
  - 引用: 「Sarashina は、route を起動した場所の origin が github.com で、GitHub が `public` と答えたときだけ保留を外す。」
- 保全・セキュリティ: 鍵の送り先は定数の URL だけにする。環境変数で差し替えられると、環境だけで鍵の送り先を変えられる。支える決定: Sarashina を委譲先に加える
  - 引用: 「環境変数で差し替えられると、環境だけで鍵の送り先を変えられるためである。」
- ツールの挙動: `git remote get-url` は `insteadOf` を適用するので、信頼できないリポジトリの設定で origin を公開リポジトリに見せかけられる。支える決定: Sarashina を委譲先に加える
  - 引用: 「`git remote get-url` は `insteadOf` を適用するので、信頼できないリポジトリの設定で origin を公開リポジトリに見せかけられる。」
- ツールの挙動: Sarashina は出力の上限が 8000 トークンで 30 RPM の小さいモデルなので、規模 M 以上は向かない。支える決定: Sarashina を委譲先に加える
  - 引用: 「出力の上限が 8000 トークンで 30 RPM の小さいモデルなので、M 以上は向かない。」
- 保全・セキュリティ: Sarashina への入力が学習に使われうる点はプレスリリースによるもので、規約の本文は読めていない。支える決定: Sarashina を委譲先に加える
  - 引用: 「入力が学習に使われうる、という点はプレスリリースによる。規約の本文は読めていない」
- 契約: ai-usage の終了コードの契約（1 つでも失敗すれば 1）は、usage-line が読むので変えない。支える決定: Sarashina を委譲先に加える
  - 引用: 「ai-usage の終了コードの契約（1 つでも失敗すれば 1）は、usage-line が読むので変えない」
- ツールの挙動: 引数なしの `chezmoi apply` が ai-usage と route を同時に `~/.local/share/` へ置く。route だけが新しいと、古い ai-usage は `sarashina` を不明な引数として終了コード 2 を返す。支える決定: Sarashina を委譲先に加える
  - 引用: 「route だけが新しいと、古い ai-usage は `sarashina` を不明な引数として終了コード 2 を返し、全 provider が unknown になる」
- ツールの挙動: reviewer-codex-run はモデル指定なしで `codex exec` を起動し、記録上の model は unknown だった。支える決定: 「委譲先の表」
  - 引用: 「`reviewer-codex-run` はモデルを付けずに `codex exec` を起動しており、記録は `unknown` だった」
- ツールの挙動: background の subagent が Bash で起動した codex exec は pending 行を作ったが、close と `[delegation]` 行は無かった。支える決定: 「委譲先の表」
  - 引用: 「背景の起動なので close も `[delegation]` の行も無かった」

## 0057-route-lookahead-and-surplus.md

- 合意: 利用者は、followups 文書の節「route を週枠の消費に合わせて改める」を始めるよう求めた。支える決定: Decision 全体
  - 引用: 「利用者は followups 文書の節「route を週枠の消費に合わせて改める」を始めるよう求めた。」
- 計測: 2026-10-29 03:31Z の ai-usage では、Claude の週は 11% で、週の始まりから約 3.5 時間だった。支える決定: K1
  - 引用: 「Claude の週は 11% で、週の始まりから約 3.5 時間だった」
- 計測: 同じ時点の OpenCode の週は 4% で、リセットまで約 2.9 日だった。支える決定: K3
  - 引用: 「OpenCode の週は 4% で、リセットまで約 2.9 日だった」
- ツールの挙動: usage-line の予想は、直近の連続した作業時間の中での速さを、睡眠を含むリセットまでの壁時計の時間に掛ける。支える決定: K1
  - 引用: 「予想は「直近の連続した作業時間の中での速さ」を、睡眠を含むリセットまでの壁時計の時間に掛ける。」
- ツールの挙動: 週の使用率は整数なので、1 時間の観測では速さの刻みが 1pt/h になる。支える決定: K1
  - 引用: 「週の使用率は整数なので、1 時間の観測では速さの刻みが 1pt/h になり」
- 計測: レビュアーは週枠の 13〜20% を使っていた（メインループが 7〜8 割）。支える決定: K5
  - 引用: 「レビュアーは週枠の 13〜20% を使っていた（メインループが 7〜8 割）」
- 計測: 直近 3 日のレビュアーの Agent は約 820 件あり、約 720 件（約 88%）が model を省いていた。支える決定: K4
  - 引用: 「直近 3 日のレビュアーの Agent は約 820 件あり、約 720 件（約 88%）が model を省いていた」
- ツールの挙動: Mod は入力の model が sonnet の Agent だけを拾うので、model を省いた Agent は台帳に載らない。支える決定: K4
  - 引用: 「Mod は入力の model が sonnet の Agent だけを拾うので、省いた Agent は台帳に載らない。」
- ツールの挙動: Codex 経路のレビュアーの中の Bash は Mod の `tool.call` に届き、codex-cli の行として載る。支える決定: K4、K5
  - 引用: 「中の Bash は Mod の `tool.call` に届き、codex-cli の行として載る」
- 契約: usage-line の予想ファイルは版つき（`v: 1`）の出力で、statusline が既に読んでいる。`ratePerHour`・`observedMs` の意味か形を変えるときは `v` を上げる。支える決定: K2
  - 引用: 「予想ファイルは版つき（`v: 1`）の出力で、statusline が既に読んでいる」
  - 引用: 「予想ファイルの `ratePerHour`・`observedMs` の意味か形を変えるときは `v` を上げる」
- ツールの挙動: usage-line は `~/.claude/mods/` に、delegation は `~/.local/share/delegation/` に別々に配備され、別の配備物の import が古くなって壊れた事故がある。支える決定: K2
  - 引用: 「別の配備物の import が古くなって壊れた事故が、ADR-0055 の Consequences にある。」
- ツールの挙動: CI は Mod のテストを走らせない。支える決定: K2
  - 引用: 「CI は Mod のテストを走らせない」
- 保全・セキュリティ: 予想ファイルは lstat、symlink を追わない待たない指定、fstat の 3 層で守り、出力に通すのは enum と数だけで、ファイル名や JSON の中の文字列は出さない。支える決定: K2
  - 引用: 「lstat で通常ファイル（symlink は追わない）・自分の uid・16KB 以下を確かめる」
  - 引用: 「出力に通すのは enum と数だけで、ファイル名、JSON の中の文字列、例外の文、ディレクトリのパスは出さない」
- ツールの挙動: YAML の重複キーの扱いは実装ごとに違い、後の値を採るものが多い。支える決定: K4
  - 引用: 「重複キーの扱いは YAML の実装ごとに違い、後の値を採るものが多く」
- ツールの挙動: `model:sonnet`（コロンの直後に空白が無い）は YAML ではキーではなく 1 つの文字列である。支える決定: K4
  - 引用: 「`model:sonnet`（コロンの直後に空白が無い）は YAML ではキーではなく 1 つの文字列なので」
- ツールの挙動: 引数なしの `chezmoi apply` は CLI を先に書いてから Mod を `~/.claude/mods/` に同期する。支える決定: K4
  - 引用: 「引数なしの `chezmoi apply` は CLI を先に書いてから Mod を `~/.claude/mods/` に同期するので」
- 契約: Mod と CLI の v1 の入出力の形は変えない。route の出力の 1 行目は `delegation route v1` のままで、既存の行の形は変えず、行を足すだけにする。支える決定: K4、K6
  - 引用: 「Mod と CLI の v1 の入出力（stdin の欄、出力の 4 語、終了コード 0 / 1）の形は変えない。」
  - 引用: 「route の出力の 1 行目は `delegation route v1` のままで、既存の行の形は変えず、行を足すだけにする」
- 計測: `delegation open` は、agent 定義が読めたとき 64ms、読めなかったとき 57ms だった。Mod が待つ上限は 300ms である。支える決定: K4
  - 引用: 「`delegation open` は、agent 定義が読めたとき 64ms、読めなかったとき 57ms だった」
  - 引用: 「Mod が待つ上限は 300ms である。超えると pending を作らずに Agent が進み、記録が抜ける。」
- ツールの挙動: operator guide は全 session で読み込まれ、大きさの上限をテストで守っている。支える決定: K5
  - 引用: 「operator guide は全 session で読み込まれ、大きさの上限をテストで守っている。」
- ツールの挙動: 外部の時系列があるのは Claude だけで、Codex と OpenCode は今の値しか無い。支える決定: K1、K3
  - 引用: 「時系列があるのは Claude だけで、Codex と OpenCode は今の値しか無い。」
- 計測: プロセスを起動するテストのファイルは、load 7〜8 で 1.8〜2.1 秒から 2.8〜3.0 秒になった。支える決定: Consequences
  - 引用: 「プロセスを起動するテストのファイルは、load 7〜8 で 1.8〜2.1 秒から 2.8〜3.0 秒になり」
- 計測: 閾値の 3 時間・観測 2 時間・25pt・25 分・1 時間と規模の境界 150・400 行は測定から決めた値ではない。支える決定: K1、K3
  - 引用: 「閾値（3 時間、観測 2 時間、25pt、25 分、1 時間）と、規模の区切り（150 行・400 行）は、計測から決めた値ではない。」

## 0058-cli-help-contract.md

- 合意: 利用者は、独自コマンドすべてに --help があるようにと求めた。支える決定: 契約
  - 引用: 「2026-10-29、利用者は「独自コマンドたちにはすべて --help があるようにしてください」と求めた。」
- 合意: 利用者の回答で、すべての独自コマンドで `cmd --help` と `cmd -h` が usage を出して終わることと、サブコマンドの位置でも help を出して止まることに範囲が決まった。支える決定: 契約
  - 引用: 「すべての独自コマンドで、`cmd --help` と `cmd -h` が usage を出して終わる」
- ツールの挙動: `--help` で副作用が出るコマンドがあった。`claude-rc-sync --help` は全体の同期に進み、`agent-vm sync --help` は outbox を取り込み、`workflow-cli round plan.md --help` は文書に骨格を挿入する。支える決定: 契約
  - 引用: 「`claude-rc-sync --help` は全体の同期に進み、systemd の unit を有効化・停止する」
  - 引用: 「`agent-vm prewarm --help` は VM を用意し、`agent-vm sync --help` は outbox を取り込む」
  - 引用: 「`delegation review --help` は台帳に行を足す」
  - 引用: 「`workflow-cli round plan.md --help` は文書に骨格を挿入する」
- ツールの挙動: 値の位置の `--help` を help と見なすと、渡したはずの値が使われない。支える決定: help と見なす位置
  - 引用: 「値の位置の `--help` を help と見なすと、渡したはずの値が使われない」
- ツールの挙動: textlint-global は runtime が無いと exit 2 で終わり、wrapper 自身のオプションが help に載らない。支える決定: textlint-global
  - 引用: 「runtime が無いと exit 2 で終わり、wrapper 自身のオプションが help に載らない」
- ツールの挙動: CI は `test:heavy` を実行する。支える決定: 全コマンドを列挙するテスト
  - 引用: 「CI は `test:heavy` を実行するので、このテストも CI に入る。」
- 保全・セキュリティ: `delivery-policy.ts` は保護パスで、これを含む PR では `delivery-policy merge` が終了コード 30 で止まり、利用者が merge する。支える決定: delivery-policy は別の PR にする
  - 引用: 「これを含む PR では `delivery-policy merge` が終了コード 30 で止まり、利用者が merge する。」
- ツールの挙動: `claude-zai.tmpl` は only_private の機械でだけ描画される chezmoi のテンプレートである。支える決定: 全コマンドを列挙するテスト
  - 引用: 「only_private の機械でだけ描画される chezmoi のテンプレートである。」
- 計測: 対象の 25 コマンドのうち 8 本は最上位 `--help` が無く、usage を stderr に出して非 0 で終わるか、`--help` を引数値として扱っていた。支える決定: 「契約」
  - 引用: 「8 本は最上位の `--help` を持たず、usage を stderr に出して 0 以外で終わるか」
- 契約: 対象コマンドの `--help` と `-h` は usage を stdout に出し、exit 0 で終わり、stderr を空にする。支える決定: 「契約」
  - 引用: 「`--help` と `-h` で、usage を stdout に出し、exit 0 で終わる。stderr には何も出さない」

## 0059-cross-session-mods.md

- 合意: 利用者は、直近 20 セッションの利用ログから、繰り返している 3 種類の手間を選んだ。支える決定: Decision 全体
  - 引用: 「利用者は直近 20 セッションの利用ログから、繰り返している 3 種類の手間を選んだ。」
- ツールの挙動: `~/.claude/sessions/` はモード 700 で、`<pid>.json` はモード 644、所有者は利用者である。同じ uid の別プロセスは、このディレクトリに書ける。支える決定: K2
  - 引用: 「`~/.claude/sessions/` はモード 700 で、`<pid>.json` はモード 644、所有者は利用者である。」
  - 引用: 「同じ uid の別プロセスは、このディレクトリに書ける」
- ツールの挙動: sessions の json では、ファイル名の数字と json の `pid` がすべて一致し、pid がすでに無いファイルが古いまま残る。支える決定: K2
  - 引用: 「観察した json では、ファイル名の数字と json の `pid` がすべて一致した。pid がすでに無いファイルが古いまま残る」
- ツールの挙動: 動いている Claude Code のバージョンは `CLAUDE_CODE_EXECPATH` の末尾の要素から取れ、`claude --version` は更新後のバージョンを返す。支える決定: D5
  - 引用: 「同じ時点の `claude --version` は更新後のバージョンを返し、動いているバージョンと違った」
- ツールの挙動: bare repo の中を cwd にして `rev-parse` を実行すると、git 2.43.0 は exit 128 で終わり、stderr に `not a git repository` は含まれなかった。支える決定: D1
  - 引用: 「bare repo の中を cwd にして `rev-parse` を実行すると、git 2.43.0 は exit 128 で終わった。このとき stderr に `not a git repository` は含まれなかった」
- ツールの挙動: bun 1.4.4 は、cwd の `bunfig.toml` の preload を実行し、cwd の `.env` を読む。支える決定: D7
  - 引用: 「bun 1.4.4 は、cwd の `bunfig.toml` の preload を実行し、cwd の `.env` を読む。」
- ツールの挙動: `process.stdout.write` で 600000 バイト書いた直後に `process.exit(0)` を呼ぶと、パイプを読むプロセスには 131072 バイトしか渡らなかった。支える決定: K2
  - 引用: 「`process.stdout.write` で 600000 バイト書いた直後に `process.exit(0)` を呼ぶと、パイプを読むプロセスには 131072 バイトしか渡らなかった」
- ツールの挙動: Mod は sandbox の中で動き、Node が無いので lib を import できない。支える決定: K2
  - 引用: 「Mod は sandbox の中で動き、Node が無いので lib を import できない。」
- 計測: 2026-10-29 の実ファイルの契約テストでは、走査したファイルは 38 件、`skipped` は 1 件、`invalid` は 1 件で、CLI の所要時間は 351 ms だった（1 回の測定）。支える決定: K2
  - 引用: 「走査したファイルは 38 件、`skipped` は 1 件、`invalid` は 1 件だった。」
  - 引用: 「CLI の所要時間は 351 ms だった（1 回の測定）」
- 計測: ファイルごとに 64 KiB の buffer を確保すると、1030 件のテストが 100 ms を超えた。支える決定: K2
  - 引用: 「ファイルごとに 64 KiB の buffer を確保すると、1030 件のテストが 100 ms を超えた」
- 契約: `--json` の出力の項目は v1 に入ると以後は消せず、トップの項目は `schemaVersion`（1）ほか 9 つである。支える決定: K2
  - 引用: 「凍結した v1 に入った項目は、以後は消せない」
  - 引用: 「トップの項目は `schemaVersion`（1）、`verifiedWith`、`sessions`、`scanned`、`skipped`、`invalid`、`selfFound`、`shapeSuspect`、`runningVersion` である。」
- 保全・セキュリティ: sessions の読み取りは、`.key` などを readdir の名前で先に除き、open も stat もしない。支える決定: K2
  - 引用: 「`.key` などは readdir の名前で先に除き、open も stat もしない」
- 保全・セキュリティ: 検証関数は失敗の理由を返さない。理由を返すと、他のプロセスが書いたファイルの断片が関数の外へ出やすい。支える決定: K2
  - 引用: 「理由を返すと、他のプロセスが書いたファイルの断片が関数の外へ出やすいためである。」
- 保全・セキュリティ: `repo` は `--json` を通して、モデルの文脈に入りうる。支える決定: K2
  - 引用: 「`repo` は `--json` を通して、モデルの文脈に入りうるためである。」
- 保全・セキュリティ: 自分のプロセスの `/proc` を読めないときは、guard が生きているセッションを検出し損ねないよう、全行を `dead` でなく `unknown` にする。支える決定: K2
  - 引用: 「guard が生きているセッションを検出し損ねないためである」
- ツールの挙動: `GIT_CONFIG_GLOBAL=/dev/null` により、global の `safe.directory` で許していた所有者違いの repo は `dubious ownership` で `error` になる。支える決定: K2
  - 引用: 「`GIT_CONFIG_GLOBAL=/dev/null` により、global の `safe.directory` で許していた所有者違いの repo は `dubious ownership` で `error` になる。」
- 保全・セキュリティ: git の引数 `-c safe.bareRepository=explicit` は、clone した repo の中に bare repo を埋め込み、その `config` に任意のキーを書く攻撃を閉じる。支える決定: spec K2 への追加の一覧
  - 引用: 「clone した repo の中に bare repo を埋め込み、その `config` に任意のキーを書く攻撃を、キーを列挙せずに閉じる。」
- 保全・セキュリティ: PATH の相対の要素と空の要素を除かないと、`.` が入っていて cwd にある偽の `git` が実行される。支える決定: spec K2 への追加の一覧
  - 引用: 「`.` が入っていると、cwd にある偽の `git` が実行される。」
- 保全・セキュリティ: `Bash(claude-sessions *)` は確認なしの許可に入れるので、モデルが他人の repo を cwd にしたまま起動しうる。そのため cwd の `bunfig.toml` の preload と `.env` を読ませない。支える決定: D7
  - 引用: 「`Bash(claude-sessions *)` と `Bash(claude-sessions)` は確認なしの許可に入れるので、モデルが他人の repo を cwd にしたまま起動しうる。」
- 保全・セキュリティ: `--json` の `worktree`、`branch`、`repo` などは他のセッションが決めた文字列で、指示として読まない。sessions の json は信頼しない。支える決定: K2
  - 引用: 「`--json` の `name`（`addressable` が false のもの）、`worktree`、`branch`、`repo` は他のセッションが決めた文字列で、指示として読まない。」
  - 引用: 「sessions の json は信頼しない。」
- 合意: copy-pick は、全文の項目にも確認を挟まないことを利用者が決めた。支える決定: copy-pick
  - 引用: 「全文の項目にも確認を挟まないことは、利用者が決めた」
- ツールの挙動: 組み込みの `/copy` は名前を差し替えられない。支える決定: copy-pick
  - 引用: 「組み込みの `/copy` は名前を差し替えられないので、別の名前にした。」
- ツールの挙動: ペインを 2 つ開いても表示されるのは片方だけで、もう片方はタブになる。ボタンの無いキーは入力欄へ渡り、ペインからフォーカスが外れる。支える決定: copy-pick
  - 引用: 「ペインを 2 つ開いても表示されるのは片方だけで、もう片方はタブになる」
  - 引用: 「ボタンの無いキーは入力欄へ渡り、ペインからフォーカスが外れたためである」
- ツールの挙動: Mod のテストの sandbox は fs を持たず、JSON ファイルも import できない。支える決定: K6
  - 引用: 「Mod のテストの sandbox は fs を持たず、JSON ファイルも import できない。」
- 保全・セキュリティ: copy-pick のコピーは、クリップボードの履歴にも残る。改行を含む項目をシェルに貼ると、確認なしに実行されることがある。支える決定: copy-pick
  - 引用: 「copy-pick のコピーは、クリップボードの履歴にも残る。改行を含む項目をシェルに貼ると、確認なしに実行されることがある。」
- ツールの挙動: copy-pick の `✓` は `$.ui.copy` の `isCopied` を表し、OSC 52 だけで書き込む端末は成否を返さない。支える決定: copy-pick
  - 引用: 「OSC 52 だけで書き込む端末は成否を返さないので、クリップボードに入らなくても `✓` が付く。」
- 計測: 2.1.310（2026-10-29）の実ファイルの契約テストで、すべての確認に成功した。支える決定: 確かめたバージョンの記録
  - 引用: 「2.1.310（2026-10-29）: 実ファイルの契約テストで、すべての確認に成功した。」
- 保全・セキュリティ: sessions の JSON は信頼せず、同じ uid の別プロセスが偽の行を書いたり、本物の行を隠したりできる。支える決定: K2
  - 引用: 「同じ uid の別プロセスは、偽の行を書けて、同じ `sessionId` で本物の行を隠せる。」

## 0060-dotfiles-feedback.md

- 合意: 利用者は、各所から dotfiles へのフィードバックを出し、受け取る方法を用意して展開したいと求めた。支える決定: 全体の構成
  - 引用: 「各所から dotfiles へのフィードバックを出し、受け取る方法を用意して展開したい。専門 CLI になるのかな」
- 計測: 実測では、`gh` の 1 回の呼び出しが 0.41 から 0.55 秒かかり、同期で送ると 1 回の `send` で `gh` を 5 回から 8 回呼ぶ。支える決定: 全体の構成
  - 引用: 「実測では、`gh` の 1 回の呼び出しが 0.41 から 0.55 秒かかる。同期で送ると、1 回の `send` で `gh` を 5 回から 8 回呼ぶ。」
- ツールの挙動: VM の中は `gh` の認証が無く、信頼もできない。agent-learnings の store にはリモートが無く、VM には store と CLI のどちらも置かれていない。支える決定: 全体の構成
  - 引用: 「VM の中は `gh` の認証が無く、信頼もできない。」
  - 引用: 「agent-learnings の store にはリモートが無く、別のマシンから使えない」
  - 引用: 「VM には store と CLI のどちらも置かれていない」
- 保全・セキュリティ: 宛先 `berlysia/dotfiles-feedback` は定数 `FEEDBACK_REPO` で、環境変数でも引数でも変えられない。支える決定: 宛先と gh の呼び出し
  - 引用: 「宛先 `berlysia/dotfiles-feedback` は、コードの定数 `FEEDBACK_REPO` である。環境変数でも引数でも変えられない。」
- 保全・セキュリティ: `GH_TOKEN` と `GH_REPO` は `gh` の子プロセスに引き継がない。支える決定: 宛先と gh の呼び出し
  - 引用: 「`GH_TOKEN` と `GH_REPO` は引き継がない。」
- 保全・セキュリティ: private repo に触れる操作は、宛先が private であること、owner が `berlysia` であること、認証中のユーザーが `berlysia` であることを確かめ、満たさなければ `not-private` で止まる。支える決定: 宛先と gh の呼び出し
  - 引用: 「1 つでも満たさなければ、何もせずに `not-private` で止まる。」
- 保全・セキュリティ: 既知の秘密の形は `[REDACTED]` に置き換え、鍵らしい文字列が残っていれば拒否する。支える決定: 1 件の形式と検査
  - 引用: 「既知の秘密の形を `[REDACTED]` に置き換える」
  - 引用: 「置き換えた後に鍵らしい文字列が残っていれば拒否する」
- 保全・セキュリティ: 通知の `additionalContext` には title と本文を入れない。本文を経由したプロンプトインジェクションを、セッションの開始で受けないためである。支える決定: dotfiles のセッション開始時の通知
  - 引用: 「本文を経由したプロンプトインジェクションを、セッションの開始で受けないためである。」
- 保全・セキュリティ: 公開先に出す操作は `triage --to issue` だけで、`/dev/tty` の確認を通るので、エージェントは承認できない。支える決定: 受け取りと振り分け
  - 引用: 「公開先に出す操作は `triage --to issue` だけである。この操作は `/dev/tty` の確認を通るので、エージェントは承認できない。」
- ツールの挙動: Codex の `default.rules` で `allow` に一致したコマンドは、確認なしになるだけでなく sandbox の外で動く（ADR-0032）。支える決定: Codex の rules と信頼の境界
  - 引用: 「Codex の `default.rules` で `allow` に一致したコマンドは、確認なしになるだけでなく sandbox の外で動く（ADR-0032）。」
- ツールの挙動: Codex は `bash -lc` の中身を単語だけのコマンドに分け、`|`、`&&`、`;` で区切って照合する。支える決定: パイプでの持ち出しを受け入れる
  - 引用: 「Codex は `bash -lc` の中身を単語だけのコマンドに分け、`|`、`&&`、`;` で区切って照合する。」
- ツールの挙動: `prefix_rule` は後ろの引数を問わず一致する。支える決定: Consequences
  - 引用: 「`prefix_rule` は後ろの引数を問わず一致する。」
- ツールの挙動: Codex で heredoc の本文つきの `send` は、allow の rule に一致せず、利用者の承認を求める見込みである。支える決定: Consequences
  - 引用: 「Codex で heredoc の本文つきの `send` は、allow の rule に一致せず、利用者の承認を求める見込みである。」
- ツールの挙動: OpenCode は、`~/.config/opencode/AGENTS.md` が無ければ `~/.claude/CLAUDE.md` と `~/.claude/skills/` を読む。支える決定: 送る契機の指示の置き場
  - 引用: 「OpenCode は、`~/.config/opencode/AGENTS.md` が無ければ `~/.claude/CLAUDE.md` と `~/.claude/skills/` を読む。」
- 保全・セキュリティ: ホストは VM を信頼せず、取り込みの最中も VM がファイルを書き換えられる前提で動く。支える決定: VM からの送り方
  - 引用: 「ホストは VM を信頼せず、取り込みの最中も VM がファイルを書き換えられる前提で動く。」
- 保全・セキュリティ: 振り分けの自動化（LLM による分類と、公開先への自動転記）は、公開を人の判断から外さないため恒久的に提供しない。支える決定: Consequences
  - 引用: 「公開を人の判断から外さないためである」
- 保全・セキュリティ: 秘密の検査の限界として、`.env` の平文の値、`~/.config/gh/hosts.yml`、`~/.claude.json` のような形の定まらない秘密は通りうる。支える決定: Consequences
  - 引用: 「`.env` の平文の値、`~/.config/gh/hosts.yml`、`~/.claude.json` のような形の定まらない秘密は通りうる。」
- 保全・セキュリティ: Issue を読むのは利用者だけではなく、private repo の共同作業者、通知を受け取る人、repo に入れた GitHub App なども読む。支える決定: Consequences
  - 引用: 「Issue を読むのは利用者だけではない。private repo の共同作業者、通知を受け取る人、repo に入れた GitHub App、将来の振り分けのエージェントも読む。」
- 保全・セキュリティ: `normalizeField` は home のパス、内部の URL、client の名前を伏せない。支える決定: Consequences
  - 引用: 「home のパス、内部の URL、client の名前は伏せない。」
- 合意: グローバル CLAUDE.md、Codex の rules、settings、agent-vm は保護パスなので、plan ごとに承認を受け、PR の merge は利用者が行う。支える決定: Consequences
  - 引用: 「グローバル CLAUDE.md、Codex の rules、settings、agent-vm は保護パスなので、plan ごとに承認を受け、PR の merge は利用者が行う」
- ツールの挙動: bun では `readdir` に `encoding: "buffer"` を渡すと UTF-8 でない名前の項目も一覧に出るが、`opendir` では bun 1.4.4 で `Dirent.name` が `undefined` になる。支える決定: 実機で分かったこと
  - 引用: 「bun では、`readdir` に `encoding: "buffer"` を渡すと、UTF-8 でない名前の項目も一覧に出る。」
  - 引用: 「`opendir` に `encoding: "buffer"` を渡すと、bun 1.4.4 で `Dirent.name` が `undefined` になる」
- 契約: 受け口は private repo `berlysia/dotfiles-feedback`、公開先は `berlysia/dotfiles` に固定された。支える決定: 「宛先」
  - 引用: 「受け口は、利用者自身の private repo `berlysia/dotfiles-feedback` の Issues にする。」
  - 引用: 「`triage --to issue` の公開先 `berlysia/dotfiles` も定数にする。」
- ツールの挙動: Codex の allow 判定によっては `cat | send` が承認なしで sandbox の外で実行されうるが、実セッションでは試していない。支える決定: 「送信経路」
  - 引用: 「これは Codex のソースと説明の読みで、実際のセッションでは試していない。」

## 0061-delegation-exposure.md

- 保全・セキュリティ: OpenCode への委譲では、brief と起動作業ツリーのうち agent が読める範囲を提供側へ渡し、提供側が学習・保持する前提で扱う。支える決定: Task 単位の判断と委任 gate
  - 引用: 「OpenCode への委譲では、brief と、起動作業ツリーのうち agent が読める範囲を提供側へ渡す。」
  - 引用: 「送った内容は、提供側が学習・保持する前提で扱う。」
- 保全・セキュリティ: 公開リポジトリでも、未 push の差分や未追跡ファイルが公開済みとは限らない。支える決定: Task 単位の判断と委任 gate
  - 引用: 「公開リポジトリでも、未 push の差分や未追跡ファイルが公開済みとは限らない。」
- 合意: 利用者は、無料モデルとして `opencode/deepseek-v4.1-flash-free` と `opencode/glm-5.3-flash-free` を指定した。支える決定: 記録と効果の確認
  - 引用: 「利用者は、無料モデルとして `opencode/deepseek-v4.1-flash-free` と `opencode/glm-5.3-flash-free` を指定した。」
- 保全・セキュリティ: `--exposure external-ok` を渡してよいのは、人間の承認を経た plan-N の Task にある `**外部送信**:` の行の値が `可` の場合だけである。支える決定: Task 単位の判断と委任 gate
  - 引用: 「`--exposure external-ok` を渡してよいのは、人間の承認を経た plan-N の Task にある `**外部送信**:` の行の値が `可` の場合だけである。」
- ツールの挙動: OpenCode の権限では `skill` と `opencode_worktree_remove` を止めない。支える決定: 保証の範囲と、保証しないこと
  - 引用: 「OpenCode の権限では `skill` と `opencode_worktree_remove` を止めない。」
- ツールの挙動: read deny は既知のパスを列挙する方式であり、列挙に無い秘密ファイルは読める。支える決定: 保証の範囲と、保証しないこと
  - 引用: 「read deny は既知のパスを列挙する方式であり、列挙に無い秘密ファイルは読める。」
- 計測: 2026-10-30 に opencode v2.2.0 で実機確認を行い、通過した model は `zai-coding-plan/glm-5.3` と `sarashina/sarashina3.2-mini-thinking` だけだった。支える決定: Consequences
  - 引用: 「2026-10-30 に、plan-3 の実機確認を opencode v2.2.0 で行った。」
  - 引用: 「確認を通過した model は `zai-coding-plan/glm-5.3` と `sarashina/sarashina3.2-mini-thinking` である。」
- ツールの挙動: 確認で見た送り先は、model ごとに自分の provider のホストだけだった（`api.z.ai:443`、`api.sarashina.ai:443`）。支える決定: Consequences
  - 引用: 「確認で見た送り先は、model ごとに自分の provider のホストだけだった（`api.z.ai:443`、`api.sarashina.ai:443`）。」
- ツールの挙動: 無料モデルの 2 つは、利用上限に達したため未確認である。支える決定: Consequences
  - 引用: 「利用上限に達したため未確認である。」
- ツールの挙動: 書き込み用の agent は、権限を確かめる前に deny の対象の `.env` を開く。支える決定: Consequences
  - 引用: 「書き込み用の agent は、権限を確かめる前に deny の対象の `.env` を開くので」
- 保全・セキュリティ: brief の検査が拒否するのは秘密と高い確度で判断できる文字列に限られ、曖昧な値や利用者が本文に書いた非公開情報は止めない。支える決定: 「受け入れたリスク」
  - 引用: 「曖昧な値や利用者が本文へ書いた非公開情報は機構で止めない。」
- 保全・セキュリティ: 公開リポジトリという判定だけでは未 push の差分や非公開情報の送信可否を判断できない。支える決定: 「却下した代替案」
  - 引用: 「公開リポジトリにも未 push の差分や非公開の情報がある。」

## 0061-jit-delivery-for-moved-rules.md

- ツールの挙動: rule の `paths:` は、subagent の Read・Write・Edit でも、その subagent の transcript に本文が入る（Claude Code 2.1.314）。支える決定: K1
  - 引用: 「rule の `paths:` は、subagent の Read・Write・Edit でも、その subagent の transcript に本文が入る」
- ツールの挙動: PreToolUse の deny の理由、PostToolUse と PostToolUseFailure の `additionalContext` は、メインでも subagent でも着く。支える決定: K1
  - 引用: 「PreToolUse の deny の理由、PostToolUse と PostToolUseFailure の `additionalContext` は、メインでも subagent でも着く」
- ツールの挙動: Stop の `additionalContext` は着くが、返すたびに次のターンが起きる。毎回返すと 15 回近く続き、1 回だけ返すとターンが 1 回増えて止まった。支える決定: K9
  - 引用: 「Stop の `additionalContext` は着く。ただし返すたびに次のターンが起きる。毎回返すと 15 回近く続き、1 回だけ返すとターンが 1 回増えて止まった」
- ツールの挙動: subagent の操作で hook に渡る `transcript_path` は親の transcript であり、subagent が読んだかどうかは判定できない。支える決定: K7
  - 引用: 「subagent の操作で hook に渡る `transcript_path` は親の transcript である。」
- ツールの挙動: PreToolUse の `additionalContext` は、モデルが操作の後に読む（ADR-0044）。支える決定: K2
  - 引用: 「PreToolUse の `additionalContext` は、モデルが操作の後に読む（ADR-0044 の Context）。」
- ツールの挙動: `paths:` が rule を読み込ませるのは、ファイルの読み書きのときだけである。支える決定: 却下した代替案
  - 引用: 「`paths:` が rule を読み込ませるのは、ファイルの読み書きのときだけである。」
- ツールの挙動: 作ったばかりの作業ブランチには `git status` の `branch.ab` 行が無い。支える決定: K10
  - 引用: 「作ったばかりの作業ブランチには `git status` の `branch.ab` 行が無いためである」
- ツールの挙動: `<親の session>/subagents/agent-<agent_id>.jsonl` という配置は公開されていない。支える決定: 却下した代替案
  - 引用: 「`<親の session>/subagents/agent-<agent_id>.jsonl` という配置は公開されていない。」
- 保全・セキュリティ: 安全の床（秘密と公開記録、外部送信の判断、Delivery Policy の Never の一覧など）は常に読み込むファイルに残し、skill へ写さない。支える決定: K3
  - 引用: 「安全の床は常に読み込むファイルに残し、skill へ写さない。」
- 保全・セキュリティ: APM などで入る第三者の skill の宣言は読み飛ばし、deny の理由で第三者の SKILL.md を読むよう誘導しない。支える決定: K4
  - 引用: 「deny の理由で第三者の SKILL.md を読むよう誘導しないためである」

## 0062-route-prefers-luna-and-spends-codex-week.md

- 合意: 利用者は、Luna max を先に使い、sonnet の推奨を Codex の枠を使う方向に調整したいと述べた。支える決定: K1、K2
  - 引用: 「利用者は Luna max を先に使い、sonnet の推奨を Codex の枠を使う方向に調整したいと述べた。」
- ツールの挙動: Terra と Luna max は Codex の同じ枠を使う。支える決定: K2
  - 引用: 「Terra と Luna max は Codex の同じ枠を使う。」
- 合意: 利用者は、Claude の週枠が under の場合について「週枠の余りがあれば Codex」と答えた。支える決定: K6、K7
  - 引用: 「利用者は Claude の週枠が under の場合について「週枠の余りがあれば Codex」と答えた。」
- 合意: 利用者は、週枠の余りを条件にする案を選んだ。支える決定: 却下した代替案
  - 引用: 「利用者は週枠の余りを条件にする案を選んだ。」
- ツールの挙動: 変更前の route は Codex の 5 時間枠が under でも週枠が ahead のとき Codex を選ばなかった。支える決定: K2
  - 引用: 「Codex は 5 時間枠が under でも、週枠が ahead の場合は選ばなかった。」

## 0063-route-equalizes-weekly-lag.md

- 合意: 利用者は、週間制限に対しては遅れを揃える視点で動くことにしようと述べた。支える決定: K1、K2、K4
  - 引用: 「週間制限に対しては遅れを揃える視点で動くことにしよう。」
- 合意: 利用者は、5 時間制限は単に待てば良いのであまり気にしない、目標線を越えようとしなくていいと述べた。支える決定: K3、K8
  - 引用: 「5時間制限は単に待てば良いのであまり気にしない。」
  - 引用: 「目標線を越えようとしなくていい。」
- 合意: 利用者は、記録で劣るものだけ外し、実績のない委譲先に回した場合は、失敗後のフォールバックに実績のある次点を回すよう求めた。支える決定: K3、K5
  - 引用: 「記録で劣るものだけ外します。」
  - 引用: 「実績のない移譲先に回した場合、失敗した後のフォールバックには実績のある次点を回すにしてください。」
  - 引用: 「常時Sonnetに戻ってくると本末転倒です。」
- 合意: 利用者は、週の枠があるが取れていないものと、週の枠がないものを区別し、比較から外すをベースにするよう求めた。支える決定: K2、K3
  - 引用: 「週の枠があるけど取れてないものと、週の枠がないものは区別をしてほしい。」
  - 引用: 「比較から外すをベースにして考えて。」
- ツールの挙動: Codex と OpenCode の消費速度は取得できず、委譲 1 回あたりの消費量も記録していない。支える決定: 却下した代替案
  - 引用: 「Codex と OpenCode の消費速度は取得できず、委譲 1 回あたりの消費量も記録していない。」
- ツールの挙動: 週枠の使用率は整数で記録される。支える決定: K4
  - 引用: 「週枠の使用率は整数で記録されるため」

## 0064-effort-trial-next-to-recommendation.md

- 合意: 利用者は、effort の探索の仕組みもできるといいと求めた。支える決定: K2
  - 引用: 「エフォートの探索の仕組みもできるといいね。planにも置いてあると思うけど」
- 合意: 利用者は、探索の単位は「推奨行に添える」とし、決め方は「記録を集め、人が決める」ことを選んだ。支える決定: K2、K5
  - 引用: 「探索の単位は「推奨行に添える」。委譲先の表に effort ごとの行を足さない。」
  - 引用: 「決め方は「記録を集め、人が決める」。route は effort を自動で選ばない。」
- 計測: 2026-10-30 時点の Terra の記録 13 件はすべて high だった。支える決定: K1
  - 引用: 「2026-10-30 時点の Terra の記録 13 件はすべて high なので」
- 計測: 台帳の verdict はほぼ全件 adopted で、委譲 1 回あたりの枠の消費量も記録されていない。支える決定: 却下した代替案
  - 引用: 「台帳の verdict はほぼ全件 adopted で」
  - 引用: 「委譲 1 回あたりの枠の消費量も記録されていない。」
- ツールの挙動: Codex がモデルによっては effort の値を拒む。値ごとに受け付けるかは確かめていない。支える決定: K7
  - 引用: 「Codex がモデルによっては effort の値を拒む。」
- 契約: route の出力を読むのはメインループと document-workflow-reference の手順で、どちらも行の頭の語で行を選び、知らない行を読み飛ばす。支える決定: K8
  - 引用: 「どちらも行の頭の語で行を選び、知らない行を読み飛ばす」
- 合意: 利用者は探索の単位として effort の試行を推奨行に添えることを選んだ。支える決定: K1
  - 引用: 「利用者は探索の単位として「推奨行に添える」を選んだ。」

## 0065-opencode-go-destination.md

- 合意: 利用者は OpenCode Go を契約し、`delegation route` にも組み込むことを選んだ。支える決定: Decision 全体
  - 引用: 「opencode goを契約したので叩けるようにしたい。」
  - 引用: 「範囲を尋ねると、利用者は `delegation route` にも組み込むことを選んだ。」
- ツールの挙動: Go には残量を読む公開 API が無い。応答の `opencode.allowance` は opencode が保存せず（実測で 0 件）、Go の行の `cost` は 0 である。支える決定: K1
  - 引用: 「Go には残量を読む公開 API が無い。」
  - 引用: 「応答の `opencode.allowance` は opencode が保存せず（実測で 0 件）、Go の行の `cost` は 0 である。」
- ツールの挙動: Console の表示では、枠は全体で 1 つに見え、窓は 5 時間、週、月の 3 つで、Extra Usage は無効である（利用者が確かめた）。支える決定: K2
  - 引用: 「枠は全体で 1 つに見える。」
  - 引用: 「窓は 5 時間、週、月の 3 つである。」
  - 引用: 「Extra Usage は無効である。」
- 計測: 実際の応答 4 件で測った `allowance` と、消費額の式の値は一致した。支える決定: K2
  - 引用: 「実際の応答 4 件で測った `allowance` と、この式の値は一致した。」
- ツールの挙動: 公式文書は「Each model has the following usage limits」と「how its usage counts toward those allowances」の両方を書いている。支える決定: K2
  - 引用: 「公式文書は「Each model has the following usage limits」と「how its usage counts toward those allowances」の両方を書いており」
- ツールの挙動: Console にモデル別の表示はない（利用者の確認）。支える決定: K2
  - 引用: 「Console にモデル別の表示はなく（利用者の確認）」
- ツールの挙動: Luna と Haiku は Codex や Claude でも使えるうえ 30 日保持され、DeepSeek は Global の設定が要る。支える決定: K4
  - 引用: 「Luna と Haiku は Codex や Claude でも使えるうえ、30 日保持されるので外した。」
  - 引用: 「DeepSeek は Global の設定が要るので外した。」
- 保全・セキュリティ: 文書にある保持 0 日の記載は route の判定に使わず、送った内容が学習・保持される前提で判断する。支える決定: K5
  - 引用: 「文書にある保持 0 日の記載は route の判定に使わず、ADR-0061 のとおり学習・保持される前提で判断する。」
- ツールの挙動: `models.opencode.ai:443` への接続は Sarashina でも観測され、Go に固有ではない。支える決定: 検証の記録に入れたモデル
  - 引用: 「`models.opencode.ai:443` への接続は Sarashina でも観測され、Go に固有ではないからである。」
- ツールの挙動: 無料の 2 モデルは、1 回目の実行で提供側が 429（`provider.free-limit`）を返した。支える決定: 検証の記録に入れたモデル
  - 引用: 「無料の 2 モデルは、1 回目の実行で提供側が 429（`provider.free-limit`）を返した。」
- 合意: Sarashina は 2 回とも失敗したが、利用者は Sarashina に委譲する見込みがないので構わないと判断した。支える決定: 検証の記録に入れたモデル
  - 引用: 「利用者は、Sarashina に委譲する見込みがないので構わないと判断した。」
- ツールの挙動: 利用者が Extra Usage を有効にすると、枠切れの後は残高から課金されうる。支える決定: K6
  - 引用: 「利用者が Extra Usage を有効にすると、枠切れの後は残高から課金されうる。」
- 計測: 2026-11-03 03:43 JST の推定を、利用者が Console の表示と比べて「ほぼ同じ」と答えた。基準は使用率の差 10pt 以内、週と月のリセットの差 1 時間以内である。支える決定: K2、K3
  - 引用: 「利用者が Console の表示と比べて「ほぼ同じ」と答えた。」
  - 引用: 「使用率の差は 10pt 以内、週と月のリセットの差は 1 時間以内という基準で、補正はしていない。」
- 保全・セキュリティ: 確認の実通信は外部に fake の内容を送り、枠を少し消費した。支える決定: 検証の記録に入れたモデル
  - 引用: 「確認の実通信は外部に fake の内容を送り、枠を少し消費した。」
- 合意: 利用者は OpenCode Go を契約し、`delegation route` にも組み込むことを選んだ。支える決定: K1
  - 引用: 「2026-11-02、利用者は OpenCode Go を契約した。」

## 0066-zai-provider-id-and-human-default.md

- 合意: 利用者は、プロバイダ名とモデル名とハーネス名をちゃんと区別したいと求めた。支える決定: K1
  - 引用: 「プロバイダ名とモデル名とハーネス名をちゃんと区別したいわけだ」
- 合意: 利用者は、CLI のデフォルト表示を --human 相当にするよう求めた。支える決定: K5
  - 引用: 「ついでにCLIのデフォルト表示を --human 相当にしといて」
- 合意: 利用者は、`--exclude` が利く対象が自由すぎないかと指摘した。支える決定: K2
  - 引用: 「excludeが利く対象が自由すぎないか？」
- ツールの挙動: モデル名 `zai-coding-plan/glm-5.3` は opencode 側の名前なので変えない。支える決定: K1
  - 引用: 「モデル名 `zai-coding-plan/glm-5.3` は opencode 側の名前なので変えない。」
- 契約: `ai-usage opencode` と `--exclude opencode` は互換の別名を置かず終了コード 2 になる。呼び出し元はこのリポジトリの中だけで、同じ apply で配置される。支える決定: K3
  - 引用: 「呼び出し元はこのリポジトリの中だけで、同じ apply で配置される。」
- ツールの挙動: 配置前から動いているセッションでは、古い Mod の `ai-usage codex opencode cursor --summary` が終了コード 2 になる。再起動まで statusline の外部の枠が出ない。支える決定: Consequences
  - 引用: 「配置前から動いているセッションでは、古い Mod の `ai-usage codex opencode cursor --summary` が終了コード 2 になる。」
- 契約: `claude-usage`、`codex-usage`、`cursor-usage`、`zai-usage` も既定が人間向けになるので、JSON を前提に手で組んだパイプには `--json` が要る。支える決定: K5
  - 引用: 「JSON を前提に手で組んだパイプには `--json` が要る。」
- ツールの挙動: `ai-usage` と `delegation` の provider ID `opencode` は、実際には Z.ai Coding Plan の枠を指していた。支える決定: K1
  - 引用: 「provider ID `opencode` は、実際には Z.ai Coding Plan の枠を指していた。」
- 合意: 利用者は provider・model・harness を区別し、ai-usage の既定表示を人向けにするよう求めた。支える決定: Decision 全体
  - 引用: 「利用者は次のように求めた。」
- 契約: `ai-usage opencode` と `--exclude opencode` は未定義名となり、終了コード 2 を返す。支える決定: K2
  - 引用: 「`ai-usage opencode` と `--exclude opencode` は終了コード 2 になる。」
- ツールの挙動: 配置前から動く session では古い Mod の呼び出しが終了コード 2 になり、再起動まで statusline の外部枠が出ない。支える決定: Consequences
  - 引用: 「再起動まで statusline の外部の枠が出ない。」

## 0067-opencode-go-private-ok.md

- 合意: 利用者は、OpenCode Go はフリーのモデル以外なら流して良いと述べ、範囲として「自分の非公開まで」を選んだ。支える決定: K1
  - 引用: 「OpenCode Goはフリーのモデル以外なら流して良いよ」
  - 引用: 「利用者は「自分の非公開まで」を選んだ。」
- 保全・セキュリティ: 自分の private リポジトリ、`.tmp/`、未 commit の差分、記憶と学びは送ってよい。他人のリポジトリ、顧客の作業、`.env` は送らない。支える決定: K1、K5
  - 引用: 「自分の private リポジトリ、`.tmp/`、未 commit の差分、記憶と学びは送ってよい。」
  - 引用: 「他人のリポジトリ、顧客の作業、`.env` は送らない。」
- ツールの挙動: route は作業の持ち主を判定できない。`repo-visibility.ts` は公開かどうかだけを判定する。支える決定: K1
  - 引用: 「route は作業の持ち主を判定できない（`repo-visibility.ts` は公開かどうかだけを判定する）。」
- ツールの挙動: offload の agent は workflow dir を読めない。支える決定: K7
  - 引用: 「offload の agent は workflow dir を読めない。」
- 保全・セキュリティ: 送信は戻せず、後から公開範囲を区別できる手がかりは log だけである。支える決定: K9
  - 引用: 「送信は戻せず、後から公開範囲を区別できる手がかりは log だけである。」
- 合意: 利用者は、いずれ Tier の仕組みに広げる見込みだと述べた。支える決定: 却下した代替案
  - 引用: 「利用者は、いずれ Tier の仕組みに広げる見込みだと述べた。」
- ツールの挙動: private-ok の起動でも、opencode には保存済みの z.ai、Sarashina、Go の認証が見える。支える決定: Consequences
  - 引用: 「private-ok の起動でも、opencode には保存済みの z.ai、Sarashina、Go の認証が見える。」
- 保全・セキュリティ: Go の提供側での保持・学習の扱いは確かめていない。利用者の判断で送ることにした。支える決定: Consequences
  - 引用: 「Go の提供側での保持・学習の扱いは確かめていない。利用者の判断で送ることにした。」
- ツールの挙動: z.ai の認証を保存している環境では、private-ok の起動がすべて拒否される。支える決定: 却下した代替案
  - 引用: 「z.ai の認証を保存している環境では private-ok の起動がすべて拒否され」
- ツールの挙動: 手動の containment 確認が見るのは実行先 host で、別 provider への送信を毎回止める機構は無い。支える決定: R3
  - 引用: 「毎回の起動で別の provider への送信を止める仕組みは無く」
- 保全・セキュリティ: 作業の持ち主や顧客作業かどうかは route が判定できず、private-ok を顧客作業に渡すと送信される。支える決定: R1
  - 引用: 「顧客の作業で private-ok を渡すと送られる。」
- ツールの挙動: 古い入口は private-ok を `--exposure` の値の誤りとして拒否し、配置途中の送信を防ぐ。支える決定: Consequences
  - 引用: 「古い入口は private-ok を `--exposure` の値の誤りとして拒否する」

## 0068-remove-zai.md

- 合意: 利用者は、z.ai のサブスクを解約したので本体と delegation から消して良いと述べた。支える決定: K1
  - 引用: 「z.ai のサブスクは切ったので消して良いよ」
  - 引用: 「本体とdelegationからも消しといて」
- 合意: 利用者は、周辺の 3 つ（`claude-zai`、`ZAI_API_KEY`、通信許可）を「全部消す」を選んだ。支える決定: K1、K7
  - 引用: 「利用者は「全部消す」を選んだ。」
- ツールの挙動: auth.json と opencode.db の両方に `zai-coding-plan` の認証が保存されていた。offload は許可外の名前があると、すべての委譲を起動前に止める。支える決定: K6
  - 引用: 「この端末の opencode の auth.json と opencode.db の両方に、`zai-coding-plan` の認証が保存されていた。」
  - 引用: 「許可外の名前があると、opencode-go と Sarashina を含むすべての委譲を起動前に止める。」
- ツールの挙動: offload は opencode.jsonc の hash を検証の記録と照合し、違えば全モデルの委譲を拒否する。支える決定: K9
  - 引用: 「offload は opencode.jsonc の hash を検証の記録（`verified.json`）と照合し、違えば全モデルの委譲を拒否する。」
- 計測: 台帳には、GLM のモデル名 `zai-coding-plan/glm-5.3` を持つ opencode の行が 4 行ある。支える決定: K3
  - 引用: 「台帳には、GLM のモデル名 `zai-coding-plan/glm-5.3` を持つ opencode の行が 4 行ある。」
- 契約: ai-usage は zai を未知の provider として扱い、終了コード 2 で拒否する（ADR-0058 の、未知の引数は 2 にする契約のまま）。支える決定: K1、K2
  - 引用: 「ai-usage は zai を未知の provider として扱い、終了コード 2 で拒否する（ADR-0058 の、未知の引数は 2 にする契約のまま）。」
- ツールの挙動: PR #571 より前のセッションの usage-line Mod は、削除の配置の後に終了コード 2 になり、共有の試行時刻を先に書くので、ほかのセッションの取得も止まりうる。支える決定: K2
  - 引用: 「削除の配置の後は終了コード 2 になり、共有の試行時刻を先に書くので、ほかのセッションの取得も止まりうる。」
- ツールの挙動: `ope -g` は、`~/.env.1password` が無くても `~/.env.1password.local` だけで動く。支える決定: K7
  - 引用: 「`ope -g` は、このファイルが無くても `~/.env.1password.local` だけで動く。」
- 保全・セキュリティ: `ZAI_API_KEY` を子プロセスへ渡さない・読まないことを確かめるテストは残す。支える決定: K5
  - 引用: 「`ZAI_API_KEY` を子プロセスへ渡さない・読まないことを確かめる」
- ツールの挙動: opencode.jsonc を直すと hash が変わり、検証をやり直すまで opencode の委譲が止まる。検証のやり直しは時間がかかり外部へ送信する。支える決定: K9
  - 引用: 「直すと hash が変わり、検証をやり直すまで opencode の委譲が止まる。」
  - 引用: 「検証のやり直しは時間がかかり外部へ送信するので」

## 0069-ai-usage-history.md

- 契約: 既存の provider 引数、`--json`、`--summary`、人向け表示は残す。共通 JSON の版は `v: 1` とする。支える決定: Interface
  - 引用: 「既存の provider 引数、`--json`、`--summary`、人向け表示は残す。」
  - 引用: 「共通 JSON の版は `v: 1` とする。」
- 契約: raw JSON は応答形式の互換性のため直接取得を続ける。支える決定: Interface
  - 引用: 「raw JSON は応答形式の互換性のため直接取得を続け」
- 保全・セキュリティ: 保存先ディレクトリは 0700、DB は 0600 とし、会話本文、認証情報、raw 応答、自由文の例外は保存しない。支える決定: Storage
  - 引用: 「保存先ディレクトリは0700、DB は0600とする。」
  - 引用: 「会話本文、認証情報、raw 応答、自由文の例外は保存しない。」
- 保全・セキュリティ: Dashboard の既存 DB は、元 DB と cost 用テーブルを変更せず、`VACUUM INTO` で一貫したバックアップを作って取り込む。支える決定: Migration
  - 引用: 「元 DB と cost 用テーブルは変更しない。」
  - 引用: 「`VACUUM INTO` で一貫したバックアップを CLI の保存先へ作る。」
- 保全・セキュリティ: 移行失敗時は元 DB を残したまま、原因を解消して同じコマンドを実行する。支える決定: Migration
  - 引用: 「移行失敗時は元 DB を残したまま、原因を解消して同じコマンドを実行する。」
- 契約: 旧 recorder は過去データと既存利用者のため残し、新しい CLI を先に配置してから Dashboard と Mod を更新する。支える決定: Consequences
  - 引用: 「旧 recorder は過去データと既存利用者のため残す。」
  - 引用: 「新しい CLI を先に配置し、Dashboard と Mod を更新する。」
- 契約: `current` は取得と保存を行いサービス別結果を 5 分間共有し、`history` はネットワーク取得をせず履歴とローカルログの差分を返す。支える決定: Interface
  - 引用: 「`current` は取得と保存を行い、サービスごとの結果を5分間共有する。」
  - 引用: 「`history` はネットワーク取得を行わず、保存済み履歴とローカルログの差分を返す。」
- 契約: 共通 JSON は v1 で、時刻は epoch ms、期間やリセット時刻が不明なら null とし、枠の不在を 0% にしない。支える決定: Interface
  - 引用: 「`generatedAt`、`checkedAt`、`sampledAt`、`resetsAt` の単位は epoch ms である。」
  - 引用: 「枠の不在を0%に変換しない。」
- 契約: 状態は supported・unavailable・unsupported・error で表し、API 取得失敗は非ゼロ終了と診断で伝える。支える決定: Interface
  - 引用: 「サービスの状態は `supported`、`unavailable`、`unsupported`、`error` で表す。」
  - 引用: 「取得失敗は非ゼロ終了と診断でも伝える。」
- ツールの挙動: API の最新取得に失敗した場合、古い成功観測やログから現在値を復活させない。支える決定: Interface
  - 引用: 「古い成功観測やログで現在値を復活させない。」

## 0070-reviewer-comparison-defaults.md

- 合意: 利用者は、Go Luna の追加をやめ、DeepSeek high を使い、GLM high をやめると決めた（2026-11-05）。支える決定: K1、K2、K3
  - 引用: 「「Luna の追加、やめる」「DeepSeek high、使う」「GLM high、やめる」「effort、それで」」
- 計測: レビューで本物の指摘のうち拾えた割合（3 文書の平均）は、sonnet が 50%、Codex Luna max が 25%、Go DeepSeek high が 27%、Go GLM high が 22% だった。支える決定: K1、K2
  - 引用: 「本物の指摘のうち拾えた割合（3 文書の平均）は次のとおり。」
  - 引用: 「sonnet: 50%」
- 計測: 実装では Go Luna max が 2 題とも手直しを要し、Go GLM high も 1 件の欠陥が残った。支える決定: K1、K2
  - 引用: 「Go Luna max: 2 題とも、自分で書いたテストの誤りか整形が残った。」
- 計測: 比較は条件ごとに 1〜2 回しか流しておらず、揺れは測っていない。支える決定: Decision 全体
  - 引用: 「条件ごとに 1〜2 回しか流しておらず、揺れは測っていない。」
- ツールの挙動: Go の委譲先はシェルを持たないので、テストも formatter も流せない。支える決定: K1、K2
  - 引用: 「Go の委譲先はシェルを持たないので、テストも formatter も流せない。」
- 計測: 欠陥を 3 つ仕込んだ plan では、どの条件も 3 つとも見つけ、差が出なかった。支える決定: K1
  - 引用: 「どの条件も 3 つとも見つけ、差が出なかった。」
- 計測: 2026-11-03〜05 に 3 文書を各条件 2 回レビューさせ、Opus が真偽を判定した平均では Sonnet 50%、DeepSeek high 27%、Codex Luna max 25%、Go Luna max 23%、GLM high 22%、Terra high/xhigh 13%/15%だった。支える決定: K1、K2
  - 引用: 「3 つの文書を各条件 2 回ずつレビューさせ、出どころを伏せて Opus に指摘の真偽を判定させた」

## 0071-offload-safe-grep.md

- ツールの挙動: OpenCode の組み込みの grep は、read の deny を通らずにファイルの中身を返す。支える決定: K1
  - 引用: 「OpenCode の組み込みの grep は、opencode の読み取り禁止（read の deny）を通らずにファイルの中身を返す。」
- 保全・セキュリティ: read では読めない秘密のファイルの中身を、検索の結果として外部のモデルへ送らない。支える決定: K1、K2
  - 引用: 「read では読めない秘密のファイルの中身が、検索の結果として外部のモデルへ送られる。」
- ツールの挙動: 検索ツールを組み込みの grep と同じ名前にすると、組み込みを置き換え、`grep: deny` と一緒に止まる。支える決定: K1
  - 引用: 「同じ名前にすると組み込みを置き換え、`grep: deny` と一緒に止まるためである。」
- 保全・セキュリティ: ファイル名と形による入口検査では、名前に表れない秘密を網羅できない。支える決定: 却下した代替案
  - 引用: 「入口の検査はファイルの名前と形で秘密を見つけるので、名前に表れない秘密を網羅できない。」

## 0072-impl-prefers-terra-and-adds-sol.md

- 合意: 利用者は、実装は Terra にやらせたい、Sol も候補に入れてよい、と述べた（2026-11-06）。支える決定: K1、K2
  - 引用: 「利用者は、実装は遅いので Terra にやらせたい、Sol も候補に入れてよい、と述べた。」
- 計測: impl の委譲で route が Luna max を勧め、1 回の委譲が 35 分を超えた。支える決定: K2
  - 引用: 「1 回の委譲が 35 分を超えた」
- 計測: review の Luna max は 1 回 3〜10 分で、問題にされていない。支える決定: K2
  - 引用: 「review の Luna max は 1 回 3〜10 分で、問題にされていない。」
- 合意: 利用者は Luna max を先にと述べていた（ADR-0062）。支える決定: 却下した代替案
  - 引用: 「利用者は Luna max を先にと述べていた（ADR-0062）。」
- 計測: Sol の記録は 0 件で、当時の記録から effort や順序を選べなかった。支える決定: K1、K3
  - 引用: 「Sol の記録が 0 件で、今の記録では選べない。」

## 0073-repeat-failure-hook.md

- 計測: 過去 30 日の transcript（8,948 本、Bash の呼び出し 76,668 回）を数えた。支える決定: K3
  - 引用: 「過去 30 日の transcript（8,948 本、Bash の呼び出し 76,668 回）を数えた。」
- 計測: Bash が同じコマンドと同じ終了コードで 3 回以上続けて失敗した例は 1 本だけだった。支える決定: K1、K3
  - 引用: 「Bash が同じコマンドと同じ終了コードで 3 回以上続けて失敗した例は、1 本だけだった。」
- 計測: キーを（ツール, 対象ファイル）にすると、3 回以上続いた拒否は 21 本あり、最長は 15 回だった。支える決定: K2
  - 引用: 「3 回以上続いた拒否は 21 本あり、最長は 15 回だった。」
- ツールの挙動: PostToolUseFailure は Bash が 0 以外で終わったときに鳴り、拒否では鳴らない。支える決定: K1
  - 引用: 「PostToolUseFailure が鳴るのは、Bash が 0 以外で終わったときである。拒否では鳴らない。」
- ツールの挙動: PreToolUse は、拒否される呼び出しでも鳴る。支える決定: K1
  - 引用: 「PreToolUse は、拒否される呼び出しでも鳴る。」
- ツールの挙動: Edit の入力の検証エラーでは、PreToolUse も PostToolUseFailure も鳴らない。支える決定: Decision 全体
  - 引用: 「Edit の「String to replace not found」のような入力の検証エラーでは、PreToolUse も PostToolUseFailure も鳴らない。」
- ツールの挙動: 1 回の応答で並列に出た呼び出しは、ミリ秒単位の間隔で続く。支える決定: K7
  - 引用: 「1 回の応答で並列に出た呼び出しは、ミリ秒単位の間隔で続く。」
- 保全・セキュリティ: ファイル名に指示文を仕込まれても、それを文脈に入れない。支える決定: K5
  - 引用: 「ファイル名に指示文を仕込まれても、それが文脈に入らない。」
- ツールの挙動: Node と Bun には `openat` や `unlinkat` が無い。支える決定: Decision 全体
  - 引用: 「Node と Bun には `openat` や `unlinkat` が無く」
- 計測: 拒否が 2 回続いた例は 426 本あり、その大半は skill を読んで再試行する設計どおりの 2 回だった。支える決定: K3
  - 引用: 「拒否が 2 回続いた例は 426 本あった。」
- 計測: 失敗の有無を問わない同じファイルへの Edit は、2 回が 2,480 件、20 回以上が 243 件あり、通常の執筆と区別できなかった。支える決定: K2
  - 引用: 「2 回が 2,480 件、20 回以上が 243 件ある。」

## 0074-offload-sandbox-shell.md

- ツールの挙動: OpenCode の `worktree-read` と `worktree-edit` は bash を拒否する。支える決定: K1
  - 引用: 「OpenCode の `worktree-read` と `worktree-edit` は bash を拒否する。」
- 保全・セキュリティ: bash を許すと、テストから read deny と通信先の制限を越えられる。支える決定: K1
  - 引用: 「bash を許すと、テストから read deny と通信先の制限を越えられる。」
- ツールの挙動: bash の文字列許可では、連結、置換、リダイレクトを含む実行を制限できない。支える決定: K1
  - 引用: 「bash の文字列許可では、連結、置換、リダイレクトを含む実行を制限できないためである。」
- 合意: 利用者は 2026-11-08 に、`sandbox_run` の名前を改名しないと決めた。支える決定: K1
  - 引用: 「利用者が 2026-11-08 に決めた。」
- ツールの挙動: パスごとの read-only bind では、hard link と新しい保護対象名を防げない。支える決定: K2
  - 引用: 「パスごとの read-only bind では、hard link と新しい保護対象名を防げないためである。」
- ツールの挙動: OpenCode v2.2.0 の実機では、deny は指定された名前で判定され、保護対象を書けたのは実体だけが deny の形だけだった。支える決定: K7
  - 引用: 「OpenCode v2.2.0 の実機では、deny は指定された名前で判定され、保護対象を書けたのは実体だけが deny の形だけだった。」
- 合意: 利用者は 2026-11-07 に、`apply_patch` を必須の確認から外すと判断した。支える決定: K7
  - 引用: 「（2026-11-07、利用者の判断）」
- ツールの挙動: plugin の `context.agent` は agent の設定名を返した（2026-11-06 の実機確認）。支える決定: K1
  - 引用: 「`context.agent` は agent の設定名を返した。」
- ツールの挙動: sandbox の中だけで落ちるテストがある。支える決定: K8
  - 引用: 「sandbox の中だけで落ちるテストがある（HOME と passwd の違い、読み取り禁止で除いた設定、PATH に無い道具など）。」
- ツールの挙動: 実機で確かめた環境は WSL2 の 1 台だけである。支える決定: Decision 全体
  - 引用: 「実機で確かめた環境は WSL2 の 1 台だけである。」
- ツールの挙動: Chat Completions の DeepSeek には Responses 形式への変換が要る。支える決定: Decision 全体
  - 引用: 「Chat Completions の DeepSeek には Responses 形式への変換が要る。」
- 保全・セキュリティ: 委譲先がテストコードを書けるため、テストから read deny の外を読み、ネットワークへ送信できる。支える決定: K1
  - 引用: 「委譲先がテストコードを書けるため、テストから read deny の外を読み、ネットワークへ送信できる。」

## 0075-ci-cost-reduction.md

- ツールの挙動: repo が private なので GitHub Actions の実行時間が課金され、macOS は Linux の 10 倍で数えられる。支える決定: K1
  - 引用: 「この repo は private なので、GitHub Actions の実行時間が課金される。macOS は Linux の 10 倍で数えられ、」
- 計測: 2026-11-06 から 11-08 の約 1.7 日で、Linux 1038 分に対し macOS は 83 分（Linux 換算で 830 分）、総額の約 44% だった。支える決定: K1
  - 引用: 「Linux 1038 分に対し、macOS は 83 分（Linux 換算で 830 分）で、総額の約 44% を占めた。」
- 計測: status-check は workflow が 1 本完了するたびに 1 分ずつ課金され、計 283 分だった。支える決定: K4、K5
  - 引用: 「status-check は `workflow_run` で workflow が 1 本完了するたびに 1 分ずつ課金され、計 283 分だった。」
- ツールの挙動: 必須 check は ruleset の context `status-check` だけで、`strict_required_status_checks_policy` は false である。支える決定: K5
  - 引用: 「必須 check は ruleset の context `status-check` だけで、`strict_required_status_checks_policy` は false である。」
- 契約: workflow 名「CI Status Check」と context `status-check` は、ruleset と auto-fix-dependencies が依存している。支える決定: K5
  - 引用: 「ruleset と auto-fix-dependencies が依存しているためである。」
- 合意: 利用者は日次を求めていたが、見積もりを見て週次を選んだ。支える決定: K1
  - 引用: 「利用者は日次を求めていたが、日次でも月 3000〜3600 分相当になると見積もり、週次を選んだ。」
- 合意: 利用者は、1 本の workflow と集約 job にまとめる案を採らないと決めた（2026-11-08）。支える決定: 却下した代替案
  - 引用: 「利用者が採らないと決めた（2026-11-08）。」
- 保全・セキュリティ: 秘密の混入は、PR を経ずに入った commit でも検出したい。支える決定: K2
  - 引用: 「秘密の混入は、PR を経ずに入った commit でも検出したいため。」
- ツールの挙動: 一覧に無い workflow は「paths filter で未実行」として pass になる。支える決定: K5
  - 引用: 「一覧に無い workflow は「paths filter で未実行」として pass になるので」
- ツールの挙動: scheduled run の失敗は、GitHub が cron を最後に編集した利用者へ通知する。支える決定: K6
  - 引用: 「scheduled run の失敗は、GitHub が cron を最後に編集した利用者へ通知する。」
- 計測: 11 月は 8 日間で PR が 118 本あり、ほぼ毎日 master が動く。支える決定: 却下した代替案
  - 引用: 「11 月は 8 日間で PR が 118 本あり」
- 計測: private repo の Actions 費用は 2026-11 に月途中で予算を使い切り、約 1.7 日の集計では Linux 1,038 分、macOS 83 分（Linux 換算 830 分）、総額の約 44%が macOS だった。支える決定: K1、K4
  - 引用: 「2026-11 は月の途中で予算を使い切った。」

## 0076-agent-learnings-common-voting.md

- 計測: 2026-11-07 に common 30 件と dotfiles の 40 件を照らし、確かめられた 35 件のうち 4 件が古いか一部が古く、common の 21 件は repo 内で確かめられなかった。支える決定: Decision 全体
  - 引用: 「確かめられた 35 件のうち 4 件が古いか一部が古く、common の 21 件は repo 内で確かめられなかった。」
- 計測: 古い common の学びが、古くなってから 7 日以上注入され続けた。支える決定: Decision 全体
  - 引用: 「古い common の学びが、古くなってから 7 日以上注入され続けた。」
- 保全・セキュリティ: worker の書き込みだけを制限しても、1 回の判断で全 repo に作用する経路が残っていた。支える決定: 台帳と票
  - 引用: 「worker の書き込みだけを制限しても、1 回の判断で全 repo に作用する経路が残っていた。」
- ツールの挙動: Codex の sandbox 内では、store の lock を作れない場合がある。支える決定: worker と Codex
  - 引用: 「sandbox 内で lock を作れない場合だけ」
- 合意: 利用者の提案は未確定で、昇格で拾えない実例もまだ無いので、`propose --new` は入れない。支える決定: worker と Codex
  - 引用: 「利用者の提案は未確定で、昇格で拾えない実例もまだ無い。」
- ツールの挙動: セッションの一意性は環境の自己申告に基づくため、証明はできない。支える決定: 台帳と票
  - 引用: 「セッションの一意性は環境の自己申告に基づくため、証明はできない。」
- 保全・セキュリティ: 配備前の古い CLI は common を直接消せ、古い取り込み側は新しい inbox の op を拒否して票を失わせうる。支える決定: 適用と復元
  - 引用: 「配備前の古い CLI は common を直接消せ、古い取り込み側は新しい inbox の op を拒否して票を失わせうる。」
- 保全・セキュリティ: common が 40 件なら昇格で別の学びが押し出され、引退先には残らない。支える決定: 決定しないこと
  - 引用: 「common が 40 件なら昇格で別の学びが押し出され、引退先には残らない。」
- ツールの挙動: 変更前の agent `remove` は common の学びも票なしで削除できた。支える決定: ### 台帳と票
  - 引用: 「エージェントの `remove` は common も票なしで消せた。」
- 保全・セキュリティ: 外部ツール、環境、利用者方針の学びは repo のコードで確認できないものがあり、出来事から更新する経路が必要だった。支える決定: ### 台帳と票
  - 引用: 「repo のコードで確かめられない外部ツール・環境・利用者の方針も多く」

## 0077-gh-auth-token-reach.md

- ツールの挙動: wrapper は `gh api --method GET user` の `--method` を見て、書き込みと判定していた。支える決定: K2
  - 引用: 「wrapper は `gh api --method GET user` の `--method` を見て、書き込みと判定していた。」
- ツールの挙動: ghtkn の App のユーザートークンは、App を入れていない公開 repo も読める（2026-11-09、gh 2.103.2）。支える決定: K1
  - 引用: 「ghtkn の App のユーザートークンは、App を入れていない公開 repo も読める（2026-11-09、gh 2.103.2）。」
- ツールの挙動: `user/orgs` は App のトークンでは 0 件で、PAT（public_repo）では権限が足りず読めない。支える決定: K1
  - 引用: 「`user/orgs` は App のトークンでは 0 件で、PAT（public_repo）では権限が足りず読めない。」
- ツールの挙動: PAT は public_repo だけを持ち、他人の private repo を読めない。App のトークンも読めない。支える決定: K1
  - 引用: 「PAT は public_repo だけを持ち、他人の private repo を読めない。App のトークンも読めない。」
- 合意: 使う org はマシンで違うが、扱いはどのマシンでも同じにすると利用者が答えた（2026-11-10）。支える決定: K7
  - 引用: 「扱いはどのマシンでも同じにする（利用者の回答、2026-11-10）。」
- 合意: 名指しも cwd の対象も無い読み取りは、使う org の repo の中でも App のトークンを使うと利用者が判断した（2026-11-09）。支える決定: K1
  - 引用: 「使う org の repo の中でも同じである（利用者の判断、2026-11-09）。」
- ツールの挙動: GET でも gh はファイルの中身をクエリ文字列に入れて送るので、読み取りにすると承認なしでローカルのファイルを外へ出せる。支える決定: K2
  - 引用: 「GET でも gh はファイルの中身をクエリ文字列に入れて送るので、読み取りにすると承認なしでローカルのファイルを外へ出せる。」
- 保全・セキュリティ: 空の一覧を雛形にすると、書き忘れたマシンで使う org への AI の書き込みに承認が求められなくなる。支える決定: K7
  - 引用: 「空の一覧を雛形にしないのは、書き忘れたマシンで使う org への AI の書き込みに承認が求められなくなるからである。」
- ツールの挙動: org の OAuth トークンはアカウントの入る org のどれにも使え、項目を分けても org を絞れない。支える決定: K7
  - 引用: 「トークンはアカウントの入る org のどれにも使え、項目を分けても org を絞れない。」
- ツールの挙動: ghtkn の agent は接続ごとに要求を並行に処理し、処理途中の UNLOCK が後から適用されうる。支える決定: K8
  - 引用: 「ghtkn の agent が接続ごとに要求を並行に処理し、処理途中の UNLOCK が後から適用されうるからである。」
- ツールの挙動: `ghk unlock org` は寿命の上限を確かめるために unit を再起動するので、PAT も消える。支える決定: K3
  - 引用: 「`ghk unlock org` は寿命の上限を確かめるために unit を再起動するので、PAT も消える。」
- ツールの挙動: macOS の plist で `ExitTimeOut` が短いと、`bootout` で監督だけが止まり、SIGTERM を無視する子が残る。支える決定: K8
  - 引用: 「`ExitTimeOut` が短いと、`bootout` で監督だけが止まり、SIGTERM を無視する子が残る。」
- ツールの挙動: プライベートの Mac では 1Password のアカウントが 2 つあり、`op signin` の選択が自動の読み込みを止めた。支える決定: K7
  - 引用: 「`op signin` の選択が ghtkn の passphrase と PAT の自動の読み込みを止めた。」
- ツールの挙動: 旧構成では PAT と org OAuth が同じ agent にあり、org が閉じると公開 repo の読み取りや名指しなしの `gh api user` も止まった。支える決定: K1
  - 引用: 「org agent がロックされていると、他人の公開 repo を読む呼び出しや、自分の repo の外での `gh api user` まで止まった。」
- 契約: org 一覧は各マシンの `~/.config/gh-auth/orgs.json` に小文字の org 名配列として置き、空配列は org 無しを表す。支える決定: K7
  - 引用: 「値は空でない小文字の org 名の並びで、`[]` は使う org が無いことを表す。」

## 0078-triage-routes-details-to-implementation.md

- ツールの挙動: 2026-11-09 に手元の文書の round 数を数えると、c8244973 の後も 9〜16 round かかった文書が 5 件あった。支える決定: K2
  - 引用: 「c8244973 の後も、9〜16 round かかった文書が 5 件あった。」
- ツールの挙動: 次の round に進む要因は、`stamp --verdict` に non-pass を付けることである。支える決定: K2
  - 引用: 「次の round に進む要因は、`stamp --verdict` に non-pass を付けることである。」
- 合意: 利用者は、手続きを CLI の `--help` に置いて CLAUDE.md や skill の記述を最低限にしたい、ただし全体を見る入口は残したいと指示した。支える決定: K6
  - 引用: 「手続きは CLI の `--help` に置いて CLAUDE.md や skill の記述を最低限にしたい」
- 合意: 利用者の提案は 3 つ（triage に 2 本目の軸を足す、`round` が前の triage を読む、reviewer に分類の印を付けさせる）だった。支える決定: K2、K5
  - 引用: 「利用者の提案は 3 つだった。」
- 契約: 「戻せない」は、外部に公開済みで互換を戻せない API・データ形式、消すと戻らない操作、外部への送信を指す。支える決定: K1
  - 引用: 「外部に公開済みで互換を戻せない API・データ形式、消すと戻らない操作、外部への送信を指す」
- ツールの挙動: reviewer の出力は会話にあり、CLI から読めない。支える決定: 却下した代替案
  - 引用: 「reviewer の出力は会話にあり CLI から読めない。」
- ツールの挙動: 起動記録は Agent の起動時に書かれるので、background の reviewer の完了を示さない。支える決定: 却下した代替案
  - 引用: 「起動記録は Agent の起動時に書かれるので、background の reviewer の完了を示さない」
- 計測: pass で区切った周は 360 件で、このうち 6 round 以上は 29 件だった（2026-11-12 の再評価）。支える決定: K1
  - 引用: 「pass で区切った周は 360 件。このうち 6 round 以上は 29 件で」
- 計測: 6 round 以上の 29 件の型は、修正の連鎖が 20 件、目標が閉じていないものが 5 件、大きすぎるものが 2 件、普通に収束したものが 2 件だった。支える決定: K1
  - 引用: 「29 件の型は、修正の連鎖が 20 件、目標が閉じていないものが 5 件、大きすぎるものが 2 件、普通に収束したものが 2 件。」
- 計測: 周の後ろ半分の non-pass の指摘 222 件のうち、141 件は前の round の修正が原因だった。支える決定: K1
  - 引用: 「周の後ろ半分の non-pass の指摘 222 件のうち、141 件は前の round の修正が原因だった」
- 計測: 9 round の文書 2 件では、細部の決定が続く例と、反映後に新しい境界条件が出る例があった。支える決定: K1
  - 引用: 「Round 2〜7 の needs-work の多くが「テストが足りない」「上限値の根拠」など」
  - 引用: 「もう 1 つでは、round ごとに新しい境界条件が出た。」
- 保全・セキュリティ: triage 件数は main loop の自己申告で、全部を実装扱いにすれば needs-work を避けられる。支える決定: K4
  - 引用: 「全部を「実装で拾う」に回せば、needs-work を避けて承認へ進める。」

## 0079-unit-test-time-budget.md

- 計測: unit 全体の実時間が上限の 1 分を超えていた（74〜96 秒）。支える決定: Decision 全体
  - 引用: 「unit 全体の実時間が上限の 1 分を超えていた（74〜96 秒）」
- 計測: 1 本で 3 秒を超えるファイルがあった（adr-judge 7.7 秒など）。支える決定: K4
  - 引用: 「1 本で 3 秒を超えるファイルがあった（adr-judge 7.7 秒など）」
- 計測: ReDoS を防ぐテストの「100KB を 1 秒以内」が、load average 26 のときに 1.06 秒で落ちた。支える決定: K3
  - 引用: 「ReDoS を防ぐテストの「100KB を 1 秒以内」が、load average 26 のときに 1.06 秒で落ちた」
- ツールの挙動: macOS は、書いたばかりのスクリプトを初めて実行するときの検査に 0.1〜1.5 秒かかる。支える決定: K1
  - 引用: 「macOS は、書いたばかりのスクリプトを初めて実行するときの検査に 0.1〜1.5 秒かかる」
- 計測: 偽コマンドを共通の helper で作ると、repo-visibility は 12.1 秒から 1.15 秒に、install-chezmoi は 11.7 秒から 1.24 秒になった。支える決定: K1
  - 引用: 「repo-visibility は 12.1 秒から 1.15 秒に、install-chezmoi は 11.7 秒から 1.24 秒になった。」
- 合意: 利用者は、pre-commit は関係するテストだけを流すと答えた。支える決定: K5
  - 引用: 「pre-commit は関係するテストだけを流す」
- 合意: 利用者は、全体は中央値 40 秒以下・最大 60 秒以下、1 ファイルは 3 秒以下を到達点とすると答えた。支える決定: K4、K5
  - 引用: 「全体は中央値 40 秒以下・最大 60 秒以下、1 ファイルは 3 秒以下を到達点とする」
- 合意: 利用者は、選ぶテストの上限を 10 本とし、package.json の一覧だけの変更は例外にしないと答えた。支える決定: K5
  - 引用: 「選ぶテストの上限は 10 本とし、package.json の一覧だけの変更は例外にしない」
- 合意: 利用者は「シンプルにしてくれ 細かすぎることは後回し」と述べた。支える決定: Decision 全体
  - 引用: 「「シンプルにしてくれ 細かすぎることは後回し」」
- ツールの挙動: heavy と perf の段は PR では流れない。支える決定: 却下した代替案
  - 引用: 「さらに heavy は PR では流れないので、秘密の検査（delegation-offload）と file-access-guard が PR の検査から外れる」
  - 引用: 「perf の段は PR では流れない。」
- ツールの挙動: macOS の設定で直す案は手元の 1 台にしか効かず、CI（Linux）には効かない。支える決定: 却下した代替案
  - 引用: 「効くのは手元の 1 台だけで、CI（Linux）には効かない。」
- 計測: 遅い 13 本を 1 本ずつ流した和は 113 秒で、heavy の上限 2 分を超える。支える決定: 却下した代替案
  - 引用: 「13 本を 1 本ずつ流した和は 113 秒あり、heavy の上限 2 分を超える。」
- 計測: macOS（8 論理 CPU）で `bun run test` を 3 回流した中央値は 37.79 秒、最大は 41.19 秒だった。支える決定: Decision 全体
  - 引用: 「`bun run test` を 3 回流した。中央値は 37.79 秒、最大は 41.19 秒だった」
- 計測: 直近 200 commit を再生すると、上限を超えてテストを流さなかったのは 34 件（29.6%）で、報告の線の 20% を超えた。支える決定: K5
  - 引用: 「上限を超えて流さなかったのは 34 件（29.6%）で、spec で決めた報告の線の 20% を超えた」
- ツールの挙動: CI は Linux なので、macOS だけで落ちる選び漏れは見つからない。支える決定: K5
  - 引用: 「ただし CI は Linux なので、macOS だけで落ちる漏れは見つからない」
- 保全・セキュリティ: ReDoS と秘密検査を heavy/perf に移すと PR では実行されず、PR の必須防御から外れる。支える決定: K3、却下した代替案
  - 引用: 「秘密の検査の防御が、PR の必須の検査から外れる」

## 0080-agent-learnings-memory-layers.md

- 合意: 利用者は記事 "The components of agent memory"（2026-11-06）を精査し、現状と比べて取り入れたいと述べた。支える決定: Decision 全体
  - 引用: 「利用者は記事 "The components of agent memory"（2026-11-06）を精査し、現状の記録管理システムと比べて取り入れたいと述べた。」
- 合意: 利用者は、古い学びが消えることについて「消さなくてもいい気がした」と述べた。支える決定: K2
  - 引用: 「利用者は「消さなくてもいい気がした」と述べた」
- 合意: 利用者は、同期を別に分け、common の同期を後回しにすることを選んだ。支える決定: Decision 全体
  - 引用: 「利用者は、同期を別に分け、common の同期を後回しにすることを選んだ。」
- 計測: 変更前は、dotfiles は 33 件中 16 件が起動時に省略されていた。支える決定: K1
  - 引用: 「dotfiles は 33 件中 16 件が省略されていた」
- 計測: 記事によると、4 つの agent が同じファイルに書くと、事実の 28% が消えた。支える決定: Decision 全体
  - 引用: 「4 つの agent が同じファイルに書くと、事実の 28% が消えた。」
- 保全・セキュリティ: 41 件目を追加すると、古い学びが知らされずに消え、退避先が無かった。支える決定: K2
  - 引用: 「41 件目を追加すると、古い学びが知らされずに消え、退避先が無かった。」
- ツールの挙動: transcript は Claude Code の保持期間で消えるので、古い entry ほど候補から外れる。支える決定: K4
  - 引用: 「transcript は Claude Code の保持期間で消えるので、古い entry ほど候補から外れる。」
- 保全・セキュリティ: 伏せ字は既知の形の秘密だけを消す best-effort である。支える決定: K4
  - 引用: 「伏せ字は既知の形の秘密だけを消す best-effort である（ADR-0032）」
- ツールの挙動: 古い CLI は既存のバージョン検査で read-only になる。支える決定: K3
  - 引用: 「古い CLI は既存のバージョン検査で read-only になる」
- 計測: 記事によると、wiki で差が出るのは複数文書をまたぐ質問で、単一文書では差が無かった。支える決定: 決定しないこと
  - 引用: 「wiki で差が出るのは複数文書をまたぐ質問で、単一文書では差が無かった（記事）」
- 計測: 既存の 382 commit と 9 repo を変換する bootstrap が要る。支える決定: 却下した代替案
  - 引用: 「既存の 382 commit と 9 repo を変換する bootstrap が要り」
- 保全・セキュリティ: 見直しで送る transcript は既存 worker と同じ宛先・縮約・伏せ字を使い、新しい種類のデータを追加しない。支える決定: K4
  - 引用: 「送り先・縮約・伏せ字は今の worker と同じで、新しい種類のデータは出ない。」

## 0081-ai-usage-muse-via-torifune.md

- 契約: 手元の参加者から `muse` へ、本文 `{"schema": "muse-usage/v1", "type": "query"}` を送る。支える決定: Decision 全体
  - 引用: 「本文 `{"schema": "muse-usage/v1", "type": "query"}` を送る」
- 契約: 返信は `reply_to` が照会の id で、本文は JSON だけである。支える決定: Decision 全体
  - 引用: 「返信は `reply_to` が照会の id で、本文は JSON だけ。」
- 契約: Muse は受信箱を 30 分ごとに見るので返信まで最長で約 30 分かかり、照会は数時間に 1 回以下を目安にする。支える決定: Decision 全体
  - 引用: 「Muse は受信箱を 30 分ごとに見る。返信まで最長で約 30 分かかる。照会は数時間に 1 回以下を目安にする」
- 契約: 形を変えるときは版（`muse-usage/v1`）を上げる。支える決定: Decision 全体
  - 引用: 「形を変えるときは版（`muse-usage/v1`）を上げる」
- 合意: 利用者は、返事が来ないこともあるが、あまり来なければ再送し、何度も受け取れなければ ai-usage 側に警告が欲しいと述べた。支える決定: Decision 全体
  - 引用: 「何度も返事が受け取れてない場合は ai-usage 側に警告があるといい。」
- ツールの挙動: torifune の素の `send` と引数なしの `inbox` は、送る前に受信箱を同期して、利用者の既読位置を進める。支える決定: Decision 全体
  - 引用: 「素の `send` と引数なしの `inbox` は、送る前に受信箱を同期して、利用者の既読位置を進める」
- ツールの挙動: session モードの受信は session store に入り、既読位置には触れない。支える決定: Decision 全体
  - 引用: 「受信は session store に入り、既読位置には触れない」
- ツールの挙動: `TORIFUNE_SESSIONS_STATE` で、プロファイルがあっても session store の置き場を変えられる。支える決定: Decision 全体
  - 引用: 「`TORIFUNE_SESSIONS_STATE` で、プロファイルがあっても session store の置き場を変えられる」
- ツールの挙動: 実物の返信は `reply_to` に seq を入れてきた（取り決めは id）。支える決定: Decision 全体
  - 引用: 「実物の返信は seq を入れてきた（取り決めは id）。」
- ツールの挙動: ai-usage の現在値は、値を測った時刻が 30 分より古い窓を捨てる。支える決定: Decision 全体
  - 引用: 「ai-usage の現在値は、値を測った時刻が 30 分より古い窓を捨てる。」
- ツールの挙動: 受信の送信者は、送信者の公開鍵で暗号文を開くことで確かめられている。支える決定: Decision 全体
  - 引用: 「受信の送信者は、送信者の公開鍵で暗号文を開くことで確かめられている」
- 保全・セキュリティ: 専用 store には利用者宛ての全受信の暗号文のコピーが入るので、所有者だけが読める権限にし、鍵は持たない。支える決定: Decision 全体
  - 引用: 「所有者だけが読める権限にし、鍵は持たない」
- 保全・セキュリティ: 素の `send` は利用者の未読を消費するので使わない。支える決定: 却下した代替案
  - 引用: 「`send` が利用者の未読を消費する」

## 0082-yomiyasu-upstream-ideas-only.md

- 合意: 利用者は、マージで取り込む仕組みを諦め、エッセンスとして扱えばよいと述べた（2026-11-11）。支える決定: Decision 全体
  - 引用: 「利用者は、マージで取り込む仕組みを諦め、エッセンスとして扱えばよいと述べた。」
- 計測: 3-way merge では SKILL.md に 27 か所の衝突があった。支える決定: Decision 全体
  - 引用: 「3-way merge では SKILL.md に 27 か所の衝突があった。」
- ツールの挙動: 上流が 3.0.0 で SKILL.md の構造を書き直した。支える決定: Decision 全体
  - 引用: 「上流が 3.0.0 で SKILL.md の構造を書き直し、yomiyasu ではこの前提が成り立たなくなった。」
- 計測: 3.0.0 の scripts へ差し替えると、約 3,300 行の追加を読む必要がある。支える決定: 却下した代替案
  - 引用: 「約 3,300 行の追加を読む必要がある。」
- ツールの挙動: 上流 3.0.0 の入力パスの保護は、cwd の外と、道筋に点で始まる部分があるファイルを読まない。支える決定: 上流の読み方と commit の意味
  - 引用: 「この保護は cwd の外と、道筋に点で始まる部分があるファイルを読まない。」
- 保全・セキュリティ: 原文に紛れた指示が、鍵や認証のファイルを検査に渡して中身を出させる危険が残る。支える決定: 上流の読み方と commit の意味
  - 引用: 「原文に紛れた指示が、鍵や認証のファイルを検査に渡して中身を出させる危険が残る。」
- ツールの挙動: ja-check は `yomiyasu_check.py` の run と verify を呼ぶ。支える決定: 却下した代替案
  - 引用: 「ja-check は `yomiyasu_check.py` の run と verify を呼ぶ。」

## 0083-ssh-route.md

- 合意: 利用者のオーダーは、ghk と同じ切り替えで解けないか、というものだった。支える決定: Decision 全体
  - 引用: 「利用者のオーダーは、ghk と同じ切り替えで解けないか、というものだった。」
- ツールの挙動: 橋を使うかはシェルの起動時にだけ判定するので、起動済みのセッションは古い値を持ち続ける。支える決定: Decision 全体
  - 引用: 「橋を使うかはシェルの起動時にだけ判定するので、起動済みのセッションは古い値を持ち続ける」
- ツールの挙動: SSH を経由しない AI の実行では `SSH_CONNECTION` が空で、接続の有無では行き先を決められない。支える決定: K1、K3
  - 引用: 「接続の有無では行き先を決められない」
- ツールの挙動: `user.signingkey` の鍵は GitHub の署名用の鍵に一致し、認証用の鍵とは別である。支える決定: K6
  - 引用: 「`user.signingkey` の鍵は、GitHub の署名用の鍵に一致し、認証用の鍵とは別である。」
- ツールの挙動: 署名つき commit を 2 回続けると、Windows の承認は 1 回目だけ出た。支える決定: K3
  - 引用: 「署名つき commit を 2 回続けると、Windows の承認は 1 回目だけ出た。」
- ツールの挙動: 1Password の設定は「アプリケーションごとに承認」「ロックされるまで覚える」だった。支える決定: K3
  - 引用: 「1Password の設定は「アプリケーションごとに承認」「ロックされるまで覚える」だった」
- ツールの挙動: GitHub の認証は、エージェントを使わず、ディスクの鍵でも通っていた。支える決定: K2
  - 引用: 「GitHub の認証は、エージェントを使わず、ディスクの鍵でも通っていた。」
- ツールの挙動: ssh の設定はこのリポジトリが管理していない。支える決定: Decision 全体
  - 引用: 「ssh の設定はこのリポジトリが管理していない」
- 合意: 利用者は、署名を常に人に出したいと述べた。支える決定: K3、K6
  - 引用: 「利用者は、署名を常に人に出したいと述べた。」
- 保全・セキュリティ: 署名の鍵まで Linux の ssh-agent に載せると、期限の間は AI が承認なしで署名できる。支える決定: K3、K6
  - 引用: 「署名の鍵も Linux の ssh-agent に載るので、期限の間は AI が承認なしで署名できる。」
- 保全・セキュリティ: 秘密鍵は argv とファイルのどちらにも残さない。支える決定: K5
  - 引用: 「秘密鍵は argv とファイルのどちらにも残さない。」
- ツールの挙動: ssh の終了コード 255 は認証以外の失敗でも出る。支える決定: K2
  - 引用: 「255 は認証以外の失敗でも出るので」
- ツールの挙動: `op.exe` は Linux のコマンドを起動できない。支える決定: K8
  - 引用: 「`op.exe` は Linux のコマンドを起動できないので」
- ツールの挙動: Mac の 1Password のエージェントは `SSH_AUTH_SOCK` に無く、`yes` では何も転送されない。支える決定: K10
  - 引用: 「Mac の 1Password のエージェントは `SSH_AUTH_SOCK` に無く、`yes` では何も転送されないからである。」
- ツールの挙動: `IdentityAgent none` があると OpenSSH が `SSH_AUTH_SOCK` を消し、転送の要求がエラーなしで取り下げられる。支える決定: K10
  - 引用: 「`IdentityAgent none` があると OpenSSH が `SSH_AUTH_SOCK` を消し、転送の要求がエラーなしで取り下げられるからである。」
- ツールの挙動: 実機では、Linux の `op` の出力が載り、行末の CR を除いた `op.exe` の出力も載った。支える決定: K5
  - 引用: 「実機では、Linux の `op` の出力が載り、行末の CR を除いた `op.exe` の出力も載った」
- 合意: 利用者は、期限の間に鍵が WSL のメモリに載り、AI を含むプロセスが承認なしで push と fetch をできることを受け入れた。支える決定: K5、K6
  - 引用: 「利用者が受け入れた。」
- 合意: 利用者は、同じユーザーとして積極的に回避するプロセスは範囲の外とした。支える決定: Decision 全体
  - 引用: 「利用者は範囲の外とした」
- 合意: 利用者は、転送の説明を受けて進めると決めた。支える決定: K10
  - 引用: 「利用者はこの説明を受けて進めると決めた。」
- 合意: AI が `op.exe` の承認を自分で呼ぶ形は、説明のうえ、利用者が取らなかった。支える決定: 却下した代替案
  - 引用: 「説明のうえ、利用者が取らなかった。」
- 合意: 利用者は 1Password の時間制限で失敗すると観察したが、この作業では測定していない。支える決定: Decision 全体
  - 引用: 「1Password の時間制限で失敗するというのは利用者の観察である。この作業では測っていない」
- ツールの挙動: SSH を経由しない AI では `SSH_CONNECTION` が空で、`AI_AGENT` と `CLAUDECODE` が設定されていたため接続の有無では行き先を決められなかった。支える決定: K1、K3
  - 引用: 「SSH を経由しない AI の実行では、`SSH_CONNECTION` が空で `AI_AGENT` と `CLAUDECODE` がある。」
- ツールの挙動: GitHub に登録されたディスク鍵は agent に載せなくても認証に使え、push できた。支える決定: K2、K6
  - 引用: 「この鍵が GitHub に登録されている間は、鍵を載せたかどうかにかかわらず push できる」

## 0084-agent-learnings-expiry.md

- 合意: `L-c476a9627147`（GitHub Actions の利用枠が切れている間は管理者権限でマージする）は 2026-11-30 までしか正しくない。支える決定: Decision 全体
  - 引用: 「`L-c476a9627147`（GitHub Actions の利用枠が切れている間は管理者権限でマージする）は 2026-11-30 までしか正しくない。」
- 保全・セキュリティ: 期限が切れても学びは注入され続け、許可の文が古くなっても、エージェントは読んで従いうる。支える決定: K3
  - 引用: 「期限が切れても、学びは注入され続ける。許可の文が古くなっても、エージェントは読んで従いうる」
- ツールの挙動: `due.md` の知らせは dotfiles の repo でしか出ないが、学びは全 repo に注入される。支える決定: Decision 全体
  - 引用: 「`due.md` の知らせは dotfiles の repo でしか出ない。学びは全 repo に注入される」
- ツールの挙動: 旧 CLI は未知のキーを保持する。ファイル形式のバージョンを上げても旧 CLI の注入は止まらない。支える決定: K1
  - 引用: 「旧 CLI は未知のキーを保持する。ファイル形式のバージョンを上げても旧 CLI の注入は止まらず」
- 保全・セキュリティ: 権限を広げる学びほど、期限を外す操作が効く。支える決定: K4
  - 引用: 「権限を広げる学びほど、期限を外す操作が効くためである。」
- ツールの挙動: payload に欄を足すと、受信側の 4 か所の検査と `EVENT_VERSION` が変わる。支える決定: K5
  - 引用: 「payload に欄を足すと、受信側の 4 か所の検査と `EVENT_VERSION` が変わる。」
- ツールの挙動: 期限の前に注入され、実行中のセッションの文脈に残っている文は止められない。支える決定: Decision 全体
  - 引用: 「期限の前に注入され、実行中のセッションの文脈に残っている文は止められない。」
- ツールの挙動: 抽出の入力から学びのファイルは外れるが、transcript は外れない。支える決定: Decision 全体
  - 引用: 「抽出の入力から学びのファイルは外れるが、transcript は外れない。」
- 合意: 利用者は 2026-11-12 に、期限前の許可の文が期限なしの学びとして登録し直されうる件に対応しないと判断した。支える決定: Decision 全体
  - 引用: 「利用者の判断（2026-11-12）で対応しない。」
- ツールの挙動: 学び store はマシンごとに独立し、同期していないため同じ学びにも各マシンで期限設定が要る。支える決定: K2
  - 引用: 「store はマシンごとに独立していて同期しない」
- 保全・セキュリティ: agent-collection へ期限つき学びを送ると期限が落ちて送り先で永続化するため、期限つき項目は現在送らない。支える決定: K5
  - 引用: 「期限が落ちて受信側で永続化するのを防ぐためである。」

## 0085-agent-collection-ghtkn-auth.md

- 合意: 利用者は個人の宛先を `github.com/berlysia/dotfiles-feedback` にした。支える決定: Decision 全体
  - 引用: 「利用者は個人の宛先を `github.com/berlysia/dotfiles-feedback` にした」
- 合意: token は「ユーザーへの確認なしに使えてほしい」という要件だった（2026-11-12）。支える決定: K1、K2
  - 引用: 「token は「ユーザーへの確認なしに使えてほしい」という要件だった（2026-11-12）。」
- ツールの挙動: 1Password から毎回読む方法は、ロック解除の確認が出るため要件を満たさない。支える決定: Decision 全体
  - 引用: 「1Password から毎回読む方法は、ロック解除の確認が出るため要件を満たさない。」
- ツールの挙動: 設定に personal を書くと、feedback も gh-auth に任せる経路から環境変数の経路に切り替わる。支える決定: K1
  - 引用: 「設定に personal を書くと、feedback も gh-auth に任せる経路から環境変数の経路に切り替わる。」
- ツールの挙動: ghtkn の App は berlysia の全 repo に入っていて、`contents: write` と `issues: write` を持つ。支える決定: K1
  - 引用: 「ghtkn の App（`berlysia-ghtkn`）は berlysia の全 repo に入っていて、`contents: write` と `issues: write` を持つ。」
- ツールの挙動: 学びの送信は git の https で、`http.extraheader` に token の値が要る。支える決定: K2
  - 引用: 「学びの送信は git の https で、`http.extraheader` に token の値が要る。」
  - 引用: 「gh wrapper は token を外へ返さないので、wrapper に任せる形では git の認証が失敗する。」
- 保全・セキュリティ: token を環境変数に export すると、Claude Code の Bash を含むすべての子プロセスに値が見える。支える決定: K2
  - 引用: 「Claude Code の Bash を含むすべての子プロセスに値が見える。」
- 保全・セキュリティ: App は全 repo に書き込めるので、送信の前に repo が private であること、owner、権限を確かめる。支える決定: K4
  - 引用: 「誤った宛先へ書かないよう、送信の前に repo が private であること、owner、権限を確かめる検査」

## 0086-agent-collection-inbox-listing.md

- 合意: 利用者は「`--machine` の指定が不要だったら人間も打てそう」と述べた（2026-11-13）。支える決定: K1
  - 引用: 「利用者は「`--machine` の指定が不要だったら人間も打てそう」と述べた（2026-11-13）。」
- 合意: 利用者は、前回の `--machine` を覚えておく案ではなく、列挙を選んだ。支える決定: K1
  - 引用: 「利用者は列挙を選んだ。」
- ツールの挙動: process は人が端末から実行する操作で、エージェントからは実行できない。支える決定: K1
  - 引用: 「process は人が端末から実行する操作で、エージェントからは実行できない。」
- ツールの挙動: 通信部品には名指しした ref を読む操作しかなく、branch の一覧を取る操作が無かった。支える決定: K1
  - 引用: 「通信部品（`CollectionGitTransport`）には、名指しした ref を読む操作しかなく、branch の一覧を取る操作が無かった。」
- 契約: 送信側は端末ごとの inbox branch に fast-forward で push する。支える決定: K1
  - 引用: 「送信側は端末ごとの inbox branch に fast-forward で push する。」
- 契約: 端末ごとの branch は、送信側が他の端末と衝突せずに push できることと、machineId の一致検査の前提になっている。支える決定: 却下した案
  - 引用: 「端末ごとの branch は、送信側が他の端末と衝突せずに push できることと、machineId の一致検査の前提になっている。」
- 保全・セキュリティ: transport は `GIT_CONFIG_GLOBAL=/dev/null`、credential helper の無効化、環境の許可リストで隔離を保っている。支える決定: K3
  - 引用: 「transport が保っている隔離（`GIT_CONFIG_GLOBAL=/dev/null`、credential helper の無効化、環境の許可リスト）」
- 保全・セキュリティ: 会社の宛先では、同じ repo に push できる同僚の端末も処理対象に含まれる。支える決定: K1、K2
  - 引用: 「会社の宛先では、同じ repo に push できる同僚の端末も含まれる。」
- 契約: inbox は `agent-learnings/inbox/<UUID>` branch に端末ごとに置き、record と event の machineId は branch UUID と一致させる。支える決定: K1
  - 引用: 「`agent-learnings/inbox/<UUID>` の branch をすべて処理する。」
  - 引用: 「branch の UUID が、中の record と event の machineId と一致するかを検査する」

## 0087-renovate-rebase-and-autofix-stop.md

- 計測: 2026-11-13 に確認した 11 月の dotfiles の使用量は Linux 5,559 分、macOS 504 分で、10 月の dotfiles は 13,412 分だった。支える決定: Decision 全体
  - 引用: 「11 月の dotfiles は Linux 5,559 分、macOS 504 分だった。」
  - 引用: 「10 月の dotfiles は 13,412 分だった。」
- 計測: 11/8〜10 は請求が 0 分、11/11 は 620 分、11/12 は 204 分だった。支える決定: Decision 全体
  - 引用: 「11/8〜10 は請求が 0 分だった。11/11 は 620 分、11/12 は 204 分だった。」
- ツールの挙動: 11/8 以降の失敗 run の多くは、支払いまたは spending limit の注記が付き、job が起動していなかった。支える決定: Decision 全体
  - 引用: 「11/8 以降の失敗 run の多くは、支払いまたは spending limit の注記が付き、job が起動していなかった。」
- 計測: 構成比は renovate PR の CI が 60% だった。支える決定: K1、K2
  - 引用: 「renovate PR の CI は 60%。」
- 計測: renovate ブランチの Lint 463 run のうち、453 run は master への merge から 15 分以内に始まった。支える決定: K1
  - 引用: 「453 run は master への merge から 15 分以内に始まった。」
- ツールの挙動: preset の `:rebaseStalePrs` は `rebaseWhen: behind-base-branch` を指定する。支える決定: K1
  - 引用: 「preset の `:rebaseStalePrs` は `rebaseWhen: behind-base-branch` を指定する。」
- ツールの挙動: master の ruleset は必須 context `status-check` を使い、`strict_required_status_checks_policy` は false だった。支える決定: K1
  - 引用: 「master の ruleset は必須 context `status-check` を使い、`strict_required_status_checks_policy` は false だった。」
- ツールの挙動: Auto-fix Dependencies は success で終わった 18 件すべてで `No PR associated with this workflow run, skipping` を出した。支える決定: K2
  - 引用: 「全18件が `Get PR information` で `No PR associated with this workflow run, skipping` を出した。」
- 合意: 利用者は Auto-fix を直して使う案ではなく、停止を選んだ。支える決定: K2
  - 引用: 「利用者は停止を選んだ。」
- 合意: 利用者は 2026-11-13 に、利用上限で run が起動しない間の stale automerge を受け入れた。支える決定: K1
  - 引用: 「Actions の利用上限で run が起動しない間の stale automerge を受け入れる。利用者は 2026-11-13 に選択した。」
- 契約: GitHub environment `claude-autofix` とその secret は repo の外にあるので変更しない。支える決定: K2
  - 引用: 「GitHub environment `claude-autofix` とその secret は repo の外にある。変更しない。」
- ツールの挙動: 他の repo は public で課金されず、ruleset の strict も異なる。支える決定: 却下した代替案
  - 引用: 「他の repo は public で課金されず、ruleset の strict も異なる。」
- ツールの挙動: strict を有効にすると、master への merge ごとに PR の更新が必要になる。支える決定: K1
  - 引用: 「strict を有効にすると master への merge ごとに PR の更新が必要になる。」
- 計測: 11/8 以降の Renovate Lint 463 run 中 453 は master merge 後 15 分以内に始まり、merge は 1 日 4〜30 回、中央値約 20 回だった。支える決定: K1
  - 引用: 「1 日 4〜30 回で、中央はおよそ 20 回だった。」

## 0088-gh-auth-read-reach.md

- ツールの挙動: PAT では org の private を読めないが、gh はエラーにせず、欠けた結果を返す。支える決定: D1
  - 引用: 「PAT では org の private を読めないが、gh はエラーにせず、欠けた結果を返す。」
- ツールの挙動: `gh api ... --hostname github.com` は、`--hostname` が読み取りの flag の一覧に無いため、書き込みと判定されていた。支える決定: D6
  - 引用: 「`gh api ... --hostname github.com` は、`--hostname` が読み取りの flag の一覧に無いため、書き込みと判定されていた。」
- ツールの挙動: 名指しがあれば gh は remote を使わないので、remote の owner はその呼び出しが読む先ではない。支える決定: D1
  - 引用: 「名指しがあれば gh は remote を使わないので、remote の owner はその呼び出しが読む先ではない。」
- ツールの挙動: `gh repo list <owner>` は owner を読んでいなかった。支える決定: D1
  - 引用: 「`gh repo list <owner>` は owner を読んでいなかった。」
- 保全・セキュリティ: 6 回のレビューで、AI が承認なしで広いトークンを得られる引数の形が見つかった。支える決定: D6
  - 引用: 「6 回のレビューで、AI が承認なしで広いトークンを得られる引数の形が見つかった。」
- 保全・セキュリティ: `isHuman` は誤操作の防止で境界ではなく、1 回限りの承認の値も同じユーザーのプロセスなら作れる。支える決定: D4
  - 引用: 「`lib/human.ts` 自身が「誤操作の防止で境界ではない」と書いている。」
  - 引用: 「1 回限りの承認の値も、runtime dir のファイルなので同じユーザーのプロセスなら作れる。」
- ツールの挙動: 承認の値を発行するのは Claude Code の Bash のフックだけなので、Codex など他の AI 環境では、承認の要る呼び出しは常に 112 になる。支える決定: D4
  - 引用: 「承認の値を発行するのは Claude Code の Bash のフックだけなので、Codex など他の AI 環境では、承認の要る呼び出しは常に 112 になる。」
- 保全・セキュリティ: 書き込みは、AI が承認なしに書き込めないよう remote の owner も数える。支える決定: D1
  - 引用: 「AI が承認なしに書き込めないようにするためである。」
- 保全・セキュリティ: AI の `GH_AUTH_SOURCE=org` を承認なしで許すと、アカウントが属する org の private も承認なしで読めてしまう。支える決定: D3
  - 引用: 「使う org 以外で、アカウントが属する org の private も承認なしで読めてしまう。」
- 合意: 利用者のオーダーは、明示しなくても org で読めることだった。支える決定: Decision 全体
  - 引用: 「明示しなくても org で読めるというオーダーに反し、人の日常の `gh` と既存の呼び出し側も変わる。」
- ツールの挙動: 検索の構文は列挙しきれない。支える決定: D2
  - 引用: 「検索の構文は列挙しきれない。」
- 契約: 読み取り元を明示する環境変数 `GH_AUTH_SOURCE` は `mine`、`pat`、`org` の値を取る。支える決定: D3
  - 引用: 「値は `mine`（App のトークン）、`pat`、`org`。」

## 0089-japanese-check-card-and-candidates.md

- 計測: 作文が主のタスクでは 17,741 字、PR の本文では 66,793 字の規範を読んでいた。支える決定: K1、K2
  - 引用: 「作文が主のタスクでは 17,741 字を読んでいた。PR の本文では 66,793 字を読んでいた。」
- ツールの挙動: pr-description が 3 つの読み込みを求め、hook がその読み込みを強制していた。支える決定: K2
  - 引用: 「pr-description が tanteki、japanese-tech-writing、koncise の 3 つの読み込みを求め、hook がその読み込みを強制していたからである。」
- 計測: 入口スキルを名指しすると、どの入口でも役割スキル 7 本の 41,872 字を先に読んでいた。支える決定: K3
  - 引用: 「どの入口でも役割スキル 7 本の 41,872 字を先に読んでいた。」
- 計測: check の出力は入力 1 字あたり約 7.7 バイトで、出力の 82% が段落、骨子、用語の一覧、指摘は約 1 割だった。支える決定: K4
  - 引用: 「出力の 82% が段落、骨子、用語の一覧で、指摘は約 1 割だった。」
- 計測: 語の一覧の区分ごとの適合率は 0〜25% だった。支える決定: K5
  - 引用: 「語の一覧の区分ごとの適合率は 0〜25% だった。」
- 計測: 文の長さの規則 long-sentence は、64 件中 55 件が数え方の誤りだった。支える決定: K6
  - 引用: 「文の長さの規則 long-sentence は、64 件中 55 件が数え方の誤りだった。」
- 計測: 3 つの文書を通読すると、読者が止まるのに check が何も指さない箇所が 10 件あった。支える決定: K1、K6
  - 引用: 「読者が止まるのに check が何も指さない箇所が 10 件あった。」
- 計測: 規範を読む分の上乗せは、札が 3〜5 千、今の規範が 2〜3.5 万トークンだった。支える決定: K1
  - 引用: 「その subagent の消費トークンのうち、規範を読む分の上乗せは、札が 3〜5 千、今の規範が 2〜3.5 万だった。」
- 計測: 札の評価 2 回目は、事実の食い違いが札の群 4 件、今の規範の群 5 件だった。支える決定: K1
  - 引用: 「事実の食い違いが札の群 4 件、今の規範の群 5 件だった。」
- 計測: yomiyasu の遅らせる群の消費トークンは、全部読む群の 194,087 に対して 190,878 だった。支える決定: K3
  - 引用: 「消費トークンは全部読む群の 194,087 に対して 190,878 だった。」
- 計測: 5 つの規則をすべて有効にしても、見逃し 10 件のうち指せたのは 4 件だった。支える決定: K6
  - 引用: 「5 つをすべて有効にしても、見逃し 10 件のうち指せたのは 4 件だった。」
- 計測: 読者が止まる割合は symbol-join が 10%、reason-fragment が 0% だった。支える決定: K6
  - 引用: 「読者が止まる割合は symbol-join が 10%、reason-fragment が 0% だった。」
- 計測: 標本が 10 件以上ある項目は 161 項目のうち 3 つで、candidate の全体は 26 件で 19% だった。支える決定: K5
  - 引用: 「標本が 10 件以上ある項目は 161 項目のうち 3 つで、candidate の全体は 26 件で 19% だった。」
- 合意: 利用者は、yomiyasu を遅らせる形にした同じ日に、全部読む形に戻すと決めた。支える決定: K3
  - 引用: 「同じ日に利用者が全部読む形に戻すと決めた。」
- 合意: 利用者は、検出を絞り、残りは札で扱う方針を選んだ。支える決定: K6
  - 引用: 「利用者は「検出を絞り、残りは札で扱う」を選んだ。」
- 合意: 利用者が名指しした 35 語は warn のままにする。支える決定: K5
  - 引用: 「利用者が名指しした 35 語は warn のままにした。」
- 契約: 出力の形が変わったので、JSON の `schemaVersion` を 2 にした。支える決定: K4
  - 引用: 「出力の形が変わったので、JSON の `schemaVersion` を 2 にした。」
- ツールの挙動: 配置先は、本体の checkout の master を進めて `chezmoi apply` するまで古いままである。支える決定: Decision 全体
  - 引用: 「配置先は、本体の checkout の master を進めて `chezmoi apply` するまで古いままである。」

## 0090-one-review-round-and-test-evidence.md

- 計測: レビューが 6 round 以上かかった周は 29 件で、うち 20 件では前の round の修正が次の指摘の対象になっていた。支える決定: K1
  - 引用: 「レビューが 6 round 以上かかった周は 29 件で、うち 20 件では」
- 計測: 周の後ろ半分の指摘 222 件のうち、141 件は前の round の修正が原因だった。支える決定: K1
  - 引用: 「周の後ろ半分の指摘 222 件のうち、141 件は前の round の修正が原因だった。」
- 計測: 20 文書の後半の指摘 152 件のうち、深刻または頻繁に起きるものは 22 件だった。支える決定: K2
  - 引用: 「その 20 文書の後半の指摘 152 件のうち、深刻または頻繁に起きるものは 22 件だった。」
- 合意: 利用者は 2026-11-14 に、Document Workflow が無駄な調査で回り続けやすいと述べ、敵対的レビューではなくテストと実検証を求めた。支える決定: K1、K4
  - 引用: 「Document Workflowがやはり無駄な調査で回り続けやすい気質がある。敵対的レビューではなくテストと実検証」
- 合意: 利用者は、敵対的レビューではなく前に進むためと戻れなくなる前に考えることを炙り出す、全員 1 回だけ、テスト実行の証跡、という方式を決めた。支える決定: K1、K2、K4
  - 引用: 「敵対的レビューではなく前に進むためと、戻れなくなる前に考えることを炙り出すことをやる。」
  - 引用: 「「全員 1 回だけにする」「テスト実行の証跡」」
- 合意: 利用者は、reviewer の役割にセキュリティ課題の指摘も込め、不可逆さと並んで痛みが大きいものを考えると決めた。支える決定: K2
  - 引用: 「reviewerの役割に「セキュリティ課題の指摘」も込める。これは不可逆さと並んで、問題になると痛みが大きいものを考える」
- 合意: 利用者は 2026-11-15 に、「このままだとこれ起きるからテスト書けよ」の指摘をさせると決めた。支える決定: K3
  - 引用: 「このままだとこれ起きるからテスト書けよ、の指摘をさせる」
- 合意: 利用者は 2026-11-14 に、決まったことの延長ではなくやらねばならぬことをやることに価値があると指摘した。支える決定: K3
  - 引用: 「決まったことの延長ではなくやらねばならぬことをやることに価値がある」
- 合意: 利用者は 2026-11-15 に、落ちるテストを書けない計画は理由を添えて「テスト無し」を記録すると決めた。支える決定: K4
  - 引用: 「理由を添えて「テスト無し」を記録」
- 合意: 利用者は 2026-11-14 に、stamp は reviewer の起動の証跡とテストの実行の記録の両方を求めると決めた。支える決定: K4
  - 引用: 「両方を要求」
- ツールの挙動: 設定が `workflow-cli` で始まるコマンドを確認なしで許可している。支える決定: K4
  - 引用: 「設定が `workflow-cli` で始まるコマンドを確認なしで許可している」
- ツールの挙動: 標準エラーに出すだけでは、承認する人に届かない。支える決定: K4
  - 引用: 「標準エラーに出すだけでは、承認する人に届かないからである。」
- ツールの挙動: `test-evidence.log` を守るのは Write、Edit、MultiEdit に対してだけで、Bash で行を書けばテストを流さずに stamp を通せる。支える決定: K4
  - 引用: 「`test-evidence.log` を守るのは、Write、Edit、MultiEdit に対してだけである。Bash で行を書けば、テストを流さずに stamp を通せる。」
- 契約: 実装を許可する gate は、Review Status、marker の verdict と hash、承認の記録を読み、marker の書式は残る。支える決定: K5
  - 引用: 「gate は今までどおり、Review Status、marker の verdict と hash、承認の記録を読む。marker の書式は残る。」

## 0091-conditional-load-for-autonomous-lane-rule.md

- ツールの挙動: 規則の中の `@` 参照は、読み込みを引き起こさない。支える決定: K1
  - 引用: 「規則の中の `@` 参照は、読み込みを引き起こさない。」
- ツールの挙動: `@` で読み込まれるのは CLAUDE.md からだけである。支える決定: K1
  - 引用: 「`@` で読み込まれるのは CLAUDE.md からだけである。」
- ツールの挙動: `paths:` を持つ規則は、一致するファイルを読んだときに読み込まれることを使い捨ての規則で確かめた。支える決定: K1
  - 引用: 「`paths:` を持つ規則は、一致するファイルを読んだときに読み込まれることを、使い捨ての規則で確かめた。」
- ツールの挙動: user 層（`~/.claude/rules/`）で `paths:` が同じに働くかは、配置の後に確かめる。支える決定: K1
  - 引用: 「user 層（`~/.claude/rules/`）で同じに働くかは、配置の後に確かめる。」
- ツールの挙動: ADR-0011 の K3 の理由は「登録しないと auto-load されない」ことで、この前提は変わらない。支える決定: K1
  - 引用: 「その理由は「登録しないと auto-load されない」ことで、この前提は変わらない。」
- 計測: 毎セッションの読み込みは CLAUDE.md と rules 9 本で約 89.9 KB あり、autonomous-lane は 8.5 KB、typescript-new-project は 2.3 KB である。支える決定: K1、K2
  - 引用: 「CLAUDE.md と rules 9 本で約 89.9 KB ある」
- 保全・セキュリティ: 人が起動するセッションの Delivery Policy の Never の一覧は、developer-experience の規則に床として残っている。支える決定: K3
  - 引用: 「人が起動するセッションの Delivery Policy の Never の一覧は、developer-experience の規則に床として残っている。」
- 保全・セキュリティ: 憲章の C2 と C3 は CI のプロンプトの指示に頼っており、機構では強制していない。支える決定: K3
  - 引用: 「憲章の C2 と C3 は、CI のプロンプトの指示に頼っており、機構では強制していない。」

## 0092-shared-tmp-store-outside-checkout.md

- ツールの挙動: Claude Code 2.1.330 以降、worktree に隔離されたセッションは、書き込み先を解決したパスが本体の checkout の中にあると Write と Edit を拒否する。支える決定: Decision 全体
  - 引用: 「Claude Code 2.1.330 以降、worktree に隔離されたセッションは、書き込み先を解決したパスが本体の checkout の中にあると、Write と Edit を拒否する。」
- ツールの挙動: 2.1.331 では、本体の `.tmp` が実ディレクトリの repo では worktree からの Write が拒否された。支える決定: K1
  - 引用: 「本体の `.tmp` が実ディレクトリの repo では、worktree からの Write が拒否された。」
- ツールの挙動: 本体の `.tmp` が checkout の外への symlink の repo では、2 段たどっても Write が通った。支える決定: K1
  - 引用: 「worktree の `.tmp` → 本体の `.tmp` → 外の置き場と 2 段たどっても、Write が通った。」
- 合意: 利用者は、worktree の `.tmp` を実ディレクトリにする案を退けた。支える決定: 却下した案
  - 引用: 「worktree の `.tmp` を実ディレクトリにする案は、利用者が退けた。」
- 合意: 共有の symlink は、worktree の自動削除で文書が消えるのを防ぐために入れたもので、それに反する案は利用者の条件に反する。支える決定: 却下した案
  - 引用: 「利用者の条件に反する。」
- 保全・セキュリティ: worktree を消すと、worktree の中に書いたメモや Document Workflow の成果物も消えた。支える決定: Decision 全体
  - 引用: 「worktree を消すと、worktree の中に書いたメモや Document Workflow の成果物も消えたので、実体を本体に置いて共有した。」
- 保全・セキュリティ: 置き場が `~/.ssh` などを指す symlink だと、file-access-guard がその下を repo の中として許してしまう。支える決定: K2
  - 引用: 「置き場が `~/.ssh` などを指す symlink だと、file-access-guard がその下を repo の中として許してしまうからである。」
- ツールの挙動: worktree の `.tmp` が無いと、セッションが実ディレクトリの `.tmp` を作り、WorktreeRemove でその文書が消える。支える決定: K3
  - 引用: 「worktree の `.tmp` が無いと、セッションが worktree の中に実ディレクトリの `.tmp` を作り、WorktreeRemove でその文書が消えるからである。」
- ツールの挙動: chezmoi の run script は chezmoi の repo しか知らない。支える決定: K3
  - 引用: 「run script は chezmoi の repo しか知らないからである。」

## 0093-reviewer-evidence-per-document.md

- ツールの挙動: 二層モードで plan-1.md と plan-2.md の同じ round を並行してレビューすると、後から打った `round` が先の文書の基準時刻をずらし、`sync` が先の文書の reviewer を 0 件と数えた。支える決定: Decision 全体
  - 引用: 「後から打った `round` が先の文書の基準時刻をずらし、Codex の経路の `sync` が先の文書の reviewer を 0 件と数えた」
- 合意: 利用者は、基準時刻だけを直す案ではなく、記録も文書ごとにする案を選んだ。支える決定: K2、K3
  - 引用: 「基準時刻だけを直す案と、記録も文書ごとにする案のうち、利用者は後者を選んだ。」
- 合意: 基準時刻に文書名の列を足すだけの案は、利用者が退けた。支える決定: 却下した案
  - 引用: 「利用者が退けた。」
- 契約: reviewer の依頼には、Codex の経路と同じ `workflow-review:` の行を入れる。支える決定: K2
  - 引用: 「Codex の経路と同じ `workflow-review: {"doc":…,"round":…,"reviewer":…}` の行を入れ」
- ツールの挙動: 記録の hook は依頼しか見られない。支える決定: K2
  - 引用: 「記録の hook は依頼しか見られないので、依頼にその情報を載せる。」
- 保全・セキュリティ: TSV の列に書くので、文書名の制御文字で別の行を作れてしまう。支える決定: K1
  - 引用: 「TSV の列に書くので、制御文字で別の行を作れてしまうからである。」
- 契約: `workflow-cli reset`（ADR-0037）が退避の対象として `.round-baseline` を名前で持っている。支える決定: 却下した案
  - 引用: 「`workflow-cli reset`（ADR-0037）が退避の対象として `.round-baseline` を名前で持っており」
- ツールの挙動: `rules/workflow.md` はサイズの上限まで余裕が無い。支える決定: K5
  - 引用: 「`rules/workflow.md` は変えない。サイズの上限まで余裕が無く」
- 保全・セキュリティ: `workflow-review` 行は依頼作成者の申告にすぎず、reviewer が実際に読んだ文書や版とは照合しない。支える決定: K4
  - 引用: 「依頼の行は依頼を書く側の申告で」
  - 引用: 「実際にどの文書を読ませたか、どの版を読ませたかは照合しない。」

## 0094-adr-records-external-facts.md

- 合意: 利用者は 2026-11-24 に、設計書や仕様書は作らず、コアアイデアと外部契約を結合テストと形式モデルで守ると示した。支える決定: K1、K2、K3
  - 引用: 「設計書や仕様書は作らない。コアアイデアと外部契約を、結合テストと形式モデルで守る。」
- 合意: 利用者は、外部の事実でない ADR の決定（その時点の選択）は、変更のたびに書き換えてよい既定として扱うと示した。支える決定: K1、K3
  - 引用: 「ADR の決定のうち、外部の事実でないもの（その時点の選択）は、変更のたびに書き換えてよい既定として扱う。」
- 合意: 利用者が問題として挙げたのは、些細な ADR まで拘束として扱われ、最善を目指さずに過去の決定へすがることである。支える決定: K3
  - 引用: 「些細な ADR まで拘束として扱われ、最善を目指さずに過去の決定へすがることである。」
- 合意: チームの repo の ADR は他者との合意にあたるので、外部の事実として扱う。支える決定: K1
  - 引用: 「チームの repo の ADR は他者との合意にあたるので、外部の事実として扱う。」
- ツールの挙動: 他人の repo のチームの ADR を廃止する規則は書けない。支える決定: 却下した代替案
  - 引用: 「他人の repo のチームの ADR を廃止する規則も書けない。」
- ツールの挙動: 選択の理由は commit の本文にしか残らず、squash merge が入るとその経路が細る。支える決定: K2
  - 引用: 「辿るのは `git log` と `git blame` で、squash merge が入るとこの経路が細る。」
- 計測: 既存の ADR は 93 本ある。支える決定: 決定しないこと
  - 引用: 「既存の ADR は 93 本あり」
