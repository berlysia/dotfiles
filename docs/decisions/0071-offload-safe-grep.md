# ADR-0071: OpenCode の委譲先の検索を、読み取り禁止を守る専用のツールにする

OpenCode の委譲先 agent には組み込みの grep を使用させず、読み取り禁止を遵守する専用の検索ツール `safe_grep` のみを使用させる。

## Status

accepted (2026-11-05)

superseded by ADR-0103 (2026-12-02)

## Context

新規にした理由: この決定は、Go Luna を reviewer にする設計（session 3236bb51 の spec の K3）の一部として導入された。reviewer の仕組みは ADR-0070 で除外したが、検索ツールは kimi や DeepSeek への委譲でも使用し続けるため、この決定のみを独立して残す。

OpenCode の組み込み grep は、opencode の読み取り禁止（read の deny）を経由せずにファイル内容を返す。委譲先 agent に組み込み grep を許可すると、read では読めない秘密情報ファイルの内容が検索結果として外部モデルへ送信される。

一方で、検索手段がないと、委譲先はファイルを 1 つずつ read で開くしかなく、調査や実装の委譲が進めにくい。

## Decision

- **K1: 検索は専用ツール `safe_grep` とし、組み込み grep は deny する。**
  - 名前は組み込みの `grep` と分ける。同名にすると組み込みを置換し、`grep: deny` と一緒に停止するためである。
  - `safe_grep` は read で読める範囲のみを検索する。参照可能範囲は read と同一であり、拡大しない。
  - `external-ok` の委譲先でも使用できる。
- **K2: 読み取り禁止一覧と秘密情報のパターンはツールに埋め込む。**
  - 一覧の元データは `home/dot_local/share/delegation/exposure-rules.json` である。
  - `bun run build:safe-grep` がその一覧からツールファイルを生成する。ツールファイルは手動で編集しない。
  - 閉じ込め検証（`git show 636454ffa:tests/opencode-containment.mjs`）がツールの中身を含めて検証する。

### 決定しないこと

hard link やファイル名に表れない秘密情報を検索がどこまで防げるかは、ここでは決定しない。防げない範囲は後述の Consequences に記載する。

## 却下した代替案

- **`private-ok` の委譲先にのみ組み込み grep を許可し、入口の検査を拡張する。** 入口の検査はファイル名とパターンで秘密情報を検出するため、名前に表れない秘密情報を網羅できない。検査漏れがそのまま外部送信につながる。

## Consequences

- 検索ツールは自前実装のため、読み取り禁止の判定（パス正規化、symlink、大文字・小文字）を誤ると参照可能範囲が read より広がる。閉じ込め検証とテストで検証する。
- 当初は chezmoi が `~/.config/opencode/tools/safe_grep.ts` に配置した。opencode v2 で plugin 形式へ移行し、現在は `~/.config/opencode/plugins/safe_grep.ts` に配置している（commit c954cf04）。
