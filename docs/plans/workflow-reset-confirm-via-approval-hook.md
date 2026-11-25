# workflow-cli reset の確認を、承認と同じ仕組みに載せる

## 今の形（2026-10-21 に観察）

- `workflow-cli reset` は退避対象の一覧と confirm token を出力し、「after confirming with the user, run: workflow-cli reset --confirm <token>」と案内する
- ユーザーへの確認はモデルの責務であり、モデルが AskUserQuestion で確認し、回答を見て自身で `--confirm <token>` を実行する
- token は出力に含まれているため、モデルがユーザーへ確認せずに実行しても機構側では阻止しない（確認はプロンプト指示の遵守のみに依存している）

## 承認の形

- `workflow-cli ask-approval` が質問を出力し、ユーザーの回答を `approval-answer-recorder` hook が `approvals.log` に記録する。モデルは `answers` を注入できず、承認行も書き込めない（guard が deny する）

## やりたいこと

reset の確認についても、ユーザーの回答を hook が記録し、`--confirm` はその記録が存在する場合のみ通過する仕組みにする。例として、`workflow-cli ask-reset` の質問への回答時に hook が token を記録する方式が考えられる。

## 決めること

- 記録の保存先（`approvals.log` と同一台帳にするか分離するか）と有効期限（token 発行後に wfDir が変化したら無効化するか）
- 会話で「reset して」と入力された場合を、承認の `approve` と同様に記録対象とするか
- ADR-0037（workflow-cli reset）の Amendments に追記するか、新規 ADR を作成するか
