# ADR-0106: Antigravity の DW-16 適用と casm・delegation からの agy 委譲

ADR-0102 が残した 2 点として、Antigravity の `PreToolUse` にも DW-16 を適用し、casm と delegation から `agy` へ委譲できるようにする。`agy` は Linux の `bwrap` で最小限のファイルだけを見せて起動し、OAuth と外部通信が開いているため信頼済みの入力に限って使う。macOS の書込み境界、`agy` への追加送信、委譲先の自動推奨への組み込みは決めない。

## Status

accepted (2026-12-02)

## Context

ADR-0102 の「決定しないこと」には、casm の `agy` adapter の導入と、Antigravity の `PreToolUse` への DW-16 拡張が残っていた。
Antigravity 起点では、未承認フェーズでも書込み可能な casm 起動や生の Codex 起動を止める仕組みがなかった。
Claude Code と Codex から Antigravity の CLI（`agy`）へ作業を委譲する経路もなかった。

2026-12-02 に Linux の `agy 1.5.21` で次の挙動を確かめた。

- `agy` は設定・会話履歴・OAuth トークンを `~/.gemini/antigravity-cli` に置き、別の設定ディレクトリを指定する手段を持たない。
- `--settings` の `permissions.deny` で書込みとコマンド実行を拒否でき、拒否した操作は結果の `denied_actions` に出る。
- 起動したプロセスの環境変数には `ANTIGRAVITY_CONVERSATION_ID` が入る。casm が識別に使っていた `AGY_CONVERSATION_ID` は設定されない。dotfiles・casm・関連リポジトリの 3 つを棚卸しした結果、旧名を読む利用者は 0 件だった。
- `agy models` は 20 種のモデルを返した。ベース名の `gemini-4-carbon` も起動できた。
- OAuth トークンを読ませないと起動できない。外部通信は `bwrap` の内側でも開いている。

macOS では `sandbox-exec` による書込み境界を確かめていない。

## Decision

### K1: Antigravity の `PreToolUse` に DW-16 を適用する

- Antigravity の `run_command` も、未承認フェーズでは Claude Code と同じ判定で拒否する。対象は非制限の casm 起動、許可外の `delegation launch`、生の Codex 起動である。判定は両ハーネスで共通のモジュールに置く。
- 検査対象は、`cwd` と全 `workspacePaths` のいずれかに未承認でアクティブな workflow がある状態とする。
- 一般のファイル書込みとコマンドの未承認遮断は、Antigravity では入れない。

### K2: casm の `agy` adapter を Linux の最小 `bwrap` 隔離で解禁する

- `agy` を worker として起動できるようにする。書込み可能と確かめた版は Linux の `agy 1.5.21` だけとし、macOS は `--read-only` だけを許す。
- Linux では両モードで `~/.gemini` と `~/.agents` を隠し、worker 専用の状態ディレクトリと OAuth トークン（読取専用）だけを見せる。`resume` はこの状態ディレクトリを引き継いで続ける。
- 子プロセスの環境から秘密情報と全 `ANTIGRAVITY_*` 変数を除く。
- 非空の `denied_actions` を含む結果は失敗として扱う。
- 外部の内容を読んだ扱い（作業場への書き戻しを止める印）は常に付ける。
- 識別子は `ANTIGRAVITY_CONVERSATION_ID` に置き換え、旧名の互換読取は置かない。利用者が 0 件で、実機の CLI も旧名を設定しないためである。

### K3: delegation と reviewer 起動で `agy` を受け付ける

- `delegation launch --agent agy` と reviewer 起動の `--agent agy` を受け付け、台帳のハーネスは `agy-cli` と記録する。
- `delegation launch` の引数は `--agent agy --model <m> [--effort <e>] --brief-file <abs>` とする。
- `agy` はモデル名の接尾辞で effort を表すため、`delegation launch` では `--effort` を省略でき、台帳には `unknown` と記録する。reviewer 起動は `--effort` を必須のままとする。
- 起動時は子プロセスの環境から全 `ANTIGRAVITY_*` 変数を除く。
- casm が `agy` に対応していない版のときや、`agy` が非 0 で終了したときは、失敗を返して台帳に成功行を書かない。
- `agy` 経由の実行は、`--read-only` を含めて信頼済みの入力に限る。`--read-only` は書込みを止めるだけで、OAuth の読取と外部通信は止めないためである。
- 共通クライアントの抽出は、呼び出し元が 2 箇所のままなので ADR-0102 K4 のとおり見送る。

### K4: 切り戻しでは dotfiles の受付だけを戻す

- 切り戻すときは dotfiles の `agy` 受付を外し、台帳の `agy-cli` 行と worker の状態ディレクトリは残す。
- 戻した版の reader は未知のハーネスを `?` として読み、元の行を変えない。

### 決定しないこと

- macOS の `sandbox-exec` による書込み境界は決めない。macOS 実機で確かめる別の計画で決める。
- `agy` への `casm send`（`live` と `mailbox`）は決めない。`agy` の外部セッションの仕様を確かめた後、casm 側の別の設計で決める。
- `delegation route` の自動推奨候補に `agy` を加えるかは決めない。`delegation review` で `agy-cli` の採用実績を見て、別の変更で決める。
- Antigravity の一般のファイル書込みに対する未承認遮断は決めない。`PostToolUse` 相当の仕組みを含む Antigravity 側の別の設計で決める。

## 却下した代替案

- DW-16 の判定を Antigravity 用に複製する案は、2 つの判定がずれていくため採らない。
- `agy` を `--read-only` だけで解禁する案は、書込み委譲という目的を満たさないため採らない。
- `agy` に別の設定ディレクトリを指定できる版を待ち、`bwrap` なしで隔離する案は採らない。その機能を提供する見込みが立っていないためである。
- `agy` の起動時に `--effort` を必須にする案は、モデル名の接尾辞と食い違って起動直後に失敗するため採らない。

## Consequences

`agy` の worker は OAuth トークンを読め、外部と通信できる。この境界は既存の Codex と OpenCode の worker と同じであり、信頼できない入力を `agy` へ渡さない運用で受け入れる。
Antigravity 起点の一般のファイル書込みは、未承認フェーズでも止まらない。
macOS では `agy` に書込みを委譲できない。

## References

- `docs/decisions/0102-delegation-launch-guards-dw16-codex-and-haiku-relay-retirement.md`
- `docs/decisions/0101-antigravity-standalone-approval.md`
- `.skills/casm/SKILL.md`
- `.skills/model-offloading/SKILL.md`
