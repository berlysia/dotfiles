# docs 整理の持ち越し

docs の整理（ADR・README・docs/plans の棚卸し）で、範囲の外に回したもの。片付いた項目は消し、空になったらこのファイルを消す。

## 存在しない skill を許可する設定

`home/dot_claude/.settings.permissions.json` の `Skill(commit-conventions)` は、`.skills/` にも配備先にも無い skill を指している。設定なので文書の整理では触っていない。許可を消すか、skill を作り直すかを決める。片付いたことは `git ls-files .skills | grep commit-conventions` と設定の両方で確かめる。

## ADR の番号の重複

`docs/decisions/` に、0018・0032・0046・0050・0055・0061 の 6 組が 2 本ずつある。番号を振り直すと、コード、テスト、他の ADR の参照を全件付け替えることになるので、ADR の整理とは分けた。今はファイル名で区別できる。番号の重複を落とすテストを作るときは、この 6 組を除外の一覧に入れて通す。
