# ADR-0024: Skill の自動許可を、apply が追記するチェックリストで管理する

## Status

accepted (2026-10-03)

## Context

`Skill(...)` の許可は、`home/dot_claude/.settings.permissions.json` に手動で並べたリストで管理していた。スキルの供給源は 4 つ（`.skills/` の自作スキル、`home/dot_claude/commands/` の自作コマンド、chezmoi external で取り込む private-skills、apm と chezmoi external で導入する外部スキル）あり、いずれも追加のたびにこのリストを修正する必要があった。実際には導入済みの多くのスキル（`tanteki`、`explainer`、`pr-description` など）が欠けており、毎回の呼び出しで許可を求められていた。逆に、すでに存在しない名前も残っていた。

ユーザーの要求は次のとおりである。

- グローバルにインストールしたスキル、特に自作のものはすべて自動許可にする
- 自動で列挙したチェックリストの md で管理し、許可しない理由も同じ行に書けるようにする
- 自作は初期状態で許可、外部は未許可で掲載する。md は git で管理する
- private-skills の名前は公開リポジトリに載せず、常に許可する

## Decision

支配軸は運用性（スキルを追加するたびに許可リストを修正する作業をなくす）であり、次に安全性（誤って許可する側に倒れる経路を作らない）である。

- **K1（判定は 1 本の bash スクリプト）**: md の文法解釈、供給源の分類、許可名の計算は `scripts/skill-inventory.sh` のみが持つ。settings の生成（`allow`）と md への追記（`sync-md`）が同じスクリプトを呼ぶ。settings の生成は run_onchange 段で走り、bun が導入される前の可能性があるため、bash と jq のみで実装する。
- **K2（許可は settings.json の静的ルールに出す）**: 許可する名前は「md でチェックされた名前 ∪ md に未掲載の自作 ∪ private」とし、名前ごとに `Skill(<name>)` を `permissions.allow` に追加する。2 項目目は、`sync-md`（run_after）より前に走る settings の生成でも「自作は初期状態で許可」を成り立たせるために設けている。
- **K3（分類は宣言元から取る）**: 外部スキルは apm の lock（`.claude/skills/<name>` の行）と `.chezmoiexternal.toml.tmpl` の宣言から列挙する。`~/.claude/skills/` の中身は分類に使わない。これにより、private-skills の clone に失敗していても、overlay 済みの private 名が「外部」として git 管理の md に書かれることがない。自作と apm が同名なら apm（sync-skills が rsync から除外し、apm 版が配置される）、自作と private が同名なら private（overlay で上書きされる）として扱う。
- **K4（md は追記だけ）**: apply は未掲載のスキルを節の末尾に追記するだけで、既存の行を変更せず、削除もしない。マシンごとにインストール済みの集合が異なっても、他のマシンで付けたチェックや理由が消えない。追記で生じる git の差分は、「チェックするか判断するもの」が増えたという通知として扱う。
- **K5（崩れた行は許可しない側に倒す）**: チェックボックスに見えるのに文法に合わない行が 1 行でもある場合、未掲載の自作の自動許可を停止し、`sync-md` は md を書き換えない。崩れた行から名前を推測しない。チェック済みの名前と private の許可は継続する。名前の文法は先頭と末尾を英数字に限り（`s.` や `s-` は名前にならない）、`Skill(...)` への注入を防ぐ。
- **K6（`allowed-tools` は注記に留める）**: frontmatter に `allowed-tools` を持つスキルは、md の行末にその値を注記する（外部由来の値は無害化する）。自作と private については、これを理由に許可を外さない（「自作はすべて」「private は常に」という要求どおり）。チェック済みの外部スキルの `allowed-tools` が変更された場合、`sync-md` が警告する。
- **K7（settings 生成段の fail-soft）**: `allow` が失敗しても apply は停止せず、既存の settings.json にある `Skill(...)` を引き継ぎ、`~/.claude/.skill-allow-failed` を書き出す。marker の中身を run_onchange の Hash に含め、失敗が続く間は apply のたびに再実行させる。これは ADR-0017 K4 の例外であり、理由は ADR-0017 に記載した。

## 却下した代替案

- **静的リストに足りない名前を手動で追加する**: 1 ファイルの変更で済むが、スキルを追加するたびに同じ陳腐化が起きる。今回の問題はこの運用から生じた。
- **PermissionRequest hook が呼び出しのたびに md を読んで判定する**: 判定時点の状態を参照するため反映の遅延がない。採用しなかった理由は 3 つある。settings の allow は hook より前に評価されるため、許可済みのスキルでは hook の起動が不要である。許可された名前が `/permissions` に表示される。hook の案では md を `~/.claude` に配置するか、hook に作業ツリーのパスを渡す必要がある。
- **生成器を TypeScript、settings 側を bash で別々に書く**: 同じ文法を 2 か所に実装すると、ずれた際に許可側へ倒れうる。
- **`~/.claude/skills/` を列挙して分類する**: private-skills が欠けた環境で private 名が md に漏れる。
- **apply が md を毎回書き直し、インストールされていない名前を削除する**: マシンごとに差分が出続け、他のマシンのチェックと理由が消える。
- **`allowed-tools` を持つ自作・private を自動許可から外す**: 要求の範囲を狭めるため採用しない。現時点で該当する自作スキルはない。

## Consequences

1. **外部スキルのチェックは次の apply で反映される**: md を編集しただけでは許可されない。新しいマシンや private の追加直後は、external と apm lock が run_onchange より後に用意されるため、2 回目の apply で揃う。
2. **md の `[x]` は任意の名前を許可する**: 供給源にない名前（プラグインや組み込みのスキル）も書けば許可される。md へのコミットが許可の付与になる。
3. **静的リストに一部が残る**: `:` を含むプラグイン由来のもの、組み込みの `keybindings-help`、供給源を確認できなかったものは残した。供給源を確認できなかったものは削除しても許可が増えないため、根拠なく削除しなかった。
4. **`*.md` の ignore はルート直下にしか効かない**: `home/.chezmoiignore` の `*.md` は配置先のパスに対して照合され、`*` は `/` をまたがない。md を配置しないために `.claude/skill-approvals.md` を別途追加した。
5. **fail-soft の再試行が停止する条件が 2 つある**: marker を書けないとき（`~/.claude` に書き込めない）と、同じ秒の中で 2 回失敗して marker の中身が同じになったときである。前者は WARNING で復旧手順を出す。chezmoi の `scriptState` は描画した内容の sha256 をキーにした集合であるため、復旧して Hash が既出の値に戻ると再実行されない。
6. **プロジェクト側の同名スキル**: `Skill(name)` がプロジェクトの `.claude/skills/` にある同名スキルにも効くかは確認していない。以前の静的リストも同じ性質であるため、この変更による退行ではない。

## References

- `docs/decisions/0017-provisioning-after-deploy.md`（run_onchange 段の fail-soft と marker の追加を記録）
