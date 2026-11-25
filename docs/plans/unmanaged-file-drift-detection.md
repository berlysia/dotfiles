# 管理外ファイルの蓄積検出（未着手）

chezmoi が managed 外のファイルを自動削除しないため、所有ディレクトリにレガシー層が蓄積する問題への対処方針である。設計が反転し未解決事項が残ったため、実装は見送っている。

## 発端

`~/.claude/hooks/` に、ソース側に存在しない `scripts/` などのレガシー層（ADR-0002 の TypeScript 移行前の残骸）が蓄積しうる。`chezmoi apply` を何度実行しても管理外ファイルは残存するため、リネーム・削除・ディレクトリ再編のたびに層が積もる。「apply が成功した」は「デプロイ済みの状態が正しい」ことを意味しない。

## 確定した事実

### スコープ設定が本質的な難所

`~/.claude` 配下の管理外ファイルは、`node_modules` / `file-history` / `projects` / `session-env` / `plugins` など**大半が正当な実行時状態**である。「管理外 = 陳腐化」とする検出器はほぼ常にノイズとなり、`home/dot_claude/rules/code-quality.md` の `## Recoverable State Must Announce Itself`（「正常時に鳴る警告は読み手に無視することを学習させる」）に正面から反する。

所有ディレクトリを positive に列挙する必要がある。候補は `agents` / `commands` / `hooks` / `lib` / `rules` / `scripts` / `templates` の 7 つであり、これは「`~/.claude/` 直下で managed ファイルを 1 件以上持つディレクトリから `skills` を除外したもの」と完全に一致する（`skills/` は `.skills/` からの rsync と APM install により正当に管理外となる）。

### `chezmoi unmanaged` の意味論

- `chezmoi unmanaged [path]...` がネイティブに存在し、手組みの集合差（`chezmoi managed` × `find` の差）と全 7 ディレクトリで結果が一致する
- **管理外ディレクトリの中には降りない。** ディレクトリを 1 エントリとして返す。`--include=files` を付けるとそのディレクトリエントリが除外され、配下が丸ごと不可視になる（`hooks/logs` が `--include=files` で 0 件、無指定で 1 件）。削除した 132 件も管理外ディレクトリ配下にあり、`--include=files` では取り逃がす
- **複数パスを渡すと、1 つでも不在なら全体が無音になる。** 存在する側の結果も出力されない（rc=1）。`-k` / `--keep-going` を付けると rc=0 になるが**出力はゼロのまま**で、成功を装って何も報告しない状態になる。ディレクトリごとにループすれば正常に動作する
- **`.chezmoiignore` に該当するパスは構造的に報告されない。** 所有ディレクトリ配下で `chezmoi ignored` に入るパスは、managed ディレクトリ内にあっても ignored 判定で走査対象から外れる。ignore パターン追加前にデプロイされたファイルは永久に不可視となる
- 入れ子実行（`run_after_` の内側から呼ぶ）は安全であり、rc=0・デッドロックなしで動作する。一方、`chezmoi apply` の入れ子は `timeout obtaining persistent state lock` で確実にデッドロックする

### `.chezmoiremove` の意味論

- ソースディレクトリに配置する宣言的な削除リストである。テンプレートと glob が利用でき、ディレクトリを再帰削除する
- 1 行記述すると `chezmoi status` が ` D <path>` を、`chezmoi diff` が `deleted file mode` を表示し、`apply` を実行するまで実ファイルは削除されない
- **ディレクトリを記述した場合、`chezmoi diff` は配下の中身を一切表示しない**（`deleted file mode 40755` の 1 エントリのみ）。ファイルであれば中身まで表示される。C はディレクトリ粒度で報告するため、「報告 → `.chezmoiremove` → diff で確認 → apply」という経路は中身を確認せずに再帰削除する導線になってしまう
- **managed なパスと衝突すると `inconsistent state` で apply 全体が停止し、無関係な他の target も一切適用されない。** しかも対象がまだ dest に存在しない初回のみ rc=0 で通過し、次回から壊れる遅延故障となる。git にコミットされて全マシンに波及する
- literal な `../` で destDir の外に出られる（絶対パスと `../*` は no-op）

### `run_after_` スクリプトの制約

- chezmoi は属性 prefix を剥がした名前で辞書順ソートする。数字は英字より前に来るため、`run_after_99-...` は `run_after_gc` / `run_after_sync-skills` より**先**に実行される。最後に配置するには `zz-` などを使う必要がある
- 非ゼロ終了すると `chezmoi apply` 全体が exit 1 になり、後続の `run_after_` も実行されない。参照実装は `run_after_10-install-hook-deps.sh.tmpl`（`set -e` を使わず `exit 0` を保ち、失敗を marker に記録して末尾の `run_after_zz-verify-provisioning.sh.tmpl` で非ゼロ終了へ変換する）、反例は `run_after_gc.sh.tmpl`（`set -euo pipefail`）である
- `$CHEZMOI_EXECUTABLE` / `$CHEZMOI_SOURCE_DIR` / `$CHEZMOI_DEST_DIR` / `$CHEZMOI_CONFIG_FILE` は `run_` スクリプトに export されるが、本リポジトリの既存スクリプトでは 1 つも使用していない
- **素の `chezmoi` を呼ぶと、source は素の config から、dest は環境変数から解決されて食い違う。** 結果は「0 行」ではなく「もっともらしい誤った出力」になる。`--source` / `--destination` だけでは不十分であり、`[data]` を含む config 自体を再解決させるため `--config "$CHEZMOI_CONFIG_FILE"` も必要である
- cwd は destDir である。`chezmoi unmanaged` の相対パス引数は cwd 基準で解決されるため、絶対パスを使用すべきである

## 未解決の設計判断

### 1. liveness シグナルが無い

最も重大な課題である。`chezmoi unmanaged` は rc=1 かつ出力 0 行を返す経路がある（不在パス、source state のテンプレート評価失敗）。そのため「検査の失敗は握り潰して apply を落とさない」と「件数ゼロなら無音」を両立させると、**恒久的に壊れた検査ときれいなデプロイが観測上まったく同一になる**。

C は「壊れていることに気付けない状態」を修正する機構であるにもかかわらず、機構自身の故障に気付けない。rc を明示的にチェックし、「検査失敗」を無音にしない設計が必要である（apply を落とさずに報告することとは両立できる）。

### 2. sanity guard の粒度

「managed ファイル数が 0 なら異常として抑止する」というガードと、「宣言した所有ディレクトリのうち managed 0 件のものを報告する」という陳腐化検出が、同一条件に対して正反対の動作を要求する。前者を「全ディレクトリ合計が 0」、後者を「各ディレクトリが 0」と定義し分ければ両立するが、明示が必要である。

加えて、このガードは source 側の指標であるため、destination 側の崩壊（ディレクトリが dest から消えている状態）は検出できない。

### 3. allowlist 方式の両方向の陳腐化

- 削除方向: 所有ディレクトリが将来削除されると、検査が差分ゼロのまま沈黙する
- 追加方向: `home/dot_claude/` に新ディレクトリが追加された際に定数へ追記し忘れると、そのディレクトリは検査対象外のまま静かに蓄積する

後者の緩和策として「`~/.claude/` 直下で managed を持つのに定数にないディレクトリを検出する」処理を追加すると、`skills`（意図的に除外したもの）が毎回検出され、「正常時に鳴る警告」を自ら生み出すことになる。既知除外集合が必要になるが、それは allowlist 陳腐化問題を一段上で再生産するだけである。

### 4. 除外の照合方式

`hooks/logs` を prefix で除外すると、`hooks/logs-old` や `hooks/logsdir` も巻き込んでしまう（`chezmoi unmanaged` はこれらを別エントリとして返す）。エントリ文字列の完全一致にすればこの穴は塞げる。

### 5. ディレクトリ粒度と削除経路の衝突

ディレクトリ単位の報告は「`hooks/scripts` 配下が丸ごと管理外」と行動しやすい粒度である一方、`.chezmoiremove` にディレクトリを記述すると diff が中身を表示しないまま再帰削除する。報告に配下ファイル数を含めるか、削除手順に「事前に `ls` せよ」を組み込むかを検討する必要がある。

### 6. `.chezmoiremove` 自動投入の可否

C の設計原則（chezmoi ネイティブを使い独自の削除ロジックを書かない）を突き詰めると、検出結果を `.chezmoiremove.tmpl` に自動投入する案に行き着く。棄却根拠は 2 つあり、いずれも記録に値する。

- `.chezmoiremove.tmpl` は同じ apply 内で `run_after_` より前にレンダリングされるため、自動投入すると人間のレビュー段階を挟まず同一実行内で削除が走る
- `chezmoi unmanaged` の結果は完全に解決された target state に依存し、その target state は `.chezmoiremove` の内容に依存するため自己参照になる

### 7. `~/.claude/` 直下の managed 層

`.claude/CLAUDE.md` / `README-permissions.md` / `package.json` は managed だが、`.claude/` ルート自体は所有ディレクトリではないため、ここに残ったファイルは検出対象外になる。ルート直下の管理外には、過去の作業で残存した単発ファイルが混ざる。

## 検出できることが確認済みのケース

以下は `chezmoi unmanaged` で正しく検出される。

- managed サブディレクトリ内の残骸
- 壊れた symlink
- 深いネスト（親ディレクトリの 1 エントリとして検出）

## source の履歴から見る検査との分担

ソースが削除された managed ファイルは、配置先を見ずに git 履歴から検出する。`tests/chezmoiremove-coverage.test.mjs` により、`home/` から削除された（リネームを含む）source の target が `home/.chezmoiremove` にない場合は commit 時と CI で失敗する。逆に、`.chezmoiremove` の行が現在配布している target（ディレクトリ行ならその配下）や external、run script の出力先に一致した場合も失敗する。前述の「managed なパスと衝突すると `inconsistent state` で apply 全体が停止」は、これにより commit 前に防げる。

本文書の方式でしか検出できないのは、履歴から辿れない残骸（ADR-0002 の移行前の層のように source の外で作成されたもの）と、ignore 行を追加する前に配布したファイルである。

## 検査対象を `~/.claude/` に限る理由

`~/.codex/` / `~/.config/` / `~/.shell_common/` も `home/dot_*/` → デプロイ先という同型構造を持ち、原理的には同じ蓄積が起こりうる。調査の起点が `~/.claude/hooks/` の運用問題であり他ルートでの実害は未調査のため、対象拡大は実害の観測を待って判断する。
