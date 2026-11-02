# 日本語文書のゲートの残件

ADR-0047 の作業で、範囲の外に回したことを置く。

## Codex で観測していない挙動

Codex 0.163.0 では、Bash の PreToolUse・PostToolUse と Stop の入力を実測した。次の 5 つは観測していない。

- apply_patch のときの PostToolUse の入力の形。今はパッチの本文から対象のパスを取る `patchTargetPaths` に頼っている
- translationese-scan の PostToolUse が返す `additionalContext` を、Codex が利用者やモデルにどう見せるか
- Codex は hooks.json に項目を足すと hook を信頼し直すまで動かない（ADR-0042）。translationese-scan を足した後、信頼し直した環境で実際に動くか
- apply_patch のパーサーが、行頭に空白のある見出し（` *** Add File: x`）を見出しとして適用するか。適用するなら、その書き込みはゲートと translationese-scan に追跡されない
- Stop で `{decision: "block"}` を返したときと、`systemMessage` を返したときに、Codex が利用者にどう見せるか。フックは故障の知らせを stderr にも出すが、Codex がそれを表示するかも分かっていない

確かめ方: 一時的な `CODEX_HOME` に入力を書き出すだけのフックを置き、`codex exec --dangerously-bypass-hook-trust` で apply_patch を 1 回使わせる。Stop の扱いは、block を返すフックで同じように試す。

## Stop の上限と記録先の確認（PR #549 の残り）

Codex の枠が尽きたので、配置の後の実測をしていない。次の 4 つを `codex exec -s workspace-write` で確かめる。

- 作業ツリーの日本語 Markdown に `check` すると、`~/.claude/state/japanese-check` に記録が作られ、Stop が block せずに終わるか
- 未検査の Markdown を残すと、block が 3 回の後に終わるか。3 回で通常の修正が足りるか
- block と `systemMessage` が利用者にどう見えるか（上の節の最後の項目）
- 起動時に無い `writable_roots` は許可から外れるか。一時的な `CODEX_HOME` で、一時の親の下の存在しないディレクトリを指定して確かめる

配置済みの hook を起動した確認は済んでいる。同じ未検査の文書で Stop を 5 回送ると、1〜3 回目は block、4・5 回目は `systemMessage` だけを返した。

## 読まずに書いて校正する構成（未着手）

PR #549 の後に、次の順で進める。設計は承認済みで、残りの 2 つの実行計画はまだ書いていない。

1. 新旧の比較。現行と新しい構成で、PR 本文 5 件、短い本文 2 件、ADR 1 件を同じ資料から書く。次へ進む条件は 5 つで、すべて満たす必要がある。本体の読み込みが中央値で半分以下であること。合計トークンの中央値が 56k 以下であること。最終稿の候補数が現行以下であること。未解決の `newFacts` が 0 件であること。利用者が現行を選ぶのが 8 件中 3 件以下であること。満たさなければ利用者と相談する
2. 校正担当 `ja-proofreader`（Read と Edit だけを持つ）と、`proofread` の記録を入れる。`git push` と `gh pr|issue create|edit|comment` は、校正の記録が無い文書と本文ファイルを止める。commit の本文と 200 字未満の本文ファイルは校正の対象外とする
3. 同じ PR で、書く前の読み込みをやめる。対象は 3 つある。pr-description の `requires-skills`、グローバル CLAUDE.md の読み込みの指示、tanteki・japanese-tech-writing・cognitive-rhythm-writing の自動発火である
4. 決定を ADR に書き、ADR-0036・0046・0047 を改める

読み込みの計測（2026-11-03、transcript の文脈の増分）: 書くときの読み込みはセッション合計で中央値 21k、p90 49k トークン。PR の 4 入口は中央値 19k で読んだ後に中央値 67 ターン残り、yomiyasu は中央値 49k で 8 ターン残る。ゲート自身の出力は約 1KB だった。
