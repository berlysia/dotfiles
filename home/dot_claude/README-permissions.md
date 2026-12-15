# Claude Code 権限設定ガイド

## ファイル構成

- `.settings.permissions.json`: グローバル権限設定（chezmoi が `~/.claude/settings.json` の `permissions` へ統合）
- `.claude/settings.json`: 各プロジェクトの `.claude/` に置くプロジェクト固有設定

## セキュリティモデル

ファイルアクセスは `hooks/implementations/file-access-guard.ts`（PreToolUse）が次の順序で判定し、最初に一致した結果を採用する。

1. **リポジトリ内**: 常に許可
2. **OS の一時ディレクトリとセッションの workflow dir**: 許可（システムディレクトリの拒否より先に判定する）
3. **システムディレクトリ**（`/etc`、`/usr`、`/var` 等）: 常に拒否（`allow` パターンでも上書き不可）
4. **安全なパス**（`~/.claude`、`/var/tmp`）: 常に許可
5. **`additionalDirectories` 内**:
   - 読み取り系（Read / LS / Glob / Grep / NotebookRead）: 自動許可
   - 書き込み系（Edit / Write / MultiEdit / NotebookEdit）: `permissions.allow` が必要
6. **明示的許可**: `permissions.allow` と一致すれば許可
7. **dotfiles リポジトリ**: chezmoi 管理対象への書き込みは source 側の編集へ誘導して拒否し、読み取りは許可
8. **その他**: 上記のいずれにも該当しない場合は拒否

シンボリックリンクは指定パスと物理パスの双方で判定する。`allow` パターン自体は物理パスへ解決しない。別途 `hooks/implementations/permission-auto-approve.ts`（PermissionRequest）が静的ルールで自動承認を行う。詳細は `hooks/README.md` を参照する。

### プロジェクト設定の例と動作

```json
{
  "additionalDirectories": ["../shared-lib", "~/workspace/docs"],
  "permissions": {
    "allow": ["Edit(../shared-lib/**)", "Read(~/.config/myapp/**)"]
  }
}
```

- `Read(../shared-lib/file.txt)`: `additionalDirectories` 内の読み取りのため自動許可
- `Edit(../shared-lib/file.txt)` / `Write(../shared-lib/file.txt)`: `Edit(../shared-lib/**)` に一致するため許可
- `Edit(~/workspace/docs/file.md)`: `additionalDirectories` 内だが明示的許可が無いため拒否
- `Read(/etc/passwd)`: システムディレクトリのため常に拒否

## パターン記法

### フック独自のパス解決

フックは `Tool(...)` の括弧内を次の基準で解決してから対象パスと比較する（`hooks/lib/path-utils.ts` の `resolvePathPattern`）。比較時は対象パスも同形式へ正規化し、セグメント単位で照合する。`..` や `//` で `allow` を広げたり `deny` を回避したりすることはできない。`!` で始まるパターンは何も許可しない。

| 括弧内の表記           | 基準                                                 |
| ---------------------- | ---------------------------------------------------- |
| `//path`               | ファイルシステムのルート                             |
| `/path`                | そのルールを定義した settings ファイルのディレクトリ |
| `~/path`               | ホームディレクトリ                                   |
| `./path` またはその他  | cwd                                                  |
| 名前のみ（`*.env` 等） | cwd 配下の任意の深さ                                 |
| `..` を含む表記        | `allow` は不許可、`deny` は畳んだパスを保護          |

### スコープ例とツール対応

| パターン例             | 基準                      | 用途                         |
| ---------------------- | ------------------------- | ---------------------------- |
| `Read(./**)`           | `/current/cwd/**`         | 現在のプロジェクト内のみ許可 |
| `Read(~/workspace/**)` | `/home/user/workspace/**` | workspace 配下を許可         |
| `Read(//tmp/**)`       | `/tmp/**`                 | 絶対パスで `/tmp` 配下を許可 |

権限はカテゴリ単位で解決される。`Edit(...)` は Edit / Write / MultiEdit / NotebookEdit をカバーする。`Read(...)` は Read / Glob / Grep / LS / NotebookRead をカバーする。ツール名固有のパスルール（`Write(...)` や `Glob(...)`）は Claude Code 本体で無視されるため機能しない。Grep の `path` パラメータは検索スコープであり、ファイルパスとは異なる。

### 運用上の注意

- `Read` や `Read(**)` のような全域許可は使わない。既定はプロジェクトスコープ（`./**`）とし、外部パスを使う場合だけ `~/workspace/**` や個別ディレクトリを許可する。
- 意図どおりに動作しないときは、`permissions.allow` の一致、`additionalDirectories` のパス解決、および明示的拒否ルールの不足を確認する。
