# offload-run の残件

## safe_grep と sandbox_run の plugin をまとめる

利用者は 2026-11-08 に、safe_grep も統合すると管理しやすそうなので後で検討したいと述べた。

### 現状

- OpenCode の plugin は `home/dot_config/opencode/plugins/safe_grep.ts` と `sandbox_run.ts` の 2 つである。どちらも `scripts/` から生成する。offload の開始処理は両方を比較する。plugins dir の内容はこの 2 ファイルだけである。
- `sandbox_run` の読み取り系には grep と rg があり、sandbox 内で safe_grep と同じ検索ができる。
- sandbox を作れない環境での代替として safe_grep を残す設計になっている。

### 残っていること

safe_grep を残す必要があるか、2 つの plugin をどうまとめるかは未決である。

### 決める前に確かめること

- bwrap や user namespace が無い環境で、OpenCode に委譲する場面があるか確かめる。
- safe_grep を削除して sandbox_run の読み取り系に寄せる案と、1 つの plugin が 2 つのツールを登録する案を比べる。
- どちらの案でも plugin のファイルが変わる。閉じ込めの確認をやり直すまで委譲は止まる。ほかの plugin を変える機会にまとめる。

## sandbox 内だけで失敗するテスト

2026-11-06 の単独実行では、`offload-run test` は 8,020 件中 4 件が失敗した。
2026-11-08 に現行ツリーを確認したところ、4 件のテストケースは残っていた。

1. `document-workflow-guard.test.ts:2144` は `userInfo().homedir`（`$HOME`、`/home/sandbox`）を使う。guard は passwd 上の home（`/home/berlysia`）を使う。
2. `japanese-document-gate.test.ts:1343` は、HOME が空の tmpfs で `~/.claude` の lindera 実行環境を読めない。
3. `settings-permissions-compat.test.ts` は `/work/.claude/settings.json` を読むが、readDeny により複製から除かれる。ファイル単位で失敗し、約 100 件が未実行になる。
4. `opencode-search-tool.test.mjs:670` は、sandbox の PATH に `chezmoi` が無いため失敗する。

2026-11-08 に Codex の sandbox の中から実行した確認では、`offload-run test` はテスト開始前に終了した。
`offload-run: 作業ツリーの中に別の mount がある: .../.git` を返し、終了コードは 70 だった。

### 残っていること

4 件の過去の失敗が、現行の隔離実行でも再現するか未確認である。

### 決める前に確かめること

- offload-run が受け入れる作業ツリーで、`offload-run test` を単独で実行し、4 件がまだ失敗するか確かめる。
- `$HOME` と passwd 上の home、lindera 実行環境、`settings.json` と readDeny、sandbox の PATH にある `chezmoi` をそれぞれ確認する。
