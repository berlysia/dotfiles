# 実装の委譲で所要時間を route の判断に入れる

ADR-0056 の改訂（2026-11-06、Sol を加え impl・mechanical の順を Terra 先にする）で、次の課題に回したもの。

## 課題

2026-11-06、impl の委譲で Luna max が 35 分を超えた（feedback #54）。改訂後の route は、impl と mechanical で順序によって決まる推奨を Terra にする。
ただし規則 1 は採用率で選ぶので、Luna max の impl の採用率が Terra と Sol より高ければ Luna max を勧める。その場合は #54 の遅さが残る。
route の規則は所要時間を使っていない。

## 見直しを始める条件

- impl×M か impl×L のどちらかの cell で、Terra と Sol の `durationMs` 付きの記録が各 5 件以上になったとき
- `delegation review` は `kind×size` の cell ごとに 5 件から採用率を出すので、cell 単位で数える
- `durationMs` は Bash から起動した `codex exec` の記録に自動で付く。`record --manual` の記録には付かないので数えない
- 比べるときは、数えた期間に `delegation review --since` を合わせる
- Luna max は改訂で M・L の試す候補から外したので、記録が増えにくい。そのときある記録で比べる
- M・L の effort の比較は対象にしない。Sol の effort は impl×S の「試す effort」の記録がそろってから、S について見直す

## 決めること

- 所要時間を規則 1 の比較に入れるか、規則 1 の後に別の規則として足すか
- kind ごとに待てる時間を決めるか
- Terra と Sol の順序を、記録で入れ替えるか
