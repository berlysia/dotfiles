# self-memory の残件

利用者についての記憶（`berlysia/self-memory`、`self-memory` CLI）と、学びの再抽出の記録（`repeats.log`）を入れた後の残件。

## awai との相互共有

awai は awai で利用者についての記憶を持つ。self-memory とは次の 2 つの向きで共有する。awai 側の実装は awai のリポジトリで行う。

- self-memory から awai へ: awai は main に commit 済みの entry を「本人が述べた事実」として読む。`origin: awai` の entry は読み戻さない（awai の推定を本人の言葉と取り違える循環を避ける）。
- awai から self-memory へ: awai は C-profile の公開版の項目を PR で提案する。対象は本人の発言と照合が取れた（supported）interaction・activity・interest だけである。`origin: awai` を付け、id は `awai-<awai の項目 id>` にする。DM 版と `user_profile_candidates` は送らない。マージは利用者が行う。
- awai は dotfiles の `self-memory` CLI に依存しない。契約は private リポジトリの README の「entry の形式」節（schema 1）と branch 名 `self-memory/<id>` だけである。awai は GitHub の API で同じ形の PR を作ればよい。dotfiles 側の読み手は形に合わない entry を invalid として外す。awai 側に誤りがあっても索引は壊れない。awai 側の実装のときに、README の形式と `home/dot_claude/hooks/tests/unit/self-memory.test.ts` の fixture を突き合わせる。

## 上の層（考え方の癖・傾向）

接し方や活動・関心のさらに上に、利用者の考え方の癖や傾向がある。仕事から見えるものと普段の会話から見えるものは、根が共通かもしれないし違うかもしれない（利用者、2026-12-05）。一足飛びには作らず、次の 2 点を今から守る。

- entry の `source` と `origin` に、仕事から見えたのか（コーディングエージェント）、会話から見えたのか（awai）を残す。後で両方に出る根と片方だけの根を見分けるため。
- 傾向は本人の発言ではなく推定である。self-memory の事実とは混ぜず、本人が確かめたものだけを entry にする。推定を育てる側は awai の人物像（portrait）と組み合わせるのが自然。

## private リポジトリの設定

- main への直接の push を禁じる ruleset（PR 必須）を付けるかを、利用者が決める。初期化の commit だけは main へ直接入れた。

## 実機で確かめること

- `chezmoi apply` の後、`is_private_machine` の端末に `~/.local/share/self-memory` が clone されること。
- 新しいセッションで Claude・Antigravity の開始時に索引が出ること、Codex が `self-memory index` を実行すること。
- `agent-learnings status` に `repeats (14d)` の行が出ること。
- 生活の事情の語の一覧の誤検知と見逃し: 初回の提案の候補を一覧に当て、当たった件を利用者に見せて確かめる。

## 見送ったこと

- injections.log を末尾 1MB で切って読むとき、repeats の分類の「先の注入」が少なめに出うる。`repeats` の行の末尾に `(injections cover <d>d)` を出して知らせるだけにした。
- repo のファイルの書き込みが失敗したときに repeats を記録しないことは、コードの順序（書き込みの成功の後に記録する）で守る。root で動く CI では書き込みの失敗を作れないので、テストは置いていない。
