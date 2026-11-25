# ADR-0093: round の基準時刻と reviewer の実行記録を文書単位で管理する

Document Workflow における round の基準時刻（`.round-baseline`）と、Claude 経路の reviewer 実行記録（`reviewer-runs.log`）に文書名を持たせる。Claude 経路の reviewer 依頼にも Codex 経路と同一形式の `workflow-review: {"doc":…,"round":…,"reviewer":…}` 行を含め、`stamp` はその行で対象文書と round が一致する記録のみを集計する。

## Status

accepted (2026-11-24)

## Context

二層モードで `plan-1.md` と `plan-2.md` の同一 round を並行レビューすると、後から実行した `round` が先に進めていた文書の基準時刻を上書きしてしまい、Codex 経路の `sync` が先の文書の reviewer 数を 0 件と誤集計する問題が発生した（dotfiles-feedback #73）。原因は、`.round-baseline` の各行に round 番号と時刻しか記録されず、文書を区別できなかった点にある。

さらにレビューの過程で、Claude 経路の実行記録にも文書名が含まれておらず、`stamp` が別文書向けに起動した reviewer を誤ってカウントしていることが判明した。基準時刻だけを修正する案と、実行記録も文書単位にする案を比較した結果、ユーザーは後者を選択した。

## Decision

### K1: `.round-baseline` に文書名の列を追加する

- 行形式は `<round>\t<ISO 時刻>\t<文書名>` とする。後方互換のため、文書名のない従来の 2 列形式の行は、すべての文書に適用される基準として引き続き読み込む。
- 同一文書に対して 2 列形式と 3 列形式の両方が存在する場合、より新しい時刻を基準に採用する。基準時刻が遅いほど集計対象の記録は絞られるため、安全側（fail-closed）に倒れる。
- タブ・CR・LF を含む文書名は拒否する。TSV の列として書き込むため、制御文字による行の偽造を防ぐ必要がある。また、`round` と `stamp` は対象文書が symlink などの通常ファイル以外である場合も拒否する。

### K2: reviewer の依頼に文書名と round を明記する

- Claude 経路の reviewer 依頼にも、`workflow-cli round` が出力する `workflow-review:` 行を記載する。配置位置は通常の依頼では 1 行目、`executor: codex` の依頼では 6 行目に固定する。記録 hook はこの固定位置のみを参照し、依頼文中に引用された本文から誤って行を拾わないようにする。
- どの文書・round に対するレビューかは reviewer 起動時点でしか確定しない。記録 hook が参照できるのは依頼内容だけであるため、この情報を依頼に載せる。Codex 経路の `message_prefix` と同じ形式を採用することで、両経路の証跡フォーマットを統一できる。
- 行のパースに成功し、`reviewer` が `subagent_type` と一致し、かつ `doc` が現在の wfDir 直下の文書である場合のみ、`<session>\t<slug>\t<ISO>\t<文書名>\t<round>` の 5 列形式で記録する。行が存在するにもかかわらず条件を満たさなかった場合は、hook が理由を返す。

### K3: `stamp` は文書と round が一致する記録のみを集計する（fail-closed）

- 文書名のない従来の 3 列形式の記録は、いずれの文書にも集計しない。配備前から進行中だったレビューについては、reviewer を再起動する必要がある。
- `stamp` は不足している reviewer ごとに、そのまま貼り付けられる `workflow-review:` 行を stderr に出力する。これにより、新たに `round` を打ち直さずに該当 reviewer だけを再起動できる。復旧できない場合は `workflow-cli reset` で workflow dir を退避してやり直す（ADR-0037）。

### K4: 依頼の行は申告ベースとして扱う

依頼に含まれる行は依頼側の申告であり、本文で実際にどの文書・どの版を読ませたかまでは照合しない。この台帳が防ぐのは「起動していない reviewer を起動したと主張すること」および「別文書向けに起動した reviewer を流用して集計すること」である。版の差異の検知は既存の `review-hash` 機構に委ねる。これは Codex 経路と同じ前提である。

### K5: 手順は reference skill に記載する

`rules/workflow.md` は変更しない。ファイルサイズの上限に余裕がないことに加え、`workflow-review:` 行はモデルが `round` や `stamp` の出力から転記して使うため、ルール文書側に行の取得経路を持たせる必要がない。

### 却下した案

- **`.round-baseline` に文書名の列を追加するだけの案**: Codex 経路の不具合は解消するが、Claude 経路で別文書の reviewer が集計される問題が残るため、ユーザーにより却下された。
- **基準時刻を文書ごとのファイル（`.round-baseline.<doc>`）に分割する案**: `workflow-cli reset`（ADR-0037）が退避対象として `.round-baseline` をファイル名で参照しており、分割すると reset 実装およびテストの改修が必要になるため見送った。
