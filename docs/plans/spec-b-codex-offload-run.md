# spec-B: Codex から offload-run を起動する方法

OpenCode から使う方法とは別に、Codex から `offload-run` を起動する方法を設計する。
ユーザーは 2026-11-05 に分離を選択し、レビューでは OpenCode の仕様が承認された後に着手する案が出た。

## 動機

ユーザーは「opencodeでテストができるようになるとCodexでテストできないのが足枷過ぎるな」「bunが引っかかる場合と他で引っかかる場合があるんだよね」と述べた。

2026-11-05 の 1,285 件の rollout 調査では、bun 本体の失敗は 0 件だった。
shell 関数 `wrapSafeChainCommand` が bun、bunx、pnpm、npx、python、pip などを safe-chain 経由で起動しており、safe-chain が `listen 127.0.0.1` と `/bin/sh` の起動で EPERM になった事例があった（A1 は 166 件、A2 は 98 件）。
A2 の一部は終了コード 0 でもコマンド本体が動作しておらず、偽の成功の可能性があるが未確認だった。
ほかに、子プロセスの EPERM、`.git/index.lock`、状態ファイルへの EROFS が記録されている。

## 残っていること

Codex から `offload-run` を起動する方法と、実効の書き込み・読み取り範囲は未確認である。

## 設計を決める前に確かめること

設計前に小規模な `codex exec` を実行し、結果を記録する。
Codex の使用枠を消費するため、実行回数とコストを事前に提示して了承を得る。

1. `offload-run` を Codex sandbox の外で起動する方法を検証する。execpolicy の `prefix_rule`、`offload-run` に限定した昇格要求、Codex sandbox 内での bwrap の入れ子を調査し、Codex 0.166 で有効な方法を確認する。許可が絶対パスとサブコマンドの組に限定されるかも確認する。
2. 実行中の書き込み範囲を確認する。ホームの config、CLI の `--config` と `--add-dir`、信頼済み repo の `.codex/config.toml`、profile、`$TMPDIR` および `/tmp` を調査する。範囲を取得できなければ Codex からの起動を有効にしない。
3. Codex の読み取り範囲を確認する。`workspace-write` が読み取りを制限しないという見立ても検証する。
4. 実効の書き込み範囲の各所から `offload-run` と関連ファイルへの symlink および hard link を作成し、別名から書き換えられないか検証する。
5. safe-chain が `/bin/sh` の EPERM を受けても終了コード 0 を返す偽の成功を再現する。再現した場合は dotfiles-feedback に報告する。

## 採否を決める案

以下の案は、最初の確認結果をもとに採否を決定する。

- 許可するサブコマンドは `test`、`typecheck`、`lint`、`fmt-diff` と読み取り系に限定する。書き戻しを行う `fmt` は、Codex の書き込み範囲外の repo にも書き込めてしまうため許可しない。整形差分は `fmt-diff` で出力し、Codex の編集機能で反映する。
- 信頼の起点は Codex が変更できない場所に配置する。書き換えられた `offload-run` 自身に自分の hash を比較させても信頼の起点にはならない。
- 別名から書き換え可能な場合は、Codex からの起動を有効にしない。
- 実効範囲が判明した後に、起動ごとの検証を設計する。対象は `offload-run`、関連ファイル、ルールであり、symlink でないこと、hard link 数が 1 であること、実効の書き込み範囲外にあることを検証する。

## 達成条件

dotfiles で Codex が `offload-run test`、`typecheck`、`lint` を実行しても EPERM が発生しない。
既知の差を除き、結果はメインループの sandbox 外での実行結果と一致する。
整形については、`fmt-diff` の差分を反映した後に format check が成功する。

## 残っている問い

Codex の shell から safe-chain を除外するかは未決である。
`offload-run` 経由の起動では safe-chain を使用しないため、Codex の shell の変更は任意である。
