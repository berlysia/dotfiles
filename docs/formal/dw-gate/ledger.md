# 形式検査の台帳: Document Workflow の承認と gate

- 対象のリポジトリ: berlysia/dotfiles
- manifest: docs/formal/dw-gate/formal.json
- 作った日: 2026-11-27
- 起点: `docs/plans/dw-contract-first.md` の決定 5
- 更新: 2026-11-27、決定 3（q1 を直し、Contract Delta を足した）

## 読み方

この台帳は、今の gate が何を保証し、何を保証しないかの記録である。
決定 3（承認の中心を契約の差分にする）は、ここの「gate が保証する性質」と「確認質問」を前提に読む。

モデルはすべて全列挙で、実装を書き取らずに import する。
状態ごとに一時ディレクトリへ spec.md、plan-N.md、approvals.log を実ファイルとして作り、本物の `evaluateTarget`、`workflow-cli stamp`、承認の記録（`recordOne`）に判定させる。
そのため、モデルと実装の乖離はファイルの組み立て方（`lib.mjs`、`history-lib.mjs`）の範囲に限られる。

実行は `formal-check docs/formal/dw-gate/formal.json` で行う（配置前は `node .skills/formal-check/scripts/run.mjs docs/formal/dw-gate/formal.json`）。
全体で約 35 秒かかり、大半は `history-human` の 2,401 系列である。
このモデルは別のセッションから見ると自分で書いたものではないため、実行前に `--inspect` を示して承認を取る（formal-check の「承認と実行」）。

## gate が保証する性質

`hold` の契約として機械検査した性質である。

| 性質                                                                                                                                                                                                                                         | 契約                                   | check id              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | --------------------- |
| 実装の書き込みは、research.md、spec.md の 6 条件、対象を Files に持つ plan-N.md の 6 条件と今の spec の `parent-spec-hash` がそろったときだけ、利用者の承認として通る                                                                        | DW-1、DW-2                             | gate-target           |
| 委任で通るのは、spec の承認に委任があり、Scope が全行有効で、plan-N.md が承認以外の条件と `parent-spec-hash` を満たし、Files の全行が Scope 内かつ保護外のときだけである                                                                     | DW-14                                  | gate-target           |
| どの plan にも無い対象は、利用者が承認した plan があれば警告で通り、委任の plan しかなければ Scope 内かつ保護外のときだけ警告で通る。それ以外は拒む                                                                                          | DW-17（二層）                          | gate-target           |
| 対象を Files に持つ plan-N.md が複数あるとき、どれか 1 つが利用者の承認で通れば、ほかの plan の状態と plan の番号に関わらず通る                                                                                                              | DW-2                                   | plan-order            |
| 承認の行が今の版を指さないと（承認が古い版にだけある）、上の性質は崩れる。どの plan も通らないとき gate は拒む                                                                                                                               | DW-1、DW-2                             | plan-order-broken     |
| research.md と plan.md がどちらも無い二層の wfDir では gate が働かない（文書化した抜け道）                                                                                                                                                   | 対象外の確認                           | gate-target           |
| 承認済みの状態から、エージェントの操作（spec・plan の編集、stamp、ツールの Edit による marker の偽造）と人の承認を任意の順で 4 回まで行っても、gate が通す書き込みは、今の spec.md と今の plan-1.md の本文を人が承認した記録に必ず支えられる | Core ideas（承認するのは人だけ）、DW-1 | history-human         |
| approvals.log へのエージェントの追記（DW-13 が拒むもの）を許すと、上の性質は崩れる。人だけが承認する性質は、hash でも marker でもなく、台帳への書き込みの保護だけに支えられている                                                            | DW-13                                  | history-human-broken  |
| 利用者が承認した plan-1.md は、承認した時点の spec.md の版にだけ効く。spec.md が変わった後、stamp や Edit で marker を今の spec に結び直しても、plan-1.md を承認し直すまで gate は通さない                                                   | DW-2                                   | history-relink        |
| 台帳の plan-1.md の行の `spec` を書き換えられると（今の gate が `spec` を見ないのと同じ）、上の性質は崩れる                                                                                                                                  | DW-2、DW-13                            | history-relink-broken |
| review-hash は、gate が読む Files と Scope、stamp と証跡が読む Contract Delta の全行を、どの見出しの書き方でも覆う                                                                                                                           | DW-10                                  | review-hash-sections  |
| stamp が書いた marker を、gate はどの設計の節の組み合わせでも pass と今の hash として読み戻す                                                                                                                                                | DW-9                                   | stamp-marker          |

marker と Review Status の行は、エージェントがツールで書ける（wfDir の `.md` は gate の対象外、`workflow-gate.ts:741`）。
そのため hash の連鎖が守るのは「承認の後に本文が変わったことの検出」であり、「人が見たことの証明」ではない。
人の関与を証明するのは approvals.log の行だけである。
plan-N.md の行は、承認した時点の spec.md の hash（`spec`）も持つ。人がどの spec に対して plan を承認したかを示せるのも、この行だけである。

受け入れた残り: 委任で通る plan-N.md は自分の台帳の行を持たない。そのため、spec.md が変わり利用者が委任つきで承認し直した後、ツールの Edit で plan の marker を今の spec に結び直すと、再レビューなしに委任で通る。CLI の再 stamp は同じ round では拒む（DW-10）。これは「未レビューの plan に pass の marker を偽造する」のと同じ種類であり、委任は spec に対する人の承認の効力を Scope 内へ広げるだけ、という Core ideas の範囲で受け入れる。モデルの history 系は委任を含まない。

## 実装の主張

| 主張                                                                                                                                                      | file:line                                                                                     | check id                             | 対象外                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| 文書の承認は、台帳の最後の行の hash が今の hash と一致すること                                                                                            | home/dot_claude/hooks/lib/workflow-gate.ts:158                                                | gate-target、history-human           |                                                                                                                           |
| plan-N.md の承認は、台帳の最後の行の `spec` が今の spec.md の hash と一致することも要る（欠けた行は不一致）                                               | home/dot_claude/hooks/lib/workflow-gate.ts:167                                                | history-relink、gate-target          |                                                                                                                           |
| 台帳は文書ごとに最後の行だけを読む                                                                                                                        | home/dot_claude/hooks/lib/workflow-approval.ts:238                                            | history-human                        |                                                                                                                           |
| Approval Status の行は厳密形でだけ承認と読む                                                                                                              | home/dot_claude/hooks/lib/workflow-gate.ts:153                                                | gate-target                          |                                                                                                                           |
| marker は最後のものだけを読み、`>` を含む値があると marker として認識しない                                                                               | home/dot_claude/hooks/lib/workflow-marker.ts:37、64                                           | stamp-marker                         |                                                                                                                           |
| 文書の hash は marker、triage marker、Reviewer Outputs、Approval の値、チェックボックスを除いて計算する                                                   | home/dot_claude/hooks/lib/document-hash.ts:70-77                                              | history-relink                       |                                                                                                                           |
| plan-N.md の `parent-spec-hash` は、無ければ不一致と同じく拒む                                                                                            | home/dot_claude/hooks/lib/workflow-gate.ts:283                                                | gate-target                          |                                                                                                                           |
| plan-N.md が 6 条件を満たしても、`parent-spec-hash` が違えば委任にも回さず拒む                                                                            | home/dot_claude/hooks/lib/workflow-gate.ts:424                                                | gate-target                          |                                                                                                                           |
| 委任は、spec の最新の台帳行の `delegate`、spec の承認、Scope の有効性の 3 つがそろったときだけ有効になる                                                  | home/dot_claude/hooks/lib/workflow-gate.ts:314-316                                            | gate-target                          |                                                                                                                           |
| 委任の判定では承認の 2 行だけを無視し、残りの 4 条件と `parent-spec-hash` を要る                                                                          | home/dot_claude/hooks/lib/workflow-gate.ts:444-448                                            | gate-target                          |                                                                                                                           |
| 「外部送信」を含みうる plan は委任しない                                                                                                                  | home/dot_claude/hooks/lib/workflow-gate.ts:432                                                |                                      | 文字列の正規化の検査であり、既存の単体テストで覆う。モデルの文書はこの語を含まない                                        |
| Scope は 1 行でも不正なら全体が無効                                                                                                                       | home/dot_claude/hooks/lib/workflow-files.ts:87                                                | gate-target                          |                                                                                                                           |
| 保護したパスは Scope に入っていても委任しない                                                                                                             | home/dot_claude/hooks/lib/workflow-files.ts:260                                               | gate-target                          |                                                                                                                           |
| 対象を Files に持つ plan が複数あるとき、どれか 1 つが承認か委任で通れば通し、拒む plan は他を拒めない                                                    | home/dot_claude/hooks/lib/workflow-gate.ts:694-728                                            | plan-order                           |                                                                                                                           |
| どの plan にも無い対象の緩和は、承認済みの plan があるときか、委任のみで対象が Scope 内のとき                                                             | home/dot_claude/hooks/lib/workflow-gate.ts:688-690                                            | gate-target                          |                                                                                                                           |
| 一層では plan.md が承認されていれば、Files に無い対象も警告なしで通す                                                                                     | home/dot_claude/hooks/lib/workflow-gate.ts:632                                                | single-layer-off-plan                |                                                                                                                           |
| research.md も plan.md も無ければ workflow は不活性                                                                                                       | home/dot_claude/hooks/lib/workflow-gate.ts:617                                                | gate-target                          |                                                                                                                           |
| 同じ round の再 stamp は review-hash が前の marker と同じときだけ通る                                                                                     | home/dot_claude/hooks/cli/workflow.ts:1186                                                    | review-hash-sections、history-relink |                                                                                                                           |
| stamp は plan-N.md の marker に、その時点の spec の hash を `parent-spec-hash` として書く                                                                 | home/dot_claude/hooks/cli/workflow.ts:1295                                                    | history-relink                       |                                                                                                                           |
| plan-N.md の同じ round の再 stamp は、前の marker の `parent-spec-hash` が今の spec の hash と違えば拒む（欠けた marker は stamp が書かないため問わない） | home/dot_claude/hooks/cli/workflow.ts:1206                                                    | history-relink                       |                                                                                                                           |
| spec.md と単層 plan.md の pass の stamp は、形式どおりの Contract Delta の行を要る                                                                        | home/dot_claude/hooks/cli/workflow.ts:1168                                                    | stamp-marker                         | 行の読み方は unit/contract-delta.test.ts で覆う。モデルは `なし` の行を持つ文書で stamp を通す                            |
| review-hash と gate の Files/Scope は、どちらも `## <見出し>` に完全一致する行だけを節として読む（この周で揃えた）                                        | home/dot_claude/hooks/lib/document-hash.ts:41、home/dot_claude/hooks/lib/workflow-files.ts:26 | review-hash-sections                 |                                                                                                                           |
| 承認の記録は、準備ができた文書の今の hash を台帳に追記し、Approval の行を書き換える                                                                       | home/dot_claude/hooks/lib/workflow-approval-record.ts:112                                     | history-human                        |                                                                                                                           |
| plan-N.md の台帳の行には、記録の処理が自分で読んだ今の spec.md の hash を `spec` として書く                                                               | home/dot_claude/hooks/lib/workflow-approval-record.ts:118                                     | history-relink                       |                                                                                                                           |
| ツールによる台帳への書き込みと、承認の行を増やす書き込みを拒む                                                                                            | home/dot_claude/hooks/implementations/document-workflow-guard.ts:1291、1305                   | history-human-broken                 | パスの分類と行の数え方は既存の DW-13 のテストで覆う。モデルは「拒まれる」ことを前提にし、外したときに崩れることだけを示す |
| 委任の初回の通知と、委任のみでの off-plan の通知                                                                                                          | home/dot_claude/hooks/implementations/document-workflow-guard.ts:411-415                      |                                      | 通知文と記録の書き込みは gate の判定の外である                                                                            |

モデルの抽象化は次のとおりである。

- gate-target は、文書ごとに「6 条件がすべて成り立つ」か「1 つだけが崩れる」の 9 通りを取る。2 つ以上が同時に崩れる状態は列挙しない。条件はすべて論理積で組み合わさり、判定は最初に崩れた 1 つで決まるためである。
- history 系は、spec.md と plan-1.md が 1 つずつの二層で、編集は Goal の節だけ（review-hash の外）を変える。設計の節を変える編集は DW-10 と DW-18 が別の round を要求するため、系列に含めない。
- 人の承認は、approval-recorder と同じく `evaluateApprovalReadiness` が ready のときだけ `recordOne` を呼ぶ。委任を選ぶ承認は history 系に含めない。

## 機械検査の結果

<!-- check: gate-target -->

- 日付: 2026-11-27
- verdict: hold（17,507 状態）
- 壊したモデル: gate-target-broken（`parent-spec-hash` を見ない gate）は violate
- 実コードを壊す確認: `classifyPlan` の `parentOk` を常に真にすると violate、台帳の照合を常に真にすると violate

<!-- check: history-human -->

- 日付: 2026-11-27
- 追従（2026-11-29）: #880 で `workflow-approval-record.ts` の `setApprovalLineApproved` が rename の直前に文書を読み直すようになった。この検査は単一のプロセスで系列を列挙するので、読み直しで変化を見つける経路は通らない。モデルは変えずに実行し、hold だった。分類は in sync である。
- verdict: hold（2,401 系列）
- 壊したモデル: history-human-broken（エージェントが approvals.log に追記できる）は violate。witness は次のとおり。

  > ["editPlan","editPlan","stampPlan","forgeLedger"]

- 実コードを壊す確認: 台帳の照合を常に真にすると violate。`parentOk` を常に真にしても hold のまま（この性質は parent を見ないため、想定どおり）

<!-- check: review-hash-sections -->

- 日付: 2026-11-27（決定 3 で対象に Contract Delta を足し、hold のまま）
- verdict: 修正前は violate、修正後は hold。修正前の witness は次のとおり。

  > {"section":"Files","heading":"## Files ","a":["src/a.ts"],"b":["src/b.ts"]}

- 壊したモデル: review-hash-sections-broken（修正前の読み方）は violate
- 実コードを壊す確認: `workflow-files.ts` を修正前に戻すと violate

<!-- check: stamp-marker -->

- 日付: 2026-11-27
- verdict: 修正前は violate、修正後は hold。修正前の witness は次のとおり。

  > {"doc":"spec.md","sections":[]}

- 壊したモデル: stamp-marker-broken（`design-hash=<no design sections>` を書く stamp）は violate
- 実コードを壊す確認: 置き換え文字を `<no design sections>` に戻すと violate

<!-- check: history-relink -->

- 日付: 2026-11-27（決定 3）
- 追従（2026-11-29）: #880 で `workflow-approval-record.ts` の `setApprovalLineApproved` が rename の直前に文書を読み直すようになった。この検査は単一のプロセスで系列を列挙するので、読み直しで変化を見つける経路は通らない。モデルは変えずに実行し、hold だった。分類は in sync である。
- verdict: 修正前は violate（finding、witness は `["editSpec","stampSpec","stampPlan","approveSpec"]`）、修正後は hold（2,401 系列）
- 壊したモデル: history-relink-broken（台帳の plan-1.md の行の `spec` を今の spec に書き換えられる）は violate。witness は次のとおり。

  > ["editSpec","stampSpec","approveSpec","rebindLedgerSpec"]

- 実コードを壊す確認: `approvalRecord` の `spec` の照合を外すと violate（witness `["editSpec","stampSpec","forgePlanMarker","approveSpec"]`）

<!-- check: plan-order -->

- 日付: 2026-11-27
- verdict: violate（finding）。witness は次のとおり。

  > {"plans":["plan-1.md","plan-2.md"],"approvedOne":"plan-2.md"}

- 日付: 2026-11-28（q2 の修正の後）
- verdict: hold（contract）。壊したモデル plan-order-broken（承認の行が古い版を指す）は violate。witness は次のとおり。

  > {"plans":["plan-1.md","plan-2.md"],"approvedOne":"plan-1.md"}

- 実コードを壊す確認: `evaluateTarget` で拒む plan が先にあれば拒む旧規則に戻すと violate

<!-- check: single-layer-off-plan -->

- 日付: 2026-11-27
- verdict: violate（finding）。witness は次のとおり。

  > {"listed":false}

### 反例の扱い

| check id              | 扱い                                                                    | 理由                                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| stamp-marker          | 実装の不具合として修正し、DW-9 に契約のテストを足した                   | stamp が pass を書いても gate が marker を読めず、同じ round では設計の節を足して直すこともできない（人の延長が要る）。stamp の目的を果たさない |
| review-hash-sections  | 実装の不具合として修正し、DW-10 に契約のテストを足した                  | 見出しの末尾の空白だけで、レビュー後の Files の変更が同じ round の再 stamp を通る。委任の plan では人が見る場面がなく、気づけない               |
| history-relink        | 実装の不具合として決定 3 で修正し、DW-2 と DW-10 に契約のテストを足した | 承認の記録が親の spec の版を持たず、marker の書き直しだけで plan が新しい spec に結び直った。人の再承認を経ずに書き込みが通る                   |
| plan-order            | 実装を利用者の答えに合わせて直し、DW-2 に契約のテストを足した（q2）     | plan の番号は着手の順と一致しない。番号やファイル名の順で 1 つの plan が他を拒めると、承認済みの plan の書き込みが順序だけで止まる              |
| single-layer-off-plan | 契約の文言を実装に合わせた（q3）                                        | 単層の plan.md は spec のテンプレートで書き、Files を持たない。警告にすると単層のすべての書き込みが警告になり、警告の意味が無くなる             |

### 実コードを壊す確認の記録

- 開始: 2026-11-27、worktree /tmp/tmp.aupIEhGxxv/formal-check-break-dwgate、元の HEAD 7e3c953463d191a11391c45a2af11862b43a04a6、元の status ?? docs/formal/、壊す予定のファイル home/dot_claude/hooks/lib/workflow-gate.ts、home/dot_claude/hooks/cli/workflow.ts、home/dot_claude/hooks/lib/workflow-files.ts、コピーしたファイル docs/formal/dw-gate/ の全ファイル
- 終わり: 2026-11-27、worktree /tmp/tmp.aupIEhGxxv/formal-check-break-dwgate、元の HEAD と status が記録と同じ

元の HEAD は、修正の commit を書式の修正で amend する前のものである。壊した 3 ファイルの内容は amend の前後で同じである。

- 開始: 2026-11-28、worktree /tmp/tmp.NovipuyBrC/formal-check-break-dwgate、元の HEAD db4643119306949e7a81d3ebfffbf8acb8a41f25、元の status ` M docs/formal/dw-gate/formal.json`、`?? docs/formal/dw-gate/plan-order-broken.mjs`、壊す予定のファイル home/dot_claude/hooks/lib/workflow-gate.ts、コピーしたファイル docs/formal/dw-gate/formal.json、docs/formal/dw-gate/plan-order-broken.mjs
- 終わり: 2026-11-28、worktree /tmp/tmp.NovipuyBrC/formal-check-break-dwgate、元の HEAD と status が記録と同じ

## 確認質問

| 質問 id | check id              | 問い                                                                                                                                                                                                                                                                                                                                                                                            | 答え                                                                                                                                                                                                                                                                                                                                                                |
| ------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| q1      | history-relink        | 「spec.md を変えて利用者が承認し直した後、変えていない plan-1.md を同じ round で `workflow-cli stamp` すると（またはツールの Edit で marker を足すと）、plan-1.md は新しい spec に結び直り、再レビューも plan-1.md の再承認もなしに gate が書き込みを通す。rules/workflow.md はこの plan を再レビュー・再承認すると書いている。plan-1.md の承認を、承認した時点の spec の版に結びつけるべきか」 | 決定 3 で直した（2026-11-27）。plan-N.md の台帳の行に `spec` を書き、`approvalRecord` で照合する。同じ round の再 stamp は親が変われば拒む。委任の plan の marker の偽造は、受け入れた残りとして「gate が保証する性質」の下に書いた                                                                                                                                 |
| q2      | plan-order            | 「同じ対象を Files に持つ plan-N.md が 2 つあると、ファイル名順で最初の plan が決める（plan-10.md は plan-2.md より前に来る）。そのため、承認済みの plan が持つ対象でも、先の plan が拒めば拒む。これは意図した規則か。順序は `workflow-cli status` が示す番号順にすべきか」                                                                                                                    | 「承認済みの plan が 1 つあれば通す」に決めた（2026-11-28、利用者の回答）。plan の番号は着手の順と一致しないため、順序で決める規則は採らない。`evaluateTarget` は拒む plan を飛ばして、対象を持つ plan のどれかが承認か委任で通れば通す。DW-2 の文言とシナリオを足した。check は `contract`/`hold` に変え、修正の後に hold を確かめた（2026-11-28）                 |
| q3      | single-layer-off-plan | 「一層では、承認済みの plan.md があれば Files に無いファイルへの書き込みも、警告も off-plan-writes.log もなく通る。DW-17 と Core ideas は、どの plan にも無いファイルへの書き込みを警告すると書いている。一層は例外とし、DW-17 を二層に限る書き方に直すか」                                                                                                                                     | 一層を例外とし、DW-17、Core ideas、rules/workflow.md、CONTEXT.md の off-plan を二層に限る書き方に直した（2026-11-28）。単層の plan.md は spec のテンプレートで書き Files を持たないため、警告にするとすべての書き込みが警告になる。gate-target の期待値（単層は承認だけで通す）とも合う。check は `violate` の finding のまま、単層が警告しないことの記録として残す |

q1 の補足: 原因は、plan-N.md の台帳の hash が marker を除いて計算されること（`document-hash.ts:70-77`）にあった。`parent-spec-hash` は marker の中にしかないため、marker を書き直すだけで、台帳の行を変えずに親が替わった。決定 3 で台帳の行に `spec` を持たせ、marker ではなく台帳で親を照合する。
