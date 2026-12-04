# ADR-0031: PR の取り込みを merge commit に限る

## Status

accepted (2026-10-07)

## Context

ADR-0030 は実装をブランチ名で指していたが、リポジトリはマージしたブランチを自動で削除するため、マージ時点で辿れなくなっていた（PR berlysia/dotfiles-archive#279 で PR 番号に修正した）。
その議論の中で、ユーザーが次の点を指摘した（2026-10-07）。

- commit の hash を参照に書くなら、commit の列を保つ必要がある。rebase と squash は使えない。
- merge commit の hash はマージ前には存在しないため書けない。PR 番号は PR を作成した後にしか分からない。一度で実装への参照を示したいなら、同じブランチで先に積んだ commit の hash を使うしかない。
- 取り込み方の制約は、参照に何を書くかから推移的に決まる。別々に選ぶものではない。
- 「merge commit で取り込む」はリポジトリの運用なので、グローバルのルールには書けない。
- PR 番号を後から書いてよいかは、これらと独立して考えられる。

### 参照の種類と、成り立つための性質

| 参照に書くもの                    | 成り立つための性質                |
| --------------------------------- | --------------------------------- |
| PR 番号                           | なし                              |
| 既に master にある commit の hash | master の履歴を書き換えない       |
| PR の中の commit の hash          | PR の commit の列が master に残る |

- グローバルのルールは性質のみを規定している。`rules/developer-experience.md` の Knowledge Management は、作業ツリーにない記録を `git show <commit>:<path>` で指してよいのは、その commit が既定のブランチから辿れるときだけと定める。取り込み方には触れていない。
- ADR-0029 は、PR の中の commit の hash をすでに 4 つ書いており、それらは PR を merge commit で取り込んだため現在辿れる。ADR-0029 の Context は、直近 40 件に squash merge がないという観察を書くだけで、制約としては定めていない。
- グローバルのルール、テンプレート、スキルの `SKILL.md` に、取り込み方を前提にした記述はない。

### 取り込み方の現状（2026-10-07）

- リポジトリの設定は、merge commit と squash が許可、rebase が無効、auto-merge が有効だった。「既定の取り込み方」を表すキーは API の応答になかった。
- ruleset `master - freshness` は `pull_request` ルールを持ち、`allowed_merge_methods` は `["merge","squash"]` だった。この ruleset はリポジトリの管理者ロールに常に迂回を許す。ユーザーは管理者であり、モデルが `gh` で取り込むときも同じ権限で動作する。
- Renovate の PR は、直近 8 件がすべて auto-merge で、方法は `SQUASH` だった。`renovate.json` にも共有 preset にも `automergeStrategy` はなく、既定の `auto` で動作していた。
- 人間が作成する PR は merge commit で取り込んでいた。

### 1 回目の試し: ruleset で絞る

初めに承認した計画は、`renovate.json` に `"automergeStrategy": "merge-commit"` を追加し、ruleset の `allowed_merge_methods` を `["merge"]` にする形だった。
変更後、管理者の `gh pr merge --squash`（`--admin` も `--auto` もなし）は警告も確認もなく通り、squash の commit が作成された。ルール評価の記録は、この取り込みを `result=bypass` と返した。

- 取り込み方の制限は `pull_request` ルールのパラメータであり、迂回は ruleset 単位で設定される。迂回を外すと、「変更は PR を通す」というルール本体も管理者に掛かり、master への直接 push が停止する。
- ユーザーの回答（2026-10-07）: 取り込み方の制限だけ迂回を外したい。リポジトリの設定で squash を無効にし、ruleset は元に戻す形とする。計画をこの形に改め、ユーザーが再び承認した。

### 確かめていないこと

- `auto` が、merge と squash の両方が許可されているときに squash を選ぶ理由。Renovate のドキュメントには選び方が書かれていない。
- `pull_request` ルールを迂回なしで適用すると、master への直接 push が停止すること。ルール定義からの理解であり、実機検証はしていない。
- master への直接 push が、設定変更後も従来どおりできること。

## Decision

- **K1: ADR は、同じ PR の中で先に積んだ commit の hash を、実装への参照として書いてよい。** ユーザーの決定（2026-10-07）である。
  - merge commit の hash はマージ前に存在せず、PR 番号は PR 作成後にしか分からない。一度で書けるのは、先に積んだ commit の hash のみである。
  - PR 番号を後から追記することは、これと独立して許容する。取り込み方に依存しないためである。
  - ブランチ名は書かない。マージしたブランチは自動で削除される。
  - PR 内の commit は記述時点では master から辿れない。グローバルのルールの「既定のブランチから辿れるときだけ」は取り込み後に満たされる。記述者は取り込み後に `git merge-base --is-ancestor <hash> origin/master` の終了コード 0 で確認する。これは ADR-0029 K4 が定める確認と同じコマンドであり、時点だけが取り込み後になる。辿れなかった場合は、PR 番号に書き換える PR を作成する。

- **K2: PR の取り込みは merge commit に限る。** K1 から導かれる。PR 内の commit の hash は、PR の commit 列が master に残るときにのみ成り立つ。
  - squash は PR の commit を 1 つの新しい commit に置き換える。rebase での取り込みは commit を作り直すため hash が変わる。いずれも PR 内の hash を master に残さない。なお rebase はリポジトリ設定で既に無効である。
  - この制約はこのリポジトリ層に置く。グローバルのルール（`~/.claude/rules/`）には書かない。取り込み方はリポジトリごとの運用であり、グローバルのルールが書けるのは性質までである。性質は既に記述されている（K1）。

- **K3: 取り込み方の制約は、リポジトリの設定で持つ。`allow_squash_merge` を `false` にし、ruleset `master - freshness` は元の値に戻す。** ユーザーの選択（2026-10-07）である。
  - この設定が停止するのは PR 経由の squash による取り込みのみである。管理者は設定を戻すことと、master へ直接 push することができる。
  - 設定は取り込み方そのものを無効にするため、ruleset のような迂回ロールを持たない。管理者が `gh pr merge --squash` を実行しても通らない（Consequences の「設定の後の試し」）。
  - この決定が防ぐのは、誤操作および自動処理（Renovate、モデルの `gh`）による squash 選択である。管理者の意図した操作は防がない。
  - 迂回のない ruleset で絞る形は採用しない。取り込み方の制限は `pull_request` ルールのパラメータであり、迂回を外すと master への直接 push も停止する。ユーザーは取り込み方の制限だけ迂回をなくしたい。
  - ruleset の `allowed_merge_methods` は、1 回目の検証で `["merge"]` にした後、元の `["merge","squash"]` に戻した。残すと設定を戻すコマンドだけでは squash が復活せず、戻し方が 2 段になるためである。順序は設定を変えてから ruleset を戻した。逆にすると制約が一時的に緩む。
  - master 以外のブランチへ向けた PR でも squash が選べなくなる。変更前の open な PR は 0 件だった。
  - `CLAUDE.md` には書かない。リポジトリ設定自体が選べる取り込み方を 1 つに限定する。
  - 設定変更は git の履歴に残らない。値、変更日、戻し方、現在の値を読むコマンドは `docs/repository-settings.md` に記録する。2026-10-07 に `allow_squash_merge` を `true` から `false` に変更した。

- **K4: 機構が効くことを、設定を当てた直後に、害のない PR で検証した。** 検証対象は残件ファイルを追加するだけの PR である。どちらの結果でも入る変更は意図した変更であり、その PR 内の commit を指す参照もない。本 ADR を追加する PR は対象にしなかった。ADR を先に書くと、検証が通った場合に「拒否された」と書いた ADR が誤ったまま master に入るためである。結果は Consequences に記載する。

- **K5: `renovate.json` に `"automergeStrategy": "merge-commit"` を置く。**
  - 追加しない場合、Renovate は既定の `auto` で取り込み方を選ぶ。直近 8 件は `SQUASH` だった。squash が無効になった後に `auto` が何を選ぶかはドキュメントに書かれていないため、明示して自動選択に依存しないようにする。
  - 共有 preset ではなく、このリポジトリの `renovate.json` に置く。取り込み方の制約を持つのはこのリポジトリの設定であり、preset に置くと squash を許容するほかのリポジトリにも merge commit を強制してしまう。
  - preset が後で同じキーを追加しても、このリポジトリの値が優先される。これは Renovate のドキュメント（preset を先に展開し、リポジトリ設定を上に重ねる）に基づく記述であり、このリポジトリでは実測していない。
  - `renovate.json` の指定とリポジトリの設定は対である。片方だけ変えると不整合が生じる。

## 却下した代替案

- **差分最小案: 設定は変えず、プロジェクトの `CLAUDE.md` に「PR は merge commit で取り込む」と書く。** 人間とモデルが毎回 `--merge` を選ぶ形となり、取り込み方の選択を文章に委ねることになる。依存更新も squash のまま残る。機構が選択肢を 1 つにすれば、その文は不要である（ユーザーの指摘、2026-10-07）。
- **ruleset の `allowed_merge_methods` で絞ること。** 1 回目の検証で、管理者の迂回により squash が通った。K3 のとおりリポジトリの設定に改めた。
- **迂回のない ruleset を別に作ること。** master への直接 push も停止する（K3）。
- **ruleset の `allowed_merge_methods` を `["merge"]` のまま残すこと。** 戻し方が 2 段になる（K3）。
- **`bypass_actors` の変更。** 対象は管理者ロール 1 件であり、外すと管理者も PR と必須 checks を通す必要が生じ、master への直接 push ができなくなる。
- **`renovate.json` を CI で検証する step。** `renovate-config-validator` を CI に追加するのは、取り込み方とは別の主題である。
- **グローバルのルールへの追記。** K2 のとおり、性質はすでに記述されている。
- **ADR-0023・0028・0029 が書いているブランチ名の書き換え。** ユーザーが ADR-0030 だけを修正すると選択した（PR berlysia/dotfiles-archive#279）。
- **設定や ruleset の値を CI で監視すること、ruleset をリポジトリの JSON として管理すること。** 取り込み方を絞る範囲を超える。R5 の手当ては、`docs/repository-settings.md` の確認コマンドにとどめる。

## Consequences

- **設定の後の試し: 管理者の `gh pr merge --squash` は拒否された。** 対象 PR は checks が通り、`mergeStateStatus` が `CLEAN` で、auto-merge が無効だった。`--admin` も `--auto` も付けない実行は、終了コード 1 で `Squash merges are not allowed on this repository.` を返し、PR は `OPEN` のままだった。続けて `gh pr merge --merge` で取り込み、ルール評価の記録は `result=pass` だった（1 回目の検証は `result=bypass`）。検証したのは、管理者権限で実行した PR 経由の squash が拒否されることである。
- **Renovate の auto-merge が停止する（R1）。** `automergeStrategy` が platform の auto-merge に効かない場合のリスクである。設定後の Renovate PR 3 件が merge commit で取り込まれ、機能していることを確認した。停止した場合は、Renovate PR が checks を通過したにもかかわらず open のまま残る。影響は依存更新（セキュリティ修正を含む）が気づくまで手動取り込みになる点にとどまり、履歴と参照は壊れない。停止したら `gh pr merge <番号> --merge` で手動取り込みする。設定は戻さない（設定を戻すと squash が再び選択可能になり、K2 を機構で保証できなくなる）。原因を本 ADR に記録してから `renovate.json` の指定を見直す。
- **Renovate の PR が merge commit で入ると、master の履歴に bot の commit と merge commit の 2 つが並ぶ（R2）。** 直近 8 件は 1 PR に 1 commit だった。`git log --first-parent` で閲覧すれば PR ごとに 1 行になる。
- **設定を変えても squash が通る場合（R3）は、検証で起きなかった。** 管理者権限で実行した PR 経由の squash は拒否された。
- **master 以外のブランチへ向けた PR でも、squash が選べなくなる（R4）。** ユーザーが受け入れた（K3）。
- **設定が将来書き換えられても、気づく機構がない（R5）。** `docs/repository-settings.md` の読み取りコマンドが、参照を辿れなくなったときに最初に確認する場所になる。
- **過去に squash で入った取り込みはそのままである（R6）。** 依存更新と 1 回目の検証 PR が該当するが、それらの PR 内の commit を指す参照はない。
- **master に直接 push した commit には、取り込み方の設定が掛からない（R7）。** 直接 push は commit の列をそのまま残すため、K1 の参照は壊れない。
- **ruleset を戻す操作で、ほかの保護が変わる（R8）。** 送信する本文は変更前に保存した内容であり、戻した後の内容との diff に差がないことを確認した。

## References

- ADR-0029（K4 の commit 参照の決定。R3 の参照が辿れなくなる場合）
- ADR-0030（実装をブランチ名ではなく PR 番号で指した、直前の ADR）
- `docs/repository-settings.md`（取り込み方の設定の読み方と戻し方）
