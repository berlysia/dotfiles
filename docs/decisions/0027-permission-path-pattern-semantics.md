# ADR-0027: hook は権限のパスパターンを Claude Code 本体と同じ規則で読む

## Status

accepted (2026-10-06)

`/x` の基準をルールの出どころから読む改訂を含む（Amendments）。

## Context

Claude Code の権限設定（`permissions.allow` / `permissions.deny`）は、本体と hook の両方が読む。hook は `auto-approve`（PreToolUse）と `file-access-guard`（PreToolUse）において、`Edit(~/.config/**)` のようなルールのパス部分を自前の関数でパスと比較していた。その結果、同じ行の意味が本体と hook で食い違っていた。

きっかけは、`claude -p` で Document Workflow を実行した際、workflow dir の `research.md` への Write が `No patterns matched` で 6 回拒否されたことである。調査の結果、次の 4 つの食い違いが見つかった。

1. hook は Write を `Write(...)` のルールのみで判定していた。設定に `Write(...)` のルールは 1 件もない。本体は Edit のルールで判定する。
2. hook は相対パターンを部分文字列として比較していた。`Write(sub/**)` を追加すると、`<repo>/sub/../../x` や `<repo>/xsub/y` も allow になった。本体は現在のディレクトリ配下のみを区切り単位で比較する。
3. allow の `Edit(!.git/**)` など 7 件が、1 件ごとに「そこ以外のすべての Edit を許可」として動作していた。`Edit(!.git/**)` の 1 件だけで `/etc/hosts` への Edit が allow になった。本体は allow の `!` に意味を与えていない。
4. `*` を含まない絶対パターン（`Edit(~/.zshrc)`、`Edit(/etc/passwd)`）は、hook では 1 件も一致していなかった。

本体のルールは公式ドキュメント（References）に記載されている。

## Decision

### D1: hook はパスの規則を本体と同じ規則で比べる

設定の 1 行が本体と hook で同じ場所を指すようにする。ルールのパス部分を「文字どおりの基準ディレクトリ」と「そこからの相対 glob」に解決し、対象パスを正規化した絶対パスに解決してから、区切り単位で比較する。

`grant` は allow ルールと比較する場合、`restrict` は deny ルールと比較する場合を指す。

| 本体の形                          | 基準             | glob（grant） | glob（restrict）              |
| --------------------------------- | ---------------- | ------------- | ----------------------------- |
| `//x`                             | `/`              | `x`           | 同じ                          |
| `/x`                              | `<settingsRoot>` | `x`           | 同じ                          |
| `~/x`                             | `<home>`         | `x`           | 同じ                          |
| `./x`                             | `<cwd>`          | `x`           | 同じ                          |
| `<名前>` または `**/<名前>`       | `<cwd>`          | `**/<名前>`   | `**/<名前>` と `**/<名前>/**` |
| `<名前>/**`（単一のディレクトリ） | `<cwd>`          | `<名前>/**`   | `**/<名前>/**`                |
| その他の相対                      | `<cwd>`          | そのまま      | 同じ                          |

`<settingsRoot>` はルールの出どころで決まる（D8）。`/` が 2 つ以上続くルールは `//` と同様に読む。`/` で終わるルールは `/**` を補って読む。空文字、`~`、`..` の区切りを含むルールは、allow では何も許可せず、deny ではそのパスのみを守る。`..` を含む `/x` の deny は、`<settingsRoot>` に結合して畳んだパスを守る。基準ディレクトリは glob に埋め込まず文字どおりに比較するため、`cwd` に `*` が含まれていても wildcard として解釈されない。

### D2: 相対パターンの基準は hook の入力の cwd

本体の「現在のディレクトリから」に合わせる。ADR-0023 の project root は使わない。作業ディレクトリが起動ディレクトリと異なるセッションでは、相対パターンは作業ディレクトリ側を指す。

`/x` の基準は cwd ではなく、D8 の `<settingsRoot>` である。相対パターンの基準は入力の cwd のみを読み、`/x` の基準は入力の `transcript_path`、`CLAUDE_PROJECT_DIR`、入力の cwd を読む。

### D3: `!` で始まる規則は何にも一致しない

本体は allow の `!` に意味を与えていない。hook の反転を廃止し、設定の `Edit(!.git/**)` など 7 件を削除した。代替ルール（作業ディレクトリ全体を許可する `Edit(./**)` など）は追加していない。deny の `!`（前に書いた相対 deny からの除外）は実装していない。

### D4: Write、MultiEdit、NotebookEdit は Edit の規則でも判定する

本体の「Edit のルールは、ファイルを編集するすべての組み込みツールに適用される」に合わせる。`Write(...)` のルールは追加しない。

ただし、Edit ルールを借りた allow は、危険なパス（`/etc/`、`/usr/`、`/bin/`、`/sbin/`、`/.ssh/`、`/.gnupg/`、`/.aws/`、`/credentials`、`/.env` を含むパス）には返さない。PermissionRequest の hook（`permission-auto-approve`）がこれらのパスへの書き込みを拒否しており、変更前の Write は PreToolUse で必ず `ask` になってその拒否判定に届いていた。PreToolUse が allow を返すとその判定がスキップされるため、判定に届く状態を維持する。判定ロジックは 1 か所にまとめ、2 つの hook で共有する。

### D5: workflow dir の文書を許可する規則を足す

allow に、workflow dir 直下の `.md` のみを指すルール（`<id>/` の直下）を追加した。`.md` と深さに絞ったのは、workflow dir には hook が管理する状態ファイル（`reviewer-runs.log`、`.tripwire-disabled` など）があり、`document-workflow-guard` が `.md` のみを実装 gate から免除しているためである。

### D6: `*` を含まない allow 4 件を消す

`Edit(~/.bashrc)`、`Edit(~/.gitconfig)`、`Edit(~/.gitignore_global)`、`Edit(~/.zshrc)` を設定から削除した。これら 4 件は変更前の hook では一致しておらず、`~/.zshrc` などへの Edit は `file-access-guard` の既定の deny（リポジトリ外で明示の allow がない）で停止していた。D1 により 4 件が一致し始めると、`file-access-guard` はパターン一致の段で allow を返し、既定の deny に届かなくなる。4 件を削除し、変更前の停止挙動を維持した。

**不変条件**: `file-access-guard` は、パターン一致の allow（step 5）を chezmoi の誘導（step 6a）と既定の deny より先に判定する。ホームのファイルを allow ルールに書くと、誘導にも既定の deny にも届かなくなる。

### D7: 解決は環境を読まない関数にする

ルールと対象を解決する関数は、引数のみで結果が決まるようにする。基準（`cwd` と `home`）は hook の最初で 1 回生成して渡す。絶対パスでない `cwd` は使わず、プロセスの作業ディレクトリにフォールバックする。

`/x` の基準はルールごとに異なるため、ルールと一緒に運び、比較時に文脈へ追加して渡す。環境変数を読むのは基準を生成する 1 か所のみとする。

### D8: `/x` の基準は、規則の出どころで決まる

本体は `/x` を、ルールを定義した設定の出どころごとに決まるディレクトリからのパスとして読む。hook も同じ場所から読む。

| 出どころ                   | hook が読むファイル                                                       | `/x` の基準（`<settingsRoot>`） |
| -------------------------- | ------------------------------------------------------------------------- | ------------------------------- |
| ユーザー設定               | `<home>/.claude/settings.json`                                            | `<home>/.claude`                |
| プロジェクトの設定         | `<git toplevel>/.claude/settings.json`                                    | セッションの基準ディレクトリ    |
| プロジェクトのローカル設定 | `<git toplevel>/.claude/settings.local.json`（`auto-approve` のみが読む） | セッションの基準ディレクトリ    |
| テスト用の環境変数         | `CLAUDE_TEST_ALLOW` / `CLAUDE_TEST_DENY`                                  | セッションの基準ディレクトリ    |

テスト用の環境変数のルールは設定ファイルを持たないため、本体が CLI フラグのルールに使う基準と同じにした。どのファイルにどの基準を付けるかは 1 か所に置き、2 つの hook はその結果から読むファイルを選ぶ。

「セッションの基準ディレクトリ」は、本体の primary working directory である。セッションを起動したディレクトリで始まり、Bash の `cd` では動かず、`EnterWorktree` で worktree に移り、`ExitWorktree` で元に戻る。hook の入力にこの場所を表す項目はない。

入力の `transcript_path` の親ディレクトリ名が、この場所の絶対パスを符号化したもの（UTF-16 の 1 単位ごとに ASCII の英数字以外を `-` に置き換える。連続する `-` はまとめない）であり、この場所と一緒に動く。名前から元のパスには戻せないため、hook は候補パスを同じルールで名前に変換して比較し、次の順で決定する。

1. `CLAUDE_TEST_CWD` が絶対パスなら、それを使う（テスト用の上書き）。
2. `transcript_path` が絶対パスなら、その親ディレクトリ名を取得する。`CLAUDE_PROJECT_DIR`、入力の cwd、入力の cwd の親ディレクトリ（近い順、ルートは含めない）の順に、名前が一致した最初のものを使う。
3. 一致するものがなければ、`CLAUDE_PROJECT_DIR`、入力の cwd の順に、最初の絶対パスを使う。
4. いずれも絶対パスでなければ、プロセスの作業ディレクトリを使う。

2 の候補は `..` を畳み、末尾の `/` を落としてから名前と比較し、その値を基準にする。3 と 4 は書かれたとおりの値を返す。いずれもルール解決時に同じ畳み方を通る。symlink は解決しない。基準は glob に埋め込まず、D1 のとおり文字どおりに比較する。

名前の付け方が変わると 2 は一致しなくなり、hook は何も知らせずに `CLAUDE_PROJECT_DIR` を使う。気づく手段として、SessionStart の hook が `source` が `startup` のときに、入力の cwd から作った名前と `transcript_path` の親ディレクトリ名を比較し、合わないときだけ 1 行を出力する。点検が比較するのは起動ディレクトリのパスに含まれる文字のみであるため、パスが英数字と `/` だけなら他の文字の扱いが変わっても一致したままで気づけない。

## 却下した代替案

`/x` の基準についての代替案は次のとおりである。

- **設定を読む時点で `/x` を絶対パスの形に書き換える**: 基準がルールの文字列に入り、基準のパスに `*` や `[` があると wildcard として読まれる。D1 の「基準は文字どおりに比較する」を保てない。
- **基準を `CLAUDE_PROJECT_DIR` に固定する**: 途中で `EnterWorktree` を使った後、本体と別の場所を指す。
- **PostToolUse で `EnterWorktree` の結果をセッションごとに記録し、基準の候補に追加する**: 記録が必要になるのは入力の cwd が基準配下にない場面だけで、`claude -p` の観測では追加の作業ディレクトリへ `cd` した場合に限られた。subagent や再開したセッションで名前が基準を指さない場面は、名前で検算する記録では補えない。一方、hook・状態ファイル・hook の登録・登録外れを検知する点検というコストがかかる。状態ファイルは `<home>/.claude` 配下に置くことになり、判定対象（モデル）が書き換えられるため読む側に防御が必要になり、同名の別ディレクトリを基準にさせる経路も 1 本増える。得られる効果に見合わないため採用しない。
- **deny を常に `CLAUDE_PROJECT_DIR` と入力の cwd の両方から読む**: Bash の `cd` の後に、本体が許可する `<cwd>/x` を hook が拒否する。同じ 1 行が 2 つの層で別の場所を指す状態を deny 側に作ってしまう。
- **allow を両方の基準で一致したときだけ許可する**: Bash の `cd` の後に、プロジェクト設定の `/x` の allow が何にも一致しなくなる。
- **選んだ候補が `CLAUDE_PROJECT_DIR` でないときだけ、deny を両方の基準で評価する**: 同名の別ディレクトリ F を選んだ場合、F と `CLAUDE_PROJECT_DIR` のいずれも本体の基準ではないため、守る場所が増えない。
- **選んだ候補が worktree の置き場所にあることを条件に追加する**: 置き場所は `.claude/worktrees/`、リポジトリごとの規約、`WorktreeCreate` の hook が返す任意の場所があり、hook 側が置き場所の規約を持つことになる。
- **一致がないことを tool 呼び出しのたびに知らせる**: 一致がない状態はテスト入力や subagent でも起きるため、名前の付け方が変わった合図にならない。
- **2 つの hook の設定読み込みを 1 つにまとめる**: `file-access-guard` がローカル設定や deny を読み始め、`/x` の読み方と無関係な判定まで同じ変更で変わってしまう。

## Consequences

### Edit の allow が狭まった

`auto-approve` が Edit と Write を allow にするのは、`/tmp`、`~/.config`、`~/.local`、`~/workspace`、`~/.claude/plans` の配下と、作業ディレクトリの workflow dir の文書、およびプロジェクト設定が追加するルールの範囲のみになった。それ以外の場所では `ask` になる。変更前は、Edit は場所を問わずほぼ allow だった。

### 規則を書くときに知っておくこと

- ファイルシステムの絶対パスは `//` で書く。`/x` はユーザー設定では `~/.claude/x`、プロジェクト設定では `<セッションの基準ディレクトリ>/x` を指す（D8。起動ディレクトリまたは入った worktree）。
- allow に名前だけのルール（`Edit(*.md)`）を書くと、作業ディレクトリ配下の任意の深さに一致する。単一のディレクトリ（`Edit(src/**)`）は `<cwd>/src` のみに一致し、任意の深さにするには `Edit(**/src/**)` と書く。
- 相対の deny が守るのは作業ディレクトリ配下のみである（本体と同じ）。作業ディレクトリ外まで守る deny は `//**/` で書く。
- `*` はドットで始まる名前にも一致する。`Read(**/*.test.*)` は `.env.test.local` にも一致する。
- `..` を含むルールは、allow では何も許可せず、deny ではそのパスのみを守る。

### 本体と合わせていない点

hook が本体より広く許可する側:

- **symlink**: `auto-approve` は解決先を見ない。`file-access-guard` は字句の形と realpath の形の両方で判定するが、指す先が Edit の allow の範囲にあれば通す。Edit では変更前から同じである。

hook が本体より多く止める側:

- **`!` 付きの deny**: hook は除外を行わない。
- **危険なパスへの Write**（D4）: Edit には同じ判定がない。判定は部分文字列で行うため、`.env.example` のような名前も停止する。解消するには Edit にも同じ判定を入れるか、判定を設定の deny ルールに移す必要があり、いずれも Edit の現在の挙動を変える。
- **一致するルールがないときの `ask`**: 本体はその権限モードで判定するが、hook は `ask` を返す。

`/x` の基準と読む設定ファイル:

- **名前が一致する候補がないときの基準**: D8 の 2 で一致がないと、hook は `CLAUDE_PROJECT_DIR` を基準にする。本体の基準が `CLAUDE_PROJECT_DIR` と同じ間（起動場所にいる、`-w` で始めた）は一致する。セッション途中で worktree に入った後に一致がなくなると、プロジェクト設定の `/x` は hook では元の場所、本体では worktree を指す。一致がなくなるのは、入力の cwd が基準配下にない場合（worktree に入った後、追加の作業ディレクトリへ `cd` した場合に当たる見込み。未検証）と、`transcript_path` の親ディレクトリ名が基準を指さない場合（名前の付け方は公式ドキュメントになく、再開したセッションと subagent では未観測）である。
  - ずれの向き: deny `/sub/**` では、worktree 配下は本体が自身の deny で拒否するため実害はなく、元の場所配下は hook が余分に拒否しうる（Write は本体が worktree のセッションとして先に拒否する。Edit は未検証）。allow `/sub/**` では、worktree 配下は承認確認が 1 回増え、元の場所配下は hook が承認なしで通しうる。`sed -i` の推論は Edit の allow を使うため、元の checkout への `sed -i` を hook が許可しうる（本体の扱いは未確認）。
  - hook の `/x` の deny が効くのは、ファイルを扱うツール呼び出しのみである。Bash コマンド内のパスに当たる deny は `Bash(...)` のルールだけで、`sed -i` の推論は Edit の deny を見ない。
- **同じ名前になる別のディレクトリ**: 名前は英数字以外をすべて `-` にするため、長さが同じで区切り文字だけが異なるパスは同じ名前になる。候補は `CLAUDE_PROJECT_DIR` を先に比較するため、本体の基準が `CLAUDE_PROJECT_DIR` と同じ間は起きない。途中で worktree に入った後、入力の cwd またはその親が worktree と同じ名前の別ディレクトリ F であれば、hook は F を基準にする。ずれの向きは上と同じで、F の配下を hook が余分に拒否または許可する。
- **相対パターン**の基準は入力の cwd であり、`cd` で動く（D2）。`/x` のルールが `cd` で動かないという性質は、上の条件のときに限って崩れる。
- **読む設定ファイルの集合**: 次の場合、hook と本体は異なるファイルを読む。

  | 場合                                                                     | 本体                                                      | hook                                                       |
  | ------------------------------------------------------------------------ | --------------------------------------------------------- | ---------------------------------------------------------- |
  | サブディレクトリで起動                                                   | `<起動した場所>/.claude/settings.json` のみ。親は読まない | `<git toplevel>/.claude/settings.json`                     |
  | worktree のセッション                                                    | ローカル設定は main checkout のもの                       | `auto-approve` は `<worktree>/.claude/settings.local.json` |
  | ローカル設定                                                             | 読む                                                      | `file-access-guard` は読まない                             |
  | `--settings`、CLI フラグ、managed settings、セッション中に追加したルール | 読む                                                      | 読まない                                                   |
  | `CLAUDE_CONFIG_DIR` を設定している場合のユーザー設定                     | 未確認                                                    | `<home>/.claude/settings.json` に固定                      |

- **基準の値**: `CLAUDE_PROJECT_DIR` も入力の cwd も絶対パスでない場合、プロセスの作業ディレクトリが基準になる。ユーザー設定の `/x` の基準は `HOME` の値に従い、`HOME` が相対パスなら基準も相対パスになる。基準は書かれたとおりのパスで比較し、symlink を解決しない。

### 受け入れた限界

- Write が allow になる範囲に、workflow dir の hook 管理の状態ファイルが入る場合がある（workflow dir が `~/.local` や `~/workspace` の配下にあるとき）。`document-workflow-guard` は `.md` 以外を実装 gate に回す。Edit では変更前から同じである。
- D5 のルールは、別のセッションの workflow dir の文書にも一致する。承認の成立には `approvals.log` に記録された hash との一致が必要であるため、別のセッションの承認行を書き換えても承認にはならない。

### 確認した事実

hook の deny は、別の hook の allow に勝つ。`claude -p` の子セッションに workflow dir の `approvals.log` を Edit させて検証した。`auto-approve` はこの Edit に allow を返したが、`document-workflow-guard` が拒否し、ファイルは書き換わらなかった。この優先順位は公式ドキュメントに記載がなく、`document-workflow-guard` と `file-access-guard` の deny はいずれもこの優先順位に依存している。

公式ドキュメントによれば、PreToolUse の hook が allow を返しても、本体の deny と ask のルールは別に評価される。hook が呼び出しを停止した場合（exit 2）は、allow ルールより優先される。

設定の ask ルールと hook の関係は、Claude Code 2.1.296 において、`Read(//tmp/**)` の allow に一致するパスについて検証した（allow に一致しないパスでは未計測）。

- 自動承認 hook を登録していないとき、ask ルールに一致する Read は、対話セッションで確認を出し、`claude -p` では拒否になる。
- PermissionRequest の hook の allow は、ask ルールの確認を抑える（`permission-auto-approve` のみを登録すると、ask ルールに一致する Read が `claude -p` で読めた）。公式ドキュメントに PermissionRequest の hook についての記載はない。
- PreToolUse の hook の allow は、ask ルールの確認を抑えない。公式ドキュメントの記述と一致する。
- ask ルールと deny ルールは、symlink を Read した際、リンク先のパスにも照合される。
- `.env` 系の Read を hold するようにした後は、3 つの hook（`auto-approve`、`permission-auto-approve`、`permission-llm-evaluator`）を登録した `claude -p` で、ask ルールに一致する `.env` の Read は拒否になり、3 つの hook の `held:` が判定ログに残り、allow はなかった。`.env.example` は読めた。対話セッションでは `.env` の Read に確認が出た。subagent 内の Read も同じ結果だった。

これらは設定の ask ルールについての計測であり、PreToolUse の hook が返す `ask` とは別のものである。

`/x` の基準は Claude Code 2.1.289 の `claude -p` で、存在しないパスへの Write の結果文面を読んで確認した（Edit でも 1 回確認した）。

- プロジェクト設定とローカル設定の `/x` の基準は、セッションを起動したディレクトリである。Bash の `cd` の後も動かない。git のルートでも `.claude/` の親でもない。
- サブディレクトリで起動すると、親の `.claude/settings.json` のルールは適用されない。
- `-w` で始めた worktree セッションと、途中で `EnterWorktree` した後は、基準は worktree である。
- ユーザー設定の `/x` の基準は `~/.claude` である。
- `//x` はファイルシステムの絶対パスである。
- hook の入力に、`EnterWorktree` の後に増える項目はない。`CLAUDE_PROJECT_DIR`、入力の cwd、読んだファイルの `.claude/` の親は、いずれも本体の基準と一致しない場面がある。`transcript_path` の親ディレクトリ名のみが、全場面で本体の基準を符号化していた。符号化ルール（D8）は公式ドキュメントにない。観測した文字は `/`、`.`、`_`、空白、日本語、絵文字で、絵文字 1 字は `-` 2 つになる。

## Amendments

### 2026-10-06: `/x` を規則の出どころから読む

hook の `/x` の読み方を Claude Code 本体に合わせるため、D1 の表の `/x` の行、D2、D7 を書き直し、D8 を追加した。D1 の「設定の 1 行が本体と hook で同じ場所を指すようにする」は変わらない。変更後のルールは Decision に反映してある。観測の表と手がかりの比較は、改訂時点のファイルから `git show 01385b992ed92f40579f08f6d999c3a1d8bc6925:docs/decisions/0027-permission-path-pattern-semantics.md` で参照できる。

## References

- ADR-0023（workflow dir と project root）
- Claude Code の公式ドキュメント「Configure permissions」の「Read and Edit」「Symlinks」「Extend permissions with hooks」（`https://code.claude.com/docs/en/permissions.md`、2026-10-06 に読んだ版）
