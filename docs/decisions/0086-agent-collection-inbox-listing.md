# ADR-0086: share process は宛先 repo の inbox branch を列挙して処理する

`agent-learnings share process` を `--machine` なしで実行すると、宛先 repo にある `agent-learnings/inbox/<UUID>` の branch をすべて処理する。人間が端末の UUID を覚えて入力せずに済み、新しい端末も追加の指定なしで処理対象に入る。

## Status

accepted (2026-11-13)

## Context

- process は人間が端末から実行する操作であり、エージェントからは実行できない。2 台の運用では、2 つの UUID を毎回コマンドに指定する必要があった。ユーザーは「`--machine` の指定が不要だったら人間も打てそう」と述べた（2026-11-13）。
- 従来、`--machine` を省略すると自身の端末の inbox のみを処理していた。端末を明示させる理由はどの ADR にも書かれていなかった。
- 通信部品（`CollectionGitTransport`）には名指しした ref を読む操作しかなく、branch 一覧を取得する操作がなかった。
- 送信側は端末ごとの inbox branch に fast-forward で push する。中央処理は、branch の UUID が中の record と event の machineId と一致するかを検査する（`lib/agent-collection/remote-tree.ts` の `parseInboxTree`）。

## Decision

### K1: 省略時はリモートの inbox branch を列挙する

transport に inbox 一覧を取得する操作を追加する。`git ls-remote --heads` に `refs/heads/agent-learnings/inbox/*` のパターンを渡し、採用するのは各行の refname 全体が接頭辞と UUID の 1 区切りをつないだ形に完全一致するもののみとする。後ろに区切りが続く名前、UUID 形式に合わない名前、空白や制御文字を含む名前は採用せず、無視した branch の件数に含める。無視した branch の名前は出力しない。採用した UUID は文字列の昇順に並べる。

### K2: `--machine` を付けたときは列挙しない

指定した端末のみを処理し、一覧取得の操作は呼ばない。

### K3: 一覧も認可の後に、同じ隔離と資格情報で行う

一覧取得は、宛先の認可（`authorize`）が通った後に、read 系操作と同じ経路（宛先 ID の検証、remote の url と資格情報の取得、環境変数の許可リスト）で git を起動する。資格情報の失敗は `credentials-*` と `next:` 行で停止する。一覧取得が失敗した場合は何も公開せず、終了コード 2 で終了する。

### K4: 列挙の結果を出力に出す

処理した端末を 1 行で出力する。inbox が 1 本もなければ「処理する inbox が無い」と出力して終了コード 0 とし、receive も行わない。

### K5: 上限到達の案内を指定の有無に合わせる

1 回の上限で停止したときの `next:` 行は、「もう一度実行する（`--machine` を付けたときは同じ指定で）」とする。

### K6: 列挙の上限

採用した UUID が 64 を超えた場合、または ls-remote の出力が 1 MiB を超えた場合は一覧取得を失敗とする。process は何も公開せず、`--machine` で絞るよう案内する。64 は 2 台の運用に対して十分大きく、push 権限のある人が branch を大量に作成した際に処理と出力が膨張するのを防ぐ値として選定した。

### 却下した案

- **前回の `--machine` を覚えておく案**: 処理する端末を人間が選ぶ点は現行と同じだが、新しい端末のたびに UUID を 1 回入力する必要が残る。ユーザーは列挙を選択した。
- **CLI から git を直接起動して branch を列挙する案**: transport が維持している隔離（`GIT_CONFIG_GLOBAL=/dev/null`、credential helper の無効化、環境変数の許可リスト）を別箇所で作り直すことになる。テスト用の偽 transport での差し替えもできなくなる。
- **inbox を 1 本の branch にまとめる案**: 端末ごとの branch は、送信側が他端末と衝突せずに push できることと、machineId 一致検査の前提になっている。まとめると送信競合と検査の作り直しが必要になり、データ形式の変更を伴う。

## Consequences

- 宛先 repo に push できる人の inbox はすべて処理対象になる。個人の宛先では書けるのは本人のみである。会社の宛先では、同じ repo に push できる同僚の端末も含まれるため、端末を絞りたい場合は `--machine` を使う。
- inbox branch が増えると、受信量の上限（全 inbox の合計）に早く到達する。到達した場合は従来どおり capacity の失敗となる。
- process の実行ごとに `ls-remote` が 1 回増える。
