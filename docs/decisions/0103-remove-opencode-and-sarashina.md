# ADR-0103: OpenCode と Sarashina を委譲先と使用量の表示から外す

ユーザーの指示により、OpenCode（Go の有料モデルと free モデル）と Sarashina を delegation の委譲先、ai-usage の provider、Mods の表示から外す。外部へ送る委譲先がなくなるため、外部送信の区分と、opencode を閉じ込めて起動する入口も撤去する。opencode 本体のインストールと agent の検出は残し、計画テンプレートの外部送信の欄は今回決めない。

## Status

accepted (2026-12-02)

ADR-0061、ADR-0065、ADR-0067、ADR-0071、ADR-0074 の決定と、ADR-0056 の「Sarashina を委譲先に加える」の決定を置き換える。

## Context

2026-12-02、ユーザーは次のように指示した。

> 「delegationおよびからai-usage、Modsの表示からopencode関係のモデルをフリーのものも含めて全面削除して。ついでにsarashinaも消していい」

続く確認でユーザーは、使われなくなるコードも消すこと、delegation の外にある OpenCode の記述は文書だけを消し、opencode 本体のインストールと環境変数による agent の検出は残すことを選んだ。

削除前の delegation では、外部へ送る委譲先は opencode-go の 4 件、opencode free の 2 件、Sarashina の 1 件だけで、codex の 3 件はどれも外部へ送らなかった。外部送信の区分（ADR-0061）と、opencode を閉じ込めて起動する入口（ADR-0065、ADR-0071、ADR-0074）は、これらの委譲先のためにだけ存在した。

## Decision

- **K1: OpenCode と Sarashina の委譲先、ai-usage の provider、usage-line の表示を削除する。** `ai-usage` は両者の名前を未知の provider として拒否する。`delegation route --exclude` も両者の名前を不正な値として拒否する。
- **K2: 外部送信の区分（`--exposure`）と `delegation offload` を撤去する。** `delegation route --exposure` は他の未知フラグと同じく読み飛ばす。`delegation offload` は未知のサブコマンドとして拒否する。
- **K3: 台帳の既存の opencode 行は書き換えない。** 新しい記録では opencode を捕捉しない。既存の行は harness を判別できない行として読み、推奨の計算には使わない。
- **K4: casm launch の秘密検査とその規則は残す。** 規則にある opencode の設定と認証の置き場の名前も残す。
- **K5: `~/.config/opencode/opencode.jsonc` は、セッション共有を止める設定と自動更新を止める設定だけを残して管理を続ける。** 手で起動した opencode でもこの 2 つを止めたままにするためである。plugin の依存だけを持っていた `package.json` も消す。opencode の認証は消さない。

### 決定しないこと

- 計画テンプレートの外部送信の欄と、その欄を読む workflow-gate の判定。消費者がいなくなったため、`git show 6627a369c:docs/plans/external-send-field-retirement.md` に残件として記録した。
- casm の opencode 起動。casm は opencode を起動できるが、閉じ込めがないため文書では案内しない。

## 却下した代替案

- 委譲先の行と表示だけを消し、外部送信の入口と区分を残す: 誰も呼ばない入口と区分の分岐が保守の対象として残る。

## Consequences

- 他の端末では、apply までのあいだ opencode が削除済みの入口を前提とする plugin を読み込む。apply で plugin は消える。
- 旧 dashboard DB を移行するとき、OpenCode Go の行は移行しない。
- `~/.config/opencode` の `node_modules` などは配置先に残る。
