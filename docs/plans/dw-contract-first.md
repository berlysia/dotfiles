# Document Workflow の上の層を、検証できる契約へ移す

決定 1 と 2 は済んだ。決定 3〜5 は未着手。2026-11-24 のセッションで、利用者と次の方針を決めた。この順に、項目ごとに別の Document Workflow で進める。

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

1. **契約のテストを区別する**（済み）: 題の接頭辞 `contract DW-<番号>: ` と台帳 `home/dot_claude/hooks/tests/CONTRACTS.md` で区別する。規則は `home/dot_claude/hooks/tests/README_TESTING.md` の「契約のテスト」にある。
2. **コアアイデアは数行だけ書く**（済み）: 台帳の `### Core ideas` に 4 行で書いた。
3. **DW の承認の中心を、契約の差分にする**: spec の中心は、足す、変える、消す契約シナリオと性質である。spec と plan の文章は使い捨てとし、7 日で消えてよい。
4. **ADR の役割を縮める**: ADR は外部の事実の記録に限る。ADR-E4 の「Decision 節を今の形に書き換える」運用をやめる。今の姿は、コードと契約が持つ。
5. **形式モデルを DW の gate で試す**: 承認と gate の状態機械（hash の連鎖、承認の条件）を、formal-check で最初に試す。

進める順: 3 は 1 の区別を前提にする。4 と 5 は独立して進めてよい。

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

## 残件: 関数テストだけで守る契約にシナリオを足す

台帳の契約のうち、hook や CLI を実プロセスでつないだシナリオで守るのは DW-1、2、3、8、13 だけである。DW-4〜7、9〜12、14〜18、20 は関数を直接呼ぶテストの印だけで守り、入口の配線が壊れても落ちない。DW-19（tripwire）は git を起動するので heavy にあり、PR の CI では流れない。

- 足し方: `unit/document-workflow-contract.test.ts` と同じく、起動コマンドを `.settings.hooks.json.tmpl` から読み、作業場を `mkdtemp` で作る。CLI の分岐（stamp、round の延長、Codex の証跡）は、review の台帳、reviewer の起動記録、Codex の session の記録を作業場に組む必要があり、入力の形は実物の記録から取る。
- 足したら、台帳の参照をシナリオに差し替え、台帳の冒頭の「実プロセス」の列挙を直す。

## 残件: 印の無い DW のテストの扱い

`status <path>` の表示、`reset` の手順、hash の対象の節の分け方のテストは、契約に入れなかったので印が無く、規則上は消してよい側にある。消すときに困る振る舞いが見つかったら、契約として台帳に足す。

`unit/test-evidence.test.ts` の DW-12 の 2 件は、`recordRun` が git に追跡の有無を問うため、PATH を preload 前の値に戻して本物の git を起動している（README_TESTING.md の (g) では heavy に置くべき形）。2 件目は以前からの形で、1 件目はそれに合わせた。`recordRun` に git の問い合わせを注入できるようにすれば unit に残せる。
