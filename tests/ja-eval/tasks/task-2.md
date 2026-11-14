# task-2

このファイルのうち、`## 渡す本文` の見出しより下を、見出しを除いて 1 字も変えずに書き手と判定役に渡す。見出しより上は、評価を回す人のための説明で、渡さない。

本文は、2026-11-13 の対照実験で使った課題を写したものである。写した元は、作業の記録（workflow dir）の `evidence/exp/task2.txt` である。

## 渡す本文

課題 2: PR の本文を書く

次のメモは、ある変更を実装した人の走り書きである。これをもとに、PR の本文を日本語で書く。読み手は、この変更をレビューする人で、実装の経緯を知らない。分量は 400〜800 字。節は「なぜ」「何を変えたか」「確認したこと」の 3 つ。メモにある事実だけを使う。

メモ:

- 対象: translationese-scan hook（書いた日本語の直訳語を warn するやつ）
- 問題: stateless、同じ語を同じファイルで何度でも warn。長い doc を Edit 10 回 → 同じ warn 10 回。context 食う
- 変更: session 単位の state file 追加。key = session id + file path + 語。既出は 1 行 pointer（「既出 N 件、省略」）に縮約
- state 置き場: ~/.cache/translationese-scan/<session id>.json。7 日で GC（既存 GC script に相乗り）
- 語が本文から消えた後に再登場 → 再度 full で warn（直したのに戻した、を見逃さないため）
- state 壊れてた / 読めない → 従来どおり全件 warn に fallback、stderr に 1 行。deny はしない
- test: unit 6 追加（初回 full / 2 回目 pointer / 消えて再登場 / 別 file は独立 / 別 session は独立 / state 破損）。process 起動の test 1 追加
- 実測: 同一 file Edit 10 回のシナリオで warn 出力 合計 8,900 字 → 1,240 字
- 未対応: Bash 経由（git commit）の発火は dedupe 対象外。commit message は毎回別物なので
