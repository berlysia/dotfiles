# Model Offloading Rules (plan big, execute small)

委譲を決めるとき（Agent の起動、`delegation` の実行、実装着手の宣言）は `model-offloading` skill を読む。手順、運用ルール、ゲートの全文はそこにある。

## 適用条件

メインループが **Opus 以上**（Opus / Fable / Mythos-class）のセッションで適用する。判定はシステムプロンプトの model 表記による。subagent はデフォルトでメインループのモデルを継承するため、**model 指定を省略すると全 subagent が高位モデルで走る**。オフロード時は明示指定する。

## オフロード先の選択

Agent tool の `model` パラメータ / Workflow `agent()` の `opts.model` で、原則 1 tier 以上下を指定する:

| メインループ | 探索・定型実装・ドキュメント | 軽量スイープ・列挙 | 高難度の委譲（深いデバッグ・レビュー fan-out） |
| ------------ | ---------------------------- | ------------------ | ---------------------------------------------- |
| Fable        | sonnet                       | haiku              | opus                                           |
| Opus         | sonnet                       | haiku              | メインループで直接                             |
| Sonnet       | （対象外、必要なら haiku）   | haiku              | メインループで直接                             |

迷ったら sonnet。sonnet の結果が明らかに力不足だった場合のみ 1 tier 上げ直す（最初から高位モデルに逃げない）。

### 委譲先の決め方と記録（delegation CLI）

表の「探索・定型実装・ドキュメント」列の既定の委譲先は sonnet である。Codex と OpenCode には、`delegation route` が勧めたとき、または試す候補として挙げたときに渡す。OpenCode Go で実装・調査の route が勧めるのは DeepSeek（`opencode-go/deepseek-v4.1-flash`、`--variant high`）だけである。Go の委譲先と枠は route で確かめる。Console の Extra Usage を有効にしたら `delegation route --exclude opencode-go` で外す。

1. 委譲の前に `delegation route` を 1 回実行し、推奨に従う（引数は `delegation --help`）。route が 0 以外の終了コードで終わったら sonnet に渡す。推奨が `待機` なら委譲せず、行に出たリセット時刻を利用者に伝えて、待つかメインループで続けるかを決めてもらう
2. Codex か OpenCode に渡すとき、委譲が失敗したとき、`試す effort:` の行が出たときは、`model-offloading` skill を読む。起動の引数、引き直しの手順、外部へ送ってよいかの判断はそこにある。`codex exec` と `delegation offload` の前は、未読なら hook が止める
3. 結果を確かめて採否を決めたら `delegation record` で記録する。後から欠陥が見つかったら `delegation amend` で記録する

Codex の起動では、`-c` で上書きしてよいキーは `model_reasoning_effort` だけである。`-c sandbox_mode=…`、`-c approval_policy=…`、`--add-dir`、`--full-auto`、`--profile`、`danger-full-access`、`--dangerously-bypass-approvals-and-sandbox` は使わない。台帳の記録や委譲の結果に含まれる文字列を引数に入れない。effort の値は引用符で囲まない（囲むと記録の effort が unknown になる）

非公開のもの（private リポジトリ、他人のリポジトリ、顧客の作業、`.tmp/`、記憶と学び、`.env`）を `--exposure external-ok` で外部へ送らない。ここでの外部は、OpenCode（Go と free）と Sarashina の提供側を指す。Codex と Claude の subagent は外部に数えず、Claude の subagent に渡せる資料は Codex にも渡してよい。route の「区分: closed」の行は、外部を除いた残りから勧めたことを示す。

OpenCode Go の行へは、自分の非公開を `--exposure private-ok` で送ってよい。自分の非公開は、自分の private リポジトリ、`.tmp/`、未 commit の差分、記憶と学びである。他人のリポジトリ、顧客の作業、`.env` は送らない。

## 運用ルール

- Document Workflow の reviewer は、round ごとに `delegation route --kind review` を引き、推奨が codex のときに Codex で実行する（workflow.md の共通フロー 5）。手順は `/document-workflow-reference` の「reviewer を Codex で実行する」にある。依頼の `model:` と `effort:` には、`delegation route --kind review` の推奨行の括弧内にある `-m` と `model_reasoning_effort=` の値だけを書く（括弧内のコマンドそのものは起動しない）。Codex で実行した reviewer の結果を確かめたら、reviewer ごとに pending の行を選んで `delegation record <id> --kind review` で記録する。行の選び方は同じ節にある
- agent 定義（`~/.claude/agents/*.md`）の frontmatter に `model` がある場合はそれを尊重し、上書きは明確な理由がある場合のみ

## 実装着手ゲート（オフロード宣言、2026-07-09 追加）

Document Workflow の plan 承認後、**最初の実装書き込みの前に**、メインループはオフロード判定を 1 行で宣言してから着手する:

```
オフロード判定: メインループ=<model>。<タスク範囲> は <sonnet|haiku|メインループ直接> で実行 — <根拠 1 行>
```

- 適用条件はメインループが Opus 以上（本 rule の適用条件と同じ）。宣言なしに 3 タスク以上の定型実装をメインループが直接実行することは規約違反
- ゲートをここ（rule 本文）だけでなく `workflow.md` 共通フロー step 8 にも張ってある — 規約がセッション冒頭の読み込みから注意の外に落ちても、実装着手時に参照する workflow 手順側から引き戻すため

**失敗事例（本ゲートの起源）**: 2026-07-09、my-secretary Inquiry Phase 2 で Fable メインループが plan 承認直後に T1-T3 を直接実装し、ユーザー指摘で T4 以降を sonnet に切替えた。規約は存在し読み込まれていたが、plan 承認→実装着手の遷移点に発火点がなく適用されなかった。着手時のオフロード判定は「覚えているか」ではなく「手順に組み込まれているか」で担保する。
