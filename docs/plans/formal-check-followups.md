# formal-check の残件

決定事項は ADR-0050 に記載されている。
このファイルには今後の課題のみを記録し、完了した項目は削除する。すべて完了したら、このファイル自体を削除する。

## 対象リポジトリの CI で検査を実行する

昇格した検査は、formal-check を配置したマシンでしか実行できない。
対象リポジトリの CI で回帰検査を行いたい場面が出たら、CI workflow の生成方法と、ハーネスおよびランタイムを CI に用意する方法を決定する。
その際、fork からの PR で検査を実行しない条件も合わせて決定する。
ハーネスは `scripts/` のみで動作し、ランタイムの配置先は環境変数で差し替えられるため、この拡張を妨げる構造にはなっていない。

## 台帳の「機械検査の結果」の節を `--json` から生成する

現在は手動で記述している。
台帳の行は check id のアンカーを持ち、`--json` の出力にも check id が含まれる。
手動記述と実際の結果に乖離が生じたら、自動生成機能を追加する。

## モデルを隔離する

現行の防御は承認手順のみであり、モデルはユーザー権限で動作する。
第三者リポジトリの検査を承認なしで実行したい場面が出たら、node の permission model または OS レベルの隔離を検討する。
なお、node の permission model はネットワークを遮断せず、TLC の JVM にも適用されないことは確認済みである。

## 2 つの installer を共通にする

formal-check の installer は textlint の installer のコピーである。
同型の installer が 3 つ目として増えた段階で、1 つのスクリプトに統合するか判断する。

## Codex から実行できるか確かめる

スキルは `~/.codex/skills/formal-check/` にも配置されるが、Codex からの実行実績はない。
Codex の sandbox が node と java の起動、および `~/.config/formal-check` の読み出しを許可するかは未確認である。
Codex で formal-check を使用する場面が出たら、`examples` の 3 件を Codex から実行して確認する。
動作しない場合は、`SKILL.md` の前提節に不足している要件を記載する。

## jar と z3-solver のバージョンを上げる

z3-solver の更新は Renovate の専用 group PR として作成されるが、jar は Renovate の対象外である。
Renovate の PR が出たとき、または TLC の新リリースを利用したくなったときに、以下を実施する。

- `bun run test:heavy` をローカルで実行する（CI では実 solver を使用するテストが skip になる）。
- jar を更新する場合は、`.chezmoiexternal.toml.tmpl` のバージョンと sha256 を更新する。さらに verdict の写像（`lib/verdict.mjs`）と TLC バージョン行（`lib/version.mjs`）を、上流の終了コード定義と照合して修正する。

## symlink の `.tmp` の下でも既定の置き場を使えるようにする

`git-worktree-create` を一度でも使ったリポジトリでは、`.tmp` がリポジトリ外の共有ディレクトリへの symlink になる。
`lib/manifest.mjs` は manifest を `realpathSync` で解決してから上位の `.git` を探すため、既定の置き場では `no-repo-root` で停止する。
現在は `SKILL.md` で symlink を検出し、ユーザーに置き場を尋ねる手順にしている（feedback id 20261126T090628Z-0b052dea6ed7）。

判断すること:

- ハーネスが symlink をたどる前の字面のパスからリポジトリルートを決めるか。決める場合は、`path-escape` の検査（実パスでの包含判定）と、manifest の置き場を表す相対パスの算出をどう両立させるか。
- 毎回の置き場の質問は実際に負担になっているか。formal-check の利用頻度から確かめる。
