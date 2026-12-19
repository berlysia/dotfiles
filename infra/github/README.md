# infra/github

berlysia の repository 群で共通にする GitHub の設定とファイルを、[gh-infra](https://github.com/babarot/gh-infra) の manifest で宣言する。

| manifest             | 種類          | 管理するもの                                                                                         |
| -------------------- | ------------- | ---------------------------------------------------------------------------------------------------- |
| `repositories.yaml`  | RepositorySet | merge 後の head branch の自動削除                                                                    |
| `claude-action.yaml` | FileSet ×2    | `claude-action-bootstrap` スキルの workflow 2 本（原本は `.skills/claude-action-bootstrap/assets/`） |
| `tooling.yaml`       | FileSet ×2    | `.editorconfig` と、oxfmt と oxlint を pre-commit で動かす hk の `hk.pkl`（原本は `templates/`）     |

各リポジトリの `.oxfmtrc.json` と `.oxlintrc.json` は配らない。書式と規則はリポジトリごとに決める（2026-12-20 に利用者が選んだ）。

hk の Git hook は、マシンごとに 1 度だけ入れる。`home/.chezmoiscripts/run_onchange_after_install-hk-hooks.sh.tmpl` が `hk install --global --mise` を実行する。この方式は Git 2.54 以上が必要で、それより古い Git では、リポジトリごとに `hk install --mise` を実行する。

## 使い方

gh-infra は `home/dot_config/mise/config.toml` で入る。認証は `gh` のものを使う。

```bash
gh-infra validate infra/github/
gh-infra plan infra/github/ --diff
gh-infra apply infra/github/
```

- master を checkout した作業ツリーで実行する。作業枝で実行すると、取り込み前の内容を配ってしまう。
- FileSet は `via: pull_request` で配る。apply は配り先の repository に PR を出し、既定の枝へ直接 push しない。
- manifest に書いた項目だけを比べて変える。書いていない設定やファイルには触れない。

## 決まりごと

- 配るファイルの原本は dotfiles の中に 1 つだけ置き、manifest は `source` で参照する。配り先で直さない。
- 配るファイルの action の pin は dotfiles の Renovate が原本で更新する。配り先の Renovate は `berlysia/renovate-config` の規則でそのファイルを更新しない。
- repository ごとに違う値は FileSet の `vars` と `overrides` で表す。
