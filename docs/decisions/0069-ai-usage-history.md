# ADR-0069: ai-usage に現在値と履歴の管理を集約する

ai-usage が複数サービスの現在値と履歴を管理し、Dashboard はグラフと予測を担当する。既存出力と履歴を引き継ぎ、Mod の独立した Claude 記録は残す。

## Status

accepted (2026-11-04)

## Context

Dashboard は Codex のログ、Claude の Mod 履歴、旧 spool を取り込み、独自 DB に保存していた。Go の金額からの割合計算と Cursor の応答解釈も Dashboard が担当し、usage-line は別途 CLI を取得していた。取得と保存の重複を減らすため、サービス固有の処理を ai-usage に集約する。

新規にした理由: ADR-0041 は Mod の記録と表示、ADR-0066 は CLI の識別子と出力を扱う。本 ADR では複数サービスの履歴を所有する責務と移行を決定する。

## Decision

ai-usage が取得、正規化、対応状態、推定属性、履歴保存を担当する。Dashboard は共通履歴からグラフ、消費ペース、予測を生成する。usage-line の Claude 観測記録と即時予測は、engine の観測を描画に反映するため残す。CLI はその記録を読むが、Mod や記録処理の起動は待たない。

SQLite を CLI 専用に持ち、WAL と transaction で観測と取り込み位置を同時に保存する。Dashboard の DB を共有すると、将来の cost 用テーブルや schema 更新まで結合するため採用しない。JSON ファイルへの保存は、並行更新と取り込み位置の整合に別の排他処理が必要になるため採用しない。

### Interface

```sh
ai-usage current claude codex cursor opencode-go
ai-usage history --since 1793000000000
ai-usage history --migrate-dashboard /absolute/path/to/dashboard/data/usage.db \
  --spool-dir /absolute/path/to/dashboard/data/spool
```

`current` は取得と保存を行い、サービスごとの結果を 5 分間共有する。`history` はネットワーク取得を行わず、保存済み履歴とローカルログの差分を返す。既存の provider 引数、`--json`、`--summary`、人向け表示は残す。`--summary` は共有取得から従来の形式へ変換する。raw JSON は応答形式の互換性のため直接取得を続け、正規化できた観測のみを保存する。認証ファイルを明示した取得は、通常の履歴とキャッシュから分離する。

共通 JSON のバージョンは `v: 1` とする。`generatedAt`、`checkedAt`、`sampledAt`、`resetsAt` の単位は epoch ms である。観測は `provider`、窓の `id`、`durationMs`、`usedPercent`、`resetsAt`、`estimated` を持つ。期間やリセット時刻が不明なら `null` とし、枠の不在を 0% に変換しない。Go は 5 時間・週次・月間を推定値として保存する。

サービスの状態は `supported`、`unavailable`、`unsupported`、`error` で表す。`reason` は固定 code とし、取得失敗は非ゼロ終了と診断でも伝える。現在有効な窓は `activeWindows` と `windows` に明示する。API の最新取得が失敗した場合、古い成功観測やログで現在値を復活させない。API 応答から消えた窓も無効にする。変化した窓のみを記録する Mod 履歴では、窓ごとの最新観測を使う。現在値は 30 分を超えた観測、未来の観測、既にリセットした窓を除外する。Dashboard の予測には、従来どおり 25 分の鮮度条件も適用する。

### Storage

既定の DB は `$XDG_STATE_HOME/ai-usage/usage.db` に置く。未設定時は `~/.local/state/ai-usage/usage.db` とし、`AI_USAGE_DB` または `--db` で変更できる。保存先ディレクトリは 0700、DB は 0600 とする。会話本文、認証情報、raw 応答、自由文の例外は保存しない。

履歴は 7 日間と、サービス・窓ごとの期間開始前の最後の 1 件を保持する。Codex と旧 spool はファイルの識別情報、位置、末尾付近の hash から差分を読む。未完行は次回に残し、切り詰めや置換を検出したファイルは読み直す。Codex の既定上限は 1 回 32 MiB、1 ファイル 8 MiB、20,000 エントリである。Claude Mod の snapshot は最大 32 ファイル、1 ファイル 4 MiB、合計 8 MiB とする。snapshot には追記位置を使わず、変更時に内容を読む。

取り込みは、位置の読込から commit までを transaction で直列化する。ネットワーク取得中は DB の transaction を保持しない。取得の lease は開始時刻と期限を持ち、完了時に所有 token を確認する。期限切れ後の古い取得結果は採用せず、時計が戻った場合も再取得できるようにする。SQLite schema v2 は v1 に lease 開始時刻を追加し、観測を保持したまま古い lease を破棄する。

### Migration

Dashboard の既存 DB は明示したパスから一度だけ取り込む。schema v1〜v4 を検証し、`VACUUM INTO` で一貫したバックアップを CLI の保存先へ作成する。観測と取り込み位置を移行し、成功記録を同じ transaction に保存する。再実行は成功記録を確認して終了する。元 DB と cost 用テーブルは変更しない。移行した過去の観測を、現在取得した値として扱わない。

移行失敗時は元 DB を残したまま、原因を解消して同じコマンドを再実行する。CLI の履歴 DB を作り直す場合は、利用中の CLI を停止して DB と WAL を退避し、元 DB またはバックアップを移行元に指定する。バックアップだけに戻ると、移行後に取得した観測は含まれない。

### 決定しないこと

Go の月間枠を Dashboard・Mod に表示することは今回の対象外とする。

## Consequences

Dashboard は CLI の共通形式のみを読み、サービス固有の解釈や履歴の集計・保持を行わない。CLI が未対応、省略、正常な空応答を返した場合、履歴を残して現在値と予測を無効にする。通信・認証・不正データの失敗は警告にする。リセット時刻不明の観測は CLI に保持し、リセット時刻が必要なグラフと予測には使わない。サービスをまたぐ現在値は、各サービスの観測時刻を持つ 5 分キャッシュの結果である。

旧 recorder は過去データと既存ユーザーのため残す。通常の Claude 記録は usage-line の snapshot を使い、旧 spool と取り違えない。新しい CLI を先に配置し、Dashboard と Mod を更新する。
