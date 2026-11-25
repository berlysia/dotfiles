# モデルの書き方と code の一覧

モデルには、実装の配管（I/O、フレームワーク、DB）を除いた判定ロジックのみを記述する。
性質には名前を付け（`NeverOverCap` など）、`formal.json` の `property` にその名前を指定する。
成り立つことを示したいのか、反例を得たいのかを決めてから性質を記述する。
同じ形式のサンプルモデルは、このスキルのディレクトリ配下の `examples/` にある（全列挙、Z3、TLA+ を 1 つずつ収録）。

## モデルの形

モデルは子プロセスで実行される。
モデルが import できるのは、モデル自身、`imports` に宣言したファイル、`node:` の組み込みモジュールのみである。
それ以外を import すると `undeclared-import` エラーになる。
モデル内の `console.log` は stderr に出力される。

### 全列挙（kind: enumerate）

- `domain()` を export する。列挙する入力の配列または iterable（async も可）を返す。
- `property(input)` を export する。入力ごとに `true` または `false` を返す（async も可）。それ以外を返すと `non-boolean` エラーになる。
- 最初に `false` を返した入力が witness となり、verdict は `violate` になる。すべて `true` なら `hold` になる。
- `domain()` が空の場合は `empty-domain` エラーになる。空の緑にはしない。
- 境界の前後（上限の 1 つ手前、上限、1 つ先）は必ず `domain` に含める。

### Z3（kind: z3）

- `property(ctx)` を export する。Z3 の Bool 式を返す。`ctx` は `z3-solver` の Context であり、`const { Int, And } = ctx` のように使用する。
- 任意で `assumptions(ctx)` を export する。Bool 式またはその配列を返す。
- 任意で `quantifier` を export する。`"forall"`（既定）または `"exists"` を指定する。
- `forall`: まず前提が充足可能かを解く。充足不能であれば `vacuous-assumptions` エラーになる（前提が矛盾していると任意の性質が成り立ってしまうため）。次に「前提かつ性質の否定」を解く。解がなければ `hold`、解があれば `violate` となり、その解が witness になる。
- `exists`: 「前提かつ性質」を解く。解があれば `hold` となりその解が witness になる。解がなければ `violate` になる。
- ソルバーが判定できない場合は `solver-unknown` エラーになる。時間上限は `timeoutSec` で決まる。

### TLA+（kind: tla）

- `model` に `.tla`、`cfg` に `.cfg` を指定する。
- `property` には、cfg の `INVARIANT` または `PROPERTY` で宣言した名前を指定する。デッドロックを検査する場合は、`property` を `Deadlock` にし、`checkDeadlock: true` を設定する。
- TLC が「エラーなし」と報告しても、cfg に性質がない場合や状態数が 0 の場合は `tlc-vacuous` エラーになる。
- 違反した性質の名前が `property` と異なる場合は `tlc-property-mismatch` エラーになる。
- 同一ディレクトリの `.tla` を `EXTENDS` または `INSTANCE` で参照すると、そのファイルも digest に含まれる。標準モジュール（Naturals、Integers、Sequences、FiniteSets、TLC、Bags など）以外を使用すると、`--inspect` の `uses I/O` が `yes` になる。
- モデルのディレクトリに `.class` または `.jar` が存在すると `unexpected-binary` の manifest error になる。

## formal.json の欄

最上位は `schemaVersion`（`1`）と `checks` の配列である。未定義のキーがあると `unknown-key` エラーになる。

- `id`: 英小文字・数字・`-` の組み合わせ。重複は不可。
- `kind`: `enumerate`、`z3`、`tla` のいずれか。
- `model`: manifest ディレクトリからの相対パス。ディレクトリ外は指せない。
- `cfg`: `tla` のみ必須。パスのルールは `model` と同じである。
- `imports`: `enumerate` と `z3` のみ。モデルが import するファイル（同ディレクトリの補助ファイルおよびリポジトリの実装）をリポジトリルートからの相対パスで列挙する。
- `property`: 性質の名前。
- `expect` と `role` の組み合わせは次の 3 通りのみである。
  - `contract` と `hold`: 成り立つことを示し、将来の変更で崩れた際に検出する。
  - `broken-variant` と `violate`: 契約モデルの判定を意図的に誤らせたもの。検査が誤ったモデルを違反として検出できることを示す。
  - `finding` と `violate`: 発見された反例。`question` にユーザーへの確認事項を記載する。
- `brokenBy`: `contract` のみ。対になる `broken-variant` の `id` を指定する。未指定の場合は `no-broken-variant` 警告になる。
- `question`: `finding` のみ必須。
- `note`: 任意の説明。
- `timeoutSec`: 1〜600 の整数。既定値は 60。
- `checkDeadlock`: `tla` のみ。
- `sync`: `contract` と `finding` で必須。`broken-variant` では任意。
  - `commit`: 確認時点の commit（差分確認の起点記録であり、判定には使用しない）。
  - `covers`: `{path, sha256}` の配列。モデルが対象とする実装ファイルと確認時点のハッシュ。`sha256` が `null` の場合は `sync-unrecorded` 警告になる。
  - `contract` の `covers` を空にする場合は `note` に理由を記載する。`finding` の `covers` は空にできない。
  - `enumerate` と `z3` の `contract` および `finding` では、manifest ディレクトリ外の `imports` を `covers` にも含める。

パスには英数字と `._/-` のみを使用する。絶対パスと `..` は記述できない。

## verdict と pass

- `verdict` は `hold`、`violate`、`error` の 3 種類である。`error` を `violate` に畳み込まない。
- `pass` は「`verdict` と `expect` が一致する」場合のみ真となる。`error` は常に `pass` にならない。
- `broken-variant` が `violate` にならない場合は `broken-variant-mismatch` 警告になる。

## --inspect の欄

- `digest`: ハーネスのバージョン、manifest、モデル、cfg、imports、TLA+ モジュールのハッシュをまとめた値。承認および `--expect-digest` に使用する。
- `runtime`: ランタイムの場所（`env` または `default`）、jar の sha256、`z3-solver` のバージョン。
- check ごとの `model`、`cfg`、`imports`、`modules`: パスと sha256。
- `usesIo`: `tla` のみ。標準外のモジュールを使用するか。
- `covers`: パス、`recorded`（manifest の値）、`current`（現在のファイルのハッシュ）、状態（`clean`、`changed`、`missing`、`unrecorded`）。`sync` を更新する際は `current` を `sha256` に記載する。

## code の一覧

### manifest error（MANIFEST）

- `invalid-json`: manifest が JSON としてパースできない。
- `missing-schema-version`: `schemaVersion` が存在しない。
- `unsupported-schema-version`: `schemaVersion` が 1 ではない。
- `unknown-key`: 未定義のキーが存在する。
- `key-not-allowed`: 該当の `kind` または `role` では許可されないキーが存在する。
- `missing-field`: 必須フィールドが存在しない。
- `invalid-type`: フィールドの型が異なる。
- `invalid-format`: フィールドの書式が異なる（id、ハッシュ、commit など）。
- `invalid-enum`: 列挙値フィールドに許可外の値が指定されている。
- `out-of-range`: 数値フィールドが許容範囲外である。
- `duplicate-id`: 同一の `id` が重複している。
- `duplicate-path`: `covers` に同一のパスが重複している。
- `role-expect-mismatch`: `role` と `expect` の組み合わせがルールに違反している。
- `unknown-broken-by`: `brokenBy` に指定した `id` の check が存在しない。
- `empty-covers-without-note`: `contract` の `covers` が空であり、`note` も存在しない。
- `empty-covers-on-finding`: `finding` の `covers` が空である。
- `import-not-covered`: manifest ディレクトリ外の `imports` が `covers` に含まれていない。
- `covers-not-file`: `covers` のパスが通常ファイルではない。
- `missing-file`: `model`、`cfg`、`imports` のファイルが存在しないか読み込めない。
- `path-escape`: パスが許可ディレクトリ外を指している（symlink を含む）。
- `invalid-path-chars`: パスに許可されない文字が含まれている。
- `no-repo-root`: manifest ディレクトリから上位へたどっても `.git` が見つからない。
- `manifest-at-repo-root`: manifest がリポジトリルートに配置されている。
- `deadlock-property-without-check`: `property` が `Deadlock` であるにもかかわらず、`checkDeadlock` が `true` ではない。
- `unexpected-binary`: TLA+ モデルのディレクトリに `.class` または `.jar` が存在する。

### 実行の前（PRE_RUN）

- `usage`: 引数が不正である。
- `digest-mismatch`: `--expect-digest` の値が現在の digest と一致しない。モデルは実行していない。`--inspect` からやり直し、ユーザーの承認を取り直す。

### 実行（RUN）

- `runtime-missing`: `z3-solver` または jar が存在しない。`Recover with:` の行に従う。
- `runtime-stale`: ランタイムの依存宣言（`package.json` と `bun.lock`）が前回インストール時の記録と一致しない。`Recover with:` の行に従う。
- `java-missing`: PATH に `java` が存在しない。
- `child-exit-nonzero`: モデルの子プロセスが 0 以外で終了した。
- `child-output-invalid`: 子プロセスの出力を解釈できない。
- `child-output-too-large`: 子プロセスまたは TLC の出力が上限を超過した。
- `timeout`: `timeoutSec` を超過した。
- `internal-error`: ハーネス内部のエラー。
- `interrupted`: シグナルにより停止した。

### 観測（OBSERVATION）

- `empty-domain`: 全列挙の `domain` が空である。
- `non-boolean`: 全列挙の `property` が真偽値以外を返した。
- `model-threw`: モデルが例外を送出した。
- `undeclared-import`: モデルが未宣言のファイルを import した。
- `vacuous-assumptions`: Z3 の前提が充足不能である。
- `solver-unknown`: Z3 が判定できなかった。
- `not-bool-expr`: Z3 の `property` または `assumptions` が Bool 式ではない。
- `tlc-vacuous`: TLC が性質を検査しないまま「エラーなし」で終了した。
- `tlc-property-mismatch`: 違反した性質の名前が `property` と一致しない。
- `tlc-exit-unexpected`: TLC が想定外の終了コードで終了した。
- `tlc-version-mismatch`: jar の TLC バージョンがハーネスの前提と一致しない。
- `deadlock-found`: `checkDeadlock` が `true` で、`Deadlock` 以外の性質の check においてデッドロックが検出された。
- `invalid-model-export`: モデルの export 形式が不正である（Z3 の `quantifier` の値など）。

### 警告（WARNING）

`--explore` を付けない場合、警告は exit 1 になる。

- `no-broken-variant`: `contract` に `brokenBy` が指定されていない。
- `broken-variant-mismatch`: `brokenBy` の check が壊したモデルとして成立していない（`role` が `broken-variant` でない、`kind` または `property` が契約と異なる、`violate` にならなかった、のいずれか）。
- `stale-model`: `covers` のファイルのハッシュが確認時点と異なっている。追従の 1 周を開始する合図である。
- `covers-missing`: `covers` のファイルが存在しない。
- `sync-unrecorded`: `covers` の `sha256` が `null` である。
