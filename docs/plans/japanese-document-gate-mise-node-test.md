# japanese-document-gate の「Codex writable roots」テストが手元で落ちる

対象は `home/dot_claude/hooks/tests/unit/japanese-document-gate.test.ts` のテストである。describe「Codex writable roots and japanese-check state setup」のうち、次の 2 件が落ちる。

- 「creates a private state directory and leaves its contents on rerun」
- 「moves legacy records into an absolute XDG state directory and is retryable」

2026-11-21 に、master（907e809b2）と completion-gate の修正ブランチの両方で、同じ 2 件が落ちることを確かめた。assertion の中身は `mise ERROR node is not a mise bin. Perhaps you need to install it first.` である。テストの起動した子プロセスは、mise の shim から node を解決できていない。

まだやっていないこと:

- 子プロセスに渡す PATH と HOME を読み、原因がどちらにあるかを確かめる。候補は 2 つで、mise の shim の側か、テストによる HOME の差し替えの側である。
- CI でも落ちるかを確かめる。CI は請求の問題で止まっていて、まだ見られていない。
