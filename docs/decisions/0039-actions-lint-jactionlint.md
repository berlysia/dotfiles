# ADR-0039: ツールのデフォルトを TypeScript 7 / oxlint / oxfmt / tsdown / fallow / jactionlint にそろえ、Actions の lint は jactionlint 1 本にする

## Status

accepted (2026-10-21)

## Context

新規 TS プロジェクトの推奨（`git show e9f9ecdd7e:home/dot_claude/rules/typescript-new-project.md`、`.skills/apply-harness-practices/`）は prettier と knip を推奨しており、bundler と GitHub Actions の lint については記載がなかった。推奨を管理するこのリポジトリ自身も二段構えになっていた。

- 整形: oxfmt の後に yml/yaml のみ prettier に回していた
- dead code: 週 1 回の gc が `bunx knip` で報告していた
- Actions の lint: CI は actionlint（reviewdog）と zizmor を別々の job で走らせ、ローカルの `lint:actions` と pre-push は zizmor のみを走らせていた

二段構えは対象の分け方が 2 か所に分散してずれやすい。ローカルと CI で走るツールが異なると、CI で初めて失敗する。

ユーザーは、推奨と dotfiles 自身の両方を移行すること、similarity-ts を残すこと、jactionlint が zizmor 相当なら default profile で zizmor も置き換えること、jactionlint にしかない検出は機械的な分を修正しセキュリティの分は個別に判断することを選択した。

## Decision

1. 新規 TS プロジェクトの推奨を TypeScript 7 / pnpm / oxlint / oxfmt / tsdown（ライブラリの bundle）/ fallow（dead code）/ jactionlint（default profile）にする。npm ツールは devDependencies に完全なバージョンで、jactionlint は mise の `"github:jdx/jactionlint"` に完全なバージョンで固定し、jactionlint の更新は CI 結果を確認して人が取り込む。重複検出は similarity-ts を残す（fallow dupes は関数単位の類似度スコアを出さない）
2. dotfiles の整形は oxfmt のみにし、prettier と `.prettierignore` を削除する。oxfmt が構文エラーにするテンプレート（`.skills/claude-action-bootstrap/assets/workflows/auto-fix-dependencies.yml`）のみを `.oxfmtignore` に記載する
3. knip を fallow 3.32.0 に置き換える（`.fallowrc.json`）。gc は fallow の終了コードで clean / 検出あり / 失敗（終了コード N）を書き分け、失敗しても gc は停止しない
4. Actions の lint は jactionlint 1 本にし、CI・`bun run lint:actions`・pre-push が同じバージョンと同じ設定（`.github/jactionlint.yaml`、`online: true`）を使う。CI の actionlint と zizmor の job、`zizmor.yml`、`cargo:zizmor` の固定、renovate の zizmor グループを削除する
5. jactionlint のバージョンは `home/dot_config/mise/config.toml`（ホストと agent-vm で共有）に 1 か所だけ固定する。CI はこの行を読み、`x.y.z` の形式に完全一致する値だけを mise-action に渡す
6. jactionlint default の検出 29 件のうち、25 件を修正し 4 件を理由付きで無視する（下の表）
7. 自動承認（`permission-auto-approve.ts`）は fallow と jactionlint を読み取り専用の使い方に限り、許可リストで判定する。`.settings.permissions.json` には追加しない

### jactionlint が zizmor を置き換えられる根拠

- この repo で zizmor の通常の検査が出す 13 件のうち、CI が見ていた 3 件（dangerous-triggers 2、github-env 1）は default でも出る。残る self-repository 10 件は jactionlint では pedantic のみのルールであり、zizmor 側でも `zizmor.yml` で無効にしていた
- 将来のコードに出る audit を崩した workflow で比較した（`pull_request_target` + PR の head の checkout、`@v4` の未固定、`run:` に PR タイトル、`GITHUB_ENV` に head_ref）。zizmor 1.30.1 の検出（artipacked、dangerous-triggers、excessive-permissions、github-env、template-injection 2、unpinned-uses 2）は、jactionlint 2.2.0 default ですべて出た。excessive-permissions は missing-permissions として出る
- インラインの `# zizmor: ignore[...]` は jactionlint も尊重するが、`--migrate-ignores` で `# jactionlint ignore=...` に移行した

### 検出の扱い

| rule                      | file                                         | 扱い                                                                                                                                                                                                                      |
| ------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| dangerous-triggers        | `status-check.yml`                           | 無視。`workflow_run`、権限は `actions: read` と `statuses: write`、PR を checkout しない                                                                                                                                  |
| dangerous-triggers        | `auto-fix-dependencies.yml`                  | 無視。bot の PR のみ、checkout 前に作者を確認する                                                                                                                                                                         |
| dangerous-triggers        | `claude.yml`                                 | 無視。実行は `sender.login == 'berlysia'` の場合のみ、environment は `claude-manual`、repo への書き込み権限なし。コメント本文は Claude への信頼できない入力であり、書けるのが持ち主だけであることがこの無視の前提         |
| agentic-actions           | `auto-fix-dependencies.yml`                  | 無視。ADR-0011 の自律レーンが意図した設計。job は書き込み権限を持ち、merge しないことと設計面に触れないことはプロンプトの指示で守っているだけ（autonomous-lane の「Phase 1 の限界」）。自律の型を広げるときは無視を見直す |
| unverified-download       | `.github/actions/install-chezmoi/action.yml` | 修正した。固定版の tarball を同じ release の `checksums.txt` と照合してから配置する（Amendments）                                                                                                                         |
| missing-timeout           | 16 job                                       | 修正する（下の値）                                                                                                                                                                                                        |
| concurrency-limits        | 7 workflow                                   | 修正する。pull_request の実行のみ cancel し、push・schedule・workflow_run・issue 系は停止しない                                                                                                                           |
| pipeline-without-pipefail | `test-shell-compatibility.yml`               | 修正する（`shell: bash`）                                                                                                                                                                                                 |

`timeout-minutes` は `max(10, 観測した最大 × 5 を 5 分単位に切り上げ)` で決定した。ci-agent-vm 25、ci-git-worktree-cleanup 20、ci-typescript 15、ほかは 10 とする。ci-git-worktree-cleanup の ubuntu で 15 分で終わった 2 回（2026-10-05、run 37364436579 と 37368038163）は、job に step の記録がなく runner の割り当てで停止したとみて根拠から除外した。claude 60 と auto-fix 30 は実行記録がない見積もりであり、発火後にログを見て引き上げる。

`.github/jactionlint.yaml` の `ignores` は PR で追加できる。歯止めは review である。

### 版の置き場と配布

jactionlint の固定を repo の `.mise.toml`（shellcheck の場所）ではなく共有の `config.toml` に置いたのは、claude-action-bootstrap スキルが他の repo で jactionlint を前提にするからである。以前の actionlint の行も同じ理由でここにあり、agent-vm にも配布される（`tests/agent-vm/run-templates.sh` で固定した）。

mise の `github:` backend は、GitHub API の digest で checksum を確認し、GitHub artifact attestation を検証した（2026-10-21 に `MISE_DEBUG=1` で観察。attestation がないときに停止するかは未確認）。mise の `minimum_release_age` は完全な固定を止めないため、待ちには頼らない。renovate の preset は mise の minor と patch を自動 merge するため（`:automergeMinor`）、jactionlint のみ自動 merge を停止するルールを追加した。

### online の検査

`online: true` とし、CI は `GITHUB_TOKEN`、ローカルは `gh auth token` を使う。lookup が失敗しても jactionlint（plain mode）は lookup をスキップし、終了コードは変わらない。確認したのは無効な token（401、認証なしで続行）と届かない API（lookup をスキップ、CI と同じ条件で 86 秒）の 2 通りであり、rate limit（403）と 5xx は docs の記述に頼っている。CI は `--online-report` を読み、`complete` でなければ件数付きの `::warning` と step summary を出す（job は落とさない）。report の自由文は出さない。ローカルで token や network がないときは online 検査がスキップされ、それを拾うのは CI になる。

### 自動承認

- fallow: `npx`・`pnpx`・`bunx`・`pnpm` の後に読み取り専用の subcommand（dead-code、dupes、health、audit、list、explain）が続くときのみ許可する。書き込む option（`--save-baseline`、`--save-snapshot`、`--output-file` など）と語だけでない引数は承認しない。subcommand の後の option は除外リストで見るため、fallow が書き込む option を追加すると通ってしまう。subcommand を読み取り専用に絞ることでその余地を小さくしている
- jactionlint: 引数の許可リスト（`--format`・`--profile`・`--min-severity` は値も列挙）で判定する。`--shellcheck=CMD` などの任意のコマンドを実行する option、`--config-file`、書き換えの option、ファイル引数は承認しない
- repo の設定ファイルは実行ファイルを指定できない（jactionlint の `shellcheck` は追加引数と repo 内の rcfile のみ、fallow の `plugins` は宣言、`extends` は設定のみを取る）
- `bunx fallow` は他の repo では最新版を取得する。既存の `bunx knip` や `bunx vitest` と同じ扱いとした

## 却下した代替案

- 規約の文面だけを変え、dotfiles の配線（prettier、knip、actionlint、zizmor）は残す: 推奨と推奨を管理する repo が食い違う
- zizmor をしばらく残して段階的に移行する: ユーザーは同等なら置き換えると決定しており、同等性は負例で検証した
- fallow dupes で similarity-ts を置き換える: 類似度スコアが出ない
- jactionlint の correctness profile にして zizmor を残す: ユーザーが default を選んだ
- 検出を baseline で受け入れて修正を後回しにする: ユーザーが修正すると決定した
- 固定を repo の `.mise.toml` に置く: bootstrap スキルが他の repo で使えなくなる

## Consequences

- jactionlint はプロジェクト開始から約 2 週間の若いツールだが、作者は mise と同じ jdx である（この repo はすでに mise と mise-action を信頼している）。新しい default ルールが誤検出した場合は、`.github/jactionlint.yaml` の `ignores` に rule と file を追加して抑制できる
- jactionlint の release や attestation の障害で mise install が落ちると、Actions の lint 全体が停止する。これは許容した
- jactionlint ごと戻す場合は、commit `ci(lint): replace actionlint and zizmor with jactionlint`、`fix(ci): run jactionlint through mise exec with the pinned version`、`feat(skills): ...`（bootstrap スキル）を revert し、この ADR を superseded にして理由を追記する。workflow の修正（`ci(workflows): ...`）は残してよい。actionlint 1.7.12 と zizmor 1.30.1 でも、修正後の workflow は修正前と同じ結果になる
- asset（bootstrap スキル）と repo の workflow の `timeout-minutes` と `concurrency` の値は手動で二重に持っており、揃っているかを検証する仕組みはない
- claude.yml の concurrency は待ちの実行を 1 つしか持たないため、1 つの issue で作業中に 3 回以上メンションすると間の待ちは消える
- fallow は knip と未使用 export のカウント方法が異なる（2026-10-21: knip は export 42・type 12、fallow は export 46・type 2）。`ignoreExportsUsedInFile` を有効にすると export 7・type 2 で knip から離れたため使わない。knip の「Unlisted binaries」に当たる検査は fallow にない
- CI の job は、mise-action の `install_args` で jactionlint を導入したうえで、`mise exec "github:jdx/jactionlint@<版>"` で呼ぶ。`install_args` はバージョンを選択しないため、shim から呼ぶと「No version is set」で停止する（`ci-shellcheck.yml` が shim で動くのは、shellcheck が repo の `.mise.toml` に記載されているため）
- PR berlysia/dotfiles-archive#348 の CI で jactionlint の job が通り、online 検査は `complete` だった（2026-10-21）。崩した workflow で job が落ちることは CI では未確認である（ローカルの `lint:actions` と pre-push で確認した）
- install-chezmoi の照合が守るのは完全性（破損、経路上の改ざん、tarball のみの差し替え）であり、真正性は守らない。twpayne/chezmoi の release 資産そのものの差し替えは検知できない
- chezmoi のバージョンを固定したため、新しい release での退行は Renovate の PR まで CI が検知しない。action のみを変更する PR では ci-agent-vm と validate-codex-config が走らない

## Amendments

### 2026-10-21: install-chezmoi の `unverified-download` を直した

- 無視していた `unverified-download` を修正し、無視設定を削除した。get.chezmoi.io の installer も `checksums.txt` との照合は行っていたため、変わったのは取得したスクリプトを実行しないこと、バージョンを固定すること、新しいバージョンは人が merge して受け入れることである
- バージョンは action の install step の `env` に 1 か所だけ置く。`home/.chezmoiversion`（apply の下限）とは意味が異なるため統合せず、固定版が下限を下回らないことをテストで守る。初期の 2.73.2 は公開から 4 日であり、7 日待ちの方針の例外とした（下限が 2.73.2 のため）
- tarball 名に完全一致する `checksums.txt` の行がちょうど 1 行あることを確認してから `sha256sum -c`（なければ `shasum -a 256 -c`）で照合し、通るまで `install-dir` に書き込まない。script は `run:` に残す（jactionlint は `run:` しか見ない）
- Renovate は regex の customManager でバージョンを上げ、専用の group、7 日待ち、automerge なしとする。merge することが新しい release を受け入れる判断になるためである（claude-recall と同じ扱い）。preset の `:automergeMinor` を打ち消すため、この rule は packageRules の最後に置く
- 却下: mise（`install-dir` に実体を置く入力契約を満たさず、バージョンを置く場所がホストの chezmoi を変更してしまう）、cosign（runner になく、導入するための取得が同じ検出を生む）、tarball の digest を OS/arch ごとに固定する（同時に更新する配線が必要になる）
- 保留: `gh attestation verify`（真正性を追加できる。再開するのは真正性を求める要件が出たとき。fail-closed にし、すべての実行経路に `attestation` を持つ gh と token を要求する）、`checksums.txt` の digest の固定（再開するのは、Renovate がバージョンと一緒に digest を更新できると確認できたとき）
