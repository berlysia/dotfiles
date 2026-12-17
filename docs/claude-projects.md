# Claude Projects の共通指示

claude.ai の Claude Projects すべてに適用する指示を記載する。
各 Project の指示欄にはこの文書の raw URL と、その Project 固有の指示だけを書く。

- 調整役とスレッドは、作業の最初に毎回この文書を読み、従う。compact の要約から作業を再開したときも読み直す。
  - plugin `projects-instructions` が `[projects-instructions]` で始まる全文を会話に入れていれば、それが最新の版であり、読み直さなくてよい。
- 正とするのは master の最新版である。リポジトリを clone したスレッドは master を、clone していない調整役は次の raw URL を読む。
  - `https://raw.githubusercontent.com/berlysia/dotfiles/master/docs/claude-projects.md`

## 指示

- casm の project と共通の指示 `docs/projects-common.md` を読み、従う。
  - clone していない場合は次の raw URL を読む。
    - `https://raw.githubusercontent.com/berlysia/dotfiles/master/docs/projects-common.md`
- スレッドは作業の最初に、グローバル CLAUDE.md の元ファイル `home/dot_claude/CLAUDE.md` と、その `@` 行が読み込む rules を読み、従う。
  - クラウドのスレッドには `~/.claude/` もリポジトリの hook も読み込まれない（2026-12-17 に確認）。plugin `projects-instructions` が master の版をファイルに書き出し、読むべきパスを会話に入れる。その案内があればそのファイルを読む。
  - 案内が無いときは、次の raw URL を読む。
    - `https://raw.githubusercontent.com/berlysia/dotfiles/master/home/dot_claude/CLAUDE.md`
  - 自分で読む場合、本文中の `~/.claude/` は `home/dot_claude/` に読み替える。
    - 例：`~/.claude/rules/workflow.md` → `home/dot_claude/rules/workflow.md`

## 納品

- 終える前の検査は、リポジトリの `scripts/check.sh` が担う。クラウドのスレッドでは plugin の Stop hook が、ベースから変わっていれば実行し、失敗すればターンを終えさせない。返事には通った出力の要点を書く。
- 未コミットの変更を捨てる git 操作（`reset --hard`、`checkout -- .`、`restore`、`stash drop`、`clean -f` など）は、plugin が 1 回目を拒否する。同じコマンドの 2 回目は利用者の確認に回る。
- スレッドが変更した作業は、既定の枝への取り込みと作業枝の削除まで終えて完了とする。PR を出しただけでは終えない。
  - 取り込みは各リポジトリの規則に従う（dotfiles は merge commit）。
  - クラウドからの枝の削除はプロキシに拒否される。リポジトリの「Automatically delete head branches」で GitHub に消させる。設定が無いリポジトリでは、残った枝を最後の返事に挙げる。

## casm を呼ぶ

- Claude 以外の agent（Codex・agy など）に任せたい作業は、Projects のスレッドから casm に頼んでよい。
- クラウドのコンテナには casm と hub が無い。hub を動かしている端末で Remote Control のセッションを始め、casm のスキルに沿って頼ませる。
  - 頼むのは `casm say <project>` か `casm spawn`、待つのは `casm follow` か `casm wait` である。
- 結果は Remote Control のセッションから受け取り、スレッドの返事にまとめる。casm 側のカードへの答えと納品の承認は、casm の窓で人がする。

## この文書の更新

- casm の project にも当てはまる指示は `docs/projects-common.md` へ、Claude Projects だけに当てはまる指示はこの文書へ PR で追加する。
- 特定の Project だけに必要な指示は、その Project の指示欄に書く。

## 入れ直しの仕組み

- plugin `projects-instructions`（`plugins/projects-instructions/`）は、Claude Projects の会話（環境変数 `CLAUDE_CODE_PROJECTS_SESSION=1`）でだけ動く。
  - 開始時・`/clear` 後・compact 後に、この文書と `docs/projects-common.md` の master の全文を会話に入れる。
  - wake ごとの再開と各発言の前には、master の全文が前回入れた版から変わったときだけ入れ直す。発言の前の取得は 60 秒に 1 回までとする。
  - 取得に失敗したときは前回の写しを使う。写しも無ければ、指示欄の raw URL を自分で読むよう伝える。
  - クラウドのスレッドには、グローバル CLAUDE.md と rules を `~/.claude/projects-instructions/global/` に書き出し、パスだけを入れる。hook が会話に足せる文字数は 10,000 字までで、全文は収まらないため。
- 同じ plugin が、クラウドのスレッドで次の 2 つの hook を動かす。リポジトリの hook と deny のルールはクラウドのスレッドに読み込まれないため、plugin が代わりに担う。
  - PreToolUse（`git-guard.mjs`）：未コミットの変更を捨てる git 操作を、1 回目は拒否して代わりの手段を示し、同じセッションで同じコマンドの 2 回目は ask にする。
  - Stop（`stop-check.mjs`）：作業ディレクトリかその直下のリポジトリに `scripts/check.sh` があり、ベースから変わっていれば実行する。失敗すれば exit 2 で差し戻し、3 回続けて失敗したら通知を付けて終えさせる。同じ作業ツリーで一度通れば再実行しない。
- 入れ方：claude.ai の <https://claude.ai/customize/plugins> で marketplace に `berlysia/dotfiles` を足し、`projects-instructions` を入れる。master への merge で新しい版が配られる。
- リポジトリの `.claude/settings.json` の SessionStart hook（`home/dot_claude/CLAUDE.md` と `rules/` を `~/.claude/` に写す）は、Projects のスレッドでは動かない。リポジトリ 1 つで始めるクラウドのセッション（`claude --cloud`）向けに残す。
