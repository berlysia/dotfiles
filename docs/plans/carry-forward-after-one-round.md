# レビューを 1 round にした後に、役目が無くなった処理を片付ける

ADR-0090 で、計画レビューは 1 文書 1 round になり、`workflow-cli stamp` が受け付ける verdict は pass だけになった。次の処理は、新しい文書では働かなくなった。動いて害は無いので、ADR-0090 の変更では消していない。

- `plan-review-automation` の prescribed-fix carry-forward（`canCarryForwardVerdict` と `findNeedsWorkBaselineDesignHash`）。直近の needs-work の marker と design-hash を比べて、レビューの案内を出さない。新しい needs-work の marker は書かれないので、比べる相手が現れない。
- `document-hash.test.ts` の「reference skill states the 3-condition AND and no-skip fallback」。reference skill に `prescribed-fix` の語があることを要求している。上の処理を消すときに、一緒に消す。
- reference skill の「prescribed-fix carry-forward（案内の抑止）」の節。

## 次にやること

変更の前に needs-work で stamp された文書が、手元の workflow dir に残っていないことを確かめる（workflow dir は 7 日で消える）。残っていなければ、上の 3 つを 1 つの変更で消す。
