# task-1

このファイルのうち、`## 渡す本文` の見出しより下を、見出しを除いて 1 字も変えずに書き手と判定役に渡す。見出しより上は、評価を回す人のための説明で、渡さない。

本文は、2026-11-13 の対照実験で使った課題を写したものである。写した元は、作業の記録（workflow dir）の `evidence/exp/task1.txt` である。

## 渡す本文

課題 1: 設計書の「現状の問題」の節を書く

次のメモは、ある調査の走り書きである。これをもとに、設計書の「現状の問題」という節の本文を日本語で書く。読み手は、このリポジトリを知らない別チームのエンジニアである。分量は 500〜900 字。見出しは「## 現状の問題」の 1 つだけ。箇条書きは使ってよい。メモにある事実だけを使う。

メモ:

- translationese-scan = PostToolUse hook。Write|Edit + Bash(git commit, gh pr/issue) で発火、.md/.mdx のみ、.tmp/ 外
- stateless → dedupe なし。同語でも毎回 warn。1 発火 max 約 2,500 字（10 行 + 結び）
- 実例: 調査メモ write で 5 件 約 900 字。ADR 題の引用も hit（FP）
- words 二重管理: 旧 json(35 語, hook 用) と data/words.json(160 項目, CLI 用)。35 語は両方に足す運用、一致は test で担保。移行途中で止まり
- words.json 内訳: fix 35 / review 125（calque 46, jargon 42, metaphor-verb 22, slop 15）
- jargon が repo 用語（照合、検査）を多く拾う。ADR 1 本で 47 件
- check 出力 = 本文の 6.5〜7.5 倍。8k 字 ADR → 51.7 KB。outline/paragraphs/terms 各 5〜13 KB > 候補欄
- 規範は check 最大 2 回と規定
