# worktree の共有 .tmp で見送った欠陥

worktree の `.tmp` を、メインの worktree の `.tmp` への symlink にした。
その影響を調べて見つかった欠陥のうち、直さなかったものをここに書く。
実害が出たら、その時点で判断し直す。

3 条件は、1 が「戻せない・気づけない」、2 が「深刻度が高い」、3 が「通常の使い方で頻繁に起きる」である。
自分の見立てと、見立てを渡さずに頼んだ sonnet の判定を並べる。

## A. OpenCode の glob と list が .tmp を拒まない

`home/dot_config/opencode/opencode.jsonc` で、`read` と `edit` は `.tmp/**` を拒む。
`glob` と `list` には `.tmp` の拒否が無い。
共有した `.tmp` を列挙すると、全 worktree の session のファイル名が委譲先に見える。
中身は読めない。

- 最悪の場合: 委譲先の提供者に、session ID と文書のファイル名が渡る。
- 起きる条件: worktree で `delegation offload` を起動し、agent が `.tmp` を列挙する。
- 確率の見積もり: 列挙は委譲 20 回に 1 回以下。名前に機密が含まれるのは 1000 回に 1 回以下。名前は session ID と文書の種類の名前だからである。
- 設定を変えると `verified.json` のハッシュが変わり、containment の確認をやり直すまで全委譲が止まる。

| 判断   | 1      | 2      | 3      |
| ------ | ------ | ------ | ------ |
| 自分   | 不成立 | 不成立 | 不成立 |
| sonnet | 不成立 | 不成立 | 不成立 |

## C. workflow-cli reset にメイン側の実パスを渡すと断られる

`home/dot_claude/hooks/cli/workflow.ts` の `reset` は、`--wf-dir` の値を既定の worktree 表記と文字列で比べる。
メイン側の実パスで渡すと、containment の検査では受け入れられるが、`reset` が断る。
何も消さずに止まる。

- 最悪の場合: `reset` が断り、worktree 表記で打ち直す手間が増える。
- 起きる条件: worktree のセッションで、`--wf-dir` にメイン側の実パスを明示する。
- 確率の見積もり: 500 回に 1 回程度。`--wf-dir` を明示する場面が少なく、表示される既定値は worktree 表記だからである。

| 判断   | 1      | 2      | 3      |
| ------ | ------ | ------ | ------ |
| 自分   | 不成立 | 不成立 | 不成立 |
| sonnet | 不成立 | 不成立 | 不成立 |
