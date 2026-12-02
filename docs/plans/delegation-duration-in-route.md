# 実装の委譲で所要時間を route の判断に入れる

ADR-0072（実装の委譲では Terra を先に推奨し、Sol を委譲先に加える）で、次の課題として持ち越した内容である。

## 課題

2026-11-06、impl の委譲で Luna max が 35 分を超過した（feedback #54）。改訂後の route では、impl と mechanical において順序で決まる推奨先を Terra にしている。
ただし、ルール 1 は採用率で選定するため、Luna max の impl 採用率が Terra・Sol より高い場合は Luna max が推奨される。その場合、#54 の遅延問題が残る。
現在の route ルールは所要時間を考慮していない。

## 見直しを始める条件

- impl×M または impl×L のいずれかの cell で、Terra と Sol の `durationMs` 付き記録が各 5 件以上に達したとき。
- `delegation review` は `kind×size` の cell ごとに 5 件から採用率を算出するため、cell 単位でカウントする。
- `durationMs` は、foreground の Bash 起動の `codex exec` に実測で付く。自前で閉じる `delegation launch`・`delegation offload`・`reviewer-casm-run.ts` の行にも実測で付く。背景の Bash で起動した `codex exec` は通知を受けた時刻で測り、`durationBasis: notified` を付けて中央値から外す。数えるのは `durationBasis` の無い `durationMs` 付きの記録だけである。`record --manual` の記録には付かないためカウント対象外とする。
- 比較時は、カウントした期間に `delegation review --since` を合わせる。
- Luna max は改訂で M・L の試行候補から除外したため記録が増えにくい。見直し時点で存在する記録で比較する。
- M・L の effort 比較は対象外とする。Sol の effort は impl×S の「試す effort」の記録がそろってから S について見直す。

## 決めること

- 所要時間をルール 1 の比較に組み込むか、ルール 1 の後に別ルールとして追加するか。
- kind ごとに許容する待ち時間を設定するか。
- 記録結果に基づき Terra と Sol の順序を入れ替えるか。
