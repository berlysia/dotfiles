# 委譲の台帳の残件

ADR-0055 の委譲台帳において、後続の課題とした項目である。

## 記録の品質を整えた後の比較（2026-11-12）

採否訂正、欠陥帰属、比較の両側条件、欠測表示を整備する第 1 段階の後に残る課題である。現在の利用率のみでモデル順序や effort を変更する前に、以下の情報を整備する。

- native collaboration の開始・終了・採否を既存の open・bind・close へ結び付ける。捕捉可能な ID と終了イベントを確認し、別の台帳は増やさない。
- 課題、session、reviewer の役割、round、採否の検証方法を関連付ける。2026-11-12 の調査では、手動記録 93 件はすべて session 情報がなく、review で session 情報がある記録も 5 セッションに集中していた。件数を独立した比較材料の数とはみなさず、旧記録の欠測は推測で補完しない。
- 個別の欠陥報告を訂正・取り消す方法を決定する。報告 ID の必要性と、再実行で重複報告を生成しない方法を検討する。委譲全体の exclude を個別訂正の代替として使わない。
- 同一の課題と役割を揃えた比較が可能になってから、品質指標による選択、effort、最低件数や率の差を見直す。比較試験は通常の推奨用集計から除外したまま別途評価する。

## Agent の model を正確な ID で記録する

Agent の結果には `resolvedModel`（正確なモデル ID）と `totalDurationMs` が含まれる（2026-10-29 の probe で確認済み）。現在の台帳は Agent の model を `sonnet` のような別名で記録しており、所要時間は Mod が時計の差分で計測している。

- `resolvedModel` を使えば、同じ sonnet でもモデルバージョンごとに群を分けて集計できる
- ADR-0055 の K2 は、`claude-code-agent` の model を別名の enum と定めている。変更するには K2 の改訂と、Mod・CLI 間の v1 契約の見直しが必要である
- 別名で記録された既存の行と、ID で記録された新しい行を集計でどう扱うか決定する

## codex-rescue 経由の記録

ADR-0056 により、route に従う Codex への委譲は `codex exec` を直接起動する方針とし、rescue を route の比較対象から除外した。
rescue 経由の行は現在も model と effort が `unknown` になるが、行き詰まった際に別視点を求める用途のみが残るため、記録を修正する予定はない。
route の委譲で rescue を再度使用する方針に変わった時点で、model と effort の取得方法を決定する。

## Codex の委譲先の順序と Terra の effort を見直す

<!-- due: 2026-12-13 -->

ADR-0056 では、委譲先の順序と Terra を effort `high` で起動する設定を、記録がない時点の推測で決定した。
ADR-0064 では、Terra の集計対象を effort `high` の記録のみに限定した。
ADR-0072 で、impl と mechanical の順序は Terra を Luna max より先にした。2026-11-28 時点の route は impl×M に Terra、impl×L に Sol を推奨する。

- 順序の再判断は、#879 の配置（2026-11-29）より後の記録で行う。それより前の codex-cli の行は、所要時間と終了理由がほぼ欠けている（2,641 行中 2,632 行）。
- review の effort は、`delegation review` の review の cell に出る scope-justification-reviewer の小計で比べる。max 対 high、max 対 xhigh のそれぞれについて、両側が 5 件以上になってから判断する。比較手順は `model-offloading.md` の手順 7 にある。
- 2026-11-28 に、high と xhigh の試行 25 行を、同じ round の他の reviewer の出力と突き合わせた。見落としとされた指摘は、原文で読むと他の reviewer の担当分だった。max 側の基準も取れなかったため、effort は変えていない。

### Terra と Luna max の記録を増やす経路

ユーザー（2026-10-30）:「TerraとLunaが比較される程度には採用されてくれる必要があるな」

この決定で Luna max を優先したため、今度は Terra の記録が増えにくくなっている。
決定の詳細は `docs/decisions/0062-route-prefers-luna-and-spends-codex-week.md` を参照する。

- ルール 2（`ruleTwo`）は `externalOrder` の先頭から、pace が under である最初の委譲先を返す。research・impl・review・draft では Luna max が Terra より先にある。両者は同一 provider（codex）の pace を参照するため、ルール 2 は通常 Luna max を優先的に選択する。
- ルール 1（`pickByRecords`）は `enoughRecords` を満たす群のみを比較する。Terra の記録が少ない間は比較対象に入らない。
- 試行候補（`explore`）は size が S の場合のみ出力される。一方、review の reviewer は M が多い。
- Document Workflow の reviewer は `route --kind review` の推奨を同一 round の全員に適用する。

Terra の記録を増やして比較するための案として、以下の候補 1〜4 を残す。

1. ルール 2 で Terra と Luna の記録数に差が開いている場合、記録が少ないほうを選択する。同一枠を使うため Claude の節約量は変わらない。**推奨**。
2. 試行候補を M にも拡張する。不採用時のやり直しコストが大きくなる。
3. 同一 round の reviewer を Terra と Luna に振り分ける。「同一 round は同一推奨」のルールを変更する。**推奨**。
4. 同一作業を両者に渡して比較する。コストが 2 倍になる。

### skill 版の model-offloading に試す effort の手順が無い

ADR-0064 で、`home/dot_claude/rules/model-offloading.md` に試行 effort の手順を追加した（手順 3 の例外、手順 4、手順 7）。
`.skills/model-offloading/SKILL.md` は rule のコピーではなく短い文書であり、手順が 5 つしかなく、上記 3 か所に相当する記述がない。
rule は常時読み込まれるため、試行 effort の行を使えずに作業が停止することはない。
一方、スキルは `codex exec` の前に hook が読み込ませるため、スキルのみを参照した場合に試行 effort の扱いが分からない。
スキルを rule に合わせるか、スキルから rule の手順を参照させるかを決定する。

## OpenCode でレビュアーを動かす

Document Workflow のレビュアーを OpenCode で実行する仕組みがない。route が review で opencode を推奨しても、規約上は sonnet で起動させている。
実装するには、Codex 用レビュアーと同様の runner と、各 agent 定義の分岐が必要である。外部レビューの品質記録がまだないため、ADR-0057 では実装しなかった。
Codex 経路のレビュアー記録が蓄積し、route が review で opencode を推奨する場面が出た段階で検討する。

## 週枠が何をどの比で数えるかを定期的に測る

<!-- due: 2026-11-01 -->

2026-10-29 に、使用量を以下の 2 つの方法で集計した。

- usage-line の `$.store`（`~/.claude/plugins/store/usage-line_*.json` の `samples:v1:*`）にある週枠使用率の増分を、同時間帯の全 session のトークン数で回帰分析した。トークン数は `~/.claude/projects/**/*.jsonl` の usage から、キャッシュ読み込み・書き込み・出力に分類して集計した。
  - キャッシュ読み込みの重みは、出力を 5 としたとき 0.04〜0.06 であり、API 価格比（0.1）の約半分だった。
  - 量が多いため、週枠の 4〜5 割をキャッシュ読み込みが占めていた。
  - 週枠は整数の % 単位でしか記録されず、変数同士が連動して増加するため、係数は区切り方で変動する。キャッシュ書き込みの重みは 0.9〜2.2 と幅があり、確定できていない。
- 同日の 9 session を区分ごとに集計したところ、メインループが 7〜8 割、レビュアーが 13〜20%、その他の subagent が 7〜10% だった。

この集計を `delegation review` に組み込み、定期的に確認できるようにするか決定する。2026-10-29 に `autoCompactWindow` を 300000 に変更したため、数日後に同一の集計で効果を確認する。問題がなければ 200000 への引き下げを検討する。

## cli テストの時間を測り直す

ADR-0057 の変更により、delegation の cli テストは load 7〜8 の環境で 2.8〜3.0s かかった（変更前は 1.8〜2.1s）。
1 ファイルの上限 3s に収まるかを低負荷時に 3 回計測して確認し、超過する場合はファイルを分割する。

`tests/delegation-pace-route.test.mjs` は、自動書き換えの再検討判定より前から 3s を超えていた。
2026-10-29 に load 約 21 で計測すると 3.0〜5.9s だった。
判定テストは 2 つの describe で計約 1.1s 増加した。
判定追加後、load 約 6 で 3 回計測すると 2.78〜2.85s となり、上限直前だった。
最も遅いのは既存の「review (process)」（約 2.7s）であり、分割する場合はここから着手する。
2026-10-30 の 3 回計測では、中央値 3.70s、最大値 3.76s だった（変更前の master は中央値 3.23s、最大値 3.76s）。

`tests/delegation-cli.test.mjs` の単独計測は、2026-10-29 に 3 回で 4.85〜6.42 秒だった（sonnet）。
他負荷がある環境では 8.9〜10.2 秒だった（メインループ）。
原因は約 48 回のプロセス起動と見ている。
plan-2 で追加した 3 件は約 0.3 秒であり、時間超過の大半は plan-2 以前から存在すると考えられる（base `e9d2e6e9` では未計測）。
2026-10-30 の 3 回計測では、中央値 5.96s、最大値 6.23s だった（変更前の master は中央値 5.23s、最大値 6.28s）。
対応案は、テストを複数ファイルに分割して並列実行する方法と、関数を直接呼び出すテストに置き換える方法である。

## 検討して見送ったこと

- **`CLAUDE_CODE_FORK_SUBAGENT=0` で subagent の完了を待つ**: 並列起動したレビュアーの結果が 1 回で返り、完了通知でメインループが起動される回数が減る。しかし 2026-10-29 の 1 session では、通知起因のリクエスト読み込みは全体の約 13% にとどまり、8 割はメインループ自身のツール呼び出しの継続だった。効果が小さく、待機中にユーザーが会話できなくなるため不採用とした。

## 参照

- `docs/decisions/0055-delegation-ledger.md`
- `docs/decisions/0057-route-lookahead-and-surplus.md`
- ADR-0041（usage-line の予想と取得）

## レビュアーの起動と承認の後に route を呼ぶ仕組みが無い

提案・未決。出典: dotfiles-feedback 20261029T080322Z-9db55e1a4446。

- **観察**: 2026-10-29 の 1 session（5b0ab66e）で、Document Workflow のレビュアーを model 未指定のまま Agent で起動した。メインループが Opus 5.5 であるため、レビュアーも Opus で実行された。plan-3 から plan-5 の Round 1 まで合計 30 回を超えた。
- `delegation route --kind review` を一度も実行しなかった。後から実行すると推奨は sonnet だった。
- 実装委譲（`--kind impl`）については、plan 承認後に route を呼んで sonnet に渡せていた。
- 気づいたきっかけは、ユーザーの「これオフロードされてる?」という問いだった。
- model-offloading の rule は読み込まれていたが、レビュアー起動時点で思い出させる仕組みがなかった。「実装着手ゲート」の失敗事例と同じ構図がレビュー側で発生した。
- **提案内容**（ユーザーの発言は「approveされたらdelegation routeを呼ぶことを促したり強制的に呼んだりする仕組みが必要そう」）:
  - approval-answer-recorder が plan 承認を記録した際、`delegation route --kind impl` の推奨を出力に添える
  - plan-review-automation が推奨レビュアーを出力する際、`delegation route --kind review` の推奨 model を同じ出力に添える
  - Agent の PreToolUse で、レビュアーの subagent_type（logic-validator など）が model 未指定で起動された場合、route の推奨を示して停止または警告する
- 対象: `rules/model-offloading.md`、plan-review-automation、approval-answer-recorder。
- **未決事項**: 3 つの提案のうちどこまで導入するか。PreToolUse で停止する案については、route の推奨が codex の場合に model 未指定の起動を停止すべきかも決定する。

## delegation record を忘れやすく、後から記録する手がかりも無い

提案・未決。出典: dotfiles-feedback 20261029T091133Z-1a330c8ce949。

- **観察**（2026-10-29、dotfiles の 1 session）: plan-5 のレビューで、sonnet のレビュアーを Agent で計 16 回起動した。起動先は `delegation route --kind review` に従った。
- いずれの完了後にも、`[delegation]` で始まる記録を促す行が表示されなかった。そのため `delegation record` を 1 回も実行しなかった。
- 別セッションからユーザーが周知を送ったことで、初めて記録漏れに気づいた。
- 記録しようとして `delegation review --since 1` を実行したが、pending の id 一覧は表示されなかった。`delegation --help` にも pending の id を一覧表示するコマンドがない。
- 記録の契機が Mod の出力する 1 行のみに依存している。その行が出力されない、または見落とすと、記録が気づかれないまま抜ける。
- 抜けた記録は lapse となり、route の採用率比較が偏る。route の出力にも「記録漏れが多い」と表示されていた。
- **提案内容**:
  - pending の委譲を id・起動時刻・agent 説明付きで一覧表示するコマンド（例: `delegation pending`）を追加する
  - 承認・stamp・triage の記録時点で、その session の pending 件数を出力する。あるいは workflow-cli の stamp や triage が record を促す行を出力する
  - `[delegation]` の行が出力される条件を確認する
- 対象: delegation CLI、delegation-budget Mod。

### 2026-11-12 に入れた手当てと、残る点

- 導入した対策: pending を一覧表示する `delegation pending` を追加した。完了行は、メインループが次に Agent または Bash を呼び出した結果にも添えるようにした。
- 行が出力されなかった原因:
  - Mod の出力処理は task-notification の prompt.submit でのみ動作していた。
  - subagent の完了は hand-back メッセージと組で届き、その配達経路では出力されなかった。
  - 出力されなかった行は state に蓄積され、上限 5 件を超えた分から削除された。
- 残る点:
  - 組の配達がどの origin で prompt.submit に届くかは未確認である。現在の対策は迂回策にとどまる。
  - 次の Agent・Bash 呼び出しがないまま停止すると、完了行は届かない。
  - 出力後に返却が失敗した行は復元されない。その行と record し忘れの行は、`delegation pending` では区別できない。
  - 承認・stamp・triage 時点でその session の pending 件数を出力する案は未決のまま残す。
  - Agent の description は台帳に保存していない。`delegation pending` から内容を参照するには toolUseId でトランスクリプトを検索する必要がある。保存するには open の入力契約を変更しなければならない。

## 週枠の遅れを予測する材料

消費速度と委譲 1 回あたりの消費量を用いて週枠の遅れを予測する案を残す（案 2・案 5）。
provider ごとの使用量と委譲記録を収集し、消費速度と委譲 1 回あたりの消費量を route の順位へ反映するか検討する。
実際の route 出力を観察した後、同点幅 5pt と `--exclude` で受け付ける名前を見直す。

## close の失敗を知らせる

capture の欠落を修正する作業（2026-11-05）のレビューで挙がった課題であり、当時の作業スコープ外とした。

- `mods/delegation-budget/hooks/register.ts` の `closeDelegation` は、`delegation close` の終了コードとタイムアウトを破棄しており、呼び出し側へ成否を返さない。
- close が失敗すると pending は閉じられないまま残るが、成功時と同じ完了通知（record を促す行）が出力される。
- `delegation record` は未クローズの pending も記録できる（`main.ts` の `cmdRecord`）。close 失敗で失われるのは当該行の所要時間と endReason のみである。
- record されずに 7 日経過すると lapse になるが、これは close の成否とは無関係に発生する。lapse の行も record で再記録できる。
- スコープ外とした理由: capture 欠落 4 件以前からの挙動であり、当該作業では close の経路を変更しなかったため。
- 修正する場合は、close の失敗を通知の 1 行で知らせ、close の非 0 終了とタイムアウトのテストを追加する。

### 見送った判断（2026-11-05）

修正条件（元に戻せない・気づけない、深刻度が高い、通常の使い方で頻繁に発生する）のいずれにも該当しないと判断した。実害が出るまで着手しない。

- メインループの見立て:
  - 最悪の場合、成功した委譲行が lapse としてカウントされ、route のルール 1 から除外される。
  - 発生条件は、`delegation close` がロック、300ms タイムアウト、ストア例外のいずれかで失敗すること。
  - 頻度は数百回に 1 回未満で、高負荷時に増加する。
  - この見立ては record で回復できる点を見落としていた。
- subagent（sonnet）の見立て:
  - 最悪の場合、行の所要時間と endReason が欠損する。lapse になるのは、さらに record も実行されなかった場合のみ。
  - close 失敗は 100〜300 回に 1 回、lapse まで至るのは 1,000 回に 1 回未満と見積もった。
- 3 条件の評価:
  - 元に戻せない・気づけない: 該当しない。record は成功し、lapse の行も record で回復できる。
  - 深刻度が高い: 該当しない。データ損失も秘密情報の漏えいもなく、作業も停止しない。
  - 通常の使い方で頻繁に発生する: 該当しない。上記見積もりのとおりまれである。

## #760 を配置した後の実機での確認

<!-- due: 2026-12-13 -->

2026-11-29 に、#879 の配置後の新規セッション（`claude -p`）で次を確かめた。下の 1〜4 は、まだ確かめていない。

- メインループの背景 Bash で起動した `codex exec` の行が、task-notification で閉じた。行 `d-b680676bc805` は answer、5,321ms、`durationBasis: notified` を持つ。
- haiku 経由の Codex reviewer は、runner が自分で行を開いて閉じた。行 `d-c133f0f7274a` は `reviewer:scope-justification-reviewer`、answer、13,526ms を持つ。haiku の返答に `delegation: d-c133f0f7274a` 行が出た。
- haiku の Agent 自身の行は作られない。`track.ts` の `isTrackedAgent` が、Codex の手前の haiku を二重に数えないよう外しているためで、意図された実装である。

#760（待機上限 3000ms、完了行をメインループの Agent・Bash 結果に付与、`delegation pending`）は、Mod の実機挙動を未検証のまま merge した。
Mod は新規セッションで読み込まれるため、merge したセッション内では検証できなかった。
本体 checkout で master を更新して `chezmoi apply` を実行した後、新規セッションで以下を確認する。

1. `delegation pending --session <session の先頭 8 桁>` が終了コード 0 で一覧を出力する
2. 高負荷時に sonnet の Agent を 4 本並列起動し、「確認できなかった」が出ず、4 件すべて `bound` になる
3. background の sonnet Agent が完了した後に Bash を 1 回呼び出すと、結果に `[delegation] d-… 完了` の行が付与される
4. subagent に Bash を呼び出させても、メインループに届く完了行が減らない

いずれかが期待と異なる場合は本節に観察結果を記録し、修正するか判断する。すべて期待どおりであれば、本節と索引の該当行を削除する。
