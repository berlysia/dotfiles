# setup でだけ git を使うので heavy に置いたテスト

## 今の形（2026-10-21 に観察）

以下のテストは、テスト本体が git の結果を使用しないにもかかわらず、`beforeEach` の setup やモジュール読み込み時に git を起動するため、`tests/heavy/` に配置している（unit テストは git を起動しないルールのため）。テスト本体は変更していない。

- `write-protection.test.ts` の `classifyWriteTarget`（10 件）: `beforeEach` が git の init・commit・worktree add を実行する。`holds when lstat fails with anything but ENOENT` は fake の `lstat` を使用しており、git の結果を必要としない
- `bash-write-hold.test.ts` の `assessBashCommand - verified worktrees`（2 件）: `beforeEach` が同様に worktree を作成する。`holds protected names inside the worktree` は、path 文字列のみで済む可能性がある（未確認）
- `working-tree-fingerprint.test.ts` の `12:`（baseline がないケース）と `16:`（deadline が 0 のケース）: テスト本体は git を起動しないが、`makeRepo()` がリポジトリを作成している

## やりたいこと

上記のテストについて、setup を git を使わない形に書き換えて unit に戻す。

- worktree の path を文字列で組み立てる（`write-protection`・`bash-write-hold`）
- `12:` と `16:` は `makeTempDir()` のみで済ませる（`working-tree-fingerprint`）

unit に戻せば、gate が再びこれらを実行するようになる。保護パスを hold にする判定（`write-protection`）が gate から外れている間は、`bun run test:heavy` が失敗した際の原因調査に頼っている状態である。

## 決めること

- 書き換えてもテストの検証内容が変わらないかを確認する。`classifyWriteTarget` は worktree の偽装や symlink による脱出を検証するため、実際の worktree が必要なケースは heavy に残す
- 戻す対象を、`holds when lstat fails with anything but ENOENT` のように本体が git を不要と判明しているケースに限定するかを決定する
