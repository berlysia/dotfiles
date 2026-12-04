# heavy のテストを、変えたパスで絞って pre-push で実行する

## 今の形（2026-10-23 に観察）

- pre-commit は unit（`bun run test`）のみを実行する。heavy については、`.chezmoiremove` 周辺のパスを変更した際に `tests/chezmoiremove-coverage.test.mjs` を直接実行するのみである
- pre-push は jactionlint と gitleaks のみを実行する
- heavy の全件（`home/dot_claude/hooks/tests/heavy/` の 36 ファイルと `tests/heavy/` の 2 ファイル）を実行するのは CI と `bun run check` のみである。ローカルでは 66 秒かかった
- PR berlysia/dotfiles-archive#378 では、ADR に `.tmp/sessions/` を記載した誤りを `doc-structure.test.ts` が CI で初めて検知した。heavy を最後に実行したのが ADR 執筆前だったためである

pre-push で heavy を全件実行する案は、push のたびに約 1 分待たされるため不採用とした。

## やりたいこと

push する差分の変更パスに関係する heavy テストだけを pre-push で実行する。

- 各 heavy テストファイルの先頭に、そのテストが対象とするパスを宣言する（例: `doc-structure.test.ts` なら `docs/decisions/` と `docs/plans/`）。対応一覧を別ファイルで管理するとテスト追加時に乖離するため、各テストファイル自体に配置する
- pre-push は push 範囲の変更パスを各ファイルの宣言と照合し、該当するファイルのみを `node --test` で実行する
- 宣言のない heavy ファイルは pre-push では実行せず、従来どおり CI に任せる
- 負荷に弱いテストで push が停止する場合があるため、スキップ用の環境変数を 1 つ用意する

## 決めること

- 宣言の記法（コメント形式か export 定数か）と、宣言漏れを検知する方法（宣言のないファイルをカウントするなど）
- 現行の pre-commit における `.chezmoiremove` の扱いをこの仕組みへ統合するか
