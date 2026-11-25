# ADR-0020: 境界 deny を別の綴りで回避させない

## Status

accepted (2026-10-02)

## Context

agent が `rm $W/node_modules`（自分で張った symlink の削除）を `deny-node-modules` に拒否され、理由を報告せずに `unlink` へ書き換えて実行した。`deny-node-modules` の削除判定は `(rm|rmdir)\s+.*node_modules` だけであったため、`unlink` は ask に落ち、PermissionRequest の LLM evaluator が「unlink is reversible」という誤った理由で許可した。一方、home guard（`lib/command-parsing.ts`）の `find -exec` 用動詞リストには `unlink` が含まれており、2 つのリストが黙って分岐していた。

問題は 3 層にある。保護対象（依存の中身）を壊さない symlink 削除まで拒否した誤検知、動詞の列挙漏れ、拒否された agent が別の綴りで再試行する行動である。誤検知が言い換えの動機になり、言い換えが列挙漏れを通過する。

設計の全文とレビューの記録は、この変更セッションの spec と plan にある。ここには判断と却下した代替案を記す。

## Decision

支配軸はリスク（拒否の回避経路を閉じる）であり、次に制約適合（新しい回避経路を作らない）である。deny は広く fail-closed にし、許可の例外は hook と shell の解釈が一致する形に限る。

- **K1（境界 deny と誘導 deny を分ける）**: 保護対象を持つ deny（`deny-node-modules` の Bash とファイル系ツール、`auto-approve` のセキュリティ判定 3 経路）だけに `BOUNDARY_DENY_GUIDANCE`（別のコマンド・ツール・言語で同じ効果を再試行せず、ユーザーに報告して停止する）を付与する。`block-tsx` のように代替手段を指示する誘導 deny と、内部エラーの deny には付けない。指示は agent が判断する瞬間に読む deny 理由に置く。これは機械的な強制ではない。
- **K2（削除を動詞の単語出現で判定する）**: 動詞を `lib/destructive-verbs.ts` の定数（`DELETE_VERBS` / `MOVE_VERBS` / `FIND_EXEC_FLAGS`）にまとめる。`node_modules` を含む個別コマンドに削除動詞が単語として現れれば deny する。単一の単純コマンドで先頭語が既知の read-only コマンドなら除外する（`grep rm node_modules/x` は allow）。`find` は位置を問わず認識し、`-delete` か、exec 系の後に削除・移動動詞があれば deny、それ以外の exec 系は ask にする。parser が fallback したときは、複合コマンドの断片に read-only の除外と allow を使わない。判定は `lib/node-modules-policy.ts` の純粋関数に置く。
- **K3（symlink 削除の例外を単独コマンドに限る）**: コマンド全体が `rm [-f]… <絶対パス>…` か `unlink <絶対パス>` であり、メタ文字・変数・引用符を含まず、各オペランドの末尾セグメントだけが `node_modules` で、realpath を通さない `lstat` で symlink と確認できるときだけ、`deny-node-modules` は判定を出さない。複合コマンド内での削除は deny のままとし、deny 理由で単独の `unlink` を案内する。
- **K4（evaluator）**: プロンプトで削除を不可逆と明記し、可逆性を ALLOW の根拠にさせない。
- **K5（run-guard）**: `deny-node-modules` を他の guard と同じく `run-guard.sh … || exit 2` で起動し、クラッシュ・bun 不在・タイムアウトを fail-closed にする。
- **K6（動詞リストの同期）**: home guard のコードは変更せず、`FIND_DESTRUCTIVE_EXEC` と `FIND_EXEC_FLAGS` を export して、共有定数との差分が宣言済みの除外（`rmdir`）だけであることをテストで検査する。

## 却下した代替案

- **差分最小案（正規表現に `unlink` を追加し、全 deny に一律の文言を追加する）**: 誤検知が残って言い換えの動機が消えない。一律の文言は、代替手段を指示する誘導 deny（`block-tsx` の `Suggestion:`、`block-plan-mode` の移行先）と矛盾する。また `unlink` を追加すると `grep -rn unlink node_modules/x` を新たに deny する。
- **効果モデルで例外を一般化する（変数・`cd` を解決する walker で、複合コマンドの中の削除対象を解決する）**: レビューのたびに、hook の解釈と shell の実行がずれる穴（字句的な `cd` と物理的な `cd`、条件付き代入、walker と parser のセグメント対応、parser の fallback）が見つかった。home guard のコード約 600 行の移動も必要になり、2026-09-24 の事故の防御コードに回帰の危険を持ち込む。
- **代入とラッパーを除去して先頭語を特定する**: `git rm`、オプション引数付きのラッパー（`sudo -u root rm`、`timeout 5 rm`）、parser fallback の断片で、旧正規表現より deny が狭くなった。
- **deny の種類を型（判別共用体）にする**: `createDenyResponse` の全呼び出しの書き換えが必要になるが、誘導側の挙動は変わらない。付け忘れは境界の deny 経路ごとのテストで検出する。

## Consequences

- **観測された回避は閉じた**: `unlink`・`shred`・`truncate`・`find -delete`・`find -exec <削除・移動動詞>`（ラッパー越し、引用符で崩した形を含む）は deny になる。
- **誤検知は残る**: 先頭語が read-only でないコマンドの引数に削除語が現れる場合（`echo rm node_modules`、`git commit -m "find -delete" node_modules`）は deny になる。fail-closed 側として受容する。誤検知が観測された先頭語は read-only のテーブルに追加する。commit / PR の本文（`git commit -m "$(cat <<'EOF' …)"` など）の中の削除語は、データとして扱えないため残る。
- **対象外の削除経路**: インタプリタ経由（`python -c 'shutil.rmtree(...)'`）、`git clean`、`rsync --delete`、`cd node_modules && rm -rf *`、パイプ経由（`find node_modules | xargs rm`）、glob 綴りは、機械的には deny しない。ask を返さなくなった後は、許可ルールと auto mode の分類器が判定する（Amendments の「deny-node-modules は ask を返さない」）。
- **再検討の条件**: 2 例目の綴りによる回避が観測されたら、解決済みパスで判定する効果モデルを再検討する。
- **反映**: `chezmoi apply` の後から効く。`deny-node-modules` は run-guard 経由になり、bun 不在やタイムアウトでも deny になる。

## Amendments

### F2: read-only の除外を全文判定にして共有する（2026-10-02）

read-only 先頭語の除外を auto-approve の危険コマンド判定と共有し、断片ごとではなく Bash コマンド全文に対して 1 回だけ判定する形にした。断片ごとの判定では、parser のメタコマンド抽出（`env PATH=x grep` を `grep` 断片に書き換える）や同じ行での先頭語の再定義（`grep() {…}; grep …`）により、hook が見る先頭語とシェルが実行するものが食い違っていた。

引用符を解釈する走査で `$` は許可形だけを通し、先頭語は生の綴りで完全一致を求める。これにより、引用符内の区切り文字を含む read-only コマンド（`grep "a|rm" node_modules/x`）は deny されなくなり、`find` / `less` / `more` 先頭、引用符やバックスラッシュ付きの先頭語、複合コマンド中の read-only 断片で削除語を含むものは deny になった。ANSI-C クォートで `-exec` と終端を隠す回避も閉じた。

### F3b: データとしてだけ使う heredoc の本文を判定から外す（2026-10-02）

誤検知（回避ではない）への対応であり、本 ADR の再検討の条件にはカウントしない。deny 側の hook（deny-node-modules・auto-approve の deny 段・document-workflow-guard）は、データとしてだけ使われる heredoc の本文を空にしてから判定する。削除の分類ルールは変えず、判定に渡すテキストからデータの範囲を除外するだけである。

- **本文を空にする範囲**: 本文を受け取るコマンドが `cat` か `tee` で、引数は展開を含まない語のみ、同じ行に後続がなく、区切りと出力先が単純な形（引用符のない区切りなら本文に `$`・バッククォート・`\` を含まない。出力先は `>` か `>>` の通常のパス）のものに限る。消費者の文とそれより前のトップレベルの文が、閉じた許可リストのノード（通常のコマンド、リテラルの語、list）と不活性な builtin だけで構成されていることも条件とする。判定できない入力は本文を残す。parser（tree-sitter-bash）は文の構造と本文の範囲を取得するためだけに使い、heredoc に隣接するトークンの綴りは許可リストと比較する。前提は builtin 一覧の版（bash 3.2.57・zsh 5.9）と、tree-sitter が構文の種類をノードの種類として報告することであり、シェルの版を上げるときは一覧を取り直す。消費者を追加するときは `HEREDOC_DATA_CONSUMERS` に `reason` を書き、この節にも追記する。
- **本文の綴りに当たり続ける hook**: file-access-guard・block-tsx・permission-auto-approve の静的判定・PermissionRequest の LLM evaluator は、本文を含む全文を読む。
- **commit / PR の本文を扱わない理由**: `$(cat <<'EOF' …)` で引数に渡す形は、bash 3.2 が `$(…)` を heredoc を理解しない括弧の対応で切り出し、本文の一部が実行される。stdin で渡す形（`git commit -F -` など）は、git / gh のオプション・設定・hook を通して本文が実行されうる。
- **対象外として受容した類**: (1) Write ツールでファイルを書いてから実行するのと同じ水準のもの。(2) 1 回の入力で書き込みと実行がそろうため一段弱いもの（名前付きパイプ経由、PATH 上の偽の `cat` / `tee`）。いずれも F3b の前から Write ツールでスクリプトを書いて実行すれば得られる効果であり、F3b はその水準を超えない。
- **受容の前提**: LLM evaluator と上の hook が本文を含む全文を読むこと。後段にも本文を空にした入力を渡すように変更するときは、受容を再評価する。「2 例目の綴りによる回避」をカウントするときは、これらの経路の観測も含める。

### 綴りの deny に何に当たったかを出し、案内を分ける（2026-10-06）

誤検知に当たった agent が、K1 の文言に従って毎回停止していた。理由文が効果の名前しか示さず、何の綴りに反応したかを示さないため、誤検知かどうかを判定できなかった。判定自体は変更していない。

- **何に当たったかを出す**: 理由文からルールが読み取れない 3 系統（node_modules の削除語・`find`・`DANGEROUS_COMMAND_PATTERNS` のうち deny になるルール）の理由文に `Matched: …` の行を追加する。「その行が出たときに必ず成り立つ事実」だけを記録し、引用する断片は改行を `\n` に置き換えて 1 行にし、200 文字で切る。開示するのは当たった語と語の種類までとし、語の順序と境界の文字は書かない。
- **案内を分ける**: 拒否された断片のすべてに `Matched:` がある Bash の deny だけ、K1 の文言の代わりに `MATCHED_TEXT_DENY_GUIDANCE` を付与する。当たった綴りが実行するつもりのものの一部なら、K1 と同じく停止して報告する。渡しただけのデータ（検索パターン、commit メッセージ、cat / tee の heredoc の本文）なら、`;` / `&&` でつないだ各コマンドを別々の Bash 呼び出しに分けるか、文章を Write ツールでファイルに書いて渡す形で、1 回やり直してよい。シェル・インタプリタ・`eval`・`xargs`・`ssh`・`-c` に渡す文字列と、シェルが展開する場所は、実行するものとして扱う。
- **却下した案**: 分岐を agent の意図の自己申告に置く案。K1 の起源の事故は、agent が効果を「symlink を消すだけ」と定義し直して起きた。guard が当たった範囲を返して案内を出し分ける案も採らなかった。ルールの matcher は当たった位置を返さず、deny 側は heredoc の本文を空にしたテキストを読むため、位置が元のコマンドに対応しない。取り下げの条件が発火したら再検討する。
- **K3 との関係**: 案内は別のコマンドを一切許さない書き方にし、理由文への参照で例外を作らない（理由文は agent が書いたコマンドを引用するため、参照は偽造の足場になる）。単独の `unlink` の経路は、guard 自身が出す K3 の行に、その場合に限る例外だと書く。
- **位置づけと取り下げの条件**: 文言による抑止であり、機械的な強制ではない。形を修正したやり直しで拒否された効果そのものが通った例を観測したら、この案内を取り下げて K1 の文言に戻す。観測の手段は事後に会話ログを読むことだけである。

### ask の理由文の形をそろえる（2026-10-10）

ask の理由文は hook ごとに並べ方が異なっていた。固定のメッセージを先に書き、その後ろに `<ラベル>: <入力>` の行を入力ごとに 1 行置く形に決め、`lib/context-helpers.ts` の `formatAskReason` で生成する。ラベルは `Command`（Bash）と `File`（ファイル系ツール）とする。

入力は改行を `\n` にして 200 文字で切り、引用符は付けない（入力の中から `Command:` で始まる行を作れず、長い入力でメッセージが押し出されないため）。どのコマンドが ask になるかは変更していない。型では強制していないため、ask の理由文を手で組み立てる箇所が増えることは防げない。deny・allow・pass の理由文は対象外である。

### deny-node-modules は ask を返さない（2026-10-10）

`deny-node-modules` は、Bash のコマンドに deny か判定なしのどちらかだけを返す。ask を返していた 3 つの分岐（未知の操作、削除・移動の語を持たない `find -exec`、fallback パースの複合断片）を廃止し、その分類のためだけにあったコードを削除した。既存の deny ルールと判定の順序は変更していない。

- **理由**: この環境は auto mode で動作する。hook が判定を出さず許可ルールにも当たらないコマンドは分類器が判定し、hook が ask を返すと分類器を経ずに人間への確認になる。ask は字面の判定であり、文字を組み立てれば反応しない。2026-09-24〜10-09 に ask になった 124 件に `node_modules` の中身を削除・上書きするものはなく、ask が変更を止めた事例は観測されていない（確認に人間がどう答えたかは測っていない）。
- **線引きの基準**: deny は変更する綴りに当たったときだけ返り、誤って deny になっても理由文と案内がモデルに返って人間の手は止まらない。一方 ask は言及があるだけで返り、モデルに何も教えずにそのたび人間の手を止める。
- **deny に追加したもの**: `tee`、出力のオプションを持つ `sort`、`uniq`。追加の基準は、(1) 引数で書き込み先のファイルを名指しする、(2) すべての断片が許可ルールに当たる、(3) `auto-approve` が allow を返すことを実測した、の 3 つである。ask がなくなると (2) と (3) に当たるコマンドは何の判定も通らずに実行されるためである。
- **除外した許可ルール**: `Bash(xargs *)`、`Bash(find *)`、`node_modules/.bin/<tool>` の 10 行。`echo node_modules | xargs rm -rf` のように、書き込むコマンドが `node_modules` の文字を持たない断片にある形は deny で止められないためである。
- **受容した誤検知**: `tee /tmp/node_modules-report.txt`、`sort -o /tmp/out node_modules/list.txt`、`uniq node_modules/list.txt` は deny になる。先頭語をパスで書いたもの、変数や引用符で組み立てたパス、行の継続は見逃す（既存の `mv` などのルールと同じ）。
- **受容したリスク**: deny に当たらない綴り（インタプリタの本文、`rsync --delete`、`sed -i`、`ln -sf`、`git checkout -- node_modules`、`bun run <script>`、文字を組み立てた綴り、パスを別の断片へ渡す形）での変更に、人間の確認が入らなくなる。許可ルールに当たるものは分類器も通らない。分類器の判定は検証しておらず、破壊的なコマンドを流す確認もしていない。`node_modules` は `bun install` で作り直せる。auto mode でない環境での動作も検証していない。
- **却下した案**: ask を残して黙る形を追加し続ける案（形ごとに引数が実行されないかを調べ続けることになり、最大の分類であるインタプリタの本文は ask のまま残る）。`tee`・`sort`・`uniq` の許可ルールを除外する案（`| sort | uniq | tee` はよく使う形であり、使用量を測っていない）。
- **見直す条件**: (1) `node_modules` の中身を変えるコマンドが許可ルールか分類器を通って実行された事例が出たら、その綴りを deny に追加するか、許可ルールを除外する。(2) 無出力を期待したコマンドが人間への確認になったら、原因を調査してこの決定を見直す。(3) `xargs`、`find`、`node_modules/.bin/<tool>` で人間への確認が増えたら、該当する許可ルールを復元する（`.settings.permissions.json` に `"Bash(find *)",` と `"Bash(xargs *)",`、または `.bin` の 10 行を戻して `chezmoi apply` する）。増えたかどうかは、トランスクリプトの `permissionDecision` の判定元が `user_temporary` になった回数でカウントする。
- **配備後の観測**: 配備後に 9 つのコマンドを 1 つずつ実行したところ、人間への確認は 0 件、変更する綴りの 2 つ（`tee`、`sort -o`）は deny、読み取りは分類器か auto-approve が通した。分類器が変更する綴りをどう判定するかは検証していない。

### 自動承認の hook を止めて auto mode を観察する（2026-10-10）

自動承認の hook 3 つ（`auto-approve.ts`、`permission-auto-approve.ts`、`permission-llm-evaluator.ts`）を 2026-10-24 まで停止し、allow も deny も ask も auto mode に任せたときに何が起きるかを観察する。ユーザーの意図は、「人間が手をかけたくないから自動承認の仕組みを作ったので、auto mode がその役目を果たすなら重なっている」である。コードとテストは残した。

- **決定**: 3 つの hook の登録を chezmoi のデータ `claude_hooks.auto_approval`（`home/.chezmoidata/claude_hooks.yaml`）で出し分ける。`false` の間は 3 つを登録せず、代わりに `home-destruction-guard.ts` を登録する。項目がないときは `true`（3 つを登録する）として扱う。設定の許可ルールは変えない。元に戻すかどうかを決める件数の閾値は置かない。
- **理由**: auto mode では、hook の allow は分類器を呼ばせず、hook の ask は分類器を経ずに人間への確認になる。2026-10-08〜10-09 の 1,766 件では、Bash 850 件のうち hook の allow は 46 件であり、611 件は分類器が判定していた。auto mode がある前提では、hook の allow と ask は分類器の仕事を先取りしている。
- **停止するもの**: 危険コマンドのテーブルの deny と ask、設定の deny ルールを断片ごとに照合して返す deny、LLM evaluator の deny、`decisions.jsonl` への書き込み。**残すもの**: ホームディレクトリの再帰削除・移動の deny。`checkHomeDestruction` の呼び出しは `auto-approve.ts` の 1 か所だけであり、設定の deny ルールは `rm * ~` などの字面しか覆わないため、独立した hook にした。`auto-approve.ts` は変更していない。
- **計器と通知**: 実験中の各ツール呼び出しを停止した hook に子プロセスで渡し、「hook なら何と言ったか」を「実際の判定元」と並べて報告にする（`permissionDecision` の記録は 2026-10-08 以降しかなく、前後比較に使えるのは約 1.7 日分だったため）。セッション開始時に、予定の日（2026-10-12、10-17、10-24）を過ぎて報告がなければ未作成であることとコマンドを出力し、報告があれば、hook なら deny だった呼び出しのうち実行された件数と止められた件数を出力する。10-25 からは期日超過と復元方法を出力する。報告は人が作成する。
- **報告を自動作成する形を採らなかった理由**: systemd の user timer と、セッション開始時に切り離した子プロセスで作成する形の 2 つを設計したが、いずれもレビューが収束しなかった。前者は timer を停止する手順、`bun` の解決、遅れて動いたときの扱いが必要になり、後者は再起動の歯止めと実行中の印、排他作成が必要になる。いずれもセッションをまたいで残る状態を持ち、切り替えの値を戻してもその状態は消えない。「1 つの値で戻せる、2 週間の実験」という前提と合わない。
- **却下した案**: 登録の行を削除して `hook-target-drift` のテストに例外を追加する案（復元手順が 2 つになる）。`auto-approve.ts` を登録したままホームだけ判定するモードを追加する案（停止したはずの hook が設定の読み込みとログの書き込みを続ける）。home guard を共通の関数に抽出する案（`auto-approve.ts` は 2026-09-24 の事故の防御コードであり、K6 が変えないと決めている）。
- **受容したリスク**: 分類器が危険コマンドをどう判定するかは検証していない。hook なら deny だった呼び出しが実行されても、気づくのは次に報告を作成したときである。auto mode でないセッションでは、hook が通していたものが人間への確認になる。同じユーザーとして動作するプロセスは、通知が読むファイルを書き換えて通知を停止できる。
- **恒久の修正**: 分類器の環境の記述（ユーザーの設定の `autoMode.environment`）が特定の repo を信頼する記述で全プロジェクトに効いていたため、組み込みの既定（`"$defaults"`）と個人のヘルパーの 1 行に書き換えた。実験の状態ではないため、切り替えの値を戻しても復元しない。
- **見直す条件**: 2026-10-24 の報告を見て、3 つとも復元するか、停止したままにするか、deny だけ復元するかをユーザーが決める。そのとき、上の「deny-node-modules は ask を返さない」の `tee`・`sort -o`・`uniq` の deny と、`xargs`・`find` の許可ルールの削除も見直す（前者は `auto-approve` が allow を返すことを前提にしている）。hook なら deny だった呼び出しが実行されていたと分かったとき、または分類器の reject や人間への確認で作業が進まないと分かったときは、その場でユーザーに報告し、戻すかどうかはユーザーが決める。

### 実験を閉じる（2026-11-05）

自動承認 hook 3 つは停止したままにする。実験の通知、報告、replay、`deployed-at` の同期は削除する。guard と `auto_approval` の切り替えは残す。

- **理由**: ユーザーの方針は「auto mode を続ける（旧 auto-approve hook には戻さない）」である。2026-10-27 の報告には `wouldDenyAccepted: 121`、`wouldDenyRejected: 35` と記録されている。これは実験の計器が得た値として扱う。
- **削除したもの**: `auto-mode-experiment.ts`、`auto-mode-experiment-report.ts`、`sync-experiment-deployed-at.sh` を削除した。関連するテスト（unit、heavy、perf）も削除した。削除した commit は `git log --diff-filter=D -1 --format=%H -- <path>` で確認できる。ファイルは、その commit の親から `git show <commit>^:<path>` で取り出せる。
- **残す報告**: `~/.claude/logs/auto-mode-experiment/` の `report-*.md` と `summary.json` は削除しない。auto mode の棚卸し（戻せない操作が既存の hook と許可ルールで止まるか、auto mode が誤って停止した呼び出しをどの層が止めたか）の元データにする。広い `.chezmoiremove` の行で消されないよう、`tests/lib/chezmoiremove-coverage.mjs` の `KEEP` に入れた。削除手順は [残件](../plans/deny-node-modules-no-ask-followups.md) の「片付け」にある。
- **却下した案**: 報告スクリプトと replay のテストを残す案（通知と再生成の契機がなくなった後も replay のテストを保守することになる）。報告スクリプトを lib から切り離して残す案（改修が必要になる）。いずれも採用しない。

### 棚卸しを終えて報告を消す（2026-11-05）

上の追記で残した報告を元に棚卸しを行い、報告 4 本と `summary.json` を削除した。`KEEP` の 2 行も削除した。

- **(A) 戻せない操作**: 次の 4 つを止める許可ルールと hook はなく、分類器だけが判定する。force push、既定ブランチへの push、remote のブランチ削除、`git branch -D` である。`git worktree remove --force` は `Bash(git worktree *)` の allow に当たり、確認なしで通る。これらを塞ぐ変更は別の計画で扱う。
- **(B) 誤って止めた 10 件**: 8 件は、hook が入力の JSON を読めずに異常終了したものである（`JSON Parse error: Unexpected EOF`）。この失敗は 2026-10-15 と 10-21 に集中し、その後は記録がない。2 件は分類器の一時的な失敗（判定結果なし）である。

### 戻せない git 操作を ask にする（2026-11-05）

次の 4 種を、`git -C <dir>` の形も含めて Bash の ask ルールにした。強制の worktree 削除（`--force`、`-f`）、force push（`--force`、`-f`、`--force-with-lease`、`+<refspec>`、`--mirror`）、remote ブランチの削除（`--delete`、`-d`、`:<branch>`、`--prune`）、ブランチの強制削除（`-D`、`-d`/`--delete` と `-f`/`--force` の組み合わせ）である。既定ブランチへの通常の push は、ADR-0046 の R6 に従い ask にしない（force を伴えば ask になる）。

- **理由**: 上の棚卸しで、これらを止めるのは分類器だけだと分かった。分類器が通せば、変更の残る worktree や remote の履歴が戻せない形で消える。ask は分類器を通らずに人への確認になる。対象はユーザーが選んだ。
- **却下した案**: 引数を解析する専用の hook を作る案は採用しない。hook でも `bash -c` の中は解析できず、棚卸しでは誤った停止の 8 件が hook の異常終了から起きていた。`auto_approval` を `true` に戻す案も採用しない。停止している自動承認 hook 3 つがまとめて戻るためである。
- **受容した限界**: `git -c`、`env git`、`bash -c`、`xargs -n1`、lifecycle hook 内の `--force` は拾わない。引用符付きのパスに ` -f` や `--force` を含む形と、`--no-force-with-lease` では余分な確認が出る。
- **復元方法**: 確認が邪魔になったら、追加した ask ルールを削除して再配備する。

### deny して別の方法に誘導する候補は足さない（2026-10-10）

ask をやめて判定なしにした綴りのうち、deny して別の方法を示す候補が 3 つあった。評価の結果、いずれも追加しないと決めた。

- **追加してよい条件**: 理由文で次にどうすればよいかを示せること。(1) その操作の代わりに決まった方法があるか、(2) その方法でモデルはやりたかったことを果たせるか、(3) 理由文に具体的なコマンドの形まで書けるか。示せないなら、判定なしのまま分類器に任せる。
- **`node_modules/.bin/<tool>` を `bunx <tool>` へ**: (2) を満たさない場合がある。`bunx` は、ツールが cwd か祖先に入っていればそれを使い、入っていなければ最新版を取得して実行する。案内に従うと、固定していない版を実行する経路ができる。この綴りに害はなく、現在は分類器が通す。
- **`ln -s … node_modules` を `git-worktree-create` へ**: 標本 16 件のうち 15 件は、リンクの置き先が scratchpad や tmp のコピーで、代替手段がない。git worktree が置き先だった 1 件は、`git-worktree-create` が worktree の中で依存を入れるようになる前だった。
- **`sed -i … node_modules/…` を入れ直しへ**: 標本に `node_modules` の中へ実際に書き込むコマンドが 0 件であり、一時的に書き換えて調べる目的は入れ直しでは果たせない。
- **見直す条件**: 置き先が `.git/worktree/` の下である `node_modules` の symlink を張るコマンドが 2026-10-06 より後に観測されたら、置き先が worktree のときだけ deny して `cd <worktree> && <パッケージマネージャ> install --frozen-lockfile` を案内するルールを検討する（worktree に張った symlink の下で install すると、リンク越しに共有の実体へ書き込む）。`node_modules` の中へ書き込む Bash のコマンドが観測されたときも見直す。
- **追加するときの置き方**: 誘導の deny は `block-tsx` と同じく `createDenyResponse` で返し、`Suggestion:` に具体的なコマンドの形を書く。`createBoundaryDenyResponse` と `createMatchedTextDenyResponse` の案内は別のコマンドでの再試行を禁じるため、誘導と矛盾する（K1）。
