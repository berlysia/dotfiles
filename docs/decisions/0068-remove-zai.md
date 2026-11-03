# ADR-0068: 解約した z.ai を ai-usage・delegation と周辺から消す

z.ai を解約したので、ai-usage の provider、delegation の委譲先と窓、起動コマンド、鍵、opencode 隔離の通信許可から zai を消し、互換の層は作らない。保存済みの認証が残るとすべての opencode の委譲が止まるので、配置の直後に logout する。ほかの端末の後始末と、opencode.jsonc のコメントの修正はこの決定に含めない。

## Status

accepted (2026-11-04)

ADR-0066 の K1（provider の ID を `zai`、委譲先の名前を `zai-glm` にする）を置き換える。
ADR-0066 の残りの決定（ai-usage の既定を人間向けの表示にする）は変わらない。

## Context

2026-11-04、利用者は z.ai のサブスクを解約し、次のように書いた。

> 「z.ai のサブスクは切ったので消して良いよ」
> 「本体とdelegationからも消しといて」

usage-line の Mod からは、先に PR #571 で zai を消した。
残りは次の場所にあった。

- ai-usage の provider
- delegation の委譲先と窓
- 起動コマンドの `claude-zai` と `zai-usage`
- `~/.env.1password` の `ZAI_API_KEY`
- テスト用の opencode 隔離の通信許可

周辺の 3 つ（`claude-zai`、`ZAI_API_KEY`、通信許可）を消すかを尋ねると、利用者は「全部消す」を選んだ。

新規にした理由: 解約は、z.ai の枠が使えるという前提を覆す。この前提に立つのは ADR-0056、ADR-0061、ADR-0065、ADR-0066、ADR-0067 である。消す範囲はこれらにまたがり、どの ADR も扱っていない認証と鍵の後始末を含む。

消す前に、次のことを確かめた。

- この端末の opencode の auth.json と opencode.db の両方に、`zai-coding-plan` の認証が保存されていた。offload は両方の名前を合わせて判定し、許可外の名前があると、opencode-go と Sarashina を含むすべての委譲を起動前に止める。
- `~/.env.1password` のテンプレートの中身は、`ZAI_API_KEY` の 1 行だけだった。
- offload は opencode.jsonc の hash を検証の記録（`verified.json`）と照合し、違えば全モデルの委譲を拒否する。
- 台帳には、GLM のモデル名 `zai-coding-plan/glm-5.3` を持つ opencode の行が 4 行ある。

## Decision

- **K1: zai 固有のコード、ファイル、テストの記述を消し、互換の層は作らない。**
  ai-usage は zai を未知の provider として扱い、終了コード 2 で拒否する（ADR-0058 の、未知の引数は 2 にする契約のまま）。
  消したファイルの配置先は `home/.chezmoiremove` に書く。
- **K2: 古いセッションは再起動で直す。**
  PR #571 より前に起動したセッションの usage-line Mod は、`ai-usage … zai …` を呼ぶ。
  削除の配置の後は終了コード 2 になり、共有の試行時刻を先に書くので、ほかのセッションの取得も止まりうる。
  ai-usage 側で未知の名前を受け付ける案は、K1 の契約を変えるので採らない。
- **K3: 台帳と `KNOWN_MODELS` の GLM の行は残す。**
  台帳は追記だけの記録で、書き換えない（ADR-0055）。
  `KNOWN_MODELS` から消すと、過去の 4 行が `delegation review` で `m-<sha6>` の表示になり、何の行か読めなくなる。
- **K4: ADR は書き換えず、この ADR で ADR-0066 の K1 を置き換える。**
  今の挙動を書いた文書は直す。model-offloading の skill と llm-gateway-sessions.md である。
- **K5: 秘密を漏らさないことを確かめるテストは残す。**
  `buildChildEnv`、`collectAuthInputs`、`OFFLOAD_WORLD_ENV_KEYS` のテストは、`ZAI_API_KEY` を子プロセスへ渡さない・読まないことを確かめる。
  `buildChildEnv` のテストには `ZAI_CODING_API_KEY` も足した。
  zai をただのモデル名の例として使っていたテストは、opencode-go のモデル名に替えた。
  usage-line の互換テスト 2 件（zai を含む古い共有ファイルを表示しない）も残す。
- **K6: 保存済みの認証は、配置の直後に `opencode auth logout zai-coding-plan` で消す。**
  消えたことは auth.json と opencode.db の両方で確かめる。
  offload が許可外の認証で止まる仕組みは、安全側に倒れるので変えない。
- **K7: `~/.env.1password` はテンプレートごと消し、`.chezmoiremove` に書く。**
  `ope -g` は、このファイルが無くても `~/.env.1password.local` だけで動く。
- **K8: この作業で完了にできるのは、作業した端末だけとする。**
  ほかの端末で行う手順は `docs/plans/zai-removal-other-machines.md` に書いた。
- **K9: opencode.jsonc は変えない。**
  zai の記述はコメントの 1 行だけで、直すと hash が変わり、検証をやり直すまで opencode の委譲が止まる。
  検証のやり直しは時間がかかり外部へ送信するので、次に検証をやり直すときに直す。

### 決定しないこと

- ほかの端末の後始末。その端末で `docs/plans/zai-removal-other-machines.md` の手順を行う。
- opencode.jsonc のコメントの修正。次に opencode の検証をやり直すときに直す。
- 1Password に保存した z.ai の項目そのものの削除。

## 却下した代替案

- **一覧から外すだけにする**（providers/zai.ts、`claude-zai`、`zai-usage` を残す）:
  `zai-usage` は ai-usage に拒否され、終了コード 2 で終わるようになる。
  使えない鍵とコマンドが残り、利用者の「全部消す」に合わない。
- **provider を設定ファイルで宣言し、3 つの道具が同じ一覧を読む**（ai-usage、delegation、usage-line）:
  provider ごとに取得の方法、窓の数、委譲先の対応が違い、共有できるのは名前だけになる。
  今回の削除の方法としては採らず、別の保守の改善として対象外にした。
- **ai-usage で未知の provider 名を受け付けて無視する**: 古いセッションの失敗は防げるが、ADR-0058 の引数の契約を変える。

## Consequences

- PR #571 より前に起動したセッションは、配置の後に ai-usage を終了コード 2 で呼び続ける。そのセッションを再起動するまで、ほかのセッションの取得も止まりうる。
- ほかの端末は、その端末で手順を行うまで完了しない。認証が残った端末では、offload が止まるときに `recovery: opencode auth logout zai-coding-plan` の行を出す。
- `--exclude zai` と `--exclude zai-glm` は、未知の名前として終了コード 2 になる。
- route の「記録」の欄には、過去の GLM の行がモデル名つきで出る。推奨、候補、窓の行には出ない。
- opencode.jsonc のコメントに `zai-coding-plan` の例が残る（K9）。
