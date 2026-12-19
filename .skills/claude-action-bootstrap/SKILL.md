---
name: claude-action-bootstrap
description: Policy-enforcing installer that deploys hardened Claude Code Action workflows (`@claude` manual mention + dependency-bot auto-fix) into a personal GitHub repository the user administers, through the gh-infra manifest in infra/github of the dotfiles repository. Use when asked to introduce Claude Code Action, apply `@claude` mention support, or set up automated CI auto-fix for dependency bot PRs, using the security-hardened templates shipped with this skill.
---

# Claude Code Action Bootstrap

本スキルは、berlysia が管理する個人 repo に、このリポジトリで確立された **Claude Code Action 運用** を展開する policy-enforcing installer である。以下 2 本の workflow を、dotfiles の `infra/github/claude-action.yaml`（gh-infra の FileSet）から配る。asset が唯一の原本であり、repo ごとに変えるのは manifest の `vars` だけである:

- `claude.yml`: `@claude` メンションによる手動起動
- `auto-fix-dependencies.yml`: 依存 bot PR の CI 失敗自動修正（強化版 — SHA pin / environment scope / allowed_bots / fine-grained tool 制約 / fork 除外）

## Threat Model（設計の前提）

- **対象**: berlysia 自身が admin を持つ個人 repo のみ。他者への配布 / 公開ツール化は想定しない
- **攻撃者モデル**: なし（自己適用）。prompt injection のリスクは「自分の repo に自分で誤設定を書き込む」程度に限定
- **担保**: `arbitre`（構文検証と GitHub Actions の SAST を 1 本で行う）を **hard prerequisite** とし、展開後の workflow に構文違反 / SAST 違反がないことを機械検証する。owner id ピン留め / bot type 二重判定 / drift hash 比較等の追加防御は採用しない

## Prerequisites

**スキルは同梱の自己検証スクリプトを最初に実行する。exit code が 0 でなければ Step 1 に進まない。**

```bash
bash ~/.claude/skills/claude-action-bootstrap/scripts/verify-prerequisites.sh
```

検証対象（スクリプトが内部で実施）:

| 項目       | 判定                                       | fail 時の remediation                  |
| ---------- | ------------------------------------------ | -------------------------------------- |
| gh CLI     | `command -v gh`                            | `mise use -g gh@latest`                |
| gh auth    | `gh auth status`                           | `gh auth login`                        |
| repository | `gh repo view --json nameWithOwner` が通る | target repo のルートで再実行           |
| admin 権限 | `.permissions.admin == true`               | admin を取得するか別 repo で再実行     |
| arbitre    | `command -v arbitre`                       | `mise use -g github:jdx/arbitre@3.0.0` |

**informational（スクリプトは表示するが判定しない）**:

- `allow_auto_merge`: Step 5 で auto-fix workflow を導入する場合に有効化する

**OAuth token は検証対象外**: スキル実行時には secret が未登録でもスキル本体の展開はできるため、スクリプトは token を検証しない。Step 5 で `gh secret set` により登録する（`/install-github-app` が最も簡単である）。

## Quick Start

```bash
# 1. ターゲット repo のルートに移動
cd /path/to/target-repo

# 2. 自己検証スクリプトを実行（全 pass で exit 0）
bash ~/.claude/skills/claude-action-bootstrap/scripts/verify-prerequisites.sh
```

スキルはこの結果を見て次のように分岐する:

- exit 0 → Step 1 へ進む
- exit 1 → スクリプト出力の remediation を提示して中断（ユーザーが修正後に再実行）

## Workflow

```
Bootstrap Progress:
- [ ] Prerequisites: verify-prerequisites.sh が exit 0
- [ ] Step 1: 既存ファイルの確認
- [ ] Step 2: vars の決定（allowed senders / env / CI / bots / package manager）
- [ ] Step 3: dotfiles の manifest に repo を追加し、dotfiles の PR を取り込む
- [ ] Step 4: gh-infra plan → apply で target repo へ PR を出す
- [ ] Step 5: Environments + Secrets 設定 → verify-secrets.sh が exit 0
- [ ] Step 6: arbitre 検証の後、target repo の PR を取り込む
- [ ] Step 7: 動作確認
```

### Step 1: 既存ファイルの確認

admin 権限 / auto-merge / ツール一式は Prerequisites スクリプトで検証済み。Step 1 では既存の workflow を確認する。

```bash
OWNER_REPO=$(gh repo view --json nameWithOwner --jq '.nameWithOwner')
for f in .github/workflows/claude.yml .github/workflows/auto-fix-dependencies.yml; do
  [ -f "$f" ] && echo "EXISTS: $f（Step 4 の plan で差分を確認する）"
done
```

既存ファイルは gh-infra が asset の内容で上書きする。上書きされる内容は Step 4 の `gh-infra plan --diff` で確認する。

**renovate スキル由来の汎用 `auto-fix-dependencies.yml` がすでにある場合**: 過渡期の重複として容認する。Step 4 の差分で強化版に置き換わることを確認する。

### Step 2: vars の決定

asset の `<% .Vars.* %>` を manifest の `vars` で埋める。既定値は `infra/github/claude-action.yaml` の `files[].vars` に書いてある。既定と違う値が要る repo だけ、`repositories` の項目に `overrides` を書く。

| var               | 使う asset                  | 既定値                                       |
| ----------------- | --------------------------- | -------------------------------------------- |
| `allowed_senders` | `claude.yml`                | `github.event.sender.login == 'berlysia'`    |
| `manual_env`      | `claude.yml`                | `claude-manual`                              |
| `autofix_env`     | `auto-fix-dependencies.yml` | `claude-autofix`                             |
| `ci_workflows`    | `auto-fix-dependencies.yml` | `"Node CI"`（YAML の flow sequence の中身）  |
| `allowed_bots`    | `auto-fix-dependencies.yml` | `renovate[bot],dependabot[bot],app/renovate` |
| `package_manager` | `auto-fix-dependencies.yml` | `pnpm`（prompt と `--allowed-tools` に入る） |

**CI workflow 名の候補列挙:**

```bash
gh api repos/$OWNER_REPO/actions/workflows | jq -r '.workflows[] | select(.state=="active") | .name'
```

複数の CI を監視する場合は `'"Node CI", "Lint"'` のように並べる。

**Allowed senders に複数ユーザーを含める場合** (`||` 連結):

```yaml
github.event.sender.login == 'berlysia' || github.event.sender.login == 'another'
```

**override の例**（bun を使う repo）:

```yaml
repositories:
  - name: some-repo
    overrides:
      - path: .github/workflows/auto-fix-dependencies.yml
        vars:
          ci_workflows: '"CI"'
          autofix_env: claude-autofix
          allowed_bots: "renovate[bot],dependabot[bot],app/renovate"
          package_manager: bun
```

override の `vars` は元の `vars` を丸ごと置き換えるため、変えない値も書く。

### Step 3: manifest へ追加

dotfiles の作業枝で `infra/github/claude-action.yaml` を編集し、PR を出して取り込む。

- `claude.yml`（mandatory）: FileSet `claude-manual` の `spec.repositories` に repo 名を足す
- `auto-fix-dependencies.yml`（optional）: 導入可否をユーザーに確認し、入れるなら FileSet `claude-autofix` にも足す。auto-merge が無効な repo では Step 5 で有効化する

**ハードコード部（manifest からも target repo からも改変しない）**:

- `anthropics/claude-code-action@<SHA>` — 供給チェーン攻撃対策。dotfiles の Renovate が asset の pin を更新し、target repo の Renovate はこの 2 本を更新しない（`berlysia/renovate-config` の規則）
- `persist-credentials: false`
- `fetch-depth`（`claude.yml` は 1、`auto-fix-dependencies.yml` は commit を push するため 0）
- `sameRepo && !isFork` の fork 除外ロジック — コード内に `SECURITY-CRITICAL: do not edit` コメント明示
- GitHub Script による bot 判定（`allowedBots.includes(author)` の `login` 文字列一致）
- `concurrency: auto-fix-${{ github.event.workflow_run.head_sha }}`（重複抑止）
- プロンプト内の tool constraints（Read/Glob/Grep 強制、single-line git commit、`git add` と `git commit` 分離）

### Step 4: gh-infra で配る

dotfiles の master を checkout した作業ツリーで実行する（gh-infra は mise で入る。`gh` の認証を使う）。

```bash
gh-infra validate infra/github/
gh-infra plan infra/github/claude-action.yaml --diff
gh-infra apply infra/github/claude-action.yaml
```

`via: pull_request` のため、apply は target repo に `gh-infra/sync-berlysia-claude-manual`（auto-fix は `...-claude-autofix`）の枝で PR を出す。target repo の既定の枝へ直接 push しない。apply は外部の repo への書き込みなので、plan の差分をユーザーに見せてから実行する。

### Step 5: Environments + Secrets 設定

**Environment を作成（deployment_branch_policy で保護）:**

```bash
for ENV_NAME in "${MANUAL_ENV:-claude-manual}" "${AUTOFIX_ENV:-claude-autofix}"; do
  gh api -X PUT repos/$OWNER_REPO/environments/$ENV_NAME \
    --input - <<'EOF'
{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
EOF
done
```

**OAuth トークンを各 env に登録:**

**IMPORTANT**: OAuth トークンを LLM プロンプトや conversation に貼り付けない。スキルは以下のコマンド**例**を提示するに留め、実際の値はユーザー自身がターミナルで入力する。

```bash
# 対話的に値を入力（履歴に残さない）
gh secret set CLAUDE_CODE_OAUTH_TOKEN --env $MANUAL_ENV
gh secret set CLAUDE_CODE_OAUTH_TOKEN --env $AUTOFIX_ENV
```

**OAuth トークンの取得方法**: Claude Code CLI で `/install-github-app` を実行、または手動で https://claude.ai/settings から発行。

**auto-fix を導入する場合は `allow_auto_merge=true` を有効化:**

```bash
gh api -X PATCH repos/$OWNER_REPO -f allow_auto_merge=true
```

**確認（自己検証スクリプト）:**

スキルは env 作成 + secret 登録が終わったら、以下のスクリプトで pass/fail を機械判定する。exit 0 でなければ Step 6 に進まない。

```bash
# デフォルト env 名を使う場合
MANUAL_ENV=claude-manual AUTOFIX_ENV=claude-autofix \
  bash ~/.claude/skills/claude-action-bootstrap/scripts/verify-secrets.sh

# auto-fix を入れない場合は AUTOFIX_ENV を空で skip
AUTOFIX_ENV= \
  bash ~/.claude/skills/claude-action-bootstrap/scripts/verify-secrets.sh
```

スクリプトが判定する項目:

| 項目                                | 判定                                                    | fail 時の remediation                                   |
| ----------------------------------- | ------------------------------------------------------- | ------------------------------------------------------- |
| 各 env の存在                       | `gh api repos/.../environments/<ENV>` が 200            | `gh api -X PUT` で env を作成                           |
| 各 env に `CLAUDE_CODE_OAUTH_TOKEN` | env secrets 一覧に含まれる                              | `gh secret set CLAUDE_CODE_OAUTH_TOKEN --env <ENV>`     |
| repo-level の誤登録（warning）      | `actions/secrets` に同名 secret がある場合 `[!]` で警告 | 不要であれば `gh secret delete CLAUDE_CODE_OAUTH_TOKEN` |

repo-level の警告は fail 扱いではない（env-scoped secret が優先されるため）。

### Step 6: 展開後検証（`arbitre`）

**finding は下記の既知の表の分を除いて 0 件を必須要件とする。**

```bash
# target repo で gh-infra が出した PR の枝を checkout して実行する。検査対象は配った 2 本だけ（既定の設定、online）。
# ほかの workflow の finding はこのスキルの要件に含めない
arbitre .github/workflows/claude.yml .github/workflows/auto-fix-dependencies.yml
```

下の表は、このスキルの 2 本の workflow の trigger 設計に限った許容であり、他の workflow の同じ検出を許すものではない。target repo の `arbitre` 設定に `ignores` を追加するときも、rule とファイルの組で理由を書く。

**既知で許容する finding（3 件）**:

| Rule                 | 対象ファイル                         | 許容根拠                                                                                                                                                                                                                                                                      |
| -------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dangerous-triggers` | `auto-fix-dependencies.yml` の `on:` | target repo では、`workflow_run` を CI 失敗後に secret つきで起動するために使う。起動は `sameRepo && !isFork` による fork 除外と `allowed_bots` による author allowlist を通った依存 bot の PR に限り、checkout は `persist-credentials: false` で credentials を残さない     |
| `dangerous-triggers` | `claude.yml` の `on:`                | target repo では、`issue_comment` の起動を var `allowed_senders` に入れた sender に限る。コメント本文は Claude への未信頼入力だが、書けるのは allowlist の sender のみで job 権限は読み取り限定（`contents: read`）とする。secret は var `manual_env` の environment に閉じる |
| `agentic-actions`    | `auto-fix-dependencies.yml`          | target repo では依存 bot PR の CI 修正を自律で行う設計であり、fork 除外・bot の author 判定・`persist-credentials: false`・environment 限定の secret を asset が内包する。merge しない指示は prompt による統制にとどまるため、自律で扱う対象を増やすときは見直す              |

**これら以外に high/critical finding が出た場合**:

target repo の PR は取り込まずに閉じ、asset を dotfiles 側で直してから Step 4 をやり直す。

finding を診断してからユーザーに再実行を促す。

### Step 7: 動作確認

**`@claude` メンションの確認:**

1. テスト issue を作成: `gh issue create --title "test: @claude mention" --body "@claude hello, can you confirm you are listening?"`
2. Actions タブで `Claude Code` workflow が `claude-manual` environment で起動していることを確認
3. issue にコメントが返ってくるか観察

**auto-fix の確認**（auto-fix を導入した場合）:

1. 既存の依存 bot PR の CI を失敗させる（あるいは次の renovate PR を待つ）
2. CI 完了後、`Auto-fix Dependencies` workflow が `claude-autofix` environment で起動
3. commit が push されて CI が再実行され、auto-merge に引き継がれることを観察

## Decision Notes

- **auto-merge 前提**: `auto-fix-dependencies.yml` のプロンプトは「merge するな、auto-merge に任せろ」と指示する。ターゲット repo で `allow_auto_merge=false` の場合、Step 5 で有効化する。無効のまま運用する場合はプロンプトの該当文言を人間が書き換える
- **fork 除外は固定 ON**: 個人 public repo でも fork PR は存在し得るため、`sameRepo && !isFork` の除外はハードコード。改変禁止コメント付き
- **SHA pin は dotfiles の Renovate が asset で更新する**: dotfiles の `renovate.json` が asset の 2 本を github-actions manager の対象に入れている。更新が取り込まれたら Step 4 の plan と apply で target repo へ配る。target repo の Renovate は `berlysia/renovate-config` の規則でこの 2 本を更新しない（両方で上げると、次の apply が上げ下げを繰り返すため）。gh-infra で配らない `claude.yml` を持つ repo は、その repo の `renovate.json` で `enabled: true` に戻す
- **package manager は var にする**: 以前は配置後に `sed` で書き換えていた。gh-infra は次の apply で asset の内容に戻すため、`package_manager` の var で prompt と `--allowed-tools` を作る
- **脅威モデルは自己適用のみ**: 他者への配布・公開ツール化を想定しない。owner id ピン留め、bot `user.type` 二重判定、sender id workflow 埋込、drift hash 比較等は採用しない。将来 public / team 配布に拡張する場合は threat model を再評価する
- **`arbitre` を hard prerequisite に維持する理由**: 現時点の自己適用脅威モデル範囲外（script injection / pull_request_target の危険パターン等）も SAST で機械的に担保する前倒し投資である。構文検証と SAST を 1 本にまとめ、バージョンは `mise use -g github:jdx/arbitre@3.0.0` で固定する（`latest` は使わない）
- **`workflow_run` の `dangerous-triggers` 許容**: `workflow_run` は「CI 失敗時に secret つきで auto-fix を起動する」設計に必須である（fork PR 由来の workflow では secret が取得できず、`pull_request` では CI 完了待ちができない）。この trigger の本質的リスク（PR head HEAD からの任意コード実行導線）は Asset 側で (1) `sameRepo && !isFork` による fork 除外、(2) `allowed_bots` による author allowlist、(3) checkout `persist-credentials: false` を**ハードコードとして内包**することで閉じる。この 3 防御ラインを前提に arbitre の `dangerous-triggers` finding は Step 6 で既知許容する
- **asset に `timeout-minutes` と `concurrency` を持たせる理由**: arbitre が job の timeout 未設定を指摘するため、`claude.yml` は 60 分、`auto-fix-dependencies.yml` は 30 分を設定する。値は見積もりであり、タイムアウトで実行が打ち切られたら引き上げる。`claude.yml` の `concurrency` は issue または PR の番号（なければ `run_id`）でグループ化し、`cancel-in-progress: false` にする。同じ issue や PR への連続コメントで先行実行を中断せず、待機中の実行は後続に置き換わる。`auto-fix-dependencies.yml` の既存の `concurrency`（`head_sha` 単位）は変更しない

## Assets

- `scripts/verify-prerequisites.sh`: 起動前の自己検証スクリプト。Prerequisites の全項目を機械判定し、fail 時に remediation を提示して exit 1 で中断させる
- `scripts/verify-secrets.sh`: Step 5 後の自己検証スクリプト。env 存在 + env-scoped secret 存在を機械判定し、repo-level 誤登録を warning 表示する
- `assets/workflows/claude.yml`: `@claude` メンションテンプレート（vars: `allowed_senders`, `manual_env`）
- `assets/workflows/auto-fix-dependencies.yml`: 強化版 auto-fix テンプレート（vars: `ci_workflows`, `autofix_env`, `allowed_bots`, `package_manager`）
- `infra/github/claude-action.yaml`（dotfiles のリポジトリ直下）: 上の 2 本を配る gh-infra の manifest。配る先の repo と vars を持つ

両 asset はハードコード部（SHA / fork 除外 / `persist-credentials` / `fetch-depth` / bot 判定ロジック）をコメントで明示している。target repo 側では編集しない。
