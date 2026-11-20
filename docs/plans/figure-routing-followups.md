# figure-routing の作業から持ち越した課題

図・可視化スキルの案内役 `.skills/figure-routing/SKILL.md` を足した作業が、範囲の外に回した課題である。

## 1. モデルが visual-explainer のコマンドを自分で呼ぶ

提案・未決。利用者が直すかを決める。

- **内容**: visual-explainer と一緒に `~/.claude/commands` へ入る 10 個のコマンド（`/generate-video` など）は、モデルの一覧に見えていて、モデルが自分で呼べる。案内役の「動画は利用者が `/generate-video` を打ったときだけ」という規則は、このコマンドを直接呼ぶ経路を止めない。
- **分かっていること**: 空のディレクトリで `claude -p 'この図解をナレーション付きの MP4 にして。' --model sonnet` を 1 回流すと、figure-routing を読まずに `Skill generate-video` を呼んだ（題材が無かったので、npx は走らずに止まった）。動画の手順は `npx -y -p visual-explainer -p playwright-core visual-explainer-video` で、npm パッケージのバージョンを固定しない（`~/.claude/skills/visual-explainer/SKILL.md:84`）。APM の commit 固定は、npx が取るバージョンを固定しない。figure-routing を足す前から同じ状態だった。
- **見立て**: 最悪の場合、MP4 を頼んだときに、侵害された npm パッケージのコードが利用者の権限で走り、手元の秘密が漏れる。条件は、MP4 を頼むことと、その時点でパッケージが侵害されていることの両方である。MP4 を頼むのは年に数回と見込み、侵害の確率は低いが見積もる数が無い。深刻度は高い。
- **再開の入口**: 次のどれかを選ぶ。(a) `skillOverrides` で `generate-video` をモデルから呼べなくする（呼べなくなるのが command にも効くかは確かめていない）。(b) `visual-explainer` と `playwright-core` のバージョンを固定したラッパーを用意し、動画はそれで作る。(c) 今のままにする。
