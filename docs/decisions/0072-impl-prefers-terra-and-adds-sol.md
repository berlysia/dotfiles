# ADR-0072: 実装の委譲では Terra を先に勧め、Sol を委譲先に加える

impl と mechanical の委譲では、Codex の委譲先を Terra、Sol、Luna max の順に勧め、gpt-6.1-sol（Sol）を委譲先に加える。impl の委譲で Luna max が 35 分を超え、ユーザーが実装は Terra に、Sol も候補に、と求めたからである。所要時間を判断に入れることは決めない。

## Status

accepted (2026-11-06)

## Context

新規にした理由: 委譲先のテーブルと順序は ADR-0056 が決めたが、この決定を ADR-0056 の改訂として書くと、改訂 1 件の行数の上限を超える。ADR-E9 に従い、この部分を分けた。

2026-11-06、impl の委譲で route が Luna max を勧め、1 回の委譲が 35 分を超えた。ユーザーは、実装は遅いため Terra に任せたい、Sol も候補に入れてよい、と述べた。review の Luna max は 1 回 3〜10 分であり、問題にされていない。

ADR-0062 の K2 は、research・impl・review・draft で Luna max を先にした。現行のコードは、全 kind で Luna max → Terra の 1 本の順だった。ADR-0062 K2 と ADR-0056 が書いた mechanical・triage の OpenCode 先の順は、コードに残っていなかった。

試す候補は規模 S にしか出ない（ADR-0055 の K6）。記録がないと同数で順の先の委譲先が選ばれ、それが推奨と同じなら行が消える。Terra を先にすると、そのままでは Sol が試す候補に出ない。

## Decision

- **K1: 委譲先に `codex Sol` を加える。**
  - 記録の条件は harness `codex-cli`、model `gpt-6.1-sol`、effort `high` で、試す effort は `medium` とする。high は Terra に合わせた仮の値であり、記録の根拠はない。
  - Terra と同じく外へ送る委譲先にはカウントせず、review にも使わない。ADR-0061 の外部送信の判定は、学習・保持の前提で扱う OpenCode の行だけが対象である。
- **K2: 委譲先の順序を kind で分ける。**
  - impl と mechanical は Terra → Sol → Luna max → Sarashina（規模 S だけ）→ OpenCode Go とする。
  - それ以外の kind は Luna max → Terra → Sarashina → OpenCode Go のままで、Sol は入れない。research・review・draft・triage の出力は変えない。
  - この順序は、ルール 1 の同率、ルール 2、試す候補、失敗時の次点、Codex から呼んだときのルール 3 のすべてで使う。
  - ADR-0062 の K2 のうち impl・mechanical の順序と、ADR-0056 の mechanical の順を、この ADR で上書きする。
- **K3: impl と mechanical では、規模 M と L でも試す候補を出す。**
  - 候補は Terra と Sol だけで、`kind×size` の直近 60 日の記録が 5 件未満、Codex の両方の枠が under のときに限る。ADR-0055 の K6 の「規模 S」の条件を、この範囲で外す。
  - Luna max は impl に遅いとされたため、M・L の候補にしない。Sarashina と OpenCode Go も、ADR-0057 が却下した「規模 L に何でも出る」を避けるために、M・L の候補にしない。
- **K4: impl と mechanical では、推奨の委譲先を候補から外してから試す候補を選ぶ。**
  - 推奨が sonnet か待機なら何も外さない。
  - ほかの kind は従来どおり、選んでから推奨と同じなら破棄する。依頼の外の kind の出力を変えないためである。
- ルール 1 は採用率で選ぶため、impl で Luna max の採用率が Terra と Sol より高ければ Luna max を勧める。これは受け入れる。

### 決定しないこと

- 所要時間を route の判断に入れるかと、見直しを始める条件は、`docs/plans/delegation-duration-in-route.md` で決める。
- Sol の effort と、Terra と Sol の順は、記録がそろってから同じ文書の手順で見直す。

## 却下した代替案

- **全 kind で Terra を Luna max より先にする**: review と research の推奨も Terra に変わる。ユーザーは Luna max を先にと述べていた（ADR-0062）。
- **委譲先ごとの所要時間の中央値と、kind ごとの待てる時間で推奨を選ぶ**: Sol の記録が 0 件であり、現在の記録では選べない。
- **推奨先を外すルールを全 kind に広げる**: 依頼の外の kind の試す候補が変わる。

## Consequences

- この決定は速さの問題を解決しない。ルール 1 で Luna max が選ばれれば遅さは残る。
- Luna max の impl・mechanical の M・L の記録は増えにくくなる。
- route の出力の形（`delegation route v1` の先頭行と各行）は変わらない。台帳の形も変わらない。

## References

- ADR-0055: 委譲の結果を台帳に記録し、枠のペースと記録から委譲先を勧める
- ADR-0056: Codex の委譲先を Terra と Luna max に分け、どちらも明示のモデルで起動する
- ADR-0057: route の先読みと週枠の余り
- ADR-0061: 外部へ送る委譲を Task 単位で判断する
- ADR-0062: Luna max を優先し Codex の週枠の余りを使う
- `docs/plans/delegation-duration-in-route.md`
