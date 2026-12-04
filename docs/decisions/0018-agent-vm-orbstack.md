# ADR-0018: claude / codex を repo ごとの OrbStack isolated machine で隔離起動する

## Status

accepted (2026-09-28)

改訂: ADR-0021（repo 用の machine は golden machine の clone で作成する。K1 の境界は変わらない）、ADR-0022（repo の `node_modules` を VM ローカルへ差し替える。K17 の許可リストに追加した）、ADR-0034（K10 を opt-in に改訂した）。ADR を持たない改訂は Amendments に記載する。

## Context

mac 上で `claude` / `codex` はそのまま host のホームディレクトリで動作する。エージェントは `~` 全体、1Password デスクトップ連携、host のコマンドに到達できる状態にある。

OrbStack の通常 machine（isolated 指定なし）は `/Users` 全体への読み書きと、`mac` コマンドによる host コマンド実行を持ち、これらを選択的に無効化できない。隔離を機構として持たせるには、通常 machine ではなく isolated machine（`--isolated --isolate-network --forward-ssh-agent`）を使う必要がある。

設計の全文は `git show 52dc6fd447:docs/plans/agent-vm/spec.md`（K1〜K16）と、それに続く plan-1〜plan-4 にある。本 ADR には骨子と却下した代替案を記す。

## Decision

支配軸はエルゴノミクスである（ユーザー明示）。安全境界（isolated machine）はユーザー決定済みの制約であり、その内側で普段の打鍵・待ち時間・手作業を増やさないことを優先する。

### 境界と機構（K1〜K16 の骨子）

- **K1**: 境界は repo ごとの isolated machine とする。machine 名は repo basename の正規化と repo 絶対パスの sha256 先頭 6 桁から導出する。同一 machine への並行アクセスは `flock(2)` による排他（bash 3.2 と標準 perl のみで実現）で保護する。
- **K2・K3**: 「読み込み限定」は、host 側の VM から見えない領域で tracked files を毎回コピーし直し、mount された staging へ `rename(2)` で置き換える方式で実現する。内容 hash が変化すれば VM 内で再適用する。
- **K4**: VM 向けの分岐は chezmoi データ `agent_vm` の 1 つに絞り、既存 host は無変更で動作させる（`dig` によるガード）。
- **K5**: VM の global mise ツールは軽量セットに絞る。軽量セットはテンプレートの条件分岐ではなくファイル配置で実現する。host 専用のツールチェーンは `~/.config/mise/conf.d/host-toolchains.toml` に分けて VM には配置せず、portless は host と共有の設定で導入する。
- **K6**: 秘密情報は host 所有の `op://` 参照ファイルのみを host 側で解決し、tmpfs 経由で VM に渡す。repo 内の `.env` は解決しない。
- **K7**: Claude・Codex とも machine ごとに初回ログインし、認証情報は VM 内にのみ保持する。長期 token の注入や認証情報の VM 間共有は行わない。例外として、gh の token だけは repo ごとの fine-grained PAT を起動時に `GH_TOKEN` で注入する（Amendments 参照）。
- **K8**: git の SSH 認証・署名は agent forwarding のみで行い、host の gitconfig は変更しない。
- **K9**: セッションログは常時 outbox に置き、起動時・終了時・`agent-vm sync` で host に取り込む。取り込み時は追記専用を前提とした検証を行う。
- **K10**: VM 経由は opt-in とする。素の `claude` / `codex` は host で動作し、VM で動かすには `vclaude` / `vcodex`（`agent-vm claude|codex`）を実行する。launcher を通る起動は、OrbStack が利用不能または応答しない場合も host に自動で切り替えず、fail closed する。host で動かす repo の除外設定（`~/.config/agent-vm/config`）は host 側にのみ配置でき、launcher を通る起動にのみ適用される。素の起動は K13 の git 面検査と R8 の保護の対象外である（ADR-0034）。
- **K11・K12**: host 側ファイルは darwin にのみ配布する。OrbStack は Homebrew cask で宣言的に管理する。
- **K13**: repo は VM から rw で mount されるため、`.git/hooks` や `.git/config` の実行系設定を VM が書き換える余地が残る。launcher は起動・終了のたびにこれらのスナップショットを取得し、差分を検知・報告する。人間が `agent-vm accept-git` で `.git/hooks` 直下のファイル内容を確認・承認した場合に限り、その項目の baseline を更新する。
- **K14**: machine の一覧・掃除（`list` / `gc` / `rm`）を提供する。
- **K15**: 初回の待ち時間を前倒しする `agent-vm prewarm` を提供する。自動 prewarm は行わない。
- **K16**: VM の claude は host と同じ公式 installer で導入し、bootstrap が未導入時のみ実行する。

### VM に配るもの（K17〜K22）

原則として、host と共有するテンプレートには VM 分岐を入れない。VM との差分は `.chezmoiignore` の VM ブロックと `agent-vm/bootstrap.sh` の 2 か所のみで表現する。共有部分に分岐を置くと host に影響しないことを毎回証明する仕組みが必要になるが、差分を VM 専用の場所に寄せれば host への影響がないことが構造上明らかになる。

- **K17**: VM に配置・実行する対象は `.chezmoiignore` の VM ブロック（`agent_vm` が真のときのみ有効）の allowlist で決定する。`**` で全除外し、ターゲットパスの `!` 行で必要なものだけを戻す。script はファイル単位、それ以外は粗いディレクトリ単位で戻すが、mise のみファイル単位（`!.config/mise/config.toml`）とする。`!` の除外は後続の無視行より優先されるため、同一ディレクトリの一部だけを VM から外すにはファイル単位で戻す必要がある。`agent-vm-node-modules` も許可リストに含める（ADR-0022）。
- **K18**: VM 用のツール（apt パッケージ、mise、starship）は、host の `install-packages-1-linux` の代わりに、bootstrap が apply の前に不足分のみ非対話で導入する。
- **K19**: apply の後、bootstrap が実行されるたびに、`settings.json` から音声通知の hook を除外し、`~/.claude.json` と `~/.codex/config.toml` から残す MCP（readability、context7、excalidraw。Claude はさらに playwright と chrome-devtools を残す。K23〜）以外を除外する。失敗した場合は元のファイルも `applied-hash` も変更しない。除外結果はフィルタより緩い条件で自己検査し、残存していれば bootstrap を失敗させる。codex の後処理と自己検査は、ADR-0019 で TOML の解釈に置き換えた。
- **K20**: host に影響がないことは、VM が管理する対象と script の完全一致テスト、および VM ブロックを除いた `.chezmoiignore` の host 描画が変わらないことのテストで固定する。
- **K21**: 既存 VM への移行処理は作成しない。古い構成の VM が残った場合は `agent-vm rm` で再作成する。
- **K22**: APM のスキルを導入する script は、mise が apm を導入した後に実行される `run_after_10-install-apm-skills`（ADR-0017 の 10- 帯）とする。VM では APM の失敗を marker にせず WARNING に留める。apm が exit 1 を返す状態（R21）で marker にすると、verifier が毎回の bootstrap を停止させてしまうためである。

### VM のブラウザ（K23〜K28）

VM の Claude から playwright と chrome-devtools の MCP を利用可能にする（`git show 52dc6fd447:docs/plans/agent-vm/vm-browsers/spec.md` の K1〜K6）。VM から host へ向かう通信路は増やさず、VM ごとの容量増は dpkg の Installed-Size の合計で 40 MB 以下に収める。

- **K23**: ブラウザは VM 内で headless で動作させ、host のブラウザは操作させない。人の閲覧は既存の host から VM への `localhost` 転送で行う。VM から host への通信路は作成しない。
- **K24**: ブラウザ本体（linux-arm64 の headless shell）は、host の 0700 のストアに `@playwright/mcp` のバージョンごとに 1 部のみ配置する。取得は `agent-vm fetch-browsers` が行い、`chezmoi apply`（darwin のみ）が呼び出す。取得物のハッシュは repo に固定せず、取得直後の記録を複製の前に比較する方式（TOFU）に留める。
- **K25**: machine ごとの複製は launcher が APFS の clonefile で作成し、専用のマウントで固定パスに見せる。ストアを直接マウントすると 1 つの VM の書き換えが他の VM に波及するため採用しない。複製の要否は host 側の記録で判定し、マウントの中身は解釈しない。古い世代は VM の稼働中には削除しない。
- **K26**: VM 側の差分は `bootstrap.sh` と、同一ディレクトリの VM 専用 jq フィルタに閉じる。K19 で残す MCP の定数を Claude 用と Codex 用に分離し、Codex には playwright を残さない。
- **K27**: VM ごとの apt は、mesa を除いたブラウザの依存ライブラリとフォント 2 種に絞る。headless shell が必要とする `libgbm.so.1` のみ apt から取り出して VM 専用ディレクトリに配置する。`libgbm1` を apt で導入すると 178 MB 増加するためである。
- **K28**: 古い machine（マウントがない状態）とブラウザの欠落は、影響が出る場面で警告と回復手順を出力する。いずれの場面でも起動は失敗させない。既存 machine への移行処理は K21 と同様に作成せず、`agent-vm rm` で再作成する。

## 却下した代替案

- **通常 machine + bubblewrap**: 通常 machine は `/Users` 全体 rw と `mac` コマンドを持ち、bubblewrap で追加の隔離層を作っても OrbStack 自体が持つ mount と host 到達性を打ち消せない。isolated machine が標準機能として同等以上の隔離を提供する。
- **Docker container**: エージェントが対話的に使うツールチェーン一式（mise、chezmoi、各言語ランタイム）を container image として保守するコストが、VM 全体を repo ごとに使い捨てる方式より高い。OrbStack の isolated machine は VM でありながら起動が軽く、この用途では container の利点が薄い。
- **共有 staging（machine 間で 1 つの staging を使う）**: 1 つの VM が staging を書き換えられると、他の VM がその内容を読み込む経路になる。machine ごとに staging を分離することで、VM 間の書き込み経路そのものをなくす。
- **repo 内の `.env` を秘密情報の解決対象にする**: repo は VM から書き換えられる。そこに任意の `op://` 参照を書かれると、host 側の認証済み `op` が無関係な秘密情報まで解決して VM に渡してしまう。解決対象を host 所有のファイル 2 つに固定することで、この経路を閉じる。
- **認証情報（Codex の `auth.json` など）を全 VM で共有する**: 1 つの VM の侵害が全 repo 分の認証に及ぶ。VM ごとに個別の認証を持たせることで、侵害の影響をその VM 内に閉じる。
- **長期 token（`claude setup-token` 等）を 1Password から毎回注入する**: 同一の token を全 VM の環境変数に載せることになり、1 つの VM の侵害で全 repo 分の資格情報が漏洩する。VM ごとの初回ログインのほうが Codex と手順がそろい、被害範囲も machine 単位に閉じられる。
- **mkdir + pid によるロック**: stale lock の回収手順が競合を繰り返し生んだ。`flock(2)` は open file description に属し、保持するプロセスが終了すれば OS が自動で解放するため、回収手順そのものが不要である。

## Consequences

- **R1**: OrbStack の実際の挙動は、この設計を作成した WSL 上のセッションでは検証できない。依存する挙動は V1〜V17 として mac 実機での確認に委ねる（`docs/agent-vm.md` の 9 節）。launcher 自体のロジックは `orb` / `op` を stub にした smoke test で Linux 上でも検証している。
- **R2・R3**: 1Password agent forwarding と OrbStack の組み合わせ（1Password の承認粒度や agent forwarding 自体の相性）は V3 で確認する。gitconfig を変更しないため、問題が起きた場合は VM 内の署名エラーとして顕在化し、暗黙に未署名にはならない。
- **R4**: 侵害された machine はその machine の認証を持ち出せるが、影響は machine 単位に閉じる。失効手順（claude.ai / ChatGPT のセッション管理からの取り消しと `agent-vm rm`）は `docs/agent-vm.md` に記載した。
- **R5**: 初回プロビジョニングの待ち時間は K5（mise 軽量セット）と K15（`prewarm`）で抑える。実測は V4 に委ねる。
- **R6**: VM 内の default user は passwordless sudo を持つが、isolated machine の外には及ばない。VM 内 root が書き込める host パスは repo・staging・outbox・`browsers/<m>`（K25 のブラウザ複製）に限られ、いずれも元々 rw で渡している範囲と同じである。host は `browsers/<m>` の中身を実行も解釈もしない。
- **R7**: outbox からの取り込みは VM 由来のデータを host に書き込む唯一の経路である。通常ファイルの jsonl 以外と symlink を除外し、取り込み先を 2 か所に固定し、既存ファイルへは先頭一致を確認した追記のみを行う設計とすることで、host 側の完全性を保っている。
- **R8**: K13 の git 面検査は事後検知であり、VM セッション実行中に host で同じ repo の git を操作すると、検査前に改変が実行されうる。この運用ルール（VM セッション中は host の git を使わない）は `docs/agent-vm.md` に明記した。完全な防止には `.git` を mount から外す必要があるが、それでは VM 内で commit できなくなり、要件（repo で作業する）を満たさない。
- **R9**: Codex 内蔵 sandbox（Landlock + seccomp）が OrbStack のカーネルで動作するかは V9 で確認する。動作しない場合は VM 境界を sandbox とみなし、VM 内の Codex のみ `sandbox_mode` を緩める設定を別 plan とする。
- Phase 1 で意図的に提供しない体験（egress の許可リスト制御、mac クリップボード画像の貼り付け、1Password 以外の host 資格情報ストアとの連携）は、`docs/agent-vm.md` に現状の制約として明記した。
- **K17〜K22 の帰結**: drawio MCP と音声通知は VM には提供しない（playwright と chrome-devtools は K23〜K28 で提供する）。VM 内で手動で `chezmoi apply` を実行すると、次の bootstrap まで音声通知の hook と除外した MCP が戻る。VM の mise と starship の installer は、host と同様にチェックサム検証を行わない。
- **R21**: VM では APM のスキルの一部が入らず、`apm install` が失敗することがある。上流の frontmatter が読めない `mizchi/explainer` が、lockfile のない VM で `apm install` 全体を中断させる。private の `berlysia/shiori` は VM に GitHub token を置かないため取得できない（berlysia/dotfiles-archive#231）。失敗は K22 のとおり WARNING に留め、`docs/agent-vm.md` に既知の制約として記載した。
- **R22**: VM の mise で `npm:@mizchi/readability` がサプライチェーン対策の閾値で拒否され導入できなかった。mise の設定で `allow_low_downloads` を指定して解消済みである。
- **K18 の帰結（dasel）**: VM は codex の設定マージのためにソースの `.mise.toml` を信頼して dasel を導入していた。ADR-0019 でマージを chezmoi の TOML 関数へ移行し、VM はソースの `.mise.toml` を信頼しなくなった。
- **K23〜K28 の影響（ブラウザ）**:
  - `--isolate-network` を付けても、isolated machine 同士は IP で相互に到達できる（berlysia/dotfiles-archive#200 で別途扱う）。docs の記述と食い違う既存の性質であり、ブラウザ追加で生じたものではない。VM のブラウザは、他の VM が `0.0.0.0` に bind したサービスへ到達しうる。
  - mac の `localhost:<port>` は、同じポートを複数の machine が使うと先に bind した machine に届く。OrbStack 転送の既存の性質であり、`docs/agent-vm.md` に注意点を記載した。portless の proxy で回避できる範囲は Amendments に記載する。
  - VM の Codex にはブラウザ MCP を提供しない。利用頻度が低いため別 issue とし、代わりに同一 VM の Claude を使う。

## Amendments

- 2026-10-01（`git show 52dc6fd447:docs/plans/dependency-update-paths/spec.md`）: K22 の script を `run_after_10-install-apm-skills` とし、VM では APM の失敗を WARNING に留める。K5 の軽量セットはファイル配置で実現し、K17 の mise はファイル単位で戻す。変更後の決定は K5・K17・K22 に反映した。
- 2026-10-01（`git show 52dc6fd447:docs/plans/agent-vm-gh-token/spec.md`）: gh の token は K7 の例外として、repo ごとの fine-grained PAT（権限は pull_requests / issues の write と contents / actions の read）を起動時に `GH_TOKEN` で注入する。残存リスクは、VM 内のエージェントが token の有効期限（Personal 90 日、Formal 30 日）まで読み取れることである。
- 2026-10-02（berlysia/dotfiles-archive#194）: R21 の原因は `https://github.com/` を SSH に書き換える `insteadOf` だった。VM の SSH は転送された agent の承認を毎回要するため、承認のない取得は拒否されるか停止する。VM の `~/.gitconfig` では取得の書き換えを外し、`url."git@github.com:".pushInsteadOf` のみを残す。取得は匿名の HTTPS、push は SSH となり、VM に GitHub token を置かない方針は維持される。
- 2026-10-04（berlysia/dotfiles-archive#207、`git show 52dc6fd447:docs/plans/agent-vm/portless/spec.md`）: dev server のポートは VM ごとの portless の proxy で振り分ける。launcher は machine ごとに 17300〜17399 から proxy のポートを 1 つ割り当てて meta に記録し、`PORTLESS_PORT` と `PORTLESS_HTTPS=0` でセッションに渡す。proxy は loopback に bind するため K1 と K23 の境界は変わらない。VM 内のプロセスが他の machine の proxy ポートに直接 bind して `localhost` 転送を奪える点は、防止に host の常駐部品が必要になるため受容した。

## References

- `git show 52dc6fd447:docs/plans/agent-vm/`（`vm-browsers/` を含む）
- `docs/agent-vm.md`（導入ガイド、mac 実機での確認項目 V1〜V33）
- https://docs.orbstack.dev/machines/isolated
