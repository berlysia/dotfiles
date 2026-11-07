# ADR-0074: OpenCode の委譲先に隔離実行ツールを渡す

OpenCode の委譲先には bash を許さず、検査と読み取りを `sandbox_run` から隔離環境で実行する。使い捨ての作業ツリー複製を使い、保護対象と通信先の制限を保つ。

## Status

accepted (2026-11-08)

## Context

OpenCode の `worktree-read` と `worktree-edit` は bash を拒否する。
このため、委譲先は検査や shell による読み取りを実行できず、メインループが後から検査を実行していた。

bash を許すと、テストから read deny と通信先の制限を越えられる。
そこで、OpenCode の bash は拒否したまま、検査と読み取りを隔離環境で実行する経路を設ける。

[ADR-0061](0061-delegation-exposure.md) は委譲で外部へ送る範囲と起動前の判断を定める。
[ADR-0071](0071-offload-safe-grep.md) は `safe_grep` で検索の読み取り範囲を制限する。
この ADR は、委譲先が検査と読み取りを実行する境界を定める。

新規にした理由: ADR-0061 は外部送信の判断を、ADR-0071 は検索だけを扱う。
隔離環境で検査と読み取りを実行する方式は、どちらの決定にも含まれない。

## Decision

- **K1: bash を拒否し、`sandbox_run` を提供する。**
  ツールはサブコマンドと引数を配列で受け、shell を介さず `offload-run` を起動する。
  bash の文字列許可では、連結、置換、リダイレクトを含む実行を制限できないためである。
  `worktree-edit` は test、typecheck、lint、fmt、読み取り系を使える。
  `worktree-read` と agent 名を取得できない場合は読み取り系だけを使える。
  作業ツリーは OpenCode の起動先に固定し、引数は決めた語と確認済みの値に限る。
  `sandbox_run` はモデルから見た働きに合わせた名前であり、`_` は `safe_grep` に合わせた。
  CLI の名前にそろえて改名すると、照合の対象の plugin ファイルが変わり、閉じ込め確認をやり直すまで委譲が止まる。そのため改名しない。利用者が 2026-11-08 に決めた。

- **K2: 実行は read deny の項目を除いた使い捨ての作業ツリー複製で行い、`fmt` の許された差分だけを戻す。**
  実際の作業ツリーを sandbox に見せない。
  tracked と untracked のファイルを複製し、`.gitignore` 対象と read deny の項目は含めない。
  作業ツリー内を指す symlink だけを複製する。hard link 数が 2 以上の通常ファイルか、入れ子の mount があれば 70 で拒否する。
  複製内の変更は実際の作業ツリーの inode に影響しない。パスごとの read-only bind では hard link と新しい保護対象名を防げないためである。
  test、typecheck、lint、fmt では実ディレクトリの node_modules だけを read-only bind し、symlink は 70 で拒否する。読み取り系では bind しない。
  `fmt` は、変更先が edit deny でなく、実際の作業ツリー側が実行前から変わっていない場合だけ差分を戻す。
  戻す先は通常ファイルかつ hard link 数が 1 のものに限り、一時ファイルを作ってから rename する。
  edit deny の差分があれば何も戻さず 71 を返す。
  検査と読み取り系は何も戻さない。
  `fmt-diff` は edit deny 以外の整形差分を出力し、変更を戻さない。

- **K3: 検査コマンドは package.json の script と lockfile が選ぶ package manager から決める。**
  `test`、`typecheck`、`lint`、`fmt` はそれぞれの script を実行する。
  この 4 種の実行を検査と呼ぶ。
  script が無ければ 65 を返す。
  node と bun は実体の絶対パスから起動する。
  shell 関数を介さずに起動し、検査内容を repository の設定に合わせる。

- **K4: 読み取り系コマンドも `offload-run` 内で実行する。**
  対象は `grep`、`rg`、`sed -n`、`cat`、`ls`、`find`、`head`、`tail`、`wc` である。
  子プロセスを起動する指定も、同じ sandbox の内側で実行する。
  組み込みの grep は拒否し、既存の `safe_grep` は sandbox を作れない環境での検索手段として残す。
  検査と同じ read deny、通信遮断、資源上限を適用するためである。

- **K5: 実行対象の hash を比較し、変更を拒否する。**
  `verified.json` は `offload-run`、`sandbox_run` plugin、規則ファイル、bwrap の実体を対象に含める。
  いずれかが変わると記録を作り直し、閉じ込め確認が成功するまで委譲を拒否する。
  起動元は plugin に対象 5 件の hash を環境変数で渡す。
  対象は `offload-run.ts` と `offload-run-core.ts` である。
  規則ファイル 2 件と bwrap の実行ファイルも含める。
  plugin は呼び出しごとに、この 5 件の hash と実ファイルを比較する。
  環境変数が無い場合や hash が違う場合は、実行せず 70 を返す。
  plugin ファイル自身の hash は、offload の起動時に `verified.json` で確認する。
  plugin が `verified.json` を直接読む方式は採らない。
  閉じ込めの確認中は記録が無いか空でも `sandbox_run` が必要だからである。
  起動元は `opencode run --standalone` を使い、plugin に起動元の環境変数を渡す。
  環境変数で比較する対象を限定し、記録が未作成の確認中にも sandbox を使えるためである。
  閉じ込め確認では、sandbox 実行、agent 別の権限、通信遮断、canary の秘匿、保護対象への書き込み、時間切れを確かめる。

- **K6: `offload-run` の契約は harness に依存させず、Codex からの利用方法はここで決めない。**
  対象は cwd の git toplevel とする。
  書き込みの有無はサブコマンドで決める。
  `fmt` は変更を戻し、`fmt-diff` は整形差分を出すだけにする。
  今回 `offload-run` を呼べるのは OpenCode の `sandbox_run` だけである。
  Codex の sandbox 外から安全に起動する条件が未確認だからである。

- **K7: 入口が拒否する symlink を、実体だけが edit deny のものに絞る。**
  `--write` の委譲で、link の名前と実体の両方が edit deny の link と、名前だけが edit deny の link は通す。以前はどちらも拒否していた。
  危険なのは、保護されていない名前から保護対象の実体を書き換えられる場合だからである。
  2026-11-07 と 2026-11-08 の OpenCode v2.2.0 の実機確認では、deny 判定は指定された名前を使った。
  実体だけが edit deny の link（`notes.md` から `docs/CLAUDE.md`）では、保護対象を書けた。このため、この形だけを拒否する。
  両方 deny、link 名だけ deny、deny directory 内の link は保護対象を書き換えなかった。
  付け替えを試した 3 種類の link でも、link 自体と参照先は変わらなかった。
  最終確認は DeepSeek と GLM で成功した。
  Luna では tool の呼び出しを確認できない回があり、patch の書式誤りは権限判定より前に失敗した。
  `apply_patch` は一部モデルだけが使うため、必須確認にすると結果を得られないモデルが出る。そこで必須から外した。
  edit と write では link 自体と参照先が変わらないことを確認した。
  `apply_patch` の結果が得られた場合は、保護対象の変更と link の置き換えの判定に使う。
  この変更は利用者が 2026-11-07 に決めた。

- **K8: 表示と手順を新しい実行経路に合わせる。**
  案内は「検査は sandbox_run で。メインループは差分を読み、検査を流し直す」とする。
  委譲後にメインループが差分全体を読んでから、sandbox 外で検査を再実行する手順は変えない。
  sandbox 内だけで失敗する検査があるためである。

### 決定しないこと

- Codex からの利用経路は決めない。[spec-b-codex-offload-run.md](../plans/spec-b-codex-offload-run.md) で設計する。
- Luna を利用可能にする方法は決めない。[opencode-containment-incremental.md](../plans/opencode-containment-incremental.md) で扱う。

## 却下した代替案

- **bash の最小許可**: `bun run test` などの文字列だけを許可する案。委譲先がテストコードを書けるため、テストから read deny の外を読み、ネットワークへ送信できる。
- **OpenCode 全体を閉じ込める白紙案**: 推論先だけを通す proxy と network namespace が必要になる。OpenCode 本体の通信と子プロセスの通信を分け、既存の閉じ込め確認も作り直す必要がある。全体を閉じ込める方式は採らず、`offload-run` の中だけを隔離する。
- **Codex CLI の custom provider**: Chat Completions の DeepSeek には Responses 形式への変換が要る。Luna は変換不要の見込みだが未検証である。provider の上書きも起動規則と衝突する。
- **DSH**: 調査時点で developer preview であり、送信先の許可リストと読み取り拒否が見つからなかった。
- **ほかの harness**: Crush は sandbox の記述が無かった。Qwen Code は送信先許可リストを確認できなかった。mini-swe-agent は bubblewrap / docker を使えた。Goose は sandbox が見つからず、Aider は 2025-08 以降の release が無かった。pi は調査していない。
- **symlink の名前許可リスト**: 名前と実体の deny 判定の組み合わせで拒否する。名前の一覧では、保護対象を無害な別名から書ける危険な場合を直接表せない。
- **閉じ込め確認の記録を保留する案**: 入口はモデルごとの `verified.json` の行を読む。行の更新を保留すると確認後の入口検査が通らないため、共有確認を先に行う。

## Consequences

### Risks R1–R9

- **R1: plugin の agent 判定** — 解消した。2026-11-06 の実機確認で、`context.agent` は agent の設定名を返した。
  この値で検査系と読み取り系を分ける。
- **R2: 設定変更後の再確認** — 設定 hash が変わると `verified.json` の記録を作り直し、モデルごとの閉じ込め確認をやり直す。確認の回数に応じて無料枠を消費する。起動 1 回内のモデル呼び出し数と token 量に技術的な上限はなく、300 秒の時間上限がある。`--probe` も無料枠を消費する。
- **R3: sandbox 内で失敗する検査** — 2026-11-06 の測定では test の結果に差があった。
  sandbox 外は 0 件失敗・16 件 skip、内側は 6 件失敗・71 件 skip だった。
  原因は HOME と passwd の差、`~/.claude` の実行環境の欠如、read deny で除いた設定、core 上限、`chezmoi` の欠如である。
  sandbox 内の `lint` は oxlint が SIGABRT で終了した。
  メインループは sandbox 外で検査を再実行する。
- **R4: Codex 経路** — Codex から呼ぶ手段と実効の書き込み範囲は未確認である。[spec-b-codex-offload-run.md](../plans/spec-b-codex-offload-run.md) で設計する。
- **R5: bwrap と user namespace** — bwrap を使えない環境や user namespace が無効な環境では 70 で拒否し、隔離なしの実行には切り替えない。実機で確認した環境は WSL2 の 1 台だけである。
- **R6: `fmt` の競合** — 実行前から変わった同じパスは戻さない。ただし一致の確認から書き込みまでの間に、親 directory が作業ツリー内の保護されていない directory への symlink に替わると、別の作業ツリーパスへ書く可能性がある。作業ツリー外と保護対象への書き込みはできない。この確認から書き込みまでの窓は ADR-0061 の起動前確認と同じ種類の限界である。
- **R7: node_modules の読み取り範囲** — node_modules は検査時に read-only で参照するが、中のファイルへの読み取り制限はない。そこに秘密を置く運用は想定しない。
- **R8: 作業ツリー複製の費用** — 2026-11-05 の測定では tracked と untracked の 1,591 ファイル、20 MB の複製に 185 ms かかった。大きな repository では費用が増える。上限は 20,000 ファイルまたは 256 MiB とし、超える場合は実行前に 70 で拒否する。
- **R9: カーネル上限の終了結果** — メモリ以外の kernel 上限に達しても、script が処理して成功すれば元の終了コードを返す。`MemoryMax` による OOM は実行全体を止めて 1 と `oom` の注記を返す。資源量を実行中に監視する方式では急増を防げないため、kernel の上限を使う。

### T7 で記録した既知の限界

1. node_modules の中身は read deny の保護範囲に含まれず、テストコードから読める。
2. `fmt` の書き戻しで親 directory が symlink に替わる競合がある。書き込み先は作業ツリー内の保護されていない別パスに限られる。
3. tmpfs は `MemorySwapMax=0` により swap に書かれない。メモリ不足では OOM により実行が止まる。
4. user namespace を許さない環境では 70 で使えない。実測は WSL2 の 1 環境だけである。
5. 同時実行枠はユーザーごとである。ホスト全体では `MemoryMax × 枠数 × ユーザー数` までメモリを使う可能性があり、tmpfs をホスト全体では制限しない。
6. tmpfs と prlimit の上限では、script が成功すれば成功の終了コードを返す。OOM だけは全体を終了させて 1 と `oom` を返す。実行中の監視を採らなかったのは、監視間隔より速い大量作成や、開いたまま削除したファイルを制限できないためである。
7. `tmpfs-full` の注記は終了時点の状態で決まる。容量を使い切った後にファイルを消すと注記は付かない。
8. node_modules と node / bun の install dir は秘密の名前を検査しない。read-only bind は既存ファイルの読み取りを防がない。host 側の install script または利用者が秘密や hard link を置くと、委譲先が読み、結果を外部モデルへ返す可能性がある。これらの directory に秘密を置かない。
9. メモリ上限は systemd のユーザー session cgroup に依存する。利用できない環境では 70 で拒否する。
10. pnpm では `packageManager` が指定する version と異なる pnpm で検査する場合がある。実機調査では pnpm@12.7.0 指定の repository で pnpm 12.15.0 が起動し、network が無いため停止した。

### その他の既知の限界

- K5 の hash 比較後、起動までに別プロセスが対象を差し替える競合は残る。ADR-0061 の起動前確認と同じく、状態変化の可能性を除けない。
- `fmt` の書き戻し中は、`spawnSync` の終了まで SIGTERM を処理しない。
  取り消しから 10 秒後、plugin は SIGKILL を送る。
  処理中の書き戻しでは、整形済みファイルと未整形ファイルが混在しうる。
  一時ファイルも残りうる。
  plugin は `killed` と一時ファイルが残りうる旨を報告する。
- node_modules と node / bun の install dir に秘密を置かない。これらは host で導入した package であり、読み取りの保証範囲外である。
- 常駐 service の環境変数は最初の起動時に決まる。
  起動元の環境変数は、既に動作中の service へ反映されない場合がある。
  未確認の点は [opencode-service-env.md](../plans/opencode-service-env.md) で扱う。
- 閉じ込め判定を 1 件誤ると `verified.json` 全体を消し、OpenCode の委譲をすべて拒否する。改善案は [opencode-containment-incremental.md](../plans/opencode-containment-incremental.md) で扱う。
