# macOS での単体テストの残件

## macOS で失敗する単体テスト

macOS で全単体テストを実行すると、次の 12 件が失敗する。Linux の CI では成功する。原因は調べていない。

| ファイル                        | 失敗する件数 |
| ------------------------------- | ------------ |
| `ai-usage-antigravity` のテスト | 2            |
| `herdr-client-ssh` のテスト     | 3            |
| `prompt-auth-status` のテスト   | 1            |
| `prompt-render` のテスト        | 1            |
| `shell-path` のテスト           | 2            |
| `wsl-interop` のテスト          | 3            |

テストごとに、macOS でも動くべきものか、Linux だけを対象とするものかを決める。前者は直し、後者は `scripts/os-only-tests.mjs` の `OS_ONLY` に加えて除外する。

## `tests/rc-sync.test.mjs` の実行時間

macOS で単独に実行すると 5.2〜6.5 秒かかり、単体テスト 1 ファイルの上限である 3 秒を超える。`tests/rc-sync-launchd.test.mjs` では、偽のコマンドを 1 回だけ作って全テストで共有すると 3 秒前後に収まった。同じ方法が使えるかを確かめる。
