---
name: mod-development
description: このリポジトリの Claude Code Mod を開発、配備、診断するときに、実機で API・描画・記録を検証する。組み込み plugin-authoring を補う。一般的な plugin 構成の説明や通常の settings hooks 開発だけには使わない。
---

# Mod の実機検証

## 読み込みと連携を確かめる

1. 基本仕様は組み込み `plugin-authoring` を参照し、実行中の CLI と参照文書のバージョンを照合する。API はリリース間で変わるため、設計を左右する表示色や store 読み込み速度などは最小の probe で先に計測する。
2. 表示がない場合は、`/plugin`、`claude --debug` の rollout 関連行、hook の失敗、正常な非表示を切り分ける。組み込み Mod が動作してもユーザー Mod の rollout が有効とは限らず、共有設定の保存値だけでは実行状態を判定できない。
3. 開発用 symlink と配備先から同じ Mod を読み込んでいないか確認する。同名で重複が除外されるかは未確認であるため、片方だけで検証する。merge と配置は別であり、apply 時の同期先と起動時の読込先を照合する。
4. Mod の sandbox には Node・DOM がない。既存 hook のロジックは直接 import せず、`$.process.run` で CLI を呼ぶ。project dir と session ID は明示し、ユーザー指定の workflow dir は保持する。判定を複製せず CLI 出力を読む。未知の行は読み飛ばしても、実行失敗と正常な非表示は区別する。

## イベントの順序を検証する

- hook の handler から長時間の Promise を投げたままにせず、継続する処理は timer へ移す。dispatch の時間予算を超えて中断されると、`next.signal` が abort するためである。
- 送信時刻は `next(e)` の前に取得する。人の入力は `e.origin.kind`、親の完了は `e.agentId` で区別する。`prompt.submit` にはエンジン由来の入力、`turn.complete` にはサブエージェントの完了も届く。
- PreToolUse の時点では今回の委譲モデルは決定済みであり、変更が効くのは次回の委譲からになる。非同期 Agent の `next(e)` は起動受付で完了し、子の終了を待たない。追加 context と画面表示をそれぞれ実機で確認する。
- 例外処理だけでなく待ち時間にも上限を設ける。`next(e)` 後に待ち続けると結果を返せない。`setTimeout` がない Mod では `$.clock.after` と `Promise.race` を組み合わせる。
- イベントが来ない時間の表示更新は timer、観測の欠落を区別する記録は heartbeat で検証する。`session.start` より先に measure が届いた実測があるため、必要な状態を同期的に初期化する。store のプロセス間共有と読み込み時間は実機で計測する。

## 描画と記録を分けて検証する

- 応答のたびに起動される短命の status line プロセスでは、遅い外部取得と表示を別プロセスに分ける。取得の待ち時間が描画全体に加わるのを避けるためである。
- `$.store` は Mod ごとのファイルを全セッションで共有するため、取得を試みた最終時刻の記録に使えば、セッションごとに同じ取得を繰り返さずに済む。
- 控えめな常時表示は `PromptHint.tail` の文字列連結や `SessionMode.modes` への追加を試す。`$.ui.status` の色はエンジンが決める。`AbovePrompt`・`Pane` を複数の Mod で使う場合は `next(e)` の連鎖と置換を確認する。描画を自動合成する仕組みはない。
- `ui.render`、`session.append`、モデルへの context は別に検査する。transcript の見た目を変えてもモデルの文脈は変わらない。保存行の `uuid` と描画の `requestId` は実際に照合してから利用する。行ごとの状態は `StateFamily` で分けると全行の再描画を避けられる。
- ハーネスでは状態変更後に `ui.drawn()` を呼んで表示を確認する。CLI 出力を使うプレビューはパーサも検査できるが、実画面の折り返しと余白は別に確認する。`ui.notify` と OS 通知も別であるため、Notification hook への連携を試す。
- `$` を渡す helper はトップレベルか Mod 内の import 先に置き、validate で静的解析できるようにする。型定義は import なしで自己完結させる。ハーネスの `$` に plugin 用 store・clock がない場合は、外部へ出る副作用で記録結果を確認する。

## Claude Code Mods

- **ソース**: `mods/<name>/`（Mod のそのままの構成。名前は `^[a-z0-9][a-z0-9._-]*$` とし、違反は apply を停止する）。対象 Mod 一覧と配布先は `home/.chezmoitemplates/claude-mod-names` / `claude-mods-dir` の 1 か所のみに書く。
- **配布**: 引数なしの `chezmoi apply` で `run_after_sync-mods` が `~/.claude/mods/` へ rsync 同期し（テストは配布しない）、settings の `env.CLAUDE_CODE_PLUGIN_DIRS` が自動生成される。
- **開発と検証**: 開発中は `claude --plugin-dir mods/<name>` で hot reload する。検証は必ず `claude plugin validate|test mods/<name>` で行う。`mods/<name>` 配下のテストは `claude-code/testing` を import するため、`bun test` や `node --test` では失敗する。CI は Mod を検証しない。
- **workflow-band の見た目**: `workflow-band-preview` がセッションなしで帯を描画する（引数なしは状態の一覧、`--live` は現在の workflow dir）。配備前は `bun mods/workflow-band/preview.ts` を実行する。

## 届く経路

既存の description が Claude Code Mod の開発・配備・診断時を案内する。
