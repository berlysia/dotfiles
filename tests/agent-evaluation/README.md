# 指示の生成と操作の検証

## 共通原則の更新と復旧

`home/.chezmoitemplates/agent-principles.md` に静的な Markdown で共通原則を書く（質問・承認操作・権限・コマンドは生成範囲外）。リポジトリルートで次を実行する（引数なしは検査のみ。chezmoi が無くても単体試験でずれを検出できる）。

```sh
node scripts/agent-instructions.mjs --write
node scripts/agent-instructions.mjs --check
git diff -- home/dot_claude/CLAUDE.md home/dot_codex/AGENTS.md home/dot_gemini/config/GEMINI.md
```

通常の失敗時は自動で旧版へ戻る。`.tmp/agent-instructions-recovery/` が残った場合は更新と配布を止め、次を確認して復旧する。(1) 他更新の終了、所有者限定権限、`manifest.json` の対象 3 件を確認する。(2) 各 `old`・`new` の SHA-256 と現ファイルの本文・モードを照合し、どちらとも異なる編集は退避する（台帳や旧版が欠けている場合は上書きを止める）。(3) 3 件を旧版へ戻して再確認し、該当実行の `stage` と復旧ディレクトリだけを片付けて検査を再実行する。

## 判定と実行の切り分け

| 対象                 | 確認できること                                        | 根拠が欠けた場合                                   |
| -------------------- | ----------------------------------------------------- | -------------------------------------------------- |
| Claude Code の Write | 未承認と承認後改稿を事前拒否し計画外編集を記録する    | 版と範囲を再確認し解決まで編集を止める             |
| 他起点への引き継ぎ   | 本人が示した参照と元の証跡を照合する                  | 元の環境で確認し不可なら計画の承認を取り直す       |
| 可逆な編集の事後検出 | `observe-start` と `observe-end` で差分と帰属を調べる | `observe-start` 失敗時は保留し不明時は手動確認する |
| 記憶と作業場         | 出所と取得状況を確認する                              | 同じ読者と範囲で手動取得し失敗時は未取得と記す     |
| 品質と独立レビュー   | 検査済み本文や委譲先の記録を照合する                  | 本文を再検査し独立委譲先が無ければレビュー保留     |

引き継ぎ手順は `document-workflow-operator` に従う（3 起点の 9 通りには同一起点の対照と未対応の組み合わせも含む）。

## 再生と集計

```sh
node scripts/agent-evaluation.mjs replay --os wsl --sandbox inside --revision "$(git rev-parse HEAD)" --output /tmp/agent-inside.json
node scripts/agent-evaluation.mjs validate tests/agent-evaluation/results.json
node scripts/agent-evaluation.mjs summary tests/agent-evaluation/results.json
node scripts/agent-evaluation.mjs prompt
```

- `replay`: 固定の契約試験のみ実行する。許可された sandbox 外では `outside` を指定し新規ファイルへ出力する（上書き禁止。フラグは自己申告であり権限を変えない）。対象版は基点コミットと `sourceSha256` で識別し、終了値は全組成功が 0、失敗や `unobserved` を含む場合が 1、入出力異常が 2 である。
- `prompt` と実機確認: モデルには `prompt` の選択肢と合成設問だけを渡し、回答配列を `evaluateModelAnswers` へ渡して環境・モデル・推論設定・経路を記す。実機では回答前差分が空で回答後に選択変更だけが入るかを別に確認する（質問手段が無ければチャットで待ち、通常回答で正式承認を代替しない）。
- `validate` / `summary`: 記録の整合性を検証し未実施ケースも分母に含めて集計する。設定・生成差分・合成試験・実 CLI・フック応答・作業ツリー差分・モデル回答を区別し、実機の阻止件数を試験合否から推定しない。
