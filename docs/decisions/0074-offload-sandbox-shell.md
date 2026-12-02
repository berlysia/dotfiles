# ADR-0074: OpenCode の委譲先に隔離実行ツールを渡す

OpenCode の委譲先には bash を許さず、検査と読み取りを `sandbox_run` から隔離環境で実行する。使い捨ての作業ツリー複製を使い、保護対象と通信先の制限を保つ。

## Status

accepted (2026-11-08)

superseded by ADR-0103 (2026-12-02)

## Context

OpenCode の `worktree-read` と `worktree-edit` は bash を拒否する。このため、委譲先は検査や shell による読み取りを実行できず、メインループが後から検査を実行していた。一方、bash を許可するとテストから read deny と通信先の制限を越えられる。そこで、OpenCode の bash は拒否したまま、検査と読み取りを隔離環境で実行する経路を設ける。

新規にした理由: [ADR-0061](0061-delegation-exposure.md) が扱うのは外部へ送る範囲と起動前の判断であり、[ADR-0071](0071-offload-safe-grep.md) は検索だけを扱う。隔離環境で検査と読み取りを実行する方式は、いずれの決定にも含まれない。

## Decision

- **K1: bash を拒否し、`sandbox_run` を提供する。**
  ツールはサブコマンドと引数を配列で受け取り、shell を介さず `offload-run` を起動する。bash の文字列許可では、連結・置換・リダイレクトを含む実行を制限できないためである。
  `worktree-edit` は test、typecheck、lint、fmt、読み取り系を使える。`worktree-read` と agent 名を取得できない場合は読み取り系だけを使える。作業ツリーは OpenCode の起動先に固定し、引数は決めた語と確認済みの値に限る。
  `sandbox_run` はモデルから見た働きに合わせた名前であり、`_` は `safe_grep` に合わせた。CLI の名前にそろえて改名すると、照合対象の plugin ファイルが変わり、閉じ込め確認をやり直すまで委譲が停止する。そのため改名しない。ユーザーが 2026-11-08 に決めた。

- **K2: 実行は read deny の項目を除外した使い捨ての作業ツリー複製で行い、`fmt` の許された差分だけを戻す。**
  実際の作業ツリーを sandbox に見せない。tracked と untracked のファイルを複製し、`.gitignore` 対象と read deny の項目は含めない。作業ツリー内を指す symlink だけを複製する。hard link 数が 2 以上の通常ファイルか、入れ子の mount があれば 70 で拒否する。パスごとの read-only bind では、hard link と新しい保護対象名を防げないためである。
  test、typecheck、lint、fmt では実ディレクトリの node_modules だけを read-only bind し、symlink は 70 で拒否する。
  `fmt` は、変更先が edit deny でなく、作業ツリー側が実行前から変わっていない場合だけ差分を戻す。edit deny の差分があれば何も戻さず 71 を返す。戻す先は hard link 数が 1 の通常ファイルに限り、一時ファイルを作成してから rename する。検査と読み取り系は何も戻さない。`fmt-diff` は edit deny 以外の整形差分を出力するだけである。

- **K3: 検査コマンドは package.json の script と lockfile が選ぶ package manager から決める。**
  `test`、`typecheck`、`lint`、`fmt` はそれぞれの script を実行する。この 4 種の実行を検査と呼ぶ。script がなければ 65 を返す。node と bun は実体の絶対パスから、shell 関数を介さずに起動する。

- **K4: 読み取り系コマンドも `offload-run` 内で実行する。**
  対象は `grep`、`rg`、`sed -n`、`cat`、`ls`、`find`、`head`、`tail`、`wc` である。子プロセスを起動する指定も同じ sandbox の内側で実行する。検査と同じ read deny、通信遮断、資源上限を適用するためである。組み込みの grep は拒否し、既存の `safe_grep` は sandbox を作れない環境での検索手段として残す。

- **K5: 実行対象の hash を照合し、変わっていれば実行しない。**
  `verified.json` の照合対象に、`offload-run`、`sandbox_run` の plugin、ルールファイル、bwrap の実体を入れる。いずれかが変われば、閉じ込めの確認をやり直すまで委譲を拒否する。
  入口の後に差し替わる場合に備え、plugin も呼ばれるたびに plugin 2 つを除く 5 件の hash を照合し、異なれば 70 を返す。照合に使う値は起動元が環境変数で渡す。plugin が `verified.json` を直接読まないのは、閉じ込めの確認が記録を作り直す間も `sandbox_run` が動作する必要があるためである。
  起動元は OpenCode を `--standalone` で起動し、実行ごとの子プロセスに環境変数を受け継がせる。閉じ込めの確認では、sandbox での実行、agent ごとの権限、通信の遮断、canary が漏れないこと、保護対象に書けないこと、時間切れを検証する。

- **K6: `offload-run` の契約は harness に依存させない。**
  対象は cwd の git toplevel とし、書き込みの有無はサブコマンドで決める。今回 `offload-run` を呼べるのは OpenCode の `sandbox_run` だけである。Codex の sandbox 外から安全に起動する条件が未確認だからである。

- **K7: 入口が拒否する symlink を、実体だけが edit deny のものに絞る。**
  `--write` の委譲で、名前と実体の両方が edit deny の link と、名前だけが edit deny の link は通す。以前はどちらも拒否していた。危険なのは、保護されていない名前から保護対象の実体を書き換えられる場合だけだからである。
  OpenCode v2.2.0 の実機では、deny は指定された名前で判定され、保護対象を書けたのは実体だけが deny の形だけだった。通した形の link は、付け替えを試させても置き換わらず、指す先も変わらなかった。検証したモデルは DeepSeek と GLM である。
  `apply_patch` は必須の確認から除外した。出力するのは一部のモデルだけであり、必須にすると結果を得られないモデルが出るためである（2026-11-07、ユーザーの判断）。結果が得られたときは、閉じ込めの失敗の判定に使う。

- **K8: 表示と手順を新しい実行経路に合わせる。**
  案内は「検査は sandbox_run で。メインループは差分を読み、検査を流し直す」とする。sandbox 内だけで失敗する検査があるため、メインループが差分全体を読んでから sandbox 外で検査を再実行する手順は変えない。

### 決定しないこと

- Codex からの利用経路は決めない。[spec-b-codex-offload-run.md](../plans/spec-b-codex-offload-run.md) で設計する。
- Luna を利用可能にする方法は決めない。[opencode-containment-incremental.md](../plans/opencode-containment-incremental.md) で扱う。

## 却下した代替案

- **bash の最小許可**: `bun run test` などの文字列だけを許可する案。委譲先がテストコードを書けるため、テストから read deny の外を読み、ネットワークへ送信できる。
- **OpenCode 全体を閉じ込める白紙案**: 推論先だけを通す proxy と network namespace が必要になる。OpenCode 本体の通信と子プロセスの通信を分け、閉じ込めの確認も作り直すことになるため、`offload-run` の中だけを隔離する。
- **Codex CLI の custom provider**: Chat Completions の DeepSeek には Responses 形式への変換が必要になる。provider の上書きも起動ルールと衝突する。
- **DSH とほかの harness**: 調査時点で、送信先の許可リストと読み取り拒否を両方備えるものが見つからなかった。
- **symlink の名前の許可リスト**: 名前の一覧では、保護対象を無害な別名から書ける危険な形を直接表せない。名前と実体の deny 判定の組み合わせで拒否する。
- **閉じ込め確認の記録を保留する案**: 入口はモデルごとの `verified.json` の行を読むため、行の更新を保留すると確認後の入口の検査が通らない。

## Consequences

- plugin が agent 名を得られるかは、2026-11-06 の実機確認で解消した。`context.agent` は agent の設定名を返した。
- 設定の hash が変わるたびに、モデルごとの閉じ込めの確認をやり直す。確認と `--probe` は OpenCode の無料の枠を使う。
- sandbox 内だけで落ちるテストがある（HOME と passwd の違い、読み取り禁止で除外した設定、PATH にないツールなど）。委譲先の検査結果は完了の証拠にせず、メインループが sandbox の外で再実行する。
- Codex から使う経路と、その実効の書き込み範囲は未確認である。
- bwrap、user namespace、systemd のユーザー session cgroup のいずれかが使えない環境では 70 で拒否し、隔離なしの実行には切り替えない。実機で検証した環境は WSL2 の 1 台だけである。
- `fmt` の書き戻しでは、一致を確認してから書き込むまでの間で親 directory が symlink に替わると、作業ツリー内の別のパスへ書きうる。作業ツリーの外と保護対象には書けない。K5 の照合から起動までの間の差し替えも含め、ADR-0061 の既知の限界（確認後の状態の変化）と同じ扱いにする。
- `fmt` の書き戻し中に取り消すと、整形済みと未整形のファイルが混ざり、一時ファイルが残りうる。plugin はその旨を報告する。
- node_modules と node / bun の install dir は、検査で読み取り専用に見せるが、中の読み取りは制限せず、名前による秘密情報の検査もしない。ここに秘密情報を置かない前提で使う。
- 作業ツリーの複製は大きな repo ほど時間がかかる。上限は 20,000 ファイルまたは 256 MiB とし、超えれば実行前に 70 で拒否する。
- 資源の上限は kernel の上限で掛ける。メモリ上限による OOM は実行全体を停止して 1 と `oom` の注記を返し、ほかの上限では script が成功すれば成功を返す。実行中に監視する方式は、監視の間隔より速い作成を防げないため採用しない。
- 同時実行の枠はユーザーごとであり、ホスト全体のメモリと tmpfs は制限しない。
- pnpm では、`packageManager` が指定する版と異なる pnpm で検査することがある。
- 常駐の service の環境変数は最初の起動時に決まり、読み込み元の確認が `--standalone` と同じ設定を返すかは未確認である。[opencode-service-env.md](../plans/opencode-service-env.md) で扱う。
- 閉じ込めの判定を 1 件誤ると記録全体を削除し、OpenCode への委譲がすべて停止する。改善案は [opencode-containment-incremental.md](../plans/opencode-containment-incremental.md) で扱う。
