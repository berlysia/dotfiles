# ADR-0068: 解約した z.ai を ai-usage・delegation と周辺から消す

z.ai を解約したため、ai-usage の provider、delegation の委譲先と窓、起動コマンド、鍵、opencode 隔離の通信許可から zai を削除し、互換層は設けない。保存済み認証が残るとすべての opencode 委譲が停止するため、配置直後に logout する。他端末の後始末と opencode.jsonc のコメント修正は本決定に含めない。

## Status

accepted (2026-11-04)

ADR-0066 の K1（provider の ID を `zai`、委譲先の名前を `zai-glm` にする）を置き換える。ADR-0066 の残りの決定（ai-usage の既定を人間向け表示にする）は変更しない。

## Context

2026-11-04、ユーザーは z.ai のサブスクを解約し、次のように指示した。

> 「z.ai のサブスクは切ったので消して良いよ」
> 「本体とdelegationからも消しといて」

usage-line の Mod からは、先に PR berlysia/dotfiles-archive#571 で zai を削除した。残存箇所は次のとおりだった。

- ai-usage の provider
- delegation の委譲先と窓
- 起動コマンドの `claude-zai` と `zai-usage`
- `~/.env.1password` の `ZAI_API_KEY`
- テスト用の opencode 隔離の通信許可

周辺の 3 点（`claude-zai`、`ZAI_API_KEY`、通信許可）も削除するか確認したところ、ユーザーは「全部消す」を選択した。

新規 ADR とした理由: 解約により「z.ai の枠が使える」という前提が覆る。この前提に立つのは ADR-0056、ADR-0061、ADR-0065、ADR-0066、ADR-0067 である。削除範囲はこれらにまたがり、いずれの ADR も扱っていない認証と鍵の後始末を含む。

削除前に次の事実を確認した。

- この端末の opencode の auth.json と opencode.db の双方に `zai-coding-plan` の認証が保存されていた。offload は双方の名前を合わせて判定し、許可外の名前があると opencode-go と Sarashina を含むすべての委譲を起動前に停止させる。
- `~/.env.1password` のテンプレートの中身は `ZAI_API_KEY` の 1 行のみだった。
- offload は opencode.jsonc の hash を検証記録（`verified.json`）と照合し、不一致であれば全モデルの委譲を拒否する。
- 台帳には GLM のモデル名 `zai-coding-plan/glm-5.3` を持つ opencode の行が 4 行ある。

## Decision

- **K1: zai 固有のコード、ファイル、テスト記述を削除し、互換層は設けない。**
  ai-usage は zai を未知の provider として扱い、終了コード 2 で拒否する（ADR-0058 の「未知の引数は 2 を返す」契約を維持する）。削除したファイルの配置先は `home/.chezmoiremove` に記載する。
- **K2: 古いセッションは再起動で復旧する。**
  PR berlysia/dotfiles-archive#571 より前に起動したセッションの usage-line Mod は `ai-usage … zai …` を呼び出す。削除の配置後は終了コード 2 となり、共有の試行時刻を先に書き込むため、他のセッションの取得も停止しうる。ai-usage 側で未知の名前を受け付ける案は K1 の契約を変えるため採用しない。
- **K3: 台帳と `KNOWN_MODELS` の GLM の行は残す。**
  台帳は追記専用の記録であり書き換えない（ADR-0055）。`KNOWN_MODELS` から削除すると過去の 4 行が `delegation review` で `m-<sha6>` 表示となり、何の行か判別できなくなる。
- **K4: 過去の ADR は書き換えず、本 ADR で ADR-0066 の K1 を置き換える。**
  現行の挙動を記した文書（model-offloading スキルと llm-gateway-sessions.md）は修正する。
- **K5: 秘密情報を漏洩させないことを検証するテストは残す。**
  `buildChildEnv`、`collectAuthInputs`、`OFFLOAD_WORLD_ENV_KEYS` のテストは、`ZAI_API_KEY` を子プロセスへ渡さない・読まないことを検証する。`buildChildEnv` のテストには `ZAI_CODING_API_KEY` も追加した。zai を単なるモデル名例として使っていたテストは opencode-go のモデル名へ差し替えた。usage-line の互換テスト 2 件（zai を含む古い共有ファイルを表示しない）も残す。
- **K6: 保存済み認証は、配置直後に `opencode auth logout zai-coding-plan` で削除する。**
  削除されたことは auth.json と opencode.db の双方で確認する。offload が許可外の認証で停止する仕組みは安全側に倒れるため変更しない。
- **K7: `~/.env.1password` はテンプレートごと削除し、`.chezmoiremove` に記載する。**
  `ope -g` はこのファイルがなくても `~/.env.1password.local` のみで動作する。
- **K8: 本作業で完了扱いとするのは作業した端末のみとする。**
  他端末で実施する手順は `docs/plans/zai-removal-other-machines.md` に記載した。
- **K9: opencode.jsonc は変更しない。**
  zai の記述はコメント 1 行のみだが、修正すると hash が変わり、再検証するまで opencode 委譲が停止する。再検証は時間を要し外部送信を伴うため、次回再検証時に修正する。

### 決定しないこと

- 他端末の後始末。各端末で `docs/plans/zai-removal-other-machines.md` の手順を実施する。
- opencode.jsonc のコメント修正。次回 opencode の再検証時に修正する。
- 1Password に保存した z.ai の項目そのものの削除。

## 却下した代替案

- **一覧から外すだけにする**（providers/zai.ts、`claude-zai`、`zai-usage` を残す）:
  `zai-usage` は ai-usage に拒否されて終了コード 2 で終了するようになる。使えない鍵とコマンドが残り、ユーザーの「全部消す」に反する。
- **provider を設定ファイルで宣言し、3 つのツールが同じ一覧を読む**（ai-usage、delegation、usage-line）:
  provider ごとに取得方法、窓の数、委譲先対応が異なり、共有できるのは名前のみになる。今回の削除手段としては採用せず、別の保守改善として対象外とした。
- **ai-usage で未知の provider 名を受け付けて無視する**:
  古いセッションの失敗は防げるが、ADR-0058 の引数契約に反する。

## Consequences

- PR berlysia/dotfiles-archive#571 より前に起動したセッションは、配置後に ai-usage を終了コード 2 で呼び出し続ける。そのセッションを再起動するまで、他セッションの取得も停止しうる。
- 他端末は、その端末で手順を実施するまで完了しない。認証が残った端末では、offload が停止する際に `recovery: opencode auth logout zai-coding-plan` の行を出力する。
- `--exclude zai` と `--exclude zai-glm` は未知の名前として終了コード 2 を返す。
- route の「記録」欄には過去の GLM の行がモデル名付きで表示される。推奨、候補、窓の行には表示されない。
- opencode.jsonc のコメントに `zai-coding-plan` の例が残る（K9）。
