---
name: chezmoi-operations
description: chezmoi で apply や status を実行するとき、配置対象を追加・削減・撤去するとき、配置先の状態や依存の取得経路を確認するときに使う。chezmoi が関わらない Git や GitHub の手順には使わない。
---

# chezmoi の適用と配布

## 適用の前に確かめること

1. 適用元を確認する。apply は設定された source（`chezmoi source-path` で確認可能）の現在の作業ツリー全体を配置先へ反映する。未マージの変更を含む別ブランチがないかも確認する。未マージのブランチから配置した内容は、master からの次回 apply で巻き戻る。worktree の内容を試す場合は `--source <worktree>` を付け、対象ファイルを引数で絞る。通常のファイルだけを指定すると run script が実行されないため、mise の導入や settings の統合は別途行う。
2. `chezmoi diff` で適用される変更を事前に確認する。diff はディレクトリを引数に取っても配下を再帰しないが、apply は再帰する。同じ引数を渡しても事前確認と適用で範囲が異なる場合がある。
3. `chezmoi status` の 2 列は意味が異なる。1 列目は「前回の apply 後に配置先が外部から変更されたか」を示し、この列に印があると非対話の apply は確認を求めて停止する。2 列目は「apply が何を変更するか」を示す。R の行は apply のたびに実行される run script の一覧であり、未適用の差分ではない。MM は二重差分で、ツールが自身の設定ファイルを書き換えるタイプで発生し、放置すると apply のたびに巻き戻しと再実行を繰り返す。
4. 通常のマージ後配備は `chezmoi status` で差分を確認し、`chezmoi apply` で反映する。どちらも external の取得で通信することがあり、apply は外部 Git リポジトリの clone や期限切れの pull も行う。`--exclude externals` は取得だけでなく配置と差分確認も省くため、japanese-check の検査器だけが更新され、辞書が旧版で残ることがある。利用者が対象や通信を制限した場合はその範囲を守り、辞書を含めて更新できないときは検査器の更新も保留する。
5. japanese-check は、通常の apply で短文の検査に成功すると、検査器と依存パッケージ、辞書を一緒に保存する。保存した内容でも検査を通してから CLI の参照先を切り替える。初回の保存後は、ファイルだけの部分適用や切り替え前の中断があっても、CLI は前回の一式を使う。辞書の照合で apply が失敗したら、通信と反映範囲を確認し、`chezmoi apply --refresh-externals` で再試行する。
6. Antigravity の標準サンドボックス（`BypassSandbox: false`）内では `~/.claude` や `~/.config/chezmoi` 等がマウントされない。そのため `chezmoi status` / `diff` が既存ファイルまで偽の `A` 差分として出す。正確な差分確認と `apply` はサンドボックス外で行う。

## 権限のずれの防止と修復

1. `home/.chezmoi.toml.tmpl` が `umask = 0o022` を固定するため、`000`〜`022` のシェルは `umask` なしで `status` と `apply` を動かせる。ただし `077` など `022` より厳しいプロセス umask 下では、ディレクトリの作成モードが縮小して記録とずれる。
2. chezmoi の設定側の umask を `0o002` へ緩めない。ディレクトリは設定値で mkdir した後にプロセスの umask がさらに適用されるため、`002` に固定すると `022` のシェルで 755 になり記録の 775 とずれる。設定値がプロセスの umask を含まない（より緩い）と機能しないため、`0o022` を維持する。
3. external の親ディレクトリは、source にエントリがなくても「暗黙のディレクトリ」として管理され、そのモードは固定 umask の 022 で決まる。git はディレクトリのモードを記録しないため、clone 時の umask の名残が特定環境で問題になることがある。`run_after_fix-git-repo-external-modes.sh.tmpl` が 022 基準へ揃える。
4. run script の rsync には `--no-perms --executability` を付ける（短い `-E` は古い rsync で意味が異なるため長い形式で書く）。`-a` には `--perms` が含まれ、source が本来持たない情報（ディレクトリのモード、group と other のビット）までコピーしてしまう。git が記録するのは実行可能かどうかの 1 ビットだけである。また、転送元の末尾にスラッシュを付けると `.` 自身が転送対象になり、転送先ルートディレクトリのモードが上書きされる。exclude を付けてもルートのメタデータは保護できない。
5. 権限だけのずれを修正するときは、手動で chmod するのではなく `chezmoi apply --exclude scripts` を使う。apply からスクリプト実行だけを除外できるため、chezmoi が記録している「最後に書いた状態」と実体を一致させられる。
6. 同期や配置の結果は、終了コードだけでなく配置後のモードと内容も検証する。終了コードに現れない不整合がありうる。

## 配布対象の追加と撤去

1. 配布を絞る手段は 3 つあり、挙動が異なる。`.chezmoiignore` は「以降配置しない」だけで、配置先の既存ファイルには触れない。`.chezmoiremove` は全端末で無条件に削除する。テンプレートの描画結果が空の target は、その端末でのみ削除される。端末ごとに配置有無を分ける場合は、ignore ではなくテンプレートの出力を条件で空にする方式が適している。条件が変わった端末から、配置済みのファイルも自動で片付く。
2. `.chezmoiignore` は配置先のパスに対し、gitignore に近い glob で照合される。リポジトリ内の名前（`dot_claude` など）で書いても機能しない。`*` はディレクトリ区切りをまたがないため、`*.md` が除外するのは直下のみで下位階層はすり抜ける。ignore は他のすべての設定に優先し、`.chezmoiremove` の対象からも除外する。
3. source から削除したファイルは配置先に残る。撤去するときは、削除する commit の中で `.chezmoiremove` に同じパスを追記する。記載した行は対象ファイルがすでに存在しなくてもエラーにならないため残してよい。他端末の apply でも同じ片付けが効く。
4. 撤去の過不足は git 履歴から機械的に確認する。`git log --diff-filter=D` で source から削除したファイルを抽出し、「現在管理していない」「ignore に含まれていない」「`.chezmoiremove` に未記載」の 3 条件で絞り込む。手元の端末に残っていないことは、他端末に残っていないことの証明にならない。行の不足は残骸を残し、過剰な行は生きたファイルを削除して apply 全体を停止させる。
5. `chezmoi unmanaged` は記載漏れの残留ファイルを見つけるが、未マージのブランチから apply したファイルも同様に表示されるため、削除前に出どころを確認する。`chezmoi managed` には `.chezmoiremove` で削除される target も載り続けるため、一覧の見た目で判断せず apply の dry-run で結果を確認する。端末条件で分岐した変更は、dry-run を条件の両側（真と偽）で実行する。片側だけの確認では「この端末では変わらない」ことしか分からない。
6. git で追跡するファイルを apply の script が書き換える場合は、追記のみにする。削除も行うと、複数マシン間で差分が出続けて収束しない。apply の script が本体作業ツリーに追記した行（新規スキルを skill-approvals 一覧へ追加する 1 行など）を auto mode で本体に直接 commit すると自己改変として拒否される。ユーザーの了承後に worktree で同じ 1 行を commit して PR にすると通り、merge 後に本体を ff で追従させる。

## 対象を絞った apply と、run script が作るファイル

1. `chezmoi apply <target>` は対象ファイルだけを配置し、run script は実行しない。引数に管理対象外のパスを 1 つでも混ぜると、他の引数も含めて何も配置せずに終了する。配置先に親ディレクトリがまだない新規ファイルを単体で指定すると、`stat ... no such file or directory` で失敗する。そのファイルのディレクトリごと指定して apply し直すと配置される。
   - external（例: `~/.local/share/casm`）だけを最新化したい場合は、引数なしの `chezmoi apply --refresh-externals` を避ける。特に本体 checkout に別ブランチの未マージ変更がある場合は厳禁である。先に `chezmoi status --refresh-externals <target>` と `chezmoi source-path` で対象が単体であることを確認する。確認後に `chezmoi apply --refresh-externals <target>` で単体反映する。
2. settings.json のように、run script が複数部品から組み立てて生成するファイルは target 指定では更新されない。該当 script だけをレンダリングして単体実行すると、他の script の副作用を避けられる。複数のソース断片から「配置済みファイルを参照する」生成物は、部分適用後に参照先の実在を確認する。
3. `run_onchange_` は描画後の内容のハッシュが変わると再実行される。script を修正すると、修正箇所と無関係な処理まで一度は再実行される。apply の序盤で sudo を要する script が失敗すると、後続の反映がすべて停止する。
4. `create_` は初回のみ作成する属性である。後からテンプレートを変更しても、作成済みの配置先ファイルには反映されない。
5. `modify_` script は配置先のファイルを入力として受け取り、加工した結果を出力する。実行時にツールが追記した項目は apply をまたいで残るため、一時的な項目は配置先から直接削除する。
6. 配置後に別ツールが書き換えるファイルを通常ファイルで管理すると、chezmoi は「外部から変更された」とみなして確認を求め、非対話の apply 全体が exit 1 で停止し、run_after script も実行されない。吸収する方法は 3 つある（毎回 repo の内容で上書きする `modify_`、1 つにまとめる symlink、script でのコピー）が、それぞれトレードオフが異なる。もう 1 つの吸収方法は、配置先にだけ増えた行をソースへ取り込んで commit することである。Codex が `~/.codex/rules/default.rules` に許可行を追記して apply が停止した際は、同じ行を `home/dot_codex/rules/default.rules` に追加して commit してから apply し直すことで通過した。ただし Codex が追記するたびに再発するため、根本策は別文書に残す。
   - Claude Code は `~/.config/git/ignore` に `**/.claude/.cc-writes/` が無いと末尾へ追記する。source の `home/dot_config/git/ignore` にこの行を入れてあるので、通常は差分にならない。それでも `MM` 差分で非対話 `apply` が止まったら、`chezmoi status` と `chezmoi diff ~/.config/git/ignore` で差分を確認する。ユーザー了承後に `chezmoi apply --force --no-tty ~/.config/git/ignore` で単体適用してから全体 `apply` へ進む。全体への `--force` は使わない。
7. `has changed since chezmoi last wrote it` で停止するのは、persistent state が記憶している前回の内容と現在のファイルが異なる場合である。2 つのファイルの更新時刻が一致するかは、ユーザーが修正したのかツールが書き換えたのかを切り分ける最初の手がかりになる。
8. 配置済みファイルと `chezmoi cat` を比較するときは、整形込みの差分をそのまま読まず、`jq -S` などで正規化してから比較する。複数のテンプレートが同じ部品を引数違いで呼ぶ場合、1 行の変更が複数の出力に影響する。
9. 復旧手順を文書に書くときは、その手順が仕組み上実際に動作するかを検証する。復旧手順は執筆時点で実行されないことが多く、誤りに気づきにくい（`run_onchange` の仕組み上「apply で作り直す」が機能しない案内の例がある）。

## 配置と読み込みのずれ

- Mod の通知が届いても、settings に登録された hook の稼働を確認したことにはならない。両者は別の仕組みであるため、hook 自身の記録を照合する。
- headless の検証では、settings.json の `env` が起動時に指定した `CLAUDE_CODE_PLUGIN_DIRS` を上書きしていないか確認する。読み込まれた実装は、その実装だけが書き出す記録の形式と時刻でも照合する。

1. 同じ apply でも反映タイミングは 3 通りある。rule は次のターンから読まれ、Mod と agent 定義はセッション起動時に読み込まれる。hook と CLI は呼び出しのたびに別プロセスで実行される。「apply したのに効かない」ときは、まずどの読み込み方式かを確認すると原因を絞れる。
2. 動作確認は 3 段階で行う。まず、サンプル入力を手動で渡して script を単体実行する（処理そのものの確認）。次に登録状態を確認する（`/hooks` の一覧に出るか）。最後に、新規セッションで動作を確認する。`settings.json`・`~/.gemini/config/hooks.json` への新規登録と新規 `~/.gemini/config/GEMINI.md` はセッション起動時に読まれる。そのため現在のセッションが配備前に起動していれば、そこで未登録や未反映と見えるのは当然である。
   - `environment.d` と、その新 `PATH` に依存する `~/.gemini/config/hooks.json` の `PreToolUse` hook を同時に `apply` すると自己ロックし得る。稼働中の `antigravity-cli-daemon.service` が旧 `PATH` のまま新規 hook だけ即時発火し、同一セッション内の後続ツール呼び出しが失敗するためである。この種の配備では `apply` 後に外部端末で `rc-sync restart agy` を依頼してから後続検証へ進む。
3. hook を配置する前に、作業ツリー側で同じ入力を guard に流しておく。読み込めない hook を配置してすべての Bash が拒否される事故を配置前に検出できる。
4. 画面通知とモデルへの入力は別の経路である。systemMessage は画面にのみ表示され、モデルの入力には入らない。効果がないとき、「条件を満たさなかった」のか「読み込まれていない」のかは、プロセスの起動時刻と起動時の環境変数で切り分ける。settings.json の env は起動後に読み直されて子プロセスに渡るが、プラグインディレクトリは起動時にしか読まれないため、Bash で見える環境変数だけでは読み込み有無を判定できない。
5. hook がまったく動作しないときは、settings.json の `disableAllHooks` が true になっていないかを先に確認する。run_onchange script は描画後の内容が変わらないと再実行せず、settings の統合もテンプレートにないキーを残すため、`chezmoi apply --force` でも元に戻らない。`/hooks` の確認か jq の `del(.disableAllHooks)` で直接削除すると復旧する。

## 依存の供給網

1. バージョンがどこで決まるかを変更前に確認する。要求側（mise の固定値）と供給側（action が検証済みとして抱える digest）が別箇所にある場合があり、1 か所にはまとまらない。mise の短縮名は registry の別名であり、実際の取得方法は registry 側が決める。切り替える前に `mise registry <名前>` で参照先を確認する。短縮名が別のツールを指すことがある。
2. Renovate の分類は、どの manager が依存を検出したかで決まる。同じ依存でも、workflow の `with:` 経由なら github-actions、package.json 経由なら npm 扱いとなり、別ブランチに振り分けられる。mise の `cargo:zizmor` の depName は接頭辞ごと `cargo:zizmor` のため、ルールは接頭辞を含めて書く。Renovate は mise の短縮名を自前の対応表で解決し、表にない名前は更新が黙って停止するため、掲載有無を別途確認する。
3. 更新設定は `--platform=local --dry-run=lookup` で、PR を作成せずにどのブランチに何が入るかを確認する。次の更新が来るまで結果が見えない設定の検証に適している。
4. 待ち期間（`minimumReleaseAge`、mise の `minimum_release_age`）が効くのは、バージョン範囲や latest から解決するときだけである。バージョン固定の指定は待たずに入る。`bun install --frozen-lockfile` は解決をスキップするため待ち期間の対象外であり、配置時の改変を防ぐのは lock の integrity ハッシュである。グループ化しても待ち期間は依存ごとに評価され、manager が違えば片方にしか掛からない。
5. 取得は「ダウンロードしてから実行」にする。`curl -f URL | sh` は、pipefail のないシェルでは curl が何も出力せずに失敗しても sh が空入力を終了コード 0 で読み終えるため、失敗が隠れる。ダウンロード途中で切断されると前半だけが実行される。取得が完了する前に実行せず、失敗は後続処理へ伝播させる。
6. digest の照合は、独立した上流の公開値とも比較する。Renovate は checksums.txt に現在の digest が見つからないと tarball を自前で取得して hash を生成する。その値は tarball との照合なら必ず一致するため、「配布物と sha が一致するか」の検査をすり抜ける。上流の公開値と照合する検査を別に置く。
7. 取得物の照合は workflow の `run:` 内に書く。arbitre の unverified-download は run の本文だけを見るため、照合を script ファイルに移すと検出が消える。これは修正されたのではなく見えなくなっただけである。CI が実行する文面をそのまま抽出し、偽の curl に向けて実行すると、実際に走る文面そのものを検証できる。

## Chezmoi ファイル管理

### 一般的なルール

- merge しただけでは配置先は変わらない。`~/.local/bin` の CLI や `~/.claude` の hook は、本体 checkout の master を更新して apply するまで旧バージョンで動作する。新しい挙動を前提とする場合は、配置先のバージョンを先に確認する。

- **ファイル名変換**: `dot_*` → `.*`（例: `${projectRoot}/home/dot_claude/foo.txt` → `~/.claude/foo.txt`）
- **パーミッション**: `private_*` → パーミッション 600 で配置する
- **テンプレート**: `.tmpl` 拡張子で動的生成する

### ディレクトリ構造

- **`.chezmoiroot`**: リポジトリルートの `.chezmoiroot` ファイルに `home` と記載する
  - chezmoi source state は `${projectRoot}/home/` 配下に格納する
  - `.chezmoi.sourceDir` → `${projectRoot}/home/`
  - `.chezmoi.workingTree` → `${projectRoot}/`（リポジトリルート、不変）
  - リポジトリルートにあるファイル（`package.json` 等）を参照するテンプレートでは `workingTree` を使用する

### このプロジェクト独自のルール

- **グローバル設定**: `${projectRoot}/home/dot_claude/CLAUDE.md` → `~/.claude/CLAUDE.md`
  - 編集する場合は `${projectRoot}/home/dot_claude/CLAUDE.md` を変更してから `chezmoi apply` を実行する

- **Settings.json 分割管理**: `.settings.base.json.tmpl`, `.settings.permissions.json`, `.settings.hooks.json.tmpl` → `run_onchange_update-settings-json.sh.tmpl` で jq 統合する
  - **重要**: hooks の変更は `.settings.hooks.json.tmpl` を編集してから `chezmoi apply` を実行する
  - `enabledPlugins` は `claude plugin` CLI が管理し、settings.json 更新時に保持する

- **~/.claude.json 自動管理**: `package.json` の dependencies からバージョンを読み取り、jq でマージする
  - **管理対象 MCP**: chrome-devtools-mcp, @playwright/mcp
- **プラグイン管理**: `home/.chezmoidata/claude_plugins.yaml` で宣言的に管理し、`chezmoi apply` で自動インストール/削除する
- **グローバル textlint**: `home/dot_config/textlint/`（package.json + `.textlintrc.json`）→ `~/.config/textlint/`。`run_after_10-install-textlint-deps.sh.tmpl` が apply 末尾で `bun install --frozen-lockfile --ignore-scripts` を実行する（`bun.lock` を追跡）。実行するのはサードパーティの `preset-japanese` のみであり、tanteki の独自ルール 2 本は japanese-check の `check --profile` に含まれる。`~/.local/bin/textlint-global` ラッパーによりどこからでも同一設定で実行できる（`--text "..."` / `-` で stdin）。ルール追加時は package.json と `.textlintrc.json` を編集してから `chezmoi apply` を実行する
- **formal-check のランタイム**: `home/dot_config/formal-check/`（package.json + bun.lock の z3-solver）→ `~/.config/formal-check/`。`run_after_10-install-formal-check-deps.sh.tmpl` が `bun install --frozen-lockfile --ignore-scripts` を実行し、成功時に `.install-state` を出力する。`tla2tools.jar` は `home/.chezmoiexternal.toml.tmpl` の external として管理する。状態の読み込みは `.skills/formal-check/scripts/lib/runtime.mjs` が行う
- **ja-check-keep の注記**: 理由の末尾に `shiori: JA-<番号>` を付与し、同じ番号を `.config/shiori/registry.json` に `kind: intentional` として登録する（番号は台帳の最大値の次）。CI の「Lint」workflow にある shiori ステップが、台帳にない番号や文書から消えた番号をエラーにする。記述例には実在する番号を書かない（ADR-0048）

## 届く経路

既存の description が chezmoi の apply/status や配布対象の変更を扱う場面を案内する。
