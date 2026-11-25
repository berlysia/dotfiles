# offload-run の残件

## safe_grep と sandbox_run の plugin をまとめる

ユーザーは 2026-11-08 に、safe_grep も統合すると管理しやすそうなので後で検討したいと述べた。

### 現状

- OpenCode の plugin は `home/dot_config/opencode/plugins/safe_grep.ts` と `sandbox_run.ts` の 2 つである。いずれも `scripts/` から生成し、offload の開始処理で両方を比較する。plugins dir の内容はこの 2 ファイルのみである。
- `sandbox_run` の読み取り系には grep と rg があり、sandbox 内で safe_grep と同等の検索が可能である。
- sandbox を構築できない環境向けの代替として safe_grep を残す設計になっている。

### 残っていること

safe_grep を存続させる必要があるか、2 つの plugin をどのように統合するかは未定である。

### 決める前に確かめること

- bwrap や user namespace が存在しない環境で、OpenCode へ委譲するユースケースがあるかを確認する。
- safe_grep を削除して sandbox_run の読み取り系へ統合する案と、1 つの plugin で 2 つのツールを登録する案を比較する。
- いずれの案でも plugin ファイルが変更されるため、閉じ込めの再検証が完了するまで委譲が停止する。他の plugin 変更の機会に合わせて実施する。

## sandbox 内だけで失敗するテスト

2026-11-06 の単独実行では、`offload-run test` は 8,020 件中 4 件が失敗した。
2026-11-08 に現行ツリーを確認したところ、4 件のテストケースは残っていた。

1. `document-workflow-guard.test.ts:2144` は `userInfo().homedir`（`$HOME`、`/home/sandbox`）を使用するのに対し、guard は passwd 上の home（`/home/berlysia`）を使用する。
2. `japanese-document-gate.test.ts:1343` は、HOME が空の tmpfs であるため `~/.claude` の lindera 実行環境を読み込めない。
3. `settings-permissions-compat.test.ts` は `/work/.claude/settings.json` を読むが、readDeny により複製対象から除外される。ファイル単位で失敗し、約 100 件が未実行になる。
4. `opencode-search-tool.test.mjs:670` は、sandbox の PATH に `chezmoi` が存在しないため失敗する。

2026-11-08 に Codex の sandbox 内から実行した確認では、`offload-run test` はテスト開始前に終了した。
`offload-run: 作業ツリーの中に別の mount がある: .../.git` を出力し、終了コードは 70 だった。

### 残っていること

過去の 4 件の失敗が、現行の隔離実行でも再現するか未確認である。

### 決める前に確かめること

- offload-run が受け入れる作業ツリーで `offload-run test` を単独実行し、4 件が現在も失敗するかを検証する。
- `$HOME` と passwd 上の home、lindera 実行環境、`settings.json` と readDeny、sandbox の PATH 内の `chezmoi` をそれぞれ確認する。
