# docs 整理の持ち越し

docs の整理（ADR・README・docs/plans の棚卸し）でスコープ外とした項目をまとめる。解消した項目は削除し、空になったらこのファイル自体を削除する。

## 存在しない skill を許可する設定

`home/dot_claude/.settings.permissions.json` の `Skill(commit-conventions)` は、`.skills/` にも配備先にも存在しないスキルを指している。設定ファイルのため文書整理では変更していない。許可を削除するか、スキルを再作成するかを決定する。解消の確認は `git ls-files .skills | grep commit-conventions` と設定ファイルの両方で行う。

## ADR の番号の重複

`docs/decisions/` に、0018・0032・0046・0050・0055・0061 の 6 組が 2 本ずつ存在する。番号を振り直すとコード、テスト、他 ADR からの参照を全件修正する必要があるため、ADR の整理とは切り分けた。現状はファイル名で区別できる。番号重複を検出するテストを作成する際は、この 6 組を除外リストに含めて通過させる。
