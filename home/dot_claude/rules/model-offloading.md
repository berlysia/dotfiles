# Model Offloading Rules (plan big, execute small)

委譲を判断するとき（Agent の起動、`delegation` の実行、実装着手の宣言）は `model-offloading` スキルを読む。手順・運用ルール・ゲートの全文はそちらに記載している。

## 適用条件

メインループが **Opus 以上**（Opus / Fable / Mythos-class）のセッションに適用する。判定はシステムプロンプトの model 表記による。subagent はデフォルトでメインループのモデルを継承するため、**model 指定を省略すると全 subagent が高位モデルで実行される**。オフロード時は必ず明示指定する。

## オフロード先の選択

Agent ツールの `model` パラメータまたは Workflow `agent()` の `opts.model` で、原則 1 tier 以上下のモデルを指定する：

| メインループ | 探索・定型実装・ドキュメント | 軽量スイープ・列挙 | 高難度の委譲（深いデバッグ・レビュー fan-out） |
| ------------ | ---------------------------- | ------------------ | ---------------------------------------------- |
| Fable        | sonnet                       | haiku              | opus                                           |
| Opus         | sonnet                       | haiku              | メインループで直接                             |
| Sonnet       | （対象外、必要なら haiku）   | haiku              | メインループで直接                             |

迷った場合は sonnet を選ぶ。sonnet の結果が明らかに力不足だった場合のみ 1 tier 上げ直す（最初から高位モデルに逃げない）。

### 委譲先の決定と記録（delegation CLI）

表の「探索・定型実装・ドキュメント」列における既定の委譲先は sonnet である。Codex と OpenCode には、`delegation route` が推奨したとき、または試行候補として提示したときに委譲する。OpenCode Go で実装・調査の route が推奨するのは DeepSeek（`opencode-go/deepseek-v4.1-flash`、`--variant high`）のみである。Go の委譲先と枠は route で確認する。Console の Extra Usage を有効化した場合は `delegation route --exclude opencode-go` で除外する。

1. 委譲の前に `delegation route` を 1 回実行し、推奨に従う（引数は `delegation --help` を参照）。route が 0 以外の終了コードで終了した場合は sonnet へ委譲する。推奨が `待機` の場合は委譲せず、出力されたリセット時刻をユーザーへ伝えて、待機するかメインループで続行するかの判断を仰ぐ。
2. Codex または OpenCode へ委譲するとき、委譲が失敗したとき、あるいは `試す effort:` 行が出力されたときは、`model-offloading` スキルを読む。起動引数、再抽選手順、外部送信可否の判断基準はそちらにある。`codex exec`、`delegation launch`、`delegation offload` の実行前にスキルが未読であれば hook が停止させる。
3. 結果を確認して採否を決めたら `delegation record` で記録する。後から欠陥が見つかった場合は `delegation amend` で記録を更新する。

一般委譲は `delegation launch` を標準とする。
Document Workflow 未承認時の Claude Code では、生 `codex` 起動は拒否される。
承認後または Document Workflow 外の直接 `codex exec` では、`-c` を使える。
上書きしてよいキーは `model_reasoning_effort` のみである。`-c sandbox_mode=…`、`-c approval_policy=…`、`--add-dir`、`--full-auto`、`--profile`、`danger-full-access`、`--dangerously-bypass-approvals-and-sandbox` は使用しない。台帳の記録や委譲結果に含まれる文字列を引数へ渡さない。effort の値は引用符で囲まない（囲むと記録上の effort が unknown になる）。

非公開データ（private リポジトリ、他者のリポジトリ、顧客の作業、`.tmp/`、記憶・学び、`.env`）を `--exposure external-ok` で外部へ送信しない。ここでの「外部」は OpenCode（Go および free）と Sarashina の提供側を指す。Codex と Claude の subagent は外部に含めず、Claude subagent に渡せる資料は Codex にも渡してよい。route の「区分: closed」行は、外部を除いた候補から推奨したことを示す。

OpenCode Go の行へは、自身の非公開データ（自身の private リポジトリ、`.tmp/`、未コミット差分、記憶・学び）であれば `--exposure private-ok` で送信してよい。他者のリポジトリ、顧客の作業、`.env` は送信しない。

## 運用ルール

- Document Workflow の reviewer は、round ごとに `delegation route --kind review` を実行し、推奨が codex の場合に Codex で実行する（`workflow.md` の共通フロー 5）。手順は `/document-workflow-reference` の「reviewer を Codex で実行する」を参照する。依頼の `model:` と `effort:` には、推奨行の括弧内の `--model` と `--effort` の値のみを記載する。括弧内のコマンド自体は実行しない。Codex で実行した reviewer の結果を確認したら、reviewer ごとに pending 行を選んで `delegation record <id> --kind review` で記録する（行の選び方も同節を参照）。
- agent 定義（`~/.claude/agents/*.md`）の frontmatter に `model` が指定されている場合はそれを尊重し、上書きは明確な理由がある場合のみ行う。

## 実装着手ゲート（オフロード宣言、2026-07-09 追加）

Document Workflow の plan 承認後、**最初の実装書き込みの前に**、メインループはオフロード判定を 1 行で宣言してから着手する：

```
オフロード判定: メインループ=<model>。<タスク範囲> は <sonnet|haiku|メインループ直接> で実行 — <根拠 1 行>
```

- 適用条件はメインループが Opus 以上（本ルールの適用条件と同一）。宣言なしに 3 タスク以上の定型実装をメインループが直接実行することは規約違反とする。
- ゲートを本ルールだけでなく `workflow.md` 共通フロー step 8 にも配置しているのは、セッション冒頭で読み込んだ規約が意識から抜けても、実装着手時に参照する workflow 手順側から引き戻すためである。

**失敗事例（本ゲートの起源）**: 2026-07-09、my-secretary Inquiry Phase 2 において、Fable メインループが plan 承認直後に T1-T3 を直接実装し、ユーザー指摘を受けて T4 以降を sonnet へ切り替えた。規約自体は存在し読み込まれていたが、plan 承認から実装着手への遷移点に発火点がなく適用されなかった。着手時のオフロード判定は「覚えているか」ではなく「手順に組み込まれているか」で担保する。
