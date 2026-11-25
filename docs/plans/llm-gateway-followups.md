# llm-gateway セッションの持ち越した課題

`docs/llm-gateway-sessions.md` の仕組み（`claude()` 関数）について、現時点で未実装の将来案をまとめる。

## 専用コマンドへの移行

非対話の `ope -g claude` や bash 環境で gateway セッションを使う必要が生じた場合は、シェル関数ではなく専用コマンド（例: `claude-gateway`）へ移行する。
このコマンドが `op run` による env 注入から `claude` の起動までを一貫して行う構成にすれば、起動経路によらずトークンが渡る。
`docs/llm-gateway-sessions.md` の「既知の制限とトラブルシュート」のうち、関数が読み込まれるかどうかに起因する制約は構造的に解消される。
