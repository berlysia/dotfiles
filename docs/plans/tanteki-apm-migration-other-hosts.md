# ほかのマシンで、tanteki を apm の管理から外す

tanteki は `.skills/tanteki/` に取り込んで自前管理する構成へ移行済みである（`docs/decisions/0036-japanese-writing-skills-roles-and-entries.md`）。apm でインストールしたままのマシンでは、次回の `chezmoi apply` の前に手動で移行する必要がある。

同期警告に出力される `recover:` の 1 行のみでは完了しない。apm が追跡していない `node_modules` が残存していると、`apm uninstall` が停止するためである。

## 手順

削除操作を含むため、ユーザーが自身の端末で 1 ステップずつ実行する。コマンド例の `~` は、対象マシンのホームディレクトリの絶対パス（例: `/home/<ユーザー名>`）に置き換えて記述する。変数、glob、末尾の `/` は使用しない。

1. 削除対象を確認する。対象は `~/.claude/skills/tanteki/node_modules` のみである。`~/.config/textlint/node_modules` は tanteki の依存本体であるため、誤って削除しないこと。

   ```sh
   ls -ld /home/<ユーザー名>/.claude/skills/tanteki/node_modules
   ```

   出力先頭の文字に応じて次を選択する。
   - `l`（symlink）: 新構成での配備が完了している。削除せず手順 3 へ進む。
   - `d`（実ディレクトリ）: apm が配置した古い依存である。手順 2 で削除する。
   - いずれでもない、または「No such file or directory」: 手順 3 へ進む。その他の出力になった場合は作業を停止し、状態を確認する。

2. 手順 1 で `d` だった場合のみ、実ディレクトリを削除する。

   ```sh
   rm -r /home/<ユーザー名>/.claude/skills/tanteki/node_modules
   ```

3. apm の宣言から tanteki を除外する。

   ```sh
   apm uninstall -g iwasa-kosui/tanteki/skills/tanteki
   ```

4. uninstall が `~/.apm/apm.yml` のコメント行を崩すため、chezmoi 管理版で上書きする。

   ```sh
   chezmoi apply --force /home/<ユーザー名>/.apm/apm.yml
   ```

5. 引数なしの `chezmoi apply` を実行する。`.skills/tanteki/` が配備され、`node_modules` は生成されない。

## このファイルを消す条件

使用しているすべてのマシンで上記手順を完了したとき。
