# ADR-0093: round の基準時刻と reviewer の実行記録を文書ごとに持つ

Document Workflow の round の基準時刻（`.round-baseline`）と、Claude の経路の reviewer の実行記録（`reviewer-runs.log`）に、文書名を持たせる。reviewer の依頼には、Codex の経路と同じ `workflow-review: {"doc":…,"round":…,"reviewer":…}` の行を入れ、`stamp` はその行でその文書と round を指した記録だけを数える。

## Status

accepted (2026-11-24)

## Context

二層モードで plan-1.md と plan-2.md の同じ round を並行してレビューすると、後から打った `round` が先の文書の基準時刻をずらし、Codex の経路の `sync` が先の文書の reviewer を 0 件と数えた（dotfiles-feedback #73）。`.round-baseline` の行は round 番号と時刻だけで、文書を区別しなかった。

レビューで、Claude の経路の記録も文書を持たず、`stamp` が別の文書のために起動した reviewer も数えることが分かった。基準時刻だけを直す案と、記録も文書ごとにする案のうち、利用者は後者を選んだ。

## Decision

### K1: `.round-baseline` に文書名の列を足す

- 行は `<round>\t<ISO 時刻>\t<文書名>` にする。文書名の無い前の形式の 2 列の行は、どの文書にも当てはまる基準として読み続ける。
- 同じ文書について 2 列の行と 3 列の行があれば、新しいほうの時刻を基準にする。基準が遅いほど数える記録が減るので、安全な側に倒れる。
- 文書名にタブ、CR、LF を含むものは拒否する。TSV の列に書くので、制御文字で別の行を作れてしまうからである。`round` と `stamp` は、対象の文書が symlink など通常のファイルでないときも拒否する。

### K2: reviewer の依頼に文書と round を書く

- Claude の経路の reviewer の依頼にも、`workflow-cli round` が出す `workflow-review:` の行を入れる。ふつうの依頼では 1 行目、`executor: codex` の依頼では 6 行目に置く。記録の hook はこの位置だけを読む。依頼に貼った文書の本文の中の行を、記録として拾わないためである。
- どの文書と round のレビューかは、reviewer を起動するその時点でしか決まらない。記録の hook は依頼しか見られないので、依頼にその情報を載せる。Codex の経路の `message_prefix` と同じ形なので、2 つの経路で証跡の形が揃う。
- 行が読めて、`reviewer` が `subagent_type` と一致し、`doc` が今の wfDir の直下の文書のときだけ、`<session>\t<slug>\t<ISO>\t<文書名>\t<round>` の 5 列で記録する。行があるのに使えなかったときは、hook が理由を返す。

### K3: `stamp` は文書と round が一致する記録だけを数える（fail-closed）

- 文書名の無い 3 列の記録は、どの文書の分にも数えない。配備の前から進めていたレビューは、reviewer を起動し直す必要がある。
- `stamp` は不足した reviewer ごとに、そのまま貼れる `workflow-review:` の行を stderr に出す。新しい `round` を打たずに起動し直せる。どうしても戻せないときは、`workflow-cli reset` で workflow dir を退避して始め直す（ADR-0037）。

### K4: 依頼の行は申告である

依頼の行は依頼を書く側の申告で、依頼の本文が実際にどの文書を読ませたか、どの版を読ませたかは照合しない。台帳が防ぐのは、起動していない reviewer を起動したと主張することと、別の文書のために起動した reviewer を数えることである。版の違いは今ある `review-hash` の仕組みに任せる。Codex の経路も同じ前提で動いている。

### K5: 手順は reference skill に書く

`rules/workflow.md` は変えない。サイズの上限まで余裕が無く、行はモデルが `round` と `stamp` の出力から写すので、規則の文は行を得る経路にならない。

### 却下した案

- `.round-baseline` に文書名の列を足すだけにする案。Codex の経路の症状は直るが、Claude の経路で別の文書の reviewer が数えられたままになるので、利用者が退けた。
- 基準時刻を文書ごとのファイル（`.round-baseline.<doc>`）に分ける案。`workflow-cli reset`（ADR-0037）が退避の対象として `.round-baseline` を名前で持っており、分けると reset とそのテストも変える必要がある。
