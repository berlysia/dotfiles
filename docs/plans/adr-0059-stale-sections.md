# ADR-0059 の古い記述を直す

ADR-0059 の Context と Status は、4 つの Mod を作成する前提で記述されている。ユーザーは 2026-10-31 に pr-status / pr-watch と work-header を作成しない方針を決め、apply の hook も現時点では作成しないことにした。以下の記述を現在の構成に合わせて修正する。

## 直す箇所

- Status: K3、K4、K5、K7 を追記したら accepted にする、という条件
- Context: 「4 つの Mod と hook」の列挙（pr-watch と hook が残っている）
- D2: `sanitize-label.ts` を sessions と pr-status の lib が import する、という記述
- 却下した代替案と既知の限界における D2 参照行: D2 を修正した後、内容に齟齬がないか確認する

## 完了の条件

`git grep -n -E 'pr-watch|pr-status' docs/decisions/0059-cross-session-mods.md` の結果が、作成しないことにした経緯を記した行のみになること。Status を accepted に変更するかは、修正時にユーザーへ確認する。
