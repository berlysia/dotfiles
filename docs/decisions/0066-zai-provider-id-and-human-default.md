# ADR-0066: provider ID を zai にし、ai-usage の既定を人間向けの表示にする

## Status

accepted (2026-11-03)

## Context

`ai-usage` と `delegation` の provider ID `opencode` は、実際には Z.ai Coding Plan の枠を指していた。
一方で opencode は委譲を実行するハーネスの名前でもある。
OpenCode Go を加えた（ADR-0065）ことで、同じ語が複数の意味を持つことが問題になった。
利用者は次のように求めた。

> 「プロバイダ名とモデル名とハーネス名をちゃんと区別したいわけだ」

> 「ついでにCLIのデフォルト表示を --human 相当にしといて」

`--exclude` については、利用者が「excludeが利く対象が自由すぎないか？」と指摘した。
この一覧は provider 名と委譲先の名前を同じ引数で受け付けており、`opencode` と `sarashina` は両方に同じ名前を使っていた。

## Decision

- **K1: provider の ID は `zai`、Z.ai の委譲先の名前は `zai-glm` とする。**
  表示は route が `z.ai`、statusline が `zai`、`ai-usage` が `Z.ai` である。
  モデル名 `zai-coding-plan/glm-5.3` は opencode 側の名前なので変えない。
- **K2: `--exclude` は 1 つのまま、provider 名と委譲先の名前を重ねない。**
  Sarashina の委譲先も `sarashina-mini` にし、provider は `sarashina` のままにする。
  名前を見れば、provider ごと外すのか 1 つの委譲先だけを外すのかが分かる。
  同じ provider に 2 つ目のモデルを足しても、名前を変えずに済む。
  `--exclude-provider` と `--exclude-destination` に分ける案は却下した。
  名前が重ならなければ得るものがなく、呼び出しと skill の変更が増えるからである。
- **K3: 互換の別名を置かない。**
  `ai-usage opencode` と `--exclude opencode` は終了コード 2 になる。
  呼び出し元はこのリポジトリの中だけで、同じ apply で配置される。
- **K4: `opencode` は、ハーネス、`opencode/...` の無料モデル、OpenCode Go、opencode の DB を読む処理にだけ残す。**
- **K5: `ai-usage` の既定を人間向けの表示にする。**
  JSON は `--json` で、従来の payload と envelope を出す。
  `--summary` は従来の JSON のままで、repo の中の呼び出し元はどちらもこれを使う。
  `--human` は入ったばかりで呼び出し元がないので消した。

委譲の台帳は移行しない。
記録は harness と model だけを持ち、provider も委譲先の名前も持たないからである。

## Consequences

- 配置前から動いているセッションでは、古い Mod の `ai-usage codex opencode cursor --summary` が終了コード 2 になる。再起動まで statusline の外部の枠が出ない。
- `claude-usage`、`codex-usage`、`cursor-usage`、`zai-usage` も既定が人間向けになる。JSON を前提に手で組んだパイプには `--json` が要る。
- 過去の ADR の `oc` と `opencode` は経緯の記録なので書き換えない。
