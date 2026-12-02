# ADR-0104: リポジトリ横断の Markdown 知識層（agent-knowledge）と少量 Push 統合

純粋 Markdown と Git で管理する個人知識層 `agent-knowledge` を新設し、MCP 取得と各エージェント向けの少量 Push hook を統合する。リポジトリをまたぐ設計・仕様・運用手順の知識を、既存の失敗教訓ストアと混ぜずに鮮度付きで再利用するためである。OpenCode 統合、埋め込み検索、マシン間同期、Notion 書き出しは決めない。

## Status

accepted (2026-12-02)

## Context

リポジトリ固有の罠や失敗から得た教訓は `agent-learnings` で共有できている。しかし設計根拠・仕様の要約・運用手順・思考整理のようにプロジェクトを横断する知識の受け皿がなく、文書間のつながりや実装との鮮度差を管理できていなかった。一方で外部サービスを正本にすると、検索・編集の自由度と秘匿性の管理が難しくなる。

## Decision

- 個人専用の純粋 Markdown + Git リポジトリ（`~/knowledge/`）を正本とする。対象カテゴリは `domain`・`architecture`・`runbook`・`thinking` の 4 種とし、`pitfall` は `agent-learnings` に残す。
- 検索と鮮度集計の索引は正本外のローカル領域へ分離して再構築可能とし、更新の競合検知と変更履歴を保つ。
- 取得は 2 層とする。SessionStart や PreToolUse の hook は、本文を含まない 1 行索引だけを境界トークンで囲んで少量 Push する。詳細な本文・検索・更新は stdio MCP 経由で Pull する。
- エージェントからの `global/` 書込と `retire` は禁止し、人間端末 CLI のみに限定する。Codex サンドボックスの書込許可先へ `~/knowledge/` は追加せず、書込経路を MCP へ集約する。
- `agent-vm` への配布対象から外す。また hook アダプタは、索引不在時に子プロセスを起動せず無出力で終了する。

### 決定しないこと

- OpenCode（`opencode.jsonc`）への MCP 登録とスキル自動同期の拡張は `docs/plans/agent-knowledge-followups.md` に送る。現行のハッシュ検証とトップレベル `mcp` 禁止制約との両立方針を別途決めるためである。
- 埋め込みベクトル検索や外部再ランクの導入は `docs/plans/agent-knowledge-followups.md` に送る。
- 複数マシン間の Vault 同期・競合解決運用は `docs/plans/agent-knowledge-followups.md` に送る。
- Notion への片方向書き出しは `docs/plans/agent-memory-sync.md` の後続課題として本決定には含めない。

## 却下した代替案

- **`agent-learnings` ストアへの混載**: リポジトリ単位の短命な罠と、長寿命でリンク・鮮度検証を要する設計知識ではライフサイクルと予算配分が衝突するため採らなかった。
- **外部クラウド Wiki やベクトル DB 正本**: 人間による Git 差分レビューやオフラインでの決定的な検索・鮮度分類が失われるため採らなかった。
- **エージェントからの直接ファイル編集許可**: 非定型編集によるフロントマター破壊や、`global/`・`retire` の境界逸脱を防げないため採らず、MCP ツールと人間 CLI に書込を集約した。

## Consequences

- 正本を純粋 Markdown としたため特定の検索基盤に縛られず、索引キャッシュの破損時にも再構築できる。
- Hook が渡す索引にはランダム nonce 境界を付け、注入量・タイムアウト・環境変数許可リスト・状態ファイル上限を固定したことで、プロンプトインジェクションと起動遅延を抑えられる。
- ゼロ外部依存の標準構成で Bun 実行と Node 互換を維持できる。一方、同義語検索や OpenCode 再構成、複数端末の同期は見直し契機になる。

## References

- `docs/plans/agent-memory-sync.md`
- `docs/plans/agent-knowledge-followups.md`
- `docs/decisions/0032-agent-learnings-store.md`
- `docs/decisions/0101-antigravity-standalone-approval.md`
