# 日本語の文章スキルの入口を、目的ごとの名前に組み直すか決める

文章スキルは役割と入口の 2 層に分かれており、入口の名称と構成は現行のまま（koncise、tanteki、japanese-tech-writing）維持している（`docs/decisions/0036-japanese-writing-skills-roles-and-entries.md`）。組み直し案は、運用上の不便が生じた時点で別タスクとして扱う。

## 案

役割側へルールを寄せた結果、tanteki は「誰に向けて何を直すか」の入口というより、上流追跡と検査ツール・一覧データの配置先になっている。yomiyasu は ADR-0098 で入口から外し、上流をそのまま入れるスキルにした。

- 入口は目的別の名称を付けた薄いスキルにする（koncise と japanese-tech-writing は現行名称のまま）
- 役割スキルは現行のまま維持する
- tanteki はユーザーもモデルも直接呼び出さない配置先とする。`disable-model-invocation: true` に加えて `user-invocable: false` を付与するか決定する
- 上流追跡は配置先の `Derived from` 行で継続する。名称を変更しても `check-skill-upstreams.sh` の追跡は壊れない（`Derived from` 行の path は上流側を参照しているため）

## 直すもの

- `.github/scripts/check-skill-refs.sh` の入口一覧（`ENTRY_MODES`、`ENTRY_ROLES`、`ENTRY_COND_ROLES`、`ROLE_BACKREF_ENTRIES`）と、役割から参照可能なパス（`ROLE_ALLOWED_PREFIXES`）
- スキルの承認表（`home/dot_claude/skill-approvals.md`）
- 他スキルからの参照: `pr-description`、`cognitive-rhythm-writing`、hub（berlysia-writing。本リポジトリ外）

## 着手する条件

入口の名称や構成に起因して運用上の不便が生じたとき（どの入口を呼ぶべきか迷う、配置先スキルが意図せず発火するなど）。設計判断を伴うため、Document Workflow で進める。

## このファイルを消す条件

組み直しを実施したか、実施しないと決定したとき。
