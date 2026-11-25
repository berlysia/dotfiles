# message-times Mod の持ち越し

完了した項目は削除し、空になったらこのファイルを削除する。

## 再開したセッションの過去の行

`message-times` は `session.append` で行が保存された時刻を記録するため、Mod 読み込み前に保存された行（`--resume` / `--continue` で再開した会話履歴）には時刻を表示しない。

transcript ファイル（jsonl）の各行には `uuid` と `timestamp` があり、メッセージ行描画時の `requestId` は `uuid` と一致するため、`session.start` でファイルを読み込めば過去の行にも時刻を表示できる。見送ったのは、ファイルの配置場所と形式が Mod API の仕様外であり、Claude Code のバージョンによって変わりうるためである。再開したセッションで過去の行の時刻が必要になる場面が実際に生じたときに見直す。
