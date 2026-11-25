# ADR-0017: ツールチェーンと root 依存の install を配置後フェーズへ移し、`run_after_` に帯の命名を導入する

## Status

accepted (2026-09-29)

## Context

2026-08-31 から 2026-09-12 まで、`chezmoi apply` は同じ箇所で停止し続けた。`bun` の pin 変更と `bun.lock` の形式更新が同じ apply に届き、`run_onchange_install-packages-7b-node-modules.sh.tmpl` が古い bun で lockfile を読めずに失敗したためである。その結果 `~/.config/mise/config.toml` も `~/.claude/` 配下も配置されず、以後のすべての apply が同じ失敗を繰り返した。機序の観測は次の 8 点である。

1. chezmoi の適用順は「`run_before_` → 全 target エントリを target 名の ASCII 順 → `run_after_`」である。before/after の付かないスクリプトは、ファイルと混ざって ASCII 順で実行される
2. `.chezmoiscripts/` 配下のスクリプトの target 名は `.chezmoiscripts/<名前>` として並ぶ。`.ch` < `.cl` < `.co` のため、`~/.claude/` と `~/.config/` より必ず先に実行される（v2.72.1 の実験と `chezmoi apply --dry-run --verbose` の diff 順で確認）
3. 旧 script 7 は source 側の `dot_config/mise/config.toml` をハッシュする一方、`mise install` が読むのは配置前で古いままの `~/.config/mise/config.toml` である
4. chezmoi は `run_onchange_` のハッシュを exit 0 の場合のみ記録する。記録はスクリプトごとに独立したトランザクションのため、後続のスクリプトが apply を中断しても取り消されない
5. script 7 は `mise install` が失敗しても WARNING を出力して exit 0 で終了する。失敗したインストールも「実行済み」として記録される
6. 旧 7b は `mise env` 経由で bun を取得する。`bun install --frozen-lockfile` が失敗すると exit 1 になる
7. apply は非ゼロ終了したエントリで残りをすべて打ち切る（`--keep-going` がない場合）
8. 以上の結果、script 7 は古い config で成功扱いになりハッシュが記録される → 7b が古い bun で失敗して apply が停止する → config が配置されない → 次の apply でも script 7 は再実行されず 7b が再び失敗する、というループになる

これは ADR-0014 が `~/.claude/package.json` について解決した問題と同種である。ADR-0014 は hook 依存の install を `run_after_` へ移したが、同じ性質を持つ `~/.config/mise/config.toml` 依存のスクリプト（mise install の 7、root の `node_modules` の 7b、safe-chain）は ASCII 順フェーズに残っていた。

## Decision

### K1. ツールチェーンと依存ツリーの install を `run_after_` へ移す

ASCII 順フェーズのスクリプトは、同じ apply が配置する `~/.config/mise/config.toml` を読めない。ADR-0014 と同じく、条件ではなくフェーズの問題として扱う。mise install を `run_after_00-install-mise-tools`、root の依存 install を `run_after_10-install-root-deps`、APM のスキル installer を `run_after_10-install-apm-skills` に移し、旧 script 7 と 7b は削除する。旧 script 7 の後半にあった PATH・GOPATH・cargo 環境の export は持ち込まない。chezmoi はスクリプトごとに別プロセスを起動するため、export は後続スクリプトに届かないためである。

### K2. mise install と root deps install はハッシュで gate せず毎回実行する

chezmoi は exit 0 の際にハッシュを記録するため、失敗が exit 0 で返る mise install を gate すると、一度の失敗が恒久的な skip に変わる。実測コストは mise 0.02-0.05s、root bun 0.01-0.09s であり、インストール済みの `latest` 指定ツールは再解決されない。APM の installer のみ例外とし、成功した install の後にだけ書き込む `~/.apm/.install-state` で `apm install -g` を省略する。失敗時は state を削除し、marker がある間は省略しないため、一度の失敗が恒久的な skip に変わることはない。safe-chain は `run_onchange_after_` に据え置く。実行のたびにシェル rc ファイルを退避・復元する副作用があり、再実行が必要になる契機は config 上の safe-chain バージョン変更のみであるため、`run_after_` フェーズでは source と配置先の config が一致しておりハッシュがその契機を正確に表す。

### K3. `run_after_` に帯の命名を導入し、ADR-0014 の `00-`/`zz-` 予約を置き換える

`run_after_` 内の実行順を決める唯一の手段は名前であるため、次の帯を定める。

| 帯         | 役割                                                           |
| ---------- | -------------------------------------------------------------- |
| `00-`      | ツールチェーン（後続のスクリプトが実行するバイナリを導入する） |
| `10-`      | 依存ツリー（後続のスクリプトが読み込むパッケージを導入する）   |
| 接頭辞なし | 消費者（`reload-mcp-launchd`、`sync-skills` など）             |
| `zz-`      | 最終判定（verifier）                                           |

ADR-0014 の「`00-` と `zz-` は本機構専用に予約する」ルールは、この帯の定義に置き換える。`00-install-hook-deps` は `10-install-hook-deps` に改名する。帯に属する installer は後段の消費者に対して互いに順序を持たないため、`10-` 帯の中の並びは検査せず、`10-install-hook-deps` と `10-install-root-deps` が帯の中にあることのみを smoke テストで検証する。位置の完全一致にすると、無関係な依存ツリー installer が帯に加わった時点で、帯の意味を守ったままでも失敗するためである。

### K4. root deps の失敗は exit 0 + marker とし、verifier を汎用化する

ユーザーが 2026-09-12 に選んだ方針である。root deps の失敗は `~/.claude/.root-deps-install-failed` に記録して exit 0 とし、`run_after_zz-verify-provisioning` が hook-deps と root-deps の marker をいずれも検査して、marker ごとに症状と復旧コマンドを固定文字列で出力する。`mise install` の失敗は現状どおり WARNING のままとし、fail-loud にはしない（同日のユーザー選択）。この非対称性は Consequences に残余として記録する。verifier が参照する marker は、hook-deps・root-deps・apm-skills に加え、`Skill(...)` 許可の管理（ADR-0024）が追加する 2 つ（settings 生成段と `update-skill-approvals` の失敗）の計 5 つであり、textlint-deps の marker は対象外とする。apm が PATH にないことも marker に記録する（bun と異なり、apm の不在は他の箇所で目に見える失敗を起こさない）。

### K5. marker の書き込みを `.chezmoitemplates` の partial に共通化し、一時ファイルを `mktemp` で作る

`.chezmoitemplates` の partial `record-provisioning-failure.sh` に書き込み手順（`mktemp` で同じディレクトリに新しい一時ファイルを作成、固定 3 フィールドを書き込み、`chmod 600`、`mv -f`）を集約し、各 installer と settings 生成段が include する。個別に記述すると、「mode 600 / stderr を写さない」がどちらか一方でずれうる。旧来の `${MARKER_FILE}.tmp.$$` という予測可能な名前は、noclobber を組み合わせても FIFO や `/dev/null` への symlink では書き込みが通ること、PID の再利用で残骸と衝突して soft failure が exit 1 に変わることが再現されたため使用しない。marker のパスがディレクトリの場合は、`mv -f` がその中へ移動して成功を返すため、書き込み前に失敗として扱う。

### K6. smoke テストの検査を「ASCII 順フェーズで mise や bun を呼ばない」に汎用化する

検出対象は `mise install` / `mise env` / `mise activate` / `bun install` の呼び出しであり、対象は `.sh.tmpl` のみである。`log` / `echo` / `printf` で始まる行は呼び出しではないため除外する。

### K7. 設計記録は本 ADR とし、ADR-0014 は supersede せず amend する

ADR-0014 の KD1-KD4 と KD6 は有効なまま残る。変わるのは予約ルールと、verifier・installer・smoke テストの名前のみである。ADR-0014 の Status に本 ADR へのポインタを追加する。

### K8. smoke テストを `scripts/smoke-provisioning-invariants.sh` に改名し、CI の paths に `home/.chezmoitemplates/**` を足す

root deps とツールチェーンの検査が加わると、ファイル名の「hook-deps」は中身と一致しない。partial は smoke テストが実行するため、partial のみを変更した際にも CI が走るよう paths に追加する。テンプレートがない、または描画に失敗した場合は FAIL を記録して `exit 97` の代替スクリプトを出力する。`set -euo pipefail` の下で 1 ファイルの欠落がスクリプト全体を停止させないようにするためである。

## Consequences

spec.md の Risks R1-R11 を、本 ADR の時点で受け入れた残余として引き継ぐ。

- **R1**: `10-` と `zz-` の間にある `run_after_` が hard fail すると（`gc` は `set -euo pipefail`）、verifier に届かず、その apply では root-deps の失敗も報告されない。marker は残るため次の clean な apply で報告される。ADR-0014 が受け入れたものと同じ条件である
- **R2**: `mise install` の失敗は WARNING のみで marker を書かない。bun が入らないと `10-install-hook-deps` と `10-install-root-deps` は「bun not found」の WARNING で skip し、verifier も何も報告しない。今回の事故と同じ「失敗が apply の終了コードに現れない」形がツールチェーン層に残る。緩和しているのは、install が毎回再試行されること（K2）と WARNING が apply のたびに出力されることのみである
- **R3**: safe-chain のバイナリがない状態で `run_onchange_after_install-safe-chain` が exit 0 で skip すると、ハッシュが記録され、config が次に変わるまで再試行されない。発生するのは mise install が safe-chain の導入に失敗した場合に限られ、その際 R2 の WARNING が出力される。復旧手段は `safe-chain setup` の手動実行である
- **R4**: 改名により古い名前への参照が残りうる。参照元の文書とコメントは新しい名前に更新した
- **R5**: 詰まった状態のマシンに変更が届いても、変更後の ASCII 順フェーズには 7b がないためファイル配置は停止しない。chezmoi state に残る旧 7/7b のハッシュ記録は、同じ内容のスクリプトがもはや存在しないため参照されない
- **R6**: apply ごとに約 0.03-0.14s 増加する。ADR-0014 が受け入れた hook-deps の約 80-90ms と同じ桁である
- **R7**: `00-install-mise-tools` は mise 本体がないと exit 1 で終了し、verifier を含む以降の `run_after_` をすべて停止する。旧 script 7 と同じ判断を引き継ぐが、旧来は全エントリの配置まで停止していたため、停止範囲は狭くなる。mise 本体の不在は bootstrap が終わっていないことを意味し、chezmoi 自身のエラー出力で即座に可視化される
- **R8**: `run_after_` 内の帯の順序を保証するのは chezmoi ではなく CI の smoke テストである。テストは実際のディレクトリから順序を導出するため、追加や改名は必ず検査されるが、CI を通すまで気づかない
- **R9**: Linux の初回 bootstrap で、`curl https://mise.run | sh` が導入した `~/.local/bin/mise` が同じ apply の `run_after_` プロセスの PATH に載っていない場合は R7 の経路で停止する。旧 script 7 も別プロセスで `command -v mise` を参照していたため、PATH の継承条件は変更の前後で同じである。Linux 実機での初回 bootstrap は本件で検証していない
- **R10**: safe-chain は、改名とコメント追加によりスクリプトの内容ハッシュが変わるため、変更後の最初の apply で一度だけ再実行される。rc ファイルの退避と復元は配置済みの rc ファイルに対して行われるため、失われるものはない
- **R11**: marker を書けない際に installer が exit 1 で終了し、verifier を含む以降の `run_after_` をすべて停止する経路が、2 つの installer にまたがる。発火するのは install の失敗 **かつ** `~/.claude` に書き込めない二重障害に限られ、復旧コマンドを ERROR ログに出力してから停止する
- Windows の `run_install-packages-7-windows.ps1.tmpl` は移行しない（非提供）。plain `run_` でハッシュ gate がなく apply のたびに `mise install` を実行するため、config 変更は次の apply で反映される。後段の 7b と hook-deps は `ne .chezmoi.os "windows"` で除外されており詰まりの連鎖が起きない。Windows で bun に依存する後段スクリプトが加わった時点で見直す。検証環境も CI ジョブもない
- `mktemp` と `mv` の間で強制終了されると、`~/.claude` に `*.tmp.XXXXXX` が残りうる。verifier は marker の正確なパスのみを参照するため、残骸が失敗や成功と誤読されることはなく、判定には影響しない（片付けの問題に留まる）
- `home/.chezmoitemplates/` の partial は chezmoi によりテンプレートとして描画される。`#` はコメントとして扱われないため、partial 内にはコメント中であっても `{{ }}` の区切りを書いてはならない。使用例を実際の区切り付きで書くと partial が自身を include し続け、`exceeded maximum template depth` で描画に失敗する。partial 内の使用説明は、区切りを含めない文章で記載する
- 本 ADR の不変条件は `scripts/smoke-provisioning-invariants.sh` で機械的に検証され、CI に組み込まれている

## Amendments

### 2026-10-01: APM の skill installer を 10- 帯に加える

旧 `run_onchange_after_install-claude-skills-11` を `run_after_10-install-apm-skills` として 10- 帯に移行した。K2 の「ハッシュで gate せず毎回実行する」に対し、成功した install の後にだけ書き込む state で `apm install -g` を省略する installer を名前付きの例外として認める。失敗時は state を削除し、marker がある間は省略しない。verifier の marker に `.apm-skills-install-failed` が加わり、apm が PATH にないことも marker に記録する。変更後の決定は K1・K2・K4 に記載されている。

### 2026-10-03: Skill 許可リストの管理が marker と partial の利用先を足す

`Skill(...)` の許可を計算で管理する変更（ADR-0024）により、verifier の marker を 2 つ（`.skill-allow-failed`、`.skill-approvals-sync-failed`）追加した。`run_onchange_update-settings-json` は許可の計算が失敗しても fail-soft とする。これは K4（run_after の installer が exit 0 + marker）の対象外の段への例外であり、この段は `~/.claude` の配置より前に実行されるため、停止させると本 ADR が防ぐ「以降の配置の打ち切り」を再現してしまうためである。失敗時は既存の `settings.json` にある `Skill(...)` を引き継ぎ、marker を書いて exit 0 とする。fail-soft の exit 0 でハッシュが記録されても失敗が恒久的な skip に変わらないよう（K2 の趣旨）、marker の内容を Hash 行に含める。marker は run_onchange 用と run_after 用で分離し、毎回実行される run_after の成功が run_onchange の失敗報告を消去しないようにした。K5 の partial の include 先は settings 生成段と `update-skill-approvals` を含む 6 つになった。

## References

- `git show 52dc6fd447:docs/plans/dependency-update-paths/spec.md` — APM installer を 10- 帯に加えた計画
- `docs/decisions/0014-hook-deps-install-phase.md` — 同種の問題を hook 依存について解決した ADR。本 ADR が予約ルールを置き換える
- `docs/decisions/0024-skill-approval-checklist.md` — Skill 許可リストの管理
