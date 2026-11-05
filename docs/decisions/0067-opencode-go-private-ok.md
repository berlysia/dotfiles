# ADR-0067: OpenCode Go の有料モデルに自分の非公開の内容を送れるようにする

## Status

accepted (2026-11-03)

## Context

ADR-0065 K5 は、Go の委譲先を既存の外部委譲先と同じ公開範囲にし、external-ok のときだけ候補にすると決めた。
送った内容は提供側に学習・保持される前提で判断していた。

2026-11-03、利用者は次のように書いた。

> 「OpenCode Goはフリーのモデル以外なら流して良いよ」

範囲を尋ねると、利用者は「自分の非公開まで」を選んだ。
自分の private リポジトリ、`.tmp/`、未 commit の差分、記憶と学びは送ってよい。
他人のリポジトリ、顧客の作業、`.env` は送らない。

route は作業の持ち主を判定できない（`repo-visibility.ts` は公開かどうかだけを判定する）。
既定の closed のまま Go を候補に入れると、他人のリポジトリや顧客の作業でも Go を勧めてしまう。

## Decision

- **K1: 公開範囲に 3 つ目の値 `private-ok` を足す。**
  closed、private-ok、external-ok の順に広い。route の既定は closed のまま。値は呼び出すメインループが渡す。
- **K2: 委譲先の表の全行に `privateOk` を持たせ、Go の有料 2 モデルだけ true にする。**
  `exposureAllows` は、公開範囲と行を受け取り、その行へ送ってよいかを返す。
  この関数を 1 つだけ作り、route と offload の入口の両方がこれを呼ぶ。
  勧めた起動を入口が拒否するずれを防ぐためである。
- **K3: external-ok は private-ok を含む。** external-ok でも Go は今どおり候補に入る。
- **K4: 起動の文は、勧めたときの公開範囲を書く。** route のどの行でも、private-ok なら `--exposure private-ok` を書く。
- **K5: 読み取り禁止と brief の秘密検査は、公開範囲によらず今のまま。**
- **K6: Document Workflow の Task で private-ok を使うときも、`**外部送信**: 可` を求める。**
  ADR-0061 の規約と、`可` の Task を含む plan を委任で通さない gate をそのまま使う。
  `可` は公開範囲を区別しないので、private-ok で送る Task は `可 (private-ok)` と書く。
- **K7: review は今のまま常に closed。** offload の agent は workflow dir を読めない。
  （Go Luna を追加の reviewer にした間は合っていなかった。ADR-0070 でその仕組みを外し、この扱いに戻した。）
- **K8: 無料モデルの規則 0 は external-ok のときだけ。**
- **K9: offload.log の各行に `exposure` を足す。**
  送信は戻せず、後から公開範囲を区別できる手がかりは log だけである。
  log を読むコードはテストだけなので、形式版は `v:1` のまま足した。
- **K10: 保存済みの認証の照合は、private-ok でも今のまま。**

## 却下した代替案

- **closed のまま Go を候補に入れる。** 他人のリポジトリや顧客の作業でも Go を勧めてしまう。
- **origin の持ち主が自分なら自動で private-ok にする。** 自分のアカウントに置いた顧客の作業を区別できない。
- **private-ok では Document Workflow の `可` を求めない。** 委任で通った plan の Task から、人間の承認なしに自分の非公開を送れてしまう。
- **private-ok では認証の照合の許可を `opencode-go` だけにする。**
  この照合は、許可外の認証が保存されていれば起動を拒否する検査で、認証を opencode から隠すものとは別である。
  z.ai の認証を保存している環境では private-ok の起動がすべて拒否され、復旧の案内に従うと external-ok が使えなくなる。
- **private-ok の起動で、Go の認証だけを入れた一時の置き場を opencode に渡す。** 認証を隔離する別の仕組みが要り、依頼の範囲を超える。
- **送り先ごとに受けてよい段（Tier）を 1 つの列挙で持つ。**
  ゼロから作るならこの形になる。不正な組み合わせを型で作れず、送り先が増えても同じ比較で済む。
  今の送り先は 6 つで、段の違う行は Go の 2 行だけである。`sendsOut` を読む箇所が多く、列挙に替えると既存の external-ok の動きとテストにも手が入る。
  そこで 2 つの真偽値で近似し、不正な組み合わせは表を読む関数の例外とテストで防ぐ。
  段が 4 つ目に増えたら列挙へ移す。利用者は、いずれ Tier の仕組みに広げる見込みだと述べた。判定は `exposureAllows` の 1 か所に集めてあるので、移すときは表とこの関数が主な変更先になる。

## Consequences

機構で防ぐ範囲:

- private-ok で Go 以外の model（z.ai、Sarashina、無料 2 モデル）を渡すと、入口が拒否する。
- review は private-ok を渡しても closed として扱う。
- 古い入口は private-ok を `--exposure` の値の誤りとして拒否するので、配置の途中で送信は起きない。

機構で防がない範囲:

- R1: 作業の持ち主と、顧客の作業に該当するかは、メインループが判断する。顧客の作業で private-ok を渡すと送られる。
- R1: Document Workflow の外で private-ok を渡す前に、人間の承認は無い。
- R1: `可` の宣言、`(private-ok)` の印、実際の `--exposure` の食い違いは検査しない。事後に確かめる手がかりは offload.log の `exposure` である。
- R2: Go の提供側での保持・学習の扱いは確かめていない。利用者の判断で送ることにした。
- R3: private-ok の起動でも、opencode には保存済みの z.ai、Sarashina、Go の認証が見える。送り先を決めるのは `--model` の値で、入口が model を検査する。
  `tests/opencode-containment.mjs` は手で走らせる実機の確認で、接続先の host が model の provider の host 以外なら失敗にする。
  この確認から分かるのは、確かめた実行で別の provider へ接続しなかったことだけである。毎回の起動で別の provider への送信を止める仕組みは無く、この限界は受け入れる。
- R4: route と offload は同じ PR で入れた。片方だけが新しい状態でも、送信は起きない。
