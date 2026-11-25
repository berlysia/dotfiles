# skill-upstreams の持ち越した課題

`skill-upstreams Sync`（派生スキルの上流変更を週次で検知して Issue 化する cron）の作業でスコープ外とした課題である。

## 自律レーン憲章に「agent を持たない決定的 cron」の扱いを書くか

`skill-upstreams Sync` は cron で上流を能動的に調査し、Issue を開閉する。
LLM を持たない決定的スクリプトのため、`rules/autonomous-lane.md` の push レーン（agent の自律実行）には該当しないと判断し、憲章は変更しなかった。
ただし憲章本文には「agent を持たない cron」を除外する基準がなく、「能動 discovery 心臓（cron triage）は Phase 2 以降」の文言と読み合わせると境界が曖昧になる。

決定事項:

- 憲章に「LLM を持たない決定的 cron は push レーンの対象外。ただし C2（可逆）・C3（設計面非接触）・untrusted content の非 prompt gate は準用する」の 1 行を追記するか
- 追記する場合、準用の条件をどのテストで機械的に担保するか（`tests/check-skill-upstreams/run.sh` の workflow 境界チェックが前例）

## マージ後の確認

<!-- due: 2026-10-26 -->

- 最初の cron 実行（2026-10-26 月曜 09:00 JST）の後、Actions の結果を確認する。確認できたらこの節を削除する。失敗時に GitHub の通知が届く設定かも合わせて確認する

## 閉じた個別 Issue が 200 件の上限に近づいたとき

`skill-upstreams Sync` は `upstream-sync` ラベルの Issue を 1 回の `gh issue list --limit 200` で全件取得する。
クローズ済みの個別 Issue は増え続け、Dashboard も 1 件分としてカウントされる。200 件に達すると個別 Issue も Dashboard も停止し、job の失敗だけが残る。

決定事項:

- クローズ済み Issue を集計する側で上限を回避するか（古いクローズ済み Issue を読まない）、上限到達前に通知するか

## 見送りの判定を見直す条件

人が見送ってクローズした Issue は、上流の先頭コミットが動くと、取り込み対象外のコミットであっても再オープンされる。
実運用でこの再オープンがノイズになったら、取り込み対象ファイルの変更集合で比較する案を再検討する。
