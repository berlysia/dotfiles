# セッションより長く残るプロセスと、校正の規則の範囲

cpk-events のセッション（2026-10-29）から届いたフィードバックのうち、未着手の項目を記録する。
受け口は dotfiles-feedback の private repo の 20261029T063524Z-6fec2318072b である。
解消した項目は削除し、空になったらこのファイルを削除する。

## Codex plugin の app-server broker が残る

- 観察: openai-codex 1.0.6 の broker は detached で起動される。
  停止処理は SessionEnd の hook が担い、`input.cwd` から broker を探索する。
  孤立した broker が 6 個存在し、うち 5 個は chezmoi の worktree（削除済みのものを含む）に紐づいていた。
  これが `git-worktree-cleanup` が「使用中」で停止した原因である。
  ユーザーの承認を得たうえで、cpk-events のセッションがこれらを停止した。
- cpk-events のセッションの仮説（未検証）: 委譲で `--cwd <worktree>` を指定した場合、セッションの cwd はメインの作業ツリーのままとなるため、broker が停止されない。
- やること:
  - 上記の仮説を検証する。
  - `git-worktree-cleanup` が worktree に紐づいた broker を報告または停止できるようにする。
  - 上流に対して、broker の idle timeout またはセッションに紐づいた停止機能を要望する。
- ユーザーの案: Codex の app-server を 1 つに固定し、`delegation route` と `ai-usage` がその app-server に使用量を問い合わせる構成にする。
  Codex 自身の app-server daemon 0.165.0 を再利用できるかは未確認である。

## wsl2-ssh-agent が 2 つ動いていた

- 観察: 10/28 に起動した古いデーモンが、10/29 に新しいデーモンが socket を作り直した後も残存していた。
  原因は不明であり、ログも残っていない。
  古い方はユーザーの承認を得て停止した。
- やること: 新規起動の前に `-stop` で古いプロセスを停止するか、`-log` オプションを付けて起動する。

## フィードバックや引き継ぎのメモまで校正にかかる

- 観察: CLAUDE.md は、人間が読む日本語文書すべてに japanese-check を求めている。
  そのため、ツールの持ち主へのフィードバックや引き継ぎメモであっても、check と修正を何周も繰り返している。
- ユーザーの発言（cpk-events のセッションでの発言の引用）:「フィードバックは英語で良いよ、コストかかるし」「日本語のまま校正なしでも良いと思ってる。構成のルールを調整する必要があるが。」
- やること: 持ち主宛てのメモ（ツールや dotfiles の持ち主へのフィードバック、および `.tmp/docs/handoffs/` などの引き継ぎメモ）を校正対象から除外するかを決定する。
  変更対象は japanese-check のルールと japanese-document-gate の 2 つである。
  除外する場合はルールの文言を整備し、dotfiles-feedback の本文も同様の扱いにするかを併せて決定する。
