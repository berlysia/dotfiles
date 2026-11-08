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

PR #549 の本文を sonnet の担当に書かせた回は、担当だけで 110,957 トークンだった。起動時の文脈を含む 1 件だけの値だが、比較の条件の 56k を超えている。比較の前に、担当が読む範囲を絞れるかを確かめる。

### 校正の記録と公開の判定

新しい CLI コマンド `proofread <文書> --hash <hash>` が、receipt とは別のファイルに、本文の hash と比べた原文の hash を記録する。別のファイルにするのは、check と review が receipt を上書きしても、校正の記録を残すためである。

判定するのは `git push` と `gh pr|issue create|edit|comment` で、`git commit` は今までの検査だけにする。commit の本文も今までの check だけを通る。push の時点で commit の本文を校正の記録と結び付ける手段が無く、1 件ごとに校正するとトークンが増えるためである。Stop の判定には足さない。

| 入力                                                             | 公開の判定                                                                            |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| ready、同じ本文の hash と原文の hash の校正記録あり              | 許可                                                                                  |
| ready、校正記録なし（旧来の記録を含む）                          | deny                                                                                  |
| 校正記録の後に本文を変えた                                       | deny。再 check だけでは戻らず、再校正が要る                                           |
| 校正記録の後に、別の内容の原文で `check --source` をやり直した   | receipt の原文の hash が校正記録と違うので deny。再校正が要る                         |
| 校正記録の後に原文のファイルだけを変え、check をやり直していない | 検出しない                                                                            |
| 校正記録の後に同じ本文で check か review だけを更新した          | 校正記録を保つ                                                                        |
| stale、missing、draft、未判断の候補、検査器の部品の欠け          | 今までどおり deny。`proofread` も失敗し、記録しない                                   |
| `newFacts` が null（原文があるのに未比較）                       | `proofread` が失敗する                                                                |
| excluded                                                         | 今までどおり許可。exclude は日本語でないと確認した文書に使う判断で、hash と理由が残る |
| 200 字未満の本文ファイル                                         | 校正を求めない（仮の値。比較の結果で決め直す）                                        |

原文は `human-documents.md` のとおり、作業用の一時ディレクトリに置くコピーで、校正の時点の内容を表す。公開の時点では原文を読み直さない。コピーは消えていることがあり、読み直すと正しい本文まで止めるためである。

保証するのは、ゲートが観測できる経路で手順の抜けを減らすことだけである。記録は自己申告で、校正担当を起動したことは証明しない。状態の故障では止めない ADR-0047 K3 の方針も変えない。検査器のハッシュが変わるので、配布の後に既存の記録は stale になり、check をやり直す。

## 通知と読み込みを遅らせた後の残り（2026-11-08）

<!-- due: 2026-12-08 -->

ADR-0047 K5、ADR-0052 K1、ADR-0045 K5 の改訂で、下書き中の一覧の通知をやめ、規範を読む時点を作文が主のタスクと付随文書に分けた。範囲の外に回したことを置く。

- check の出力を短くする案（C）。今の `check` は outline と paragraphs を含む整形済みの JSON を毎回出す（30 日で 2,358 回、1.59MB）。指摘だけの短い出力を基本にするには、tanteki や yomiyasu が outline などを読む前提かを先に調べる
- tanteki と yomiyasu の skill の連鎖を、段階ごとの読み込みにする案（D）。tanteki 1 回で約 115KB、yomiyasu は SKILL.md 単体で 105KB を読む。規範の本体の作り直しになる
- 効果の計測。同じ方法（main と subagent を分け、cwd で開発・eval・他のプロジェクトに分ける）で 30 日後に、通知の量、規範の読み込みの量、check の往復の回数を数え直す。付随文書で初稿への指摘が増え、往復が増えていないかを見る
- 上の「読まずに書いて校正する構成」との関係。手順 3（書く前の読み込みをやめる）は、付随文書の分だけ今回の改訂で進んだ。pr-description の `requires-skills` と、入口のスキルの自動発火は残っている。比較の計測の前提が変わったので、手順 1 の条件を見直す
- Codex の reviewer を `executor: codex` で起動したとき、作業ツリーの名前に `_` があると、logic-validator と security の 2 名だけが引数の判定で落ちた。同じ root で、他の 4 名は起動できた。原因を確かめ、dotfiles-feedback で送るかを決める
