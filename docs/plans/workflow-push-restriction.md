# 全 branch の workflow への push を人間だけに限る

## 背景

delivery-policy の merge 判定では、`integration_id` のない必須 context を check run でも Bot が付与した commit status でも満たせる。agent は SSH 経由の push で別 branch に `statuses: write`（または `checks: write`）権限を持つ workflow を配置できる。この workflow は github-actions 名義で任意の sha へ同名の status や check run を付与できるため、必須 context を偽装できる。PR の diff に対する保護パス（`.github/`）は別 branch への push を検知しない。

## 決めること

- ruleset の「Restrict file paths」で全 branch の `.github/workflows/**` 変更を禁止し、bypass を人間のみに限定するか。
- あわせて、Actions の「Require approval for all outside collaborators」などの承認設定を有効にするか。
- 代替案として、必須 context を check run に統一して `integration_id` を github-actions（15368）へ固定するか。ただし固定しても、github-actions 名義の workflow から同名で作成できる問題は残る。

## 出どころ

ADR-0046 の Amendments（2026-10-25）に記載された受け入れ済み限界の 1 点目である。
