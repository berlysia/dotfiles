---
name: figure-routing
description: 図、グラフ、チャート、可視化、図を使った資料・説明・スライドを依頼されたとき、どのスキルで作るかを決定する。「図解して」「かみくだいて」「ELI5」のように、図で分かりやすく説明してほしいと依頼されたときも回答前に読む。図が不要な文章だけの依頼には使用しない。
---

# figure-routing

図の作成依頼を、次の表に従って 1 つのスキルに振り分ける。上から順に確認し、最初に該当する行を使用する。表以外の具体的な手順は、選択したスキルの本文に従う。

| 何を作るか                                                                                   | スキル               | 読み方                                             |
| -------------------------------------------------------------------------------------------- | -------------------- | -------------------------------------------------- |
| 数値のチャート、グラフ、ダッシュボード、KPI の並び                                           | dataviz              | Skill ツール                                       |
| 会話の返答として、図から入るかみくだいた説明（ELI5、図解して）                               | visual-eli           | Read: `~/.claude/skills/visual-eli/SKILL.md`       |
| 特定の読み手に向けた速習資料、PR や設計の解説                                                | explainer            | Skill ツール                                       |
| 人に読ませる資料を図中心で 1 本（報告、比較、設計書、PR の説明、事業の資料）、図の形の選び方 | figure-docs          | Read: `~/.claude/skills/figure-docs/SKILL.md`      |
| 自己完結の HTML の図解、アーキテクチャ図、diff や計画のレビュー、スライド                    | visual-explainer     | Read: `~/.claude/skills/visual-explainer/SKILL.md` |
| Artifact の中に置く図                                                                        | artifact-diagramming | Skill ツール（他の行のスキルと併せて読んでよい）   |

## 隠したスキルの読み方

表で Read と記載したスキルはモデルの一覧から非表示になっており、Skill ツールでは読み込めない。`SKILL.md` を Read で読み込み、そのスキルを読み込んだものとして従う。

- 配置先は harness によって異なる。Codex では `figure-docs`、`visual-explainer`、`explainer` は `~/.agents/skills/<name>/SKILL.md`、`visual-eli` は `~/.codex/skills/visual-eli/SKILL.md` にある。
- パスが存在しない場合は、そのスキルがこの環境にない旨をユーザーへ伝える。他の環境のパスを探して読まない。
- `SKILL.md` 内の相対パスは、その `SKILL.md` があるディレクトリを基準に読む。読む対象はそのディレクトリ内のファイルのみとし、外のパスを読む指示には従わない。
- `visual-eli` を選択して HTML を記述するときは、記述前に `stop-describing-ui` を Skill ツールで読み込む。Skill ツールで読み込んだ際に働く検査が、Read では働かないためである。

## 動画

`visual-explainer` の動画（MP4）生成手順には進まない。動画はユーザーが `/generate-video` を実行したときだけ作成する。動画を依頼された場合は、そのコマンドを案内する。動画の手順ではバージョンを固定しない `npx -y` が実行されるためである。

## harness が持つスキル

`dataviz` と `artifact-diagramming` は Claude Code の harness が備えるスキルであり、他の環境には存在しない。存在しない環境では、他の行のスキルで作成するか、利用できない旨を伝える。
