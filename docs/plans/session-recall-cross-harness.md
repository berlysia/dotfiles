# 過去のやり取りを、harness とマシンを問わず引ける道具にする

利用者の方針: 過去のやり取りに、harness（Claude Code、Codex など）を問わずアクセスできる道具にする。結果の全文が一度に見えてしまわないように、使い勝手も調整する。

## 困ったこと（2026-11-12）

agent-collection の契約の設計文書を探したが、見つからなかった。

- 計画は bixbite の Codex のセッションで立てていた。workflow dir（`.tmp/sessions/`）は 7 日で消えていた
- この Mac の claude-recall の索引には、bixbite のセッションが 1 件しか無かった。今月の作業はほとんど bixbite で動いている
- claude-recall が Codex の rollout を取り込むかは確かめていない。`recall_stats` には harness を区別する項目が無い
- bixbite の Codex の rollout を ssh で grep すると一致する行はあったが、1 回の grep に 2 分以上かかった

## やりたいこと

- Claude Code と Codex の記録を、同じ問い合わせで引けるようにする
- 作業したマシンに関係なく引けるようにする
- 結果は、まず短い一覧（セッション、日付、harness、一致した箇所の前後）で返す。本文は、選んだものだけを範囲を指定して読む

## 先に確かめること

- bixbite に入っている claude-recall 1.12.0 が、Codex の rollout を読めるか
- agent-collection（学びを宛先の git repo へ送る仕組み）に、セッションの記録の索引を載せられるか。記録の全文は大きく、秘密も含みうるので、送るのは索引か抜粋に限るかを決める
- `developer-experience.md` の recall の注意（結果が大きい、`limit` を小さくする）を、道具の側で既定にできるか
