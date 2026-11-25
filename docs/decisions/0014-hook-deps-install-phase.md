# ADR-0014: hook 依存の install を配置後フェーズに移し、fail-loud と隔離統制を入れる

## Status

accepted (2026-09-05)

[ADR-0017](0017-provisioning-after-deploy.md) (2026-09-29) が同じ種類の問題をツールチェーンと root の依存ツリーにも広げ、`run_after_` に帯の命名を導入した。本 ADR の「`00-` と `zz-` は本機構専用に予約する」ルールは帯の定義に置き換わり、installer は `10-install-hook-deps`、verifier は `zz-verify-provisioning` に改名された。KD1-KD4・KD6 は supersede されない。

## Context

2026-09-05、`home/dot_claude/package.json` に `ccstatusline` を追加したところ、`chezmoi apply` を 1 回実行しても `~/.claude/node_modules` に反映されなかった。`~/.claude/package.json` は新しい内容に更新されている一方で、`node_modules` は古いままという状態が観測された。

実測した原因は次のとおりである。chezmoi は source state の全エントリを**target path の ASCII 順**で適用する。スクリプトの target path は `.chezmoiscripts/<プレフィックス除去後の名前>.sh` の形を取り、`.ch` < `.cl` であるため、`.chezmoiscripts/` 配下のスクリプトは `~/.claude/` 配下のどのファイルよりも必ず先に実行される。これは設計上の保証ではなくディレクトリ名の ASCII 順による偶然の結果であり、この順序から明示的に抜けられる機構は `run_before_` と `run_after_` の 2 つだけである。

旧 `run_onchange_install-packages-7c-hook-deps.sh.tmpl` は `.chezmoiscripts/` 側の ASCII 順フェーズに置かれていた。このフェーズは「全 target 配置」より前に実行されるため、このスクリプトが `bun install` を実行する時点で読める `~/.claude/package.json` は**その apply が更新する前の内容**である。

このフェーズの取り違えを恒久化させたのが `run_onchange_` のハッシュ機構である。7c はスクリプト本文に source 側 `home/dot_claude/package.json` のハッシュを埋め込んでいた。依存を追加すると source が変わってハッシュも更新されるため 7c は再実行されるが、その実行時点で読める配置先の `package.json` は前回 apply の内容であり、古い依存集合が install される。次の apply では source に変化がないためハッシュも変わらず、7c は再実行されない。結果として**追加した依存は恒久的に入らない**。

なお、7c のハッシュ行は root の `bun.lock` のハッシュも追跡していたため、無関係な root 依存の変更で 7c が再発火し、配置先 `package.json` が既に新しくなっていたことで結果的に正しく install される場合があった。系が「1 apply 遅れ」で収束しているように見えたのはこの経路によるものであり、保証はない。設計が意図した経路では 7c は一度も機能していなかった。

## Decision

### 1. install を配置後フェーズの単一無条件スクリプトへ統合する（KD1-KD3）

hook 依存の install 責務を `run_after_` フェーズの単一スクリプトに統合する。`run_after_` は全 target 配置後に実行されることが保証されているフェーズであり、ここに置く限り「その apply が更新した package.json」を必ず読める。

`run_after_` 内の順序は名前の先頭の prefix で与える（帯の割り当ては ADR-0017）。chezmoi が target 名の辞書順で実行するためである。名前の末尾の連番（`install-packages-0`、`install-claude-plugins-8` など）は同じ stem の中でしか順序を与えず、stem が異なれば `install-c` < `install-p` のように stem の綴りで決まる。先頭の数字は英小文字より必ず前に並ぶ。

### 2. fail-loud は末尾の verifier に分離する（KD4）

`run_after_` フェーズは非ゼロ終了したスクリプトがあると、それ以降の `run_after_` スクリプトを一切実行しない。install の失敗をこのスクリプト自身の非ゼロ終了で報告すると、後続の無関係なスクリプト（`sync-skills` や `gc` 等）を巻き添えで停止させてしまう。

そこで installer 自身は失敗しても exit 0 を保ち、失敗の事実をマーカーファイルに記録するだけにとどめる。失敗を実際に apply の非ゼロ終了へ変換する役目は、`run_after_` 群の末尾で実行される verifier に分離した。verifier はマーカーファイルの有無だけを確認し、存在する場合は非ゼロ終了して復旧手順を出力する。

### 3. デプロイ先 `~/.claude/bunfig.toml` を root の `bunfig.toml` から verbatim 生成する（D2/C2）

`~/.claude/bunfig.toml` を、リポジトリルートの `bunfig.toml` を chezmoi テンプレートで verbatim コピーする形で生成し、`private_` プレフィックスによりモード 600 で配置する。

理由は次のとおりである。bun は `bunfig.toml` を**呼び出し時の cwd からしか読まず、親ディレクトリを探索しない**ことを実測で確認した。デプロイ時に `~/.claude` で実行される `bun install` はこの設定ファイルがなければ、root 側の install が備えている `minimumReleaseAge` の 1 週間隔離を一切引き継がない。verbatim コピーとすることで SSoT を root 1 箇所に保ち、将来 root 側に private registry の認証情報等が追加された場合も同一経路でデプロイ側に伝播する（現時点でそのような情報はないが、伝播した場合に機密として扱う必要があるためモード 600 で配置する）。

## Consequences

- 定常状態の `chezmoi apply` に約 80-90ms が新たに加わる。大半は `run_after_` が動作する非対話シェルで bun を得るための mise bootstrap（約 70ms）であり、`bun install` 自体は約 12ms である
- オフライン環境では、依存に変更が生じている限り `chezmoi apply` が非ゼロ終了し続ける
- `10-install-hook-deps` と `zz-verify-provisioning` の間にある `run_after_` スクリプトが hard fail すると（`gc` は `set -euo pipefail` を持つため対象になり得る）、verifier に到達せずその apply では hook 依存の診断が出ない。ただしマーカーファイル自体は残るため、次の clean な apply で自動的に回復する
- installer 自身が hard fail するのは、マーカーファイルを書き込めない場合の 1 箇所だけである。installer は `run_after_` 群の先頭に置かれているため、この分岐が発火すると後続の `run_after_` スクリプトがすべてその apply で実行されなくなる。これは「install 失敗が後続を止めない」という KD4 の狙いが、二重障害（bun install の失敗 **かつ** マーカーファイルへの書き込み不能）によって破られる形である。二重障害でしか発火せず、サイレントには失敗しない。installer は exit する前に復旧手順（`cd ~/.claude && bun install`）を ERROR ログとして出力する
- `bun` コマンドが見つからない場合、installer はマーカーファイルを書かずに skip する。これは fail-loud の目標とは整合しないが、bun を導入する `install-packages-*` 系のスクリプトは同じ apply のより前のフェーズで実行されるため、この分岐に到達するのは bootstrap そのものが未完了の場合に限られる。是正しない accepted non-goal として扱う
- C2 が復元するのは recency filter（`minimumReleaseAge`）だけであり、依存の推移的ツリー全体の pin や検証は行わない。bun 1.4.0 で実測したところ、`minimumReleaseAge` は exact pin されたバージョンも拒否する（`blocked by minimum-release-age: 604800 seconds` で解決に失敗する）一方で、`bun.lock` に既に記録されているバージョンは隔離を素通りする。したがって隔離が効くのは各バージョンが**初めて解決される時点**に限られ、C2 導入前から `~/.claude/bun.lock` に入っているエントリは遡って検査されない
- postinstall スクリプトは引き続き無制限である。`--ignore-scripts` も `trustedDependencies` の指定もリポジトリ内のどこにも存在せず、C2 と C3 のいずれもこの面には対処していない

これらの不変条件は `scripts/smoke-provisioning-invariants.sh` で機械的に検証され、CI に組み込まれている。

## 却下した代替案

- **`~/.claude/node_modules` を source ツリーの `node_modules` への symlink にする（KD6）**: install root を 1 つに統合できるが、次の問題がある。(a) hook ランタイムが chezmoi source checkout の固定パスへ恒久的に依存する。hook は tool call のたびに発火し、`chezmoi apply` よりはるかに高頻度で実行されるため、依存の性質が異なる。(b) リポジトリルートの `node_modules` は 7.5G あり dev tooling 一式を含むため、hook の依存解決パスがこの dev サプライチェーン全体と同居する。(c) Windows では symlink 作成に権限昇格が必要になり得る。受け入れるコストは、install root が `~/.claude` と source ツリーの 2 つのまま残り、デプロイ側の install に独自の隔離統制（D2/C2）が必要になることである
- **workspace 離脱によるビット単位の硬化（D2/C3）**: `home/dot_claude` を bun workspace から切り離して独立パッケージ化し、追跡された standalone lockfile を持たせてデプロイ時に `--frozen-lockfile` を課す案である。CI が検証したツリーとのビット単位の一致が得られるが、lockfile が 2 個になり、CI に 2 回目の install が必要になり、Renovate の対象面が倍化し、メンバー側にも `bunfig.toml` の重複が必要になる。現在の脅威モデル（source 側は root `bun.lock` に sha512 込みで追跡済み、apply の実行者は本人）に対してコストが見合わない。**移行トリガー**: hook 依存が本人以外の環境（CI レーン等）にデプロイされるようになった時点で改めて評価する

## References

- `docs/decisions/0017-provisioning-after-deploy.md` — 同じ種類の問題をツールチェーンと root 依存について解き、本 ADR の予約ルールを帯の命名に置き換えた
