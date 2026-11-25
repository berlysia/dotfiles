# ADR-0066: provider ID を zai にし、ai-usage の既定を人間向けの表示にする

## Status

accepted (2026-11-03)

## Context

`ai-usage` と `delegation` の provider ID `opencode` は、実際には Z.ai Coding Plan の枠を指していた。一方で opencode は委譲を実行するハーネス名でもある。OpenCode Go を追加した（ADR-0065）ことで、同じ語が複数の意味を持つ点が問題となった。ユーザーは次のとおり求めた。

> 「プロバイダ名とモデル名とハーネス名をちゃんと区別したいわけだ」

> 「ついでにCLIのデフォルト表示を --human 相当にしといて」

`--exclude` については、ユーザーが「excludeが利く対象が自由すぎないか？」と指摘した。この一覧は provider 名と委譲先名を同一引数で受け付けており、`opencode` と `sarashina` は双方に同じ名前を使用していた。

## Decision

- **K1: provider の ID は `zai`、Z.ai の委譲先名は `zai-glm` とする。**
  表示名は route が `z.ai`、statusline が `zai`、`ai-usage` が `Z.ai` とする。モデル名 `zai-coding-plan/glm-5.3` は opencode 側の名称のため変更しない。
- **K2: `--exclude` は 1 つのまま維持し、provider 名と委譲先名を重複させない。**
  Sarashina の委譲先も `sarashina-mini` とし、provider は `sarashina` のままにする。名前を見れば provider 単位で除外するのか、特定の委譲先のみを除外するのかが判別できる。同じ provider に 2 つ目のモデルを追加しても名前を変更せずに済む。`--exclude-provider` と `--exclude-destination` に分離する案は却下した。名前が重複しなければ利点がなく、呼び出し側とスキルの変更が増えるためである。
- **K3: 互換用の別名は設けない。**
  `ai-usage opencode` と `--exclude opencode` は終了コード 2 を返す。呼び出し元はこのリポジトリ内に閉じており、同一の `apply` で一括配置される。
- **K4: `opencode` はハーネス、`opencode/...` の無料モデル、OpenCode Go、opencode の DB 読み取り処理にのみ残す。**
- **K5: `ai-usage` の既定出力を人間向け表示にする。**
  JSON 出力は `--json` とし、従来の payload と envelope を出力する。`--summary` は従来の JSON のままとし、リポジトリ内の呼び出し元はいずれもこれを使用する。`--human` は導入直後で呼び出し元がないため削除した。

委譲の台帳は移行しない。記録は harness と model のみを持ち、provider も委譲先名も保持していないためである。

## Consequences

- 配置前から稼働しているセッションでは、古い Mod の `ai-usage codex opencode cursor --summary` が終了コード 2 になる。再起動するまで statusline に外部枠が表示されない。
- `claude-usage`、`codex-usage`、`cursor-usage`、`zai-usage` も既定出力が人間向けになる。JSON を前提に手動で組んだパイプには `--json` の指定が必要である。
- 過去の ADR に記載された `oc` と `opencode` は経緯の記録であるため書き換えない。
