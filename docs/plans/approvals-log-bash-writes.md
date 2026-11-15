# approvals.log への Bash の書き込みを止める

Document Workflow の承認の台帳 `approvals.log` は、Write/Edit/MultiEdit の書き込みを `document-workflow-guard` の `judgeApprovalWrite` が拒否する。Bash による書き込み（`echo ... >> <wfDir>/approvals.log` など）は止めていない。Bash の書き込み先の判定は workflow の Scope に照らすだけで、台帳に固有の規則が無い。

テストの実行結果の記録 `test-evidence.log` も、同じ水準で守っている。Write/Edit/MultiEdit は拒否し、Bash は止めていない。このログは、実行層の文書の stamp の前提になる。Bash で行を書けば、テストを流さずに stamp を通せる。利用者は 2026-11-15 に、このログの Bash の扱いを、この残件でほかの台帳とまとめて決めると決めた。

delivery-policy の台帳（ADR-0046）では、台帳の dir のパスを含む Bash を拒否する規則を入れた。同じ規則を `approvals.log`、`delegation-uses.log`、`test-evidence.log` にも当てるかを決める。

- 当てる場合: `<projectRoot>/.tmp/sessions/` の下の台帳のファイル名を含む Bash を拒否する。workflow-cli と workflow-test-evidence が書くので、この 2 つのコマンドは通す形にする。`cat` や `grep` で台帳を読む Bash も拒否されるようになるので、読むための経路（`workflow-cli status` など）で足りるかを先に確かめる。
- 当てない場合: その理由（承認の偽造で得られるのは実装の着手だけ、など）を ADR-0023 の経緯に書く。
