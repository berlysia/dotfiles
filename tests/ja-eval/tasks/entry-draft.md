## 現状の問題

直訳調の検出には、translationese-scan と check の 2 つの入口がある。現状の問題は、通知が多いこと、語の一覧が二重にあること、check の出力が本文より大きいことの 3 つである。

**通知が多い。** translationese-scan は PostToolUse hook である。Write と Edit、および Bash の git commit と gh pr・gh issue で発火する。対象は .tmp/ の外にある .md と .mdx に限られる。

- 状態を持たないので、重複を除かない。同じ語でも発火のたびに警告する。
- 1 回の発火は最大で約 2,500 字になる（10 行と結び）。
- 実例では、調査メモを書いただけで 5 件、約 900 字の警告が出た。ADR の題の引用も検出され、これは誤検出だった。

**語の一覧が二重にある。** hook 用の旧 json（35 語）と、CLI 用の data/words.json（160 項目）が並んでいる。35 語は両方に足す運用で、一致は test で確かめている。移行は途中で止まっている。

words.json の内訳は fix が 35、review が 125 である。review のうち calque が 46、jargon が 42、metaphor-verb が 22、slop が 15 である。jargon は、このリポジトリで使う用語（照合、検査）を多く拾う。ADR 1 本で 47 件になった。

**check の出力が大きい。** 出力は本文の 6.5〜7.5 倍になる。約 8,000 字の ADR で 51.7 KB だった。outline、paragraphs、terms はそれぞれ 5〜13 KB あり、本来の目的である候補の欄より大きい。規範は check の実行を最大 2 回と定めている。
