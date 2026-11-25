# ADR-0062: Luna max を優先し Codex の週枠の余りを使う

## Status

accepted (2026-10-30)

K2 の impl・mechanical の委譲先順序は Terra 優先に変更した（[ADR-0072](0072-impl-prefers-terra-and-adds-sol.md)）。

## Context

2026-10-30、ユーザーは Luna max を先に使い、sonnet の推奨を Codex の枠を使う方向に調整したいと述べた。

ADR-0056 は、research・impl・review・draft の委譲先を Terra、Luna max、OpenCode、Sarashina の順にしていた。mechanical・triage の順は OpenCode、Luna max、Terra、Sarashina のままである。ルール 2 は `externalOrder` の順に外部委譲先を調べ、5 時間枠と週枠が `under` の最初の候補を選ぶ。Terra と Luna max は Codex の同じ枠を使うため、Terra が先の kind ではルール 2 も Terra を選ぶ。同じ順序はルール 1 の同率判定、試す候補の同数判定、週枠の余りを表示する委譲先にも使用される。

ルール 2 は Claude の週枠が `ahead` または `exhausted` の際に動作する。両方の枠が `under` の外部候補を選べない場合は sonnet を推奨していた。Codex は 5 時間枠が `under` でも、週枠が `ahead` の場合は選ばれなかった。ADR-0057 K1 は外部の週枠が `under` の場合に限って委譲を許可していた。

ADR-0057 K3 は週枠の余りを「試す候補」のみに表示し、推奨先は変更しないと定めていた。同 ADR K6 は既存の出力行を保持し、新しい行を追加すると定めていた。`model-offloading.md` は route の推奨に従うよう定めている。

## Decision

本 ADR は ADR-0056 の委譲先順序と、ADR-0057 K1、K3、K6 の決定を次のとおり上書きする。ADR-0056 と ADR-0057 の本文は変更しない。

- **K1: 推奨先を変更する。**
  文言のみを変更するのではなく、route が推奨する委譲先を実際に変更する。
- **K2: Luna max を先頭にする。**
  research・impl・review・draft の委譲先を Luna max、Terra、OpenCode、Sarashina の順にする。mechanical・triage の順は OpenCode、Luna max、Terra、Sarashina のまま維持する。Sarashina の size S 条件と `usable` による絞り込みは変更しない。同じ順序はルール 1 の同率判定、試す候補の同数判定、週枠の余りに表示する委譲先にも使用する。
- **K3: ルール 2 の最初の探索を維持する。**
  Claude の週枠が `ahead` または `exhausted` で、ルール 0 とルール 1 が候補を返さない場合、従来の順序で外部候補を調べる。両方の枠が `under` の最初の利用可能な委譲先を選ぶ。1 周目で OpenCode や Sarashina が選ばれる条件は変更しない。
- **K4: ルール 2 に Codex 専用の 2 周目を設ける。**
  1 周目に候補がない場合、利用可能な Codex 委譲先を `externalOrder` の順に調べる。Codex の 5 時間枠が `under` で週枠が `ahead` の場合、最初の Codex 委譲先を選ぶ。Codex の 5 時間枠が `ahead`、`exhausted`、`unknown` の場合、または週枠が `exhausted`、`unknown` の場合は選ばない。OpenCode と Sarashina はこの 2 周目の候補に含めない。
- **K5: ルール 2 の行に実際の枠の状態を出力する。**
  ルール 2 の理由には Claude の週枠の状態として `ahead` または `exhausted` を出力する。2 周目で Codex を選んだ行には `codex 5h=under week=ahead` を付与する。sonnet に戻る行には、利用可能な外部 provider ごとに 1 度ずつ 5 時間枠と週枠の状態を出力する。`usable` で除外された委譲先の状態は行に含めない。`delegation route v1` の先頭行と、1 周目の理由の形式は維持する。
- **K6: Claude の週枠の余りで Codex を推奨する。**
  ルール 0、ルール 1、ルール 2 が候補を返さず、Codex の両方の枠が `under` の場合に適用する。Codex の週枠の余りが 25pt 以上であれば、最初の利用可能な Codex 委譲先を推奨する。このルールはすべての kind に適用し、余りの値は切り捨てた整数で行に出力する。余りが null の場合、または Codex のいずれかの枠が `under` でない場合は適用しない。`surplusPoints` と `SURPLUS_MIN_POINTS` を使用し、新しい閾値は設けない。余りは `(100 − 使用率) × (1 − リセットまでの残り時間 ÷ 週の長さ)` で算出する。週の長さには `ai-usage` が返す値を使用する。余りのルールはルール 3 の sonnet の直前に配置し、ルール 3 の表示は変更しない。この決定は ADR-0063 により上書きされた。
- **K7: 週枠 `under` の回答と `unknown` の扱いを分ける。**
  ユーザーは Claude の週枠が `under` の場合について「週枠の余りがあれば Codex」と回答した。Claude の週枠が `unknown` の場合も同じ条件を適用する判断は、この回答からの推論である。`unknown` で Codex を推奨するのは、ルール 2 が `ahead` と `exhausted` の場合のみ動作するためである。それ以外の場合、Claude の週枠は `under` または `unknown` である。
- **K8: 出力と計測の扱いを維持する。**
  `推奨:` 行をパースするプログラムはないため、ルール 2 の行のみ形式を変更する。試す候補の週枠の余りは、推奨と同じ Codex provider を指す行を重複出力しない。探索の行は推奨と同じ委譲先を指す場合のみ抑制し、同じ provider の別の委譲先は残す。「先読み」と「記録では劣る」の条件はルール 2 と同じにするが、余りのルールには付けない。`model-offloading.md` は変更せず、枠の減り方の計測を待たずに順序を変更する。

## 却下した代替案

- 推奨先を sonnet のままにして文言のみ Codex を使うよう促す案は採用しない。route の利用側は推奨先を実行するため、sonnet のままでは Codex の枠を使わない。
- provider ごとの枠の減り方や週末の残量を比較し、最も早く枠が尽きる provider を選ぶ白紙案は採用しない。provider 間で比較する数値を用意する変更が必要になり、今回の要件を満たすまでの変更範囲が広がる。
- 余りのルールでルール 3 を置き換える案は採用しない。余りがない場合や Codex の枠が `under` でない場合にも、既定の sonnet 推奨を残すためである。
- 2 周目にすべての外部 provider を含める案は採用しない。mechanical と triage では OpenCode の週枠が `ahead` の場合、Codex より先に OpenCode が選ばれてしまう。
- Claude の週枠が `under` の場合に、余りの条件を設けず常に Codex を優先する案は採用しない。ユーザーは週枠の余りを条件にする案を選んだ。

## Consequences

- K1 により、外部の週枠が `under` の場合のみ委譲する ADR-0057 K1 の条件を、Codex に限り 5 時間枠が `under` であれば週枠 `ahead` でも委譲する条件に拡張する。
- K6 により、週枠の余りは試す候補のみに使い推奨先を変更しない ADR-0057 K3 の決定を変更する。
- K5 により、行を追加するのみで既存行の形式を変更しない ADR-0057 K6 の決定を、ルール 2 の行に限って変更する。
- Terra より Luna max が先に選ばれるため、Terra の記録が増える速度は低下する。
- Luna max と Terra の 1 回あたりの Codex 枠消費量は測定していない。Luna max の出力が長い場合、Luna max を優先することで枠を早く消費する可能性がある。
- 週枠が `ahead` の Codex を選ぶため、リセット前に Codex の週枠を使い切る可能性がある。
- Claude の週枠が `exhausted` で、利用可能な外部候補がなければ sonnet の推奨に戻る。
- 週枠の余りは週の前半に小さく算出される。Codex の両方の枠が `under` でも、余りが 25pt 未満であれば sonnet が推奨される。
- Claude の週枠が `unknown` の場合も余りのルールを適用する判断は、ユーザーの回答から広げた計画上の推論である。
- route の変更は配布後から有効になる。
- 今回の実装範囲では配布と実機確認を行わない。

## References

- `docs/decisions/0056-codex-delegation-destinations.md`
- `docs/decisions/0057-route-lookahead-and-surplus.md`
- `docs/plans/delegation-ledger-followups.md`
- `home/dot_local/share/delegation/route.ts`
- `home/dot_local/share/delegation/pace.ts`
- `home/dot_local/share/delegation/constants.ts`
