# harness 監査の持ち越した課題

harness 監査で修正せずに残した計測と確認の一覧である。

## F5: adr-judge のタイムアウト

**観察:** `scripts/adr-judge.mjs:61` は呼び出しごとのタイムアウトを 60 秒に設定している。監査では、この値の由来を調べていない。

**見立て:** 対象モデルの所要時間に合わない場合、応答の途中で打ち切る可能性がある。

**確かめ方:** 対象モデルの呼び出し時間の分布と、タイムアウトした割合を計測する。打ち切られた呼び出しは `timed out` として区別する。

## F6: 経路ごとの effort

**観察:** 次の 3 か所の Claude 呼び出しは effort を指定していない。

- `home/dot_claude/hooks/implementations/permission-llm-evaluator.ts:240`
- `home/dot_claude/hooks/lib/agent-learnings/claude/distill.ts:161`
- `scripts/adr-judge.mjs:45`

distill の設定は抽出と見直しの両方に使われ、計 4 経路が対象である。

**見立て:** 監査では Haiku 5.5 の API 既定値を `medium`、Sonnet 5.5 を `high` としたが、CLI 経由の既定値は確認していない。経路ごとに適切な水準は異なる可能性がある。

**確かめ方:** Agent SDK と CLI で effort を渡す方法を確認し、経路ごとに 2〜3 水準を比較する。完了した仕事あたりの費用を指標とし、権限判定では誤った許可・拒否の率と遅延も比べる。

## F7: 予算、時間、文脈長と投票数

**観察:** 次の 3 か所が上限と票数を定めている。

- `home/dot_claude/hooks/lib/agent-learnings/claude/distill.ts:28`: 予算と時間の上限
- `home/dot_claude/hooks/lib/agent-learnings/claude/transcript.ts:47`: transcript の 60,000 文字の上限
- `scripts/adr-judge.mjs:62`: 3 票

**見立て:** 予算 0.5 USD、5 分、60,000 文字、3 票の値は、計測して妥当性を確かめる必要がある。

**確かめ方:** F8 の usage 記録を整えた後、上限で止まった run の割合、所要時間の分布、切り詰めの発生率を計測する。3 票は 1 票との一致率と費用を比較する。

## F8: 課金区分ごとの usage

**観察:** 課金区分ごとの token 数を記録する経路はない。

- `home/dot_claude/hooks/lib/agent-learnings/claude/distill.ts:229`: 合計の費用（`total_cost_usd`）だけを読む
- `home/dot_claude/hooks/implementations/permission-llm-evaluator.ts:252`: usage を記録しない

**見立て:** F5〜F7 の計測には、未キャッシュ入力、キャッシュ書き込み、キャッシュ読み出し、出力を分けた記録が要る。

**確かめ方:** SDK の result message の型で usage のフィールド名を確認し、課金区分ごとの記録を検討する。

## F9: 権限判定の失敗の区別

**観察:** 権限判定では、例外と解析失敗が同じ `LLM parse-error` として利用者の判断に回る。該当箇所は `permission-llm-evaluator.ts` の 291 行と 389 行である。監査は refusal も区別できないと報告した。

**見立て:** どの場合も利用者に委ねるため安全側だが、SDK のエラー、refusal、解析失敗の頻度は区別できない。

**確かめ方:** 失敗の種類を表す列挙値だけを記録に加え、それぞれの頻度を確認する。

## HK4: compaction-testament の閾値

**観察:** `home/dot_claude/hooks/lib/compaction-testament.ts:30` と `:158` は、窓の大きさから遺言を書かせる閾値を計算する。窓は環境変数、settings、既定の 1,000,000 の順に取り、33,000 を予約する。監査では閾値の由来を調べていない。

**見立て:** 遺言の本文には元の作業に戻る指示があり、Stop の block は 1 サイクルに 1 回だが、閾値の妥当性は計測されていない。

**確かめ方:** compact 1 回あたりの遺言の書き込み回数と、Stop の block が作業の終わりに遺言だけを書かせた割合を計測する。

## HK5: resume 時の注入

**観察:** SessionStart の hook は `home/dot_claude/hooks/implementations/session.ts` にある。この hook は resume のときも learnings と knowledge を読む（588 行と 676 行）。recall の登録だけは startup に限っている（603 行）。

**見立て:** resume 時に前回の additionalContext が会話に残るなら、同じ index が二重に入る可能性がある。監査では Claude Code が前回の注入を残すか確認していない。

**確かめ方:** resume 前後の会話で additionalContext の残り方を確認する。重複する場合は resume での注入を省き、compact 後の再注入を残す案を検討する。

## HK6: agent 定義のツールと effort

**観察:** 評価・分析用の agent 定義 11 ファイルは `tools:` を持たず、全ツールを継承する。例は `home/dot_claude/agents/code-complexity-analyzer.md` である。`architecture-boundary-analyzer.md` の 4 行目などには、登録されていない可能性の高いツール ID も並ぶ。監査では、どの agent も effort を指定していないと報告した。

**見立て:** 読み取り専用の reviewer には、読み取り系のツールだけを与える余地がある。古い可能性のある ID と effort の水準も確認が必要である。

**確かめ方:** 各 reviewer の役割と登録済みツール ID を照合し、不要な権限と古い ID の削除を検討する。effort は `delegation` の台帳で比較する。
