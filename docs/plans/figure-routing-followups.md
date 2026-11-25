# figure-routing の作業から持ち越した課題

図・可視化スキルの案内役 `.skills/figure-routing/SKILL.md` を追加した作業で、スコープ外とした課題である。

## 1. モデルが visual-explainer のコマンドを自分で呼ぶ

提案・未決。ユーザーが修正するかを判断する。

- **内容**: visual-explainer とともに `~/.claude/commands` へ配置される 10 個のコマンド（`/generate-video` 等）はモデルの一覧に表示されており、モデルが自律的に呼び出せる。案内役の「動画は利用者が `/generate-video` を打ったときだけ」というルールは、このコマンドを直接呼び出す経路を阻止できない。
- **判明している事実**: 空のディレクトリで `claude -p 'この図解をナレーション付きの MP4 にして。' --model sonnet` を 1 回実行したところ、figure-routing を読まずに `Skill generate-video` を呼び出した（題材がなかったため、npx は実行されず停止した）。動画生成の手順は `npx -y -p visual-explainer -p playwright-core visual-explainer-video` であり、npm パッケージのバージョンを固定していない（`~/.claude/skills/visual-explainer/SKILL.md:84`）。APM の commit 固定は、npx が取得するバージョンを固定しない。この状態は figure-routing 追加前から変わらない。
- **リスク評価**: 最悪の場合、MP4 生成を依頼した際に、侵害された npm パッケージのコードがユーザー権限で実行され、ローカルの秘密情報が漏洩する。発生条件は「MP4 を依頼すること」と「その時点でパッケージが侵害されていること」の両方である。MP4 の依頼頻度は年に数回と見込み、侵害確率は低いが見積もりの根拠はない。深刻度は高い。
- **再開の入口**: 次のいずれかを選択する。(a) `skillOverrides` で `generate-video` をモデルから呼び出せないようにする（command にも効くかは未確認である）。(b) `visual-explainer` と `playwright-core` のバージョンを固定したラッパーを用意し、動画生成はそれ経由で行う。(c) 現行のまま維持する。
