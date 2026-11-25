# Claude Code 権限設定ガイド

## ファイル構成

- `.settings.permissions.json` - グローバル権限設定（chezmoi 管理。`~/.claude/settings.json` の `permissions` に統合される）
- `.claude/settings.json` - プロジェクト固有設定（各プロジェクトの `.claude/` ディレクトリ内）

## セキュリティモデル

ファイルアクセスは `hooks/implementations/file-access-guard.ts`（PreToolUse）が以下の順序で判定し、最初に一致した結果を採用する。

1. **リポジトリ内** → 常に許可
2. **OS の一時ディレクトリ・セッションの workflow dir** → 許可（システムディレクトリの拒否より先に判定する）
3. **システムディレクトリ**（`/etc`、`/usr`、`/var` 等） → 常に拒否（`allow` パターンでも上書き不可）
4. **安全なパス**（`~/.claude`、`/var/tmp`） → 常に許可
5. **`additionalDirectories` 内**:
   - 読み取り系（Read/LS/Glob/Grep/NotebookRead） → 自動許可
   - 書き込み系（Edit/Write/MultiEdit/NotebookEdit） → `permissions.allow` が必要
6. **明示的許可** → `permissions.allow` にマッチする場合に許可
7. **dotfiles リポジトリ** → chezmoi 管理対象ファイルへの書き込みは source 側の編集へ誘導して拒否、読み取りは許可
8. 上記のいずれにも該当しない場合は拒否

シンボリックリンクは指定されたパスと物理パスの双方で判定する。`allow` パターン自体は物理パスへ解決しない。

別途 `hooks/implementations/permission-auto-approve.ts`（PermissionRequest）が、読み取り専用ツールやプロジェクト内の編集などを静的ルールで自動承認する。詳細は `hooks/README.md` を参照する。

### 設定例

#### プロジェクト設定（`.claude/settings.json`）

```json
{
  "additionalDirectories": ["../shared-lib", "~/workspace/docs"],
  "permissions": {
    "allow": [
      "Edit(../shared-lib/**)",
      "Write(../shared-lib/**)",
      "Read(~/.config/myapp/**)"
    ]
  }
}
```

#### 動作例

- `Read(../shared-lib/file.txt)` → ✅ `additionalDirectories` 内の Read は自動許可
- `Edit(../shared-lib/file.txt)` → ✅ `permissions.allow` にマッチ
- `Edit(~/workspace/docs/file.md)` → ❌ `additionalDirectories` 内だが明示的許可なし
- `Read(/etc/passwd)` → ❌ システムディレクトリは常に拒否

## パターン記法の詳細

### フック独自のパス解決

フックは `Tool(...)` の括弧内を以下の基準で解決してから対象パスと比較する（`hooks/lib/path-utils.ts` の `resolvePathPattern`）。

| 括弧内の表記             | 基準                                                                      |
| ------------------------ | ------------------------------------------------------------------------- |
| `//path`                 | ファイルシステムのルート                                                  |
| `/path`                  | そのルールを定義した settings ファイルが存在するディレクトリ              |
| `~/path`                 | ホームディレクトリ                                                        |
| `./path` またはその他    | cwd                                                                       |
| 名前のみ（`*.env` など） | cwd 配下の任意の深さ                                                      |
| `..` を含む              | `allow` は何も許可しない。`deny` は畳んだパスを文字どおりのパスとして保護 |

比較時は対象パスも同形式へ正規化し、セグメント単位で照合する。`..` や `//` を使って `allow` 範囲を広げたり `deny` を回避したりすることはできない。`!` で始まるパターンは何も許可しない。

### パターンのスコープ制御

| パターン例             | 基準                      | マッチング動作                     | 用途                     |
| ---------------------- | ------------------------- | ---------------------------------- | ------------------------ |
| `Read(./**)`           | `/current/cwd/**`         | **現在のプロジェクト内のみ**マッチ | プロジェクトスコープ制限 |
| `Read(~/workspace/**)` | `/home/user/workspace/**` | workspace 配下のみマッチ           | workspace 全体許可       |
| `Read(//tmp/**)`       | `/tmp/**`                 | `/tmp` 配下のみマッチ              | 絶対パスでの指定         |

### ツールごとの違い

Claude Code の権限はツール単位ではなくカテゴリ単位で解決される。フックもこれに合わせ、以下のルールがカバーするツール群を同一扱いとする。

| ルールの記法 | カバーするツール                        |
| ------------ | --------------------------------------- |
| `Edit(...)`  | Edit / Write / MultiEdit / NotebookEdit |
| `Read(...)`  | Read / Glob / Grep / LS / NotebookRead  |

ツール名固有のパスルール（`Write(...)` や `Glob(...)`）は Claude Code 本体側で無視されるため機能しない。Grep のパスパラメータは検索スコープ（`path`）であり、ファイルパスではない。

```json
{
  "allow": [
    "Read(./**)", // 現在のプロジェクト内の読み取り・検索
    "Edit(./**)", // 現在のプロジェクト内のファイル編集
    "Edit(~/workspace/**)" // workspace 内のファイル編集
  ]
}
```

### 注意事項

⚠️ **フック独自の記法**: `./` プレフィックスの扱いはフックの解決ルール（上表）に従う。

❌ **非推奨**: `Read` や `Read(**)` のようなツール名のみ・ワイルドカードのみのパターンは全パス許可となり危険である。

### 設計原則：最小権限

1. **デフォルトはプロジェクトスコープ**: `./**`
2. **必要に応じて workspace スコープ**: `~/workspace/**`
3. **特定ディレクトリのみ**: 個別に指定
4. **全域許可は禁止**: セキュリティリスクが高い

## 設定のベストプラクティス

1. **最小権限の原則**: 必要最小限の権限のみを許可する
2. **明示的設定**: 暗黙的な許可より明示的な設定を優先する
3. **プロジェクト固有**: グローバル設定よりプロジェクト固有設定を活用する
4. **定期的な見直し**: 不要になった権限は削除する
5. **スコープ制限**: `./` や `~/workspace/` を活用してスコープを絞る

## トラブルシューティング

- アクセス拒否される場合: `permissions.allow` に適切なパターンが設定されているか確認する
- `additionalDirectories` が効かない場合: パス解決が意図どおり行われているか確認する
- 予期しない許可が発生する場合: システムディレクトリ以外に明示的拒否ルールが漏れていないか確認する
