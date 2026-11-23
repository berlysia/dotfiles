# Document Workflow の上の層を、検証できる契約へ移す

未着手。2026-11-24 のセッションで、利用者と次の方針を決めた。この順に、項目ごとに別の Document Workflow で進める。

## 背景

日本語の文章を LLM に書かせるプロジェクト群を比べた。完成後も反復してディレクションできたのは MaryCache/tsuzuri だけだった。tsuzuri は、要件、設計、文の 3 層を版と ID でつなぐ。反復に要る条件は次の 4 つにまとめた。

1. 上の層が、本文とは別に残る
2. 下の層が、安定した ID で上の層を指す
3. 上の層が変わると、古い前提の下の層が検出される
4. 指摘が、宛先が変わるまで開いたまま残る

DW は、条件 3 を 1 つの作業の中でしか満たさない。条件 4 は満たさない。作業をまたいで残る上の層は ADR だけである。その ADR は、外部の事実と、その時点の選択を区別しない。そのため、些細な決定まで拘束として扱われ、最善を目指さずに過去の決定へすがる。

利用者の立場: 設計書や仕様書のような「全体を書いた文書」は機能しない。守るのはコアアイデアと外部契約である。それ以外はすべて、コードと、形式モデルによる証明で論じる。外部契約とコアアイデアは、優れたシナリオを持つ結合テストで守る。

この立場では、上の層は文書ではなく、実行できる契約シナリオと形式モデルの性質になる。上の層が実行されるので、条件 3 はテストの失敗と反例で満たせる。条件 4 は、指摘を「落ちるシナリオ」として表せば満たせる。

## 決めたこと

1. **契約のテストを区別する**: コアアイデアと外部契約を守るテストに、ディレクトリか印を付け、ほかのテストと区別する。印の無いテストは、自由に消したり書き直したりしてよい。
2. **コアアイデアは数行だけ書く**: 契約シナリオの一覧に、なぜそれを守るのかを数行で添える。設計書は作らない。
3. **DW の承認の中心を、契約の差分にする**: spec の中心は、足す、変える、消す契約シナリオと性質である。spec と plan の文章は使い捨てとし、7 日で消えてよい。
4. **ADR の役割を縮める**: ADR は外部の事実の記録に限る。ADR-E4 の「Decision 節を今の形に書き換える」運用をやめる。今の姿は、コードと契約が持つ。
5. **形式モデルを DW の gate で試す**: 承認と gate の状態機械（hash の連鎖、承認の条件）を、formal-check で最初に試す。

進める順: 1 と 2 を一緒に先に行う（3 は 1 の区別を前提にする）。4 と 5 は独立して進めてよい。最初に着手するのは 1 と 2 である。

## 照合で分かった事実（2026-11-24 時点）

- spec テンプレートの `## Architecture` と `## Experience Delta` は、記録の移し方の表（`.skills/document-workflow-reference/references/record-migration.md`）のどの行にも無い。全体の構造を書く節に、行き先が無い。
- `home/dot_claude/rules/code-quality.md` の「今の姿と経緯を分ける」は、ADR を経緯の記録としている。一方、ADR-E4（`.skills/adr-session/references/adr-authoring.md`）は、Decision 節を今の形に書き換えさせる。規則どうしが食い違う。決定 4 で解消する。
- ADR を拘束として扱う箇所が残っている。2026-11-14 の `f1c878edd` が直したのは、intent-alignment-triage と greenfield-perspective-reviewer だけである。
  - `.skills/decision-quality-review/SKILL.md` の評価軸「整合性: 既存アーキテクチャ・規約・ADR との整合」
  - ADR-E3 と ADR-E6 は、新規の ADR を「前提の事実が成り立たない」ときに限る。ADR-E4 と ADR-E10 は、最初に決めた ADR を更新させる
  - root の `CONTEXT.md` は、ADR を `Authoritative references` として並べる
  - `code-quality.md` の Architecture 節の「Respect existing architecture」
- root の `CONTEXT.md` の「Document Workflow 用語」は、DW の今の設計の要約になっていて、すでにずれている。workflow.md を「13KB 以下」と書くが、上限は `home/dot_claude/hooks/tests/unit/workflow-md-budget.test.ts` の `BUDGET_BYTES`（14080）で、実際のファイルも 13KB を超えている。文書で今の姿を持つと記憶を誤る、という実例である。
- DW の規則、reference、テンプレートは、formal-check にも結合シナリオにも触れていない。`workflow-test-evidence` は「新しく書いたテストが落ちた記録」を求めるだけで、契約のテストかどうかを問わない。
- dotfiles にある `formal.json` は、`.skills/formal-check/examples/` の 3 つだけである。

## DW のテストの棚卸し（2026-11-24 時点）

最初の作業の材料として、DW の外部契約とテストの被覆を調べた。調べたのは Codex（読み取り専用）で、プロセスを起動するテストの有無は grep で確かめ直した。

### テストの区分

`home/dot_claude/hooks/tests/` の `unit`、`heavy`、`perf` は、実行の速さと重さで分けた区分である。`unit/test-layout.test.ts` が、すべての `*.test.ts` をこの 3 つの直下に置くよう強制する。heavy は CI の PR では流れず、日次か手動の実行だけで流れる。

契約の印をディレクトリで付けると、この区分と衝突する。契約の結合シナリオはプロセスを起動して遅いので heavy に置くことになるが、heavy のほかのテストと区別できない。印は、速さの区分とは別の軸で付ける必要がある。formal-check の `formal.json` や shiori の `registry.json` のように、台帳と実物のずれをテストで検出する型が、このリポジトリには既にある。

### DW の外部契約

reference skill と workflow.md から、外部から観察できる契約を 13 個に整理した。

1. 実装の書き込みは、三状態、pass の marker、本文と marker の hash の一致、`approvals.log` の最終の hash と今の hash の一致がそろったときだけ通る。
2. 二層モードでは、spec と、対象ファイルを `## Files` に載せた plan-N の両方が gate を通る必要がある。plan-N の `parent-spec-hash` が今の spec の hash と違うか欠けると、拒否する。
3. 会話での承認は、所定の発話の全体が利用者の入力で、サブエージェントの外のときだけ記録する。
4. AskUserQuestion での承認は、回答と、記録の時点の文書から作り直した質問の全体が一致したときだけ記録する。
5. Codex での承認は、提示の後の利用者の `approve <文書名>` を、提示の時刻と今の hash に照らして記録する。
6. 名前を付けた複数文書の承認は、全件が承認できるときだけまとめて記録する。
7. `workflow-cli ask-approval` は承認待ちを最大 3 件出し、0 件なら 0 以外で終わる。
8. `workflow-cli status` は、gate と同じ最初の不成立の条件を出す。
9. `workflow-cli stamp` は pass だけを受け付け、triage、reviewer の実行証跡、hash、実行層ではテストの証跡を確かめてから書く。
10. 同じ round の再 stamp は、`review-hash` が同じときだけ通る。
11. Codex の `review-request` と `sync` は、実際の session の記録だけを証跡として取り込む。
12. `workflow-test-evidence` はコマンドを shell を介さず実行し、結果を `test-evidence.log` に書く。
13. guard は、Write、Edit、MultiEdit による承認行の書き換えと、保護した台帳への書き込みを拒否する。

### 被覆

- 13 個すべてに、関数を直接呼ぶテストがある。主なものは `unit/document-workflow-guard.test.ts`、`unit/workflow-gate.test.ts`、`unit/approval-recorder.test.ts`、`unit/workflow-cli*.test.ts` である。
- プロセスとして起動するテストは、契約 7 の `heavy/workflow-cli-entry.test.ts` と、契約 12 の `heavy/workflow-test-evidence-entry.test.ts` の 2 つだけである。
- guard の hook と承認を記録する hook を、実際の hook として起動するテストは無い。DW の中核にあたる契約 1、2、3、13 は、関数レベルでしか確かめられていない。
- DW のテストのファイルは、名前が `workflow-*`、`document-workflow-*`、`approval*`、`plan-review*` で始まるもので、unit が 25、heavy が 3 である。

### コアアイデアの材料

ADR の要点を合わせると、DW のコアアイデアは次の 4 行に収まる。

- 承認前の実装を、警告でなく拒否で止める（ADR-0001、ADR-0003）。
- 承認は人だけが行い、モデルの自己申告を根拠にしない（ADR-0001、ADR-0015）。
- 設計と実行の文書を分け、実行の文書が設計の文書の hash を持つ（ADR-0006）。
- レビューは 1 文書 1 round で終え、実行層は落ちるテストの記録を要る（ADR-0090）。

## 最初の作業（決定 1 と 2）で決めること

- 契約のテストの印の形。速さの区分と別の軸にする必要がある（上の「テストの区分」）。候補は、テスト名の接頭辞、台帳、またはその両方である。台帳なら、コアアイデアの数行と、契約ごとのシナリオの名前を並べて持てる。
- 台帳とテストのずれを、どのテストで検出するか。
- 最初に書く結合シナリオ。候補は、プロセスとして起動するテストが無い契約 1、2、3、13 である。
- 印の無いテストを自由に消してよいという規則を、どこに書くか（`README_TESTING.md`、`code-quality.md` の Testing 節など）。

## 始め方

元のセッションは、research.md を書けなかった。wfDir が本体の checkout にあり、worktree への隔離がそこへの書き込みを拒否したからである（`enterworktree-vs-wfdir.md`）。次のセッションは、`git-worktree-create` で作った worktree の中で起動し、このファイルを読んでから Document Workflow の調査を始める。
