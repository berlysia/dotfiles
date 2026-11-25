# gemini-polish の残件

## 未確認のこと

- 有効な Gemini API キーでの推敲。手元にキーがなく、キーなしで `gemini-api generate` が終了コード 3（`PERMISSION_DENIED`）を返すことと、`--dry-run` でリクエスト内容（`system_instruction`、標準入力の本文、`generation_config.thinking_level`、`store: false`）までしか確認していない。キーを設定したら `gemini-polish --raw --text "確認用の文章です"` が終了コード 0 で推敲本文を出力することを確認する。
- 既定モデル `gemini-3.8-flash` に `thinking_level` の `medium` / `high` が通るか。通らなければ `--thinking` の既定値を見直す。
