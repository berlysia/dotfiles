# ADR-0086: share process は宛先 repo の inbox branch を列挙して処理する

`agent-learnings share process` を `--machine` なしで実行すると、宛先 repo にある `agent-learnings/inbox/<UUID>` の branch をすべて処理する。人が端末の UUID を覚えて打たずに済み、新しい端末も追加の指定なしで処理対象に入る。

## Status

accepted (2026-11-13)

## Context

- process は人が端末から実行する操作で、エージェントからは実行できない。2 台の運用では、2 つの UUID を毎回コマンドに書く必要があった。利用者は「`--machine` の指定が不要だったら人間も打てそう」と述べた（2026-11-13）。
- それまで `--machine` を省くと、自分の端末の inbox だけを処理した。端末を明示させる理由は、どの ADR にも書かれていなかった。
- 通信部品（`CollectionGitTransport`）には、名指しした ref を読む操作しかなく、branch の一覧を取る操作が無かった。
- 送信側は端末ごとの inbox branch に fast-forward で push する。中央処理は、branch の UUID が、中の record と event の machineId と一致するかを検査する（`lib/agent-collection/remote-tree.ts` の `parseInboxTree`）。

## Decision

### K1: 省略時はリモートの inbox branch を列挙する

transport に inbox の一覧を取る操作を足す。`git ls-remote --heads` に `refs/heads/agent-learnings/inbox/*` のパターンを渡し、採るのは、各行の refname 全体が、接頭辞と UUID の 1 区切りをつないだ形に完全に一致するものだけである。後ろに区切りが続く名前、UUID の形に合わない名前、空白や制御文字を含む名前は採らず、無視した branch の数に含める。無視した branch の名前は出力しない。採った UUID は文字列の昇順にする。

### K2: `--machine` を付けたときは列挙しない

指定した端末だけを処理し、一覧の操作を呼ばない。

### K3: 一覧も認可の後に、同じ隔離と資格情報で行う

一覧は、宛先の認可（`authorize`）が通った後に、read 系の操作と同じ経路（宛先 ID の検証、remote の url と資格情報の取得、環境の許可リスト）で git を起動する。資格情報の失敗は `credentials-*` と `next:` 行で止まる。一覧が失敗したら何も公開せず、終了コード 2 で終わる。

### K4: 列挙の結果を出力に出す

処理した端末を 1 行で出す。inbox が 1 本も無ければ「処理する inbox が無い」で終了コード 0 とし、receive も行わない。

### K5: 上限到達の案内を指定の有無に合わせる

1 回の上限で止まったときの `next:` 行は、「もう一度実行する（`--machine` を付けたときは同じ指定で）」にする。

### K6: 列挙の上限

採った UUID が 64 を超えたとき、または ls-remote の出力が 1 MiB を超えたときは、一覧を失敗にする。process は何も公開せず、`--machine` で絞るよう案内する。64 は、2 台の運用に対して十分大きく、push できる人が branch を大量に作ったときに処理と出力が膨らむのを止める値として選んだ。

### 却下した案

- 前回の `--machine` を覚えておく案。処理する端末を人が選ぶ点は今と同じだが、新しい端末のたびに UUID を 1 回打つ必要が残る。利用者は列挙を選んだ。
- CLI から git を直接起動して branch を列挙する案。transport が保っている隔離（`GIT_CONFIG_GLOBAL=/dev/null`、credential helper の無効化、環境の許可リスト）を、別の場所で作り直すことになる。テストの偽の transport でも差し替えられない。
- inbox を 1 本の branch にまとめる案。端末ごとの branch は、送信側が他の端末と衝突せずに push できることと、machineId の一致検査の前提になっている。まとめると、送信の競合と検査の作り直しが要り、データ形式の変更になる。

## Consequences

- 宛先 repo に push できる人の inbox は、すべて処理対象になる。個人の宛先では書けるのは本人だけである。会社の宛先では、同じ repo に push できる同僚の端末も含まれる。端末を絞りたいときは `--machine` を使う。
- inbox branch が増えると、受信量の上限（全 inbox の合計）に早く達する。達したときは、これまでと同じ capacity の失敗になる。
- process の実行ごとに ls-remote が 1 回増える。
