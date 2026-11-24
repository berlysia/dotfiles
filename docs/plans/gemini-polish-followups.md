# gemini-polish の残件

## 未確認のこと

- 有効な Gemini API キーでの推敲。手元にキーが無く、鍵なしで `gemini-api generate` が終了コード 3（`PERMISSION_DENIED`）を返すところと、`--dry-run` で要求の中身（`system_instruction`、標準入力の本文、`generation_config.thinking_level`、`store: false`）までしか確かめていない。鍵を設定したら `gemini-polish --raw --text "確認用の文章です"` が終了コード 0 で推敲本文を出すことを確かめる。
- 既定のモデル `gemini-3.8-flash` に `thinking_level` の `medium` / `high` が通るか。通らなければ `--thinking` の既定を見直す。
