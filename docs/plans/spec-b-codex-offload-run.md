# spec-B: Codex から offload-run を起動する方法

OpenCode から使う方法とは別に、Codex から offload-run を起動する方法を設計する。
利用者は 2026-11-05 に分離を選び、レビューでは OpenCode の仕様が承認された後に着手する案が出た。

## 動機

利用者は「opencodeでテストができるようになるとCodexでテストできないのが足枷過ぎるな」「bunが引っかかる場合と他で引っかかる場合があるんだよね」と述べた。

2026-11-05 の 1,285 件の rollout 調査では、bun 本体の失敗は 0 件だった。
shell 関数 `wrapSafeChainCommand` が bun、bunx、pnpm、npx、python、pip などを safe-chain 経由で起動していた。
safe-chain は `listen 127.0.0.1` と `/bin/sh` の起動で EPERM になった例があった（A1 は 166 件、A2 は 98 件）。
A2 の一部は終了コード 0 でもコマンド本体が動いておらず、偽の成功の可能性があるが未確認だった。
ほかに、子プロセスの EPERM、`.git/index.lock`、状態ファイルへの EROFS が記録されている。

## 残っていること

Codex から offload-run を起動する方法と、実効の書き込み・読み取り範囲は未確認である。

## 設計を決める前に確かめること

設計の前に小さな `codex exec` を実行し、結果を記録する。
Codex の使用枠を使うため、実行回数と費用を先に示して了承を得る。

1. `offload-run` を Codex sandbox の外で起動する方法を確かめる。execpolicy の `prefix_rule`、`offload-run` に限った引き上げ要求、Codex sandbox 内での bwrap の入れ子を調べる。Codex 0.166 で有効な方法を確かめる。許可が絶対パスとサブコマンドの組に限られるかも確認する。
2. 実行中の書き込み範囲を確かめる。ホームの config と CLI の `--config`、`--add-dir` を調べる。信頼済み repo の `.codex/config.toml`、profile、`$TMPDIR` と `/tmp` も調べる。範囲を取得できなければ Codex からの起動を有効にしない。
3. Codex の読み取り範囲を確かめる。`workspace-write` が読み取りを絞らないという見立ても確認する。
4. 実効の書き込み範囲の各所から `offload-run` と関連ファイルへの symlink と hard link を作り、別名から書き換えられないか確かめる。
5. safe-chain が `/bin/sh` の EPERM を受けても終了コード 0 を返す偽の成功を再現する。再現した場合は dotfiles-feedback に報告する。

## 採否を決める案

次の案は、最初の確認結果で採否を決める。

- 許すサブコマンドは `test`、`typecheck`、`lint`、`fmt-diff` と読み取り系にする。書き戻す `fmt` は許さない。Codex の書き込み範囲外の repo にも書けてしまうためである。整形差分は `fmt-diff` で出し、Codex の編集機能で反映する。
- 信頼の起点は Codex が変更できない場所にする。書き換えられた `offload-run` 自身に自分の hash を比べさせても、信頼の起点にならない。
- 別名から書き換えられる場合は、Codex からの起動を有効にしない。
- 実効範囲が分かった後に、起動ごとの確認を設計する。対象は `offload-run`、関連ファイル、規則である。
  symlink でないこと、hard link 数が 1 であること、実効の書き込み範囲外にあることを調べる。

## 達成条件

dotfiles で Codex が `offload-run test`、`typecheck`、`lint` を実行しても EPERM が出ない。
既知の差を除き、結果はメインループの sandbox 外での結果と一致する。
整形は `fmt-diff` の差分を反映した後、format check が成功する。

## 残っている問い

Codex の shell から safe-chain を外すかは未決である。
offload-run 経由の起動では safe-chain を使わない。Codex の shell の変更は任意である。
