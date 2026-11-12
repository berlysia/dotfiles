# 委譲の台帳の残件

ADR-0055 の委譲の台帳で、次の課題に回したもの。

## 記録の品質を整えた後の比較（2026-11-12）

採否訂正、欠陥帰属、比較の両側の条件、欠測表示を整える第1段の後に残る課題である。現在の利用率だけでモデル順序やeffortを変える前に、次の情報をそろえる。

- native collaborationの開始・終了・採否を既存のopen・bind・closeへ結び付ける。捕捉できるIDと終了イベントを確認し、別の台帳は増やさない。
- 課題、session、reviewerの役割、round、採否の検証方法を関連付ける。2026-11-12の調査では、手動記録93件はすべてsession情報が無く、reviewでsession情報がある記録も5セッションに集中していた。件数を独立した比較材料の数とはみなさず、旧記録の欠測は推測で埋めない。
- 個別の欠陥報告を訂正・取り消す方法を決める。報告IDの必要性と、再実行で重複報告を作らない方法を検討する。委譲全体のexcludeを個別訂正の代わりに使わない。
- 同じ課題と役割をそろえた比較が可能になってから、品質指標による選択、effort、最低件数や率の差を見直す。比較試験は通常の推奨用集計から除外したまま、別に評価する。

## Agent の model を正確な ID で記録する

Agent の結果には `resolvedModel`（正確なモデル ID）と `totalDurationMs` がある（2026-10-29 の probe で確かめた）。今の台帳は、Agent の model を `sonnet` のような呼び名で記録し、所要時間は Mod が時計の差で測っている。

- `resolvedModel` を使えば、同じ sonnet でもモデルのバージョンごとに組を分けて集計できる
- ADR-0055 の K2 は、`claude-code-agent` の model を呼び名の enum と決めている。変えるには K2 の改訂と、Mod と CLI の v1 の契約の見直しが要る
- 呼び名で記録した既存の行と、ID で記録した新しい行を、集計でどう扱うかを決める

## codex-rescue 経由の記録

ADR-0056 で、route に従う Codex への委譲は `codex exec` を直接起動することにし、rescue を route の比較から外した。
rescue 経由の行は今も model と effort が `unknown` になるが、行き詰まったときに別の視点を求める使い方だけが残るので、記録を直す予定は無い。
route の委譲で rescue をまた使うと決めたら、そのときに model と effort の取り方を決める。

## Codex の委譲先の順序と Terra の effort を見直す

<!-- due: 2026-11-13 -->

ADR-0056 では、委譲先の順序と、Terra を effort `high` で起動することを、記録が無い時点の推測で決めた。
ADR-0064 で、Terra の集計は effort `high` の記録だけを数えるようにした。

- Terra と Luna max の記録がそれぞれ 5 件を超えたら、`delegation review` で採用率を確かめ、委譲先の順序を変えるかを決める
- effort の見直しは、`delegation review` に「effort の見直しの条件に当たる」の行が出てから始める。比べ方は `model-offloading.md` の手順 7 にある
- 2026-11-13 ごろ、`delegation review` で各試す effort の記録が 5 件に届いたかを確かめる。届かなければ、試す effort を impl の M にも出すかを決め直す

### Terra と Luna max の記録を増やす経路

利用者（2026-10-30）:「TerraとLunaが比較される程度には採用されてくれる必要があるな」

この決定で Luna max を先にしたため、今度は Terra の記録が増えにくい。
決定の内容は `docs/decisions/0062-route-prefers-luna-and-spends-codex-week.md` を参照する。

- 規則 2（`ruleTwo`）は `externalOrder` の先頭から、pace が under の最初の委譲先を返す。
  research・impl・review・draft では Luna max が Terra より先にある。
  2 つは同じ provider（codex）の pace を見るため、規則 2 は通常 Luna max を先に選ぶ。
- 規則 1（`pickByRecords`）は `enoughRecords` を満たす群だけを比べる。
  Terra の記録が少ない間は比較に入らない。
- 試す候補（`explore`）は size が S のときだけ出る。review の reviewer は M が多い。
- Document Workflow の reviewer は `route --kind review` の推奨を同じ round の全員に使う。

Terra の記録を増やして比較する案として、次の候補 1〜4 を残す。

1. 規則 2 で Terra と Luna の記録数の差が開いていれば、記録の少ないほうを選ぶ。同じ枠を使うため Claude の節約量は変わらない。**推奨**。
2. 試す候補を M にも広げる。採用されなかった場合のやり直しが大きくなる。
3. 同じ round の reviewer を Terra と Luna に振り分ける。「同じ round は同じ推奨」の規則を変える。**推奨**。
4. 同じ作業を両方に渡して比べる。費用が 2 倍になる。

### skill 版の model-offloading に試す effort の手順が無い

ADR-0064 で、`home/dot_claude/rules/model-offloading.md` に試す effort の手順を足した（手順 3 の例外、手順 4、手順 7）。
`.skills/model-offloading/SKILL.md` は rule のコピーではない短い文書で、手順が 5 つしかなく、この 3 か所に相当する記述が無い。
rule は常に読み込まれるので、試す effort の行を使えずに作業が止まることは無い。
skill は `codex exec` の前に hook が読ませるので、skill だけを読んだ場合に試す effort の行の扱いが分からない。
skill を rule に合わせるか、skill から rule の手順を参照させるかを決める。

## OpenCode でレビュアーを動かす

Document Workflow のレビュアーを OpenCode で動かす仕組みが無い。route が review で opencode を勧めても、規約は sonnet で起動させている。
作るには、レビュアーを Codex で動かすときと同じような runner と、各 agent 定義の分岐が要る。外部でのレビューの質がまだ記録に無いので、ADR-0057 では作らなかった。
Codex 経路のレビュアーの記録がたまり、route が review で opencode を勧める場面が出たら検討する。

## 週枠が何をどの比で数えるかを定期的に測る

<!-- due: 2026-11-01 -->

2026-10-29 に、使用量を次の 2 つの方法で集計した。

- usage-line の `$.store`（`~/.claude/plugins/store/usage-line_*.json` の `samples:v1:*`）にある週枠の使用率の増え方を、同じ時間の全 session のトークン数で回帰した。トークン数は `~/.claude/projects/**/*.jsonl` の usage から、キャッシュの読み込み・書き込み・出力に分けて数えた。
  - キャッシュの読み込みの重みは、出力を 5 としたとき 0.04〜0.06 で、API の価格の比（0.1）の約半分だった。
  - 量が多いので、週枠の 4〜5 割をキャッシュの読み込みが占めていた。
  - 週枠は整数の % でしか記録されず、変数どうしが一緒に増えるので、係数は区切り方で揺れる。キャッシュの書き込みの重みは 0.9〜2.2 で、はっきりしない。
- 同じ日の 9 session を区分ごとに集計した。メインループが 7〜8 割、レビュアーが 13〜20%、その他の subagent が 7〜10% だった。

この集計を `delegation review` に組み込み、定期的に見られるようにするかを決める。2026-10-29 に `autoCompactWindow` を 300000 にしたので、数日後に同じ集計で効果を確かめる。問題が無ければ 200000 を検討する。

## cli テストの時間を測り直す

ADR-0057 の変更で、delegation の cli テストは load 7〜8 のときに 2.8〜3.0s かかった（変更前は 1.8〜2.1s）。
1 ファイルの上限 3s に収まるかは、負荷の低いときに 3 回測って確かめる。超えるならファイルを分ける。

`tests/delegation-pace-route.test.mjs` は、自動書き換えの再検討の判定より前から 3s を超えていた。
2026-10-29 に load 約 21 で測ると 3.0〜5.9s だった。
判定のテストは 2 つの describe で合わせて約 1.1s 増えた。
判定を加えた後、load 約 6 のときに 3 回測ると 2.78〜2.85s で、上限の手前だった。
いちばん遅いのは既存の「review (process)」（約 2.7s）で、分けるならここからにする。
2026-10-30 に 3 回測ると、中央値は 3.70s、最大値は 3.76s だった（変更前の master は中央値 3.23s、最大値 3.76s）。

`tests/delegation-cli.test.mjs` の単独計測は、2026-10-29 に 3 回で 4.85〜6.42 秒だった（sonnet）。
別の負荷がある中では 8.9〜10.2 秒だった（メインループ）。
原因は約 48 回のプロセス起動と見ている。
plan-2 で追加した 3 件は約 0.3 秒で、時間超過の大半は plan-2 より前からあると考えている。
base（e9d2e6e9）では計測していない。
2026-10-30 に 3 回測ると、中央値は 5.96s、最大値は 6.23s だった（変更前の master は中央値 5.23s、最大値 6.28s）。
対応案は、テストを複数ファイルに分けて並列実行する方法と、関数を直接呼ぶテストに置き換える方法である。

## 検討して見送ったこと

- **`CLAUDE_CODE_FORK_SUBAGENT=0` で subagent の完了を待つ**: 並列に呼んだレビュアーの結果が 1 回で返り、完了の通知でメインループが起きる回数が減る。2026-10-29 の 1 session では、通知で起きたリクエストの読み込みは全体の約 13% だった。読み込みの 8 割は、メインループ自身のツール呼び出しの続きだった。効果が小さく、待つ間に利用者が会話できなくなるので、入れなかった。

## 参照

- `docs/decisions/0055-delegation-ledger.md`
- `docs/decisions/0057-route-lookahead-and-surplus.md`
- ADR-0041（usage-line の予想と取得）

## レビュアーの起動と承認の後に route を呼ぶ仕組みが無い

提案・未決。出どころ: dotfiles-feedback 20261029T080322Z-9db55e1a4446。

- **観察**: 2026-10-29 の 1 session（5b0ab66e）で、Document Workflow のレビュアーを model を指定せずに Agent で起動した。メインループが Opus 5.5 なので、レビュアーも Opus で実行した。plan-3 から plan-5 の Round 1 まで、合計で 30 回を超える。
- `delegation route --kind review` を一度も実行しなかった。後から実行すると、推奨は sonnet だった。
- 実装の委譲（`--kind impl`）は、plan の承認の後に route を呼んで sonnet に渡せていた。
- 気づいたきっかけは、利用者の「これオフロードされてる?」という問いだった。
- model-offloading の rule は読み込まれていた。レビュアーを起動する時点に、思い出させる仕組みが無かった。「実装着手ゲート」の失敗事例と同じ形が、レビューの側で起きた。
- **送った人の提案**（利用者の発言は「approveされたらdelegation routeを呼ぶことを促したり強制的に呼んだりする仕組みが必要そう」）:
  - approval-answer-recorder が plan の承認を記録したとき、`delegation route --kind impl` の推奨を出力に添える
  - plan-review-automation が推奨レビュアーを出すとき、`delegation route --kind review` の推奨の model を同じ出力に添える
  - Agent の PreToolUse で、レビュアーの subagent_type（logic-validator など）が model なしで起動されたら、route の推奨を示して止めるか警告する
- 対象: `rules/model-offloading.md`、plan-review-automation、approval-answer-recorder。
- **未決**: 3 つの提案のうち、どこまで入れるか。PreToolUse で止める案は、route の推奨が codex のときに model なしの起動を止めるべきかも決める。

## delegation record を忘れやすく、後から記録する手がかりも無い

提案・未決。出どころ: dotfiles-feedback 20261029T091133Z-1a330c8ce949。

- **観察**（2026-10-29、dotfiles の 1 session）: plan-5 のレビューで、sonnet のレビュアーを Agent で計 16 回起動した。起動先は `delegation route --kind review` に従った。
- どの完了の後にも、`[delegation]` で始まる記録を促す行を見なかった。そのため `delegation record` を 1 回も実行していない。
- 別のセッションから利用者が周知を送ってきて、初めて記録の抜けに気づいた。
- 記録しようとして `delegation review --since 1` を実行したが、pending の id の一覧は出なかった。`delegation --help` にも、pending の id を並べるコマンドが無い。
- 記録の契機が、Mod が出す 1 行だけに頼っている。その行が出ない、または読み落とすと、記録は気づかれないまま抜ける。
- 抜けた記録は lapse になり、route の採用率の比較が偏る。route の出力にも「記録漏れが多い」と出ていた。
- **送った人の提案**:
  - pending の委譲を、id・起動時刻・agent の説明つきで並べるコマンド（例: `delegation pending`）を足す
  - 承認・stamp・triage の記録の時点で、その session の pending の件数を出す。あるいは workflow-cli の stamp や triage が、record を促す行を出す
  - `[delegation]` の行が出る条件を確かめる
- 対象: delegation CLI、delegation-budget Mod。

### 2026-11-12 に入れた手当てと、残る点

- 入れたもの: pending を一覧する `delegation pending` を足した。完了の行は、メインループが次に Agent か Bash を呼んだ結果にも添えるようにした。
- 行が出なかった理由として分かったこと:
  - Mod の吐き出しは task-notification の prompt.submit でだけ動いていた。
  - subagent の完了は hand-back のメッセージと組で届き、その配達では吐き出されなかった。
  - 吐き出されない行は state に積まれ、上限の 5 件を超えた分から消えた。
- 残る点:
  - 組の配達がどの origin で prompt.submit に届くかは確かめていない。今の手当ては迂回である。
  - 次の Agent・Bash の呼び出しが無いまま止まると、完了の行は届かない。
  - 吐き出した後に返却が失敗した行は戻らない。その行と record し忘れの行は、`delegation pending` では区別できない。
  - 承認・stamp・triage の時点で、その session の pending の件数を出す案は未決のまま残す。
  - Agent の description は台帳に保存していない。`delegation pending` から内容を引くには、toolUseId でトランスクリプトを探す。保存するには open の入力の契約を変える必要がある。

## 週枠の遅れを予測する材料

消費速度と委譲 1 回あたりの消費量を使って週枠の遅れを予測する案を残す（案 2・案 5）。
provider ごとの使用量と委譲記録を集め、消費速度と委譲 1 回あたりの消費量を route の順位へ反映するか検討する。
実際の route 出力を観察した後、同点の幅 5pt と `--exclude` で受け付ける名前を見直す。

## close の失敗を知らせる

capture の欠けを直す作業（2026-11-05）のレビューに出た課題である。その作業の範囲の外にした。

- `mods/delegation-budget/hooks/register.ts` の `closeDelegation` は、`delegation close` の終了コードと時間切れを捨てる。呼び出し側には成否を返さない。
- close が失敗すると、pending は close されないまま残る。それでも成功したときと同じ完了の通知（record を促す行）が出る。
- `delegation record` は close されていない pending も記録できる（`main.ts` の `cmdRecord`）。close の失敗で失うのは、その行の所要時間と endReason だけである。
- record されずに 7 日たつと lapse になるが、これは close の成否と関係なく起きる。lapse の行も record で記録し直せる。
- 範囲の外にした理由: capture の欠け 4 件より前からある振る舞いで、その作業は close の経路を変えなかった。
- 直すなら、close の失敗を通知の 1 行で知らせ、close の非 0 終了と時間切れのテストを足す。

### 見送った判断（2026-11-05）

直す条件（元に戻せないか気づけない、深刻度が高い、通常の使い方で頻繁に起きる）のどれにも該当しないと判断した。実害が出るまで手をつけない。

- メインループの見立て:
  - 最悪の場合、成功した委譲の行が lapse として数えられ、route の規則 1 から外れる。
  - 条件は、`delegation close` がロック、300ms の時間切れ、ストアの例外で失敗すること。
  - 頻度は数百回に 1 回より少なく、負荷が高いときは増える。
  - この見立ては、record で救えることを見落としていた。
- subagent（sonnet）の見立て:
  - 最悪の場合、行の所要時間と endReason が欠ける。lapse になるのは、さらに record もされなかったときだけ。
  - close の失敗は 100〜300 回に 1 回、lapse まで進むのは 1,000 回に 1 回未満と見積もった。
- 3 つの条件の判断:
  - 元に戻せないか気づけない: 該当しない。record は成功し、lapse の行も record で救える。
  - 深刻度が高い: 該当しない。データの損失も秘密の漏えいもなく、作業も止まらない。
  - 通常の使い方で頻繁に起きる: 該当しない。上の見積もりのとおりまれである。

## #760 を配置した後の実機での確認

<!-- due: 2026-11-13 -->

#760（待ちの上限 3000ms、完了の行をメインループの Agent・Bash の結果に添える、`delegation pending`）は、Mod の実機での挙動を確かめずに merge した。
Mod は新しいセッションで読み込まれるので、merge したセッションでは確かめられなかった。
本体の checkout で master を進めて `chezmoi apply` した後、新しいセッションで次を確かめる。

1. `delegation pending --session <session の先頭 8 桁>` が終了コード 0 で一覧を出す
2. 負荷が高いときに sonnet の Agent を 4 本並列で起動し、「確認できなかった」が出ず、4 件とも `bound` になる
3. background の sonnet の Agent が完了した後に Bash を 1 回呼ぶと、その結果に `[delegation] d-… 完了` の行が付く
4. subagent に Bash を呼ばせても、メインループに届く完了の行が減らない

どれかが期待と違えば、この節に観察を書き、直すかを決める。すべて期待どおりなら、この節と索引の行を消す。
