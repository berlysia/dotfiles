# 過去のやり取りを、harness とマシンを問わず引ける道具にする

ユーザーの方針: 過去のやり取りに、harness（Claude Code、Codex など）を問わずアクセスできるツールにする。結果の全文が一度に出力されないよう、使い勝手も調整する。

## 困ったこと（2026-11-12）

agent-collection の契約設計文書を探したが、見つからなかった。

- 計画は bixbite の Codex セッションで策定しており、workflow dir（`.tmp/sessions/`）は 7 日で削除されていた。
- この Mac の claude-recall 索引には、bixbite のセッションが 1 件しかなかった（今月の作業は大半が bixbite 上で実行されている）。
- claude-recall が Codex の rollout を取り込むかは未確認である。`recall_stats` には harness を区別する項目がない。
- bixbite の Codex の rollout を ssh 経由で grep すると一致行は見つかったが、1 回の grep に 2 分以上を要した。

## やりたいこと

- Claude Code と Codex の記録を、同じクエリで検索できるようにする。
- 作業したマシンに関係なく検索できるようにする。
- 結果はまず短い一覧（セッション、日付、harness、一致箇所の前後）で返し、本文は選択した対象のみを範囲指定で読み取る。

## 先に確かめること

- bixbite に導入されている claude-recall 1.12.0 が、Codex の rollout を読み込めるか。
- agent-collection（学びを宛先 git repo へ送信する仕組み）に、セッション記録の索引を載せられるか。記録全文は容量が大きく秘密情報も含みうるため、送信対象を索引や抜粋に限定するかを決定する。
- `developer-experience.md` にある recall の注意（出力が大きいため `limit` を小さくする）を、ツール側の既定値として組み込めるか。
