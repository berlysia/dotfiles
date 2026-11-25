# apm.lock.yaml を repo で追跡する（見送り中）

外部スキルの lock（`~/.apm/apm.lock.yaml`）を git で追跡し、どのマシンでも同一 commit のスキルが入るようにしたい。2026-10-27 に 4 つの方式を検証したが、いずれも採用せず見送った。再開する際は、以下にまとめた事実を前提として進める。

## 何が問題か

npm の `package-lock.json` は 1 つしかなく、npm がその場で読み書きし、人が commit する。一方、apm の lock を chezmoi で扱うと、lock が 2 か所に分かれる。

- repo 内の lock は、chezmoi が `~/.apm` へ一方向にコピーする
- `~/.apm` の lock は、`apm install -g` や `apm update -g` が書き換える

apm が書き換えた内容は、手動でコピーしない限り repo へ戻らない。戻す前に `chezmoi apply` を実行すると、いずれかの lock の内容が失われるか、apply が停止する。

## 確かめた事実

いずれも 2026-10-27 に、apm 0.35.0 と chezmoi 2.73.3 で検証した。

- 変更のない `apm install -g` は lock を 1 バイトも書き換えない。lock があるディレクトリへ新規に install しても lock は変化しない。
- chezmoi は、自身が配置したファイルが後から書き換えられていると上書き確認を求める。TTY がない環境では exit 1 で停止し、他のファイル更新も `run_after` スクリプトも実行されず apply 全体が止まる。
- `modify_` テンプレートで既存ファイルを無視して repo の内容を出力するようにすると、書き換えられていても exit 0 で repo の内容に戻り、他のファイル更新も継続する。
- `run_before_` スクリプトは chezmoi がファイルを更新する前に実行されるため、`modify_` が戻す前の lock を読み取れる。
- lock をファイル単位の symlink にしても、apm は一時ファイルを rename して書き込むため、symlink が通常のファイルに置き換わる。ディレクトリ単位の symlink 内であれば、lock はその場で更新される。
- apm は user scope の配置先を `Path.home() / ".apm"` に固定しており、変更する設定はない。スキルの配置先も `Path.home()` から決まる（upstream の `src/apm_cli/core/scope.py`）。
- chezmoi は、中身のある実ディレクトリを `symlink_` 項目に置き換える際、中身を削除する。TTY がなくても exit 0 で進行する。
- oxfmt は lock を書き換える（`.oxfmtignore` に含まれていない）。
- lock には秘密情報もホームディレクトリのパスも含まれない。gitleaks でも検出はない。

## 試した形と、採らなかった理由

| 方式                                           | 採らなかった理由                                                                                      |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 通常のファイルとして chezmoi で配布する        | apm が書き換えた後の apply が、TTY のない環境で全体ごと停止する                                       |
| `modify_` で毎回 repo の内容に戻す             | 差分を通知する警告 2 種と、apply 外での変更を検出する run_before が必要になる。仕組みが過剰と判断した |
| lock をファイル単位の symlink にする           | apm が書き込むと symlink が通常のファイルに置き換わる                                                 |
| `~/.apm` を repo の `apm/` への symlink にする | 以下の 4 つのリスクが増える                                                                           |

`~/.apm` を symlink にした方式で増えるリスクは以下の 4 点である。

- メインの作業ツリーで branch を切り替えると、apply しなくても `~/.apm` の中身が変わる。次の install はその branch の lock で入れ直すことになる。
- symlink の参照先がなくなると lock が読めなくなる。結果として `run_after_sync-skills` の除外リストが空になり、`rsync --delete` が apm のスキルをすべて削除する。
- `apm_modules/` 内にある取得済みパッケージの `CLAUDE.md` や `AGENTS.md` が repo の作業ツリーに入る。この repo で作業する Claude セッションが、それらを指示として読み込む可能性がある。
- 移行時、chezmoi が既存の `~/.apm`（`deployment-receipts/` などを含む）を削除する。コピーに失敗すると復元できない。

## 未検討の候補

`~/.apm` は実ディレクトリのまま維持し、install スクリプトのみが lock を双方向にコピーする方式は未レビューである。chezmoi は lock を管理しない。

1. `~/.apm` の lock が前回 install 後に変更されていれば（手動 update した場合）、それを repo へコピーする。変更されていなければ、repo の lock を `~/.apm` へコピーする。
2. `apm install -g` を実行する。
3. `~/.apm` の lock が repo と異なれば repo へコピーする。差分は `git status` に現れる。

## どの形でも要る変更

- install スクリプトの state キー（`~/.apm/.install-state`）に lock の sha256 を含める。現在のキーは apm.yml の sha256 と apm のバージョンのみであるため、repo の lock だけが変更された際に install が実行されない。
- `.oxfmtignore` に lock を追加する。
- install スクリプトで古いスキルを削除する分岐は「lock がないとき」に動作する。lock を先に配置する方式では、この条件を `~/.claude/.external-skills-installed` の有無に変更する。
- `.github/workflows/ci-smoke-chezmoi.yml` の `paths:` に lock の配置先を追加し、lock のみを変更する PR でも smoke テストが実行されるようにする。
