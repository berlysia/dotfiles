# クラウド開発機：実機で確かめる残件

`docs/cloud-dev.md` の仕組みのうち、クラウドのコンテナでは確かめられなかったもの。VM を作ったら確かめ、済んだ行は消す。全部済んだらこのファイルを消す。

- [ ] 素の Ubuntu 24.04（aarch64）で `cloud_dev = "vm"` の apply が最後まで通る。コンテナ（x86_64）では mise.run の取得がプロキシで止まり、mise 以降の run script を確かめられなかった。
- [ ] agy（Antigravity）が Linux の Arm で動く。
- [ ] GitHub App のトークンで private の external（private-skills・quipu・casm）が clone できる。既定ブランチへの直接 push が拒否される。
- [ ] Remote Control（claude-rc）がログアウト後も動く（linger）。
- [ ] Codespaces で `install.sh` の apply が何分で終わるか。遅ければ許可リストを絞る。
- [ ] Oracle のアイドル回収がどのくらいの頻度で起きるか。
