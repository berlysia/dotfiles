# yomiyasu の作り直しで残った Document Workflow の気がかり

yomiyasu の作り直し（PR berlysia/dotfiles-archive#870、berlysia/dotfiles-archive#873 と quipu の `ad6739d`）では、親のセッションが spec と plan-1〜7 を承認し、子のセッションが別の worktree で実装した。
その途中で、Document Workflow の hook と、承認の記録と文書の hash が揃わないときに書き込みを止めるゲートについて、気になる挙動が 3 つ見えた。
どれも再現できていない、または意図どおりの動作の可能性を除けていないので、dotfiles-feedback には送っていない。
この文書は、再現の手がかりを残すための残件である。片付いた節は消し、空になったらこのファイルを消す。

## tripwire の git status が symlink で失敗したという報告

提案・未決。

- 内容: quipu の子のセッションが、自分の wfDir で tripwire の `git status` が「beyond a symbolic link」で失敗したと報告した。tripwire は、ゲートが閉じている間に計画の外への書き込みを見つける `workflow-bash-sync.ts` の検査である。quipu の `.tmp` は、共有の一時フォルダ（`~/.local/state/shared-tmp/quipu-…`）を指す symlink になっている。
- 分かっていること: 2026-11-28 に、tripwire と同じ引数（`git --no-optional-locks -C <cwd> -c core.fsmonitor= status --porcelain=v1 -z -uall`）を quipu の root で流すと成功した。`.tmp` の下を cwd にすると、出たのは「not a git repository」で、報告と同じ文言は出なかった。報告されたときの cwd は記録が残っていない。
- 再開する条件: 同じ文言で tripwire が止まり、`.tripwire-disabled` に理由が書かれた例が出たとき。そのときの cwd と `.tripwire-disabled` の中身を控えてから dotfiles-feedback で送る。

## 旧形式の承認行がゲートで ✗ になるときに理由が出ない

提案・未決。

- 内容: commit `1ee67ff56` から、approvals.log の plan の行には、承認したときの spec の hash が要るようになった。それより前の形式の行は、`workflow-cli status` で `✗ approval` と表示された。ただ、表示には形式が古いことも、承認し直せば通ることも書かれていなかった。
- 分かっていること: ✗ にすること自体は、新しいゲートの意図どおりである。今回は利用者が plan-1〜6 を承認し直して通した。旧形式の行はもう手元に残っていないので、表示の文言は再現できていない。
- 再開する条件: 別の作業で旧形式の承認行が残っているリポジトリを見つけたとき。`workflow-cli status` の出力を控え、理由が出ていなければ dotfiles-feedback で送る。

## approvals.log を子の wfDir にコピーし直せない

提案・未決。

- 内容: 親のセッションが子の wfDir へ approvals.log をコピーするとき、宛先に approvals.log が無い 1 回目は通るが、2 回目以降はガードが拒否した。そのため、親で承認し直した plan を子へ伝えるには、利用者が子のセッションで `approve plan-N.md` と入力するしかなかった。
- 分かっていること: approvals.log は approval hook だけが書ける決まりなので、コピーし直しを拒否するのは承認の記録を守るための意図どおりの動作と見ている。困るのは、親と子で承認を 2 回入力する手間だけである。
- 再開する条件: 親子に分けた Document Workflow で、承認を何度も入力し直す手間が繰り返し出たとき。子が親の approvals.log を読む仕組みなど、コピーせずに済む方法を検討する。
