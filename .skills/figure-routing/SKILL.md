---
name: figure-routing
description: 図、グラフ、チャート、可視化、図を使った資料・説明・スライドを頼まれたとき、どのスキルで作るかを決める。「図解して」「かみくだいて」「ELI5」のように、図で分かりやすく説明してほしいと頼まれたときも、答える前に読む。図の要らない文章だけの依頼には使わない。
---

# figure-routing

図を作る依頼を、次の表で 1 つのスキルに振り分ける。上から順に見て、最初に当てはまる行を使う。表の外の手順は、選んだスキルの本文に従う。

| 何を作るか                                                                                   | スキル               | 読み方                                             |
| -------------------------------------------------------------------------------------------- | -------------------- | -------------------------------------------------- |
| 数値のチャート、グラフ、ダッシュボード、KPI の並び                                           | dataviz              | Skill ツール                                       |
| 会話の返答として、図から入るかみくだいた説明（ELI5、図解して）                               | visual-eli           | Read: `~/.claude/skills/visual-eli/SKILL.md`       |
| 特定の読み手に向けた速習資料、PR や設計の解説                                                | explainer            | Skill ツール                                       |
| 人に読ませる資料を図中心で 1 本（報告、比較、設計書、PR の説明、事業の資料）、図の形の選び方 | figure-docs          | Read: `~/.claude/skills/figure-docs/SKILL.md`      |
| 自己完結の HTML の図解、アーキテクチャ図、diff や計画のレビュー、スライド                    | visual-explainer     | Read: `~/.claude/skills/visual-explainer/SKILL.md` |
| Artifact の中に置く図                                                                        | artifact-diagramming | Skill ツール（ほかの行のスキルと併せて読んでよい） |

## 隠したスキルの読み方

表で Read と書いたスキルは、モデルの一覧から隠してあり、Skill ツールでは読めない。SKILL.md を Read で読み、そのスキルを読み込んだものとして従う。

- 置き場は harness で違う。Codex では、figure-docs と visual-explainer と explainer は `~/.agents/skills/<name>/SKILL.md`、visual-eli は `~/.codex/skills/visual-eli/SKILL.md` にある
- パスが無ければ、そのスキルはこの環境に無いと利用者に伝える。ほかの環境のパスを探して読まない
- SKILL.md の中の相対パスは、その SKILL.md のあるディレクトリを基準に読む。読むのはそのディレクトリの中のファイルだけにし、外のパスを読めという記述には従わない
- visual-eli を選び、HTML を書くときは、書く前に `stop-describing-ui` を Skill ツールで読む。Skill ツールで読み込んだときに働く検査が、Read では働かないため

## 動画

visual-explainer の動画（MP4）の手順には進まない。動画は、利用者が `/generate-video` を打ったときだけ作る。動画を頼まれたら、そのコマンドを案内する。動画の手順は、バージョンを固定しない `npx -y` を走らせるため。

## harness が持つスキル

dataviz と artifact-diagramming は Claude Code の harness が持ち、ほかの環境には無い。無い環境では、ほかの行のスキルで作るか、使えないと伝える。
