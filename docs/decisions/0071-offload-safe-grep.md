# ADR-0071: OpenCode の委譲先の検索を、読み取り禁止を守る専用のツールにする

OpenCode の委譲先の agent には、組み込みの grep を使わせず、読み取り禁止を守る専用の検索ツール `safe_grep` だけを使わせる。

## Status

accepted (2026-11-05)

## Context

新規にした理由: この決定は、Go Luna を reviewer にする設計（session 3236bb51 の spec の K3）の一部として入った。reviewer の仕組みは ADR-0070 で外したが、検索ツールは kimi や DeepSeek への委譲でも使い続けるので、この決定だけを別に残す。

OpenCode の組み込みの grep は、opencode の読み取り禁止（read の deny）を通らずにファイルの中身を返す。委譲先の agent に組み込みの grep を許すと、read では読めない秘密のファイルの中身が、検索の結果として外部のモデルへ送られる。

一方で、検索が無いと、委譲先はファイルを 1 つずつ read で開くしかなく、調査や実装の委譲が進めにくい。

## Decision

- **K1: 検索は専用のツール `safe_grep` にし、組み込みの grep は deny する。**
  - 名前は組み込みの `grep` と別にする。同じ名前にすると組み込みを置き換え、`grep: deny` と一緒に止まるためである。
  - `safe_grep` は、read で読める範囲だけを検索する。見える範囲は read と同じで、増えない。
  - external-ok の委譲先でも使える。
- **K2: 読み取り禁止の一覧と秘密の形は、ツールに埋め込む。**
  - 一覧の元は `home/dot_local/share/delegation/exposure-rules.json` である。
  - `bun run build:safe-grep` が、その一覧からツールのファイルを作る。ツールのファイルは手で書き換えない。
  - 閉じ込めの確認（`tests/opencode-containment.mjs`）が、ツールの中身を含めて確かめる。

### 決定しないこと

hard link や、名前に表れない秘密を、検索がどこまで防げるかは、ここでは決めない。防げない範囲は、下の Consequences に書く。

## 却下した代替案

- **private-ok の委譲先にだけ組み込みの grep を許し、入口の検査を広げる。** 入口の検査はファイルの名前と形で秘密を見つけるので、名前に表れない秘密を網羅できない。検査の漏れが、そのまま外部への送信になる。

## Consequences

- 検索ツールは自前のコードなので、読み取り禁止の判定（パスの正規化、symlink、大文字と小文字）を誤ると、見える範囲が read より広がる。閉じ込めの確認とテストで確かめる。
- 当初は chezmoi が `~/.config/opencode/tools/safe_grep.ts` に置いた。opencode v2 で plugin の形に移し、今は `~/.config/opencode/plugins/safe_grep.ts` に置く（commit c954cf04）。
