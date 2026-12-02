---
name: model-offloading
description: Claude Code または Codex で、大量の読み取りや定型実装の委譲先を選び、起動と採否を記録するときに使う。設計判断や少量の確認だけの作業には使わない。
read-before:
  - "Bash(delegation offload)"
  - "Bash(delegation launch)"
  - "Bash(codex exec)"
---

# Model Offloading Rules (plan big, execute small)

参考: [claude-cookbooks: Coordinator pattern — big models for planning, small models for execution](https://github.com/anthropics/claude-cookbooks/blob/main/managed_agents/CMA_plan_big_execute_small.ipynb)

## 原則

エージェント作業の大半は「少量の計画・判断」と「大量の機械的な読み取り・実行」に分解できる。高位モデル（メインループ）は計画・判断・統合に専念し、**トークン量の多い生データ（大量のファイル・ログ・Web ページ・テスト出力）を自身のコンテキストに直接通さない**。下位モデルの並列 subagent に読ませ、蒸留した結果だけを受け取る。コスト削減の本質はモデル単価の差 × 読み取りの排除であり、cookbook の計測では同一の検証水準で約 2.5x 安く 3x 速い（入力トークンの 84-98% がワーカー料金）。

## 適用条件

Claude Code ではメインループが **Opus 以上**（Opus / Fable / Mythos-class）のとき、Codex では委譲を行うときに適用する。判定は利用中の harness とシステムプロンプトの model 表記による。subagent はモデルを継承する場合があるため、委譲の入口でモデルを指定できるなら route が選んだ値を明示する。

## オフロード先の選択

まず harness に合う `delegation route --harness <claude|codex> --kind <種類> --size <S|M|L>` を実行する。`--harness` を省くと `CODEX_THREAD_ID` のある環境は Codex、それ以外は Claude と判定する。比較基準・既定・失敗先は呼び出し元の harness に対応する。外部の委譲先も含め、候補は route が選ぶ。

**Claude Code**: Agent tool の `model` / Workflow `agent()` の `opts.model` は、route が Claude 内の委譲を選んだときに次のテーブルで指定する。

| メインループ | 探索・定型実装・ドキュメント | 軽量スイープ・列挙 | 高難度の委譲（深いデバッグ・レビュー fan-out） |
| ------------ | ---------------------------- | ------------------ | ---------------------------------------------- |
| Fable        | sonnet                       | haiku              | opus                                           |
| Opus         | sonnet                       | haiku              | メインループで直接                             |
| Sonnet       | （対象外、必要なら haiku）   | haiku              | メインループで直接                             |

Claude 内で迷ったら sonnet とする。sonnet の結果が明らかに力不足だった場合のみ 1 tier 上げ直す。

**Codex**: route の基準は `codex-luna-max` である。Sonnet の記録を比較基準に混ぜず、Sonnet を既定や失敗先にしない。Codex の推奨は、利用できる `collaboration.spawn_agent` の `model` と `reasoning_effort` に指定して渡す。モデルを変えるときは `fork_turns: "none"` とし、必要な情報を依頼へ書く。利用中のツールで指定できないモデルや effort は推測で置き換えず、CLI 経路を使うかメインループで継続する。CLI 経路と Go の起動方法は下記に示す。Claude の Agent、haiku、`run_in_background` は Codex の前提にしない。

### 委譲先の決め方と記録（delegation CLI）

テーブルは Claude 内の選択にだけ使う。Claude の外の Codex と OpenCode、Codex 内の委譲は、`delegation route` の推奨か試す候補に従う。

1. 委譲の前に `delegation route` を 1 回実行し、仕事の種類と規模を渡す（引数は `delegation --help`）。route は、その種類と規模での組ごとの利用率・無修正採用率と件数を示し、推奨の委譲先を理由つきで返す。推奨に従う。route 自体が 0 以外で終わったら、Claude Code は sonnet、Codex はメインループで継続する。
   - 無料モデル（ルール 0）と、比較条件を満たす記録で利用率が高い委譲先（ルール 1）で推奨が決まらないとき、route はルール 2 で選ぶ。ルール 2 は、比較条件を満たす記録で利用率が低い委譲先と、5 時間枠が under・absent のどちらでもない provider を除外する。週枠が exhausted・unknown・unmetered の provider も除外する。残りから、週枠の遅れが最も大きい委譲先を勧める。
   - 利用率は adopted と patched の合計の割合であり、品質の点数ではない。無修正採用率、欠陥の帰属、手直し、時間の欠測を分けて読む。実績比較には、候補と比較基準の両方で 5 件以上・記録漏れ 30% 以下・採否が既知という条件がある。条件を満たさない場合は表示された理由を読み、能力不足と決めつけない。記録漏れの割合は種類と規模をまたいだ組全体の値である。
   - 5 時間枠の absent は、取得できた情報からその枠がないと判断した状態である。取得失敗を示す unknown と区別し、absent のリセットは待たない。週枠の上限や provider の拒否は別に判定する。
   - 遅れは、週の経過割合から使用割合を引いた値（pt）である。遅れの差が 5pt 以内の順位も route の出力に従う。
   - 実績のない委譲先を勧めるときは、`失敗時:` の行に実績のある次点を示す。
2. 推奨が `待機` なら委譲しない。使用枠が `unknown` または取得失敗の注意が出ているときは、先に取得の問題を調べる。
   - `ai-usage claude codex sarashina opencode-go --summary` で原因を確認する。sandbox の権限制限で取得できない場合は、実行ツールの権限要求を使って同じ取得コマンドを再実行する。
   - 認証や権限の問題を解消できたら、同じ条件で route を引き直す。取得できないことを使用枠の上限到達とみなさない。
   - 推奨が `待機` のままなら、リセット時刻が出ていれば伝える。時刻不明ならその旨を伝える。待つか、メインループで続けるかをユーザーに決めてもらう。
3. 委譲が失敗したら、route を引き直して次点へ渡す。失敗は次の 3 つである: 起動できない（入口の拒否、起動エラー）、結果を返さずに終わる（異常終了、時間切れ）、結果を採用しない（`delegation record` で redone か discarded にするもの）。
   - レート制限か provider の拒否で失敗したら、`delegation route --exclude <provider>` で引き直す。たとえば Luna max が Codex に拒否されたら、`--exclude codex` を付ける。無料モデルの拒否では、委譲先名（`opencode-free-glm` など）で除外する。
   - それ以外の失敗では、失敗した委譲先名（`codex-luna-max`、`codex-terra` など）を `--exclude` に渡して引き直す。
   - 最初の推奨に付いていた `失敗時:` の行は使わない。引き直す前の枠の状態で選んだ次点だからである。
   - 引き直した `推奨:` に渡す。その推奨に `失敗時:` の行が付いていても（実績のない推奨）、推奨の委譲先を起動する。起動しなければ実績が増えないためである。それが失敗したら、`失敗時:` の委譲先に 1 回だけ渡す。
   - 引き直した `推奨:` か、渡す先の `失敗時:` が `待機` なら、委譲せずに手順 2 に従う。
   - 次点も失敗したら、メインループが自身で行う。
   - 委譲先が `blocked` か `partial` で終わり、原因が同じ harness に共通する実行環境の制約なら、失敗に数えず次点へも移さない。
     例には sandbox の EPERM やプロセス起動・listen の拒否がある。
     承認後または Workflow 外なら `codex exec resume` で同じ session を再開する。
     sandbox で動かない検査は書くだけにし、メインループが外で実行すると伝える。
     次点へ移すと同じ箇所で停止し、読み直しの費用も払うためである。
   - 例外: 手順 4 の試す effort で起動して Codex が effort の値を拒んだら、`--exclude` も route の引き直しもしない。拒否されたのは effort の値であり、委譲先ではないためである。同じ委譲先を、`推奨:` の行の起動コマンドで起動し直す。拒否された起動に delegation ID があれば、`delegation lapse <id>` で閉じる。lapse の行は kind と size を持たないため、試す effort の件数に入らない。同じ作業のうちに、`destinations.ts` の `effortTrials` からその値を削除する変更を、作業とは別の小さな PR で出す。PR が merge されて apply されるまでは、別のセッションが同じ値を試して拒否されうるが、その費用は起動 1 回分と lapse 1 行なので受け入れる。
4. 「試す候補」が示されたら、急がない小さな委譲をその候補に渡してよい。記録の少ない委譲先の評価を増やすための枠である。
   - `試す effort:` の行が示されたら、その委譲に行の起動コマンドを使ってよい。起動コマンドは、推奨の委譲先の effort だけを下げたものである。現行より低い effort の記録を集め、手順 7 でユーザーが effort を下げるかを決めるための枠である。
   - kind が review のときは、使う条件を次の 2 つとする: Document Workflow の round でその回に起動する reviewer が 2 名以上いること、`scope-justification-reviewer` がその中にいること。使うのはその 1 名にだけである。
   - 前の round で pass して引き継がれた reviewer はカウントしない。reviewer が 1 名だけの review では、見落としを拾う人がいないため使わない。
   - 依頼の `model:` は `推奨:` の行から、`effort:` は `試す effort:` の行から取る。残りの reviewer は `推奨:` の行の effort で起動する。
5. 結果を検証して採否を決めたら `delegation record` で記録する。Claude Code は `delegation-budget` Mod の通知、Codex の Go 委譲は `delegation offload` が返す ID を使う。Codex の native subagent に pending がなければ、実際に使った model/effort を `record --manual --harness codex-cli` に渡す。Workflow の reviewer 実行台帳と、採否の delegation 台帳は別物であるため、`workflow-cli sync` だけでは採否を記録したことにならない。メインループ自身の判断の誤りは委譲先の欠陥にせず、note に書く。
6. 後から委譲の結果に欠陥が見つかったら、`delegation amend` で記録する。
   - 発見者は `delegation amend <id> --later-defect <main|user|reviewer|ci|other>` に書く。原因の帰属は `--attribution <delegate|main|unknown>` で別に指定する。メインループが見つけた委譲先の欠陥なら、発見者は main、帰属は delegate である。帰属を判断できなければ unknown とし、省略した値と旧記録も unknown として扱う。
   - 採否を訂正するときは、別の呼び出しで `delegation amend <id> --verdict <adopted|patched|redone|discarded> --reason <理由>` を実行する。欠陥の報告だけでは採否は変わらない。元の採否は残り、訂正を追記する。同じ実効採否への再指定は追記しない。
   - 作業に使わない比較・試験の委譲は、record か lapse の後に `delegation amend <id> --exclude comparison` で集計から除外する。誤って除外したら `--unexclude` で戻す。
   - exclude は委譲全体を集計から除外する。個別の欠陥報告を訂正・取り消す機能ではない。個別訂正は未対応であるため、誤報を消すために採否や所要時間まで除外しない。
7. route か record が振り返りを促したら `delegation review` を読み、閾値と既知のモデル ID の一覧を変えるべきかをユーザーに提案する。
   - `effort の見直しの条件に当たる` の行は、現行の effort と試した effort の記録がどちらも 5 件以上そろったことだけを示す。良し悪しは示さない。比較方法は cell の kind で分ける。
   - kind が review の cell: `delegation review` は組の行の下に役割ごとの小計を出す（invocation の `subagent:<name>` と `reviewer:<name>` を同じ役割として数え、どちらも無い旧行は「役割不明」）。試す effort を使うのは `scope-justification-reviewer` だけなので、その役割の小計で、現行の effort と試した effort を値ごと（max 対 high、max 対 xhigh）に比べる。両側が 5 件以上そろうまでは判断しない。他の reviewer の出力との突き合わせは、各 reviewer の担当の線引きで結果が変わり、現行の effort 側の基準も取れないため、判断の根拠にしない。後から見落としが確かめられたら、手順 6 で欠陥を記録し、`delegation amend <id> --verdict patched --reason <見落としの説明>` で採否も訂正する。
   - それ以外の kind の cell（impl×S など）: 比較する reviewer がいない。`delegation review` は同じ cell に、現行の effort と試した effort の組の行を出す。その行の数値（adopted 率、委譲先の欠陥、所要時間）を比較する。
   - 比較した結果、effort を下げてよいと判断したら、`destinations.ts` の effort を書き換える変更をユーザーに提案する。route は effort を自動で選ばない。

外部の委譲先への渡し方は次のとおりである。commit は委譲せず、メインループが行う。

- **Codex CLI（GPT-6.1 Terra・GPT-6.1 Sol・GPT-6 Luna effort max）**: route では `codex Terra` 等と表示される。Sol は impl と mechanical にだけ出て、起動の形は Terra と同じである。Workflow reviewer は、リファレンススキルの harness 別の経路を使う。一般の委譲は `delegation launch` を標準として使う。
  - Document Workflow 未承認時、Claude Code の DW-16 は生 `codex` を拒否する。
    `--help`、`-h`、`--version`、`-V` の単体参照は許可する。
    調査には読み取り専用の `delegation launch` を使う。
    対象は Claude Code の `PreToolUse` が解析するコマンドに限る。
    Antigravity の `agy-workflow-guard.ts` と OS の実行制御には適用されない。
  - 起動は `delegation launch --model <model> --effort <effort> --brief-file <abs>` を使う。任意で `--dir <worktree>`・`--write | --in-place`・`--out <abs>` を添える。
  - `--write` を付けると、casm 既定の隔離 worktree ブランチへ書く。`--dir` を直接変えたい場合のみ、`--in-place` を使う。
  - `--brief-file` が `secretShapes` に一致する場合と、ルールを読み込めない場合は起動を拒否する。`HOME` とその祖先、HOME 内の隠しディレクトリも拒否するが、`.local/share/chezmoi` 以下は除く。
  - `secretFilePatterns` の検出結果は stderr に警告し、起動は続ける。`--read-only` と `--in-place` は symlink の参照先も調べ、`--write` は `git ls-files` で index と追跡済み symlink を調べる。警告は助言であり、OS の読み取りを隔離せず、環境変数の秘密情報も検査・除去しない。
  - `delegation` 記録のセッション ID は `CODEX_THREAD_ID`、`CLAUDE_CODE_SESSION_ID`、`ANTIGRAVITY_CONVERSATION_ID` の順に選ぶ。
  - 無指定は `--read-only` とする。`--board` の既定は `none` である。
  - 標準入力は自動で閉じる。また、対象が git worktree の最上位であるかも検証する。
  - Codex への書込み委譲には、全体テストと typecheck の禁止文を末尾に自動で足す。全体テストと typecheck は、呼び出し元が sandbox の外で実行する。
  - 長い返答には `--out` を使う。C2 の `lastOutputAt` に基づき、停滞警告と `casm cancel` 案内も出る。
  - 既定の `--timeout` は 1800 秒で、Claude Code の Bash ツール上限 600 秒を超える。長い処理は `run_in_background` で起動する。
  - 強制停止（`SIGKILL`）時は `finally` が走らない。そのため `launch-` の pending 行が 7 日後の `lapse stale` 回収になり得る。
  - `casm` が旧版で C2 の機能が欠けている場合は、更新を案内して終了する。その場合は `chezmoi apply --refresh-externals` で更新する。
  - sandbox の制約（`listen` や `EPERM` など）を受ける環境では、テスト実行が失敗し得る。その場合は編集だけ行わせ、検査はメインループが行う。
  - 書き込み委譲には `git-worktree-create` で作った worktree を使う。起動前に `git worktree list --porcelain` で登録先を確認し、`-C` に渡すパスの `realpath` が対象 worktree の最上位と一致することを確認する。
  - 配置場所の名前だけで書き込み可否を判断しない。実行環境がその worktree への書き込みを許可していることも確認する。
  - rescue（`codex:codex-rescue` の Agent か `/codex:rescue` スキル）は、route に従う委譲には使わない。rescue 経由の委譲は記録にモデルと effort が残らないため、route の比較に入らない。モデルを付けなければ Codex の設定ファイルの既定モデルで動き、effort に max も渡せない。行き詰まったときに別の視点を求める使い方は残る。
- **OpenCode Go と OpenCode の Sarashina**: route に従う委譲は、両 harness とも `delegation offload` から起動する。casm の OpenCode の worker（`casm spawn opencode`）は入口を通らず、OpenCode Go のモデルだけを受け、bash と Web を使える。送ってよい範囲は、呼び出し側が下の「外部へ送ってよいかの判断」の表の private-ok までで判断する。無料モデルと Sarashina は入口からだけ使う。`delegation offload` の手順は次のとおりである。
  1. brief を、作業ツリーの外（`mktemp -d` が出力したディレクトリ）にファイルで書く。自身が所有する通常のファイルにする。symlink は拒否される。秘密情報に見える文字列と、添付に見える `@` も拒否される。
     入口は、秘密情報を含みうるファイル（`.env`、鍵、credentials など）がある作業ツリーも拒否する。委譲は `git-worktree-create` で作った worktree から行う。
  2. `delegation offload --exposure <private-ok|external-ok> --model <model> --brief-file <brief の絶対パス>` を shell tool で起動する。`private-ok` は入口が認める OpenCode Go のモデルだけに渡せる。route が勧めた値をそのまま使う。起動の行に `--variant` があれば、その値も省かず渡す。DeepSeek の `--variant high` を省くと、記録の effort は `unknown` になり、DeepSeek の集計に入らない。作業ツリーを指すときは `--dir <絶対パス>`、plan を渡すときは `--plan <絶対パス>` を追加する。Sarashina の model は `sarashina/sarashina3.2-mini-thinking` である。`--dir` を省くと cwd が起動ディレクトリになる。起動ディレクトリは git の作業ツリーの最上位でなければならない。書き込ませるときだけ `--write` を付ける。
  3. 入口が起動を拒否すると、終了コード 1 で理由が stderr に出る。opencode の設定と保存済み認証を確認した記録（`verified.json`）がまだないうちは、どの委譲も拒否される。許可外 provider の保存済み認証で停止した場合も検査を緩めず、認証を勝手に削除せず、理由と復旧に必要な判断をユーザーへ返す。
  4. `--write` を付けた委譲が終わると、変更されたファイルのパスが stderr に出る。メインループが差分を全部読んでから、テストや hook を起動する。
  - OpenCode Go は、route の推奨か試す候補として出たら使う。自身のリポジトリで、顧客の作業でないことを確認したら、route に `--exposure private-ok` を渡して実行する。確認する例は、origin の所有者が自身であることと、brief に顧客名や契約の情報がないことである。実装・調査で route が勧めるモデルは `opencode-go/deepseek-v4.1-flash` であり、起動の行には `--variant high` が付く。private-ok で送れるのは Go の委譲先である。Go の使用量は公式 API から取得する。
  - Sarashina は、route の推奨か試す候補に出たときだけ使う。出るのは規模 S の委譲で、route を起動した場所のリポジトリが github.com の公開リポジトリのときに限る。鍵は `opencode auth login` で保存しておく（opencode.db に入る）。環境変数の `SARASHINA_API_KEY` は読まれない。brief に入れてよいのは、push 済みの tracked ファイルと公開の情報だけである。`.tmp/`、`.env`、未 commit の差分、他のリポジトリと会話の非公開の内容は入れない。入力は学習に使われうる。route が判定するのは起動した場所のリポジトリだけなので、brief の中身はメインループが絞る。

#### 外部へ送ってよいかの判断

OpenCode への委譲では、brief と agent が読んだ内容が提供側へ送られる。外部送信の可否は、agent が起動ディレクトリで読める範囲全体を対象に判断する。未 push の差分と未追跡のファイルも含む。送った内容は提供側に学習され、保持されるものとして判断する。

Document Workflow の外で `--exposure external-ok` を渡してよいのは、送られる範囲の全体と brief が、公開済みか公開してよいものだけのときである。`--exposure private-ok` を渡してよいのは、それに加えて自身の非公開までのときである。範囲は次の区分で判断する。

| 区分         | 例                                           | external-ok | private-ok |
| ------------ | -------------------------------------------- | ----------- | ---------- |
| 公開済み     | push 済みの公開リポジトリの tracked ファイル | よい        | よい       |
| 公開予定     | 公開リポジトリでこれから push する差分       | よい        | よい       |
| 自分の非公開 | 自分の private リポジトリ、未 commit の差分  | よくない    | よい       |
| 自分の非公開 | `.tmp/`、記憶と学び                          | よくない    | よい       |
| 他人の非公開 | 他人のリポジトリ、顧客の作業                 | よくない    | よくない   |
| 秘密情報     | `.env`                                       | よくない    | よくない   |

`.tmp/` と記憶と学びは agent の読み取り禁止に入っているため、agent は読めない。private-ok で渡せるのは、メインループが brief に書いた分だけである。

external-ok の brief は、承認された Task の本文と作業ツリーの中の内容だけで組む。research.md、ほかの workflow dir の文書、記憶と学び、`.env` の値は貼らない。private-ok の brief には、自身の作業の research.md、workflow dir の文書、記憶と学びも貼ってよい。`.env` の値はどちらでも貼らない。これは規約であり、仕組みでは防げない。

Document Workflow では、承認済み plan-N の Task の `**外部送信**:` 行を確認する。
その値が `可` のときだけ、`--exposure external-ok` か `--exposure private-ok` を渡せる。
`可` は公開範囲を区別しないため、private-ok で送る Task は `**外部送信**: 可 (private-ok)` と書き、承認する人がどちらで送るかを読めるようにする。
値はその行だけから読み、「ただし Task 2 は可」のような別の行や文は許可として扱わない。
`可` の Task を含む plan-N は委任で通らず、人間の承認が必要である。
送る範囲を公開済み・公開予定・非公開のどの区分とするかは、Document Workflow の外と同じテーブルで判断する。

OpenCode の委譲先 agent は、bash と組み込みの grep を使えない。検索には `safe_grep` を使える。テスト・型検査・lint・整形（以下、検査）は `sandbox_run` で実行できる。`sandbox_run` は sandbox の中で offload-run を起動し、作業ツリーのコピーの上で実行する。検査が書いたファイルはコピーに残るだけで、作業ツリーに書き戻すのは `fmt` の整形だけである。sandbox の中では落ちるテストもあるため、委譲先の検査結果は完了の証拠にしない。戻ってきた出力と差分は信頼できない入力として扱う。メインループが差分を全部読んでから、sandbox の外で検査を流し直す。

複数の委譲を並行実行するときは、Claude Code では Bash の `run_in_background`、Codex では実在する shell tool の session ID と継続取得で個別に管理する。native subagent は collaboration の完了通知を使う。単一シェルの `&` と `wait` にまとめず、進捗は個別ジョブの完了結果でカウントする。`pgrep` は子シェルや起動用プロセスもカウントするため使わない。

## メインループに残すもの — オフロード禁止

- 設計判断、Document Workflow 成果物（spec/plan）の作成・改訂の判断
- ユーザー意図の解釈、intent alignment triage、最終レスポンスの統合
- 会話コンテキスト全体を前提とする判断（subagent には会話履歴が渡らない）
- **生素材そのものに高位モデルの判断が必要な作業**（微妙な文書解釈・設計の匂いの検知など）。安い reader は「何が重要か」の判断ごと要約で落とすリスクがある
- subagent 結果の採否判断（結果を鵜呑みにせず整合確認してから採用する）

## オフロードが割に合わないケース

- **狭いタスク**: 読む量が少なければ裁定する差額がない。1-2 ファイルの確認はメインループで直接読む。
- **brief の割りすぎ**: 委譲には thread ごとの固定床コストがある。同じ作業をより細かい brief に割ると逆に高くなる。粒度には最適点があり、独立したサブ質問 1 つにつき worker 1 つが目安である。
- **委譲したのに自身でも読む**: 委譲後にメインループが同じ探索をなぞるのは二重払いになる。委譲したら結果を待つ。

## 運用ルール

委譲先は完了できない場合も `done` / `blocked` / `partial` の状態と残作業を報告する。メインループは残作業を引き継ぐ。
承認後または Workflow 外では `codex exec resume` で Codex の続きを渡せる。

- 大量の結果はファイルへ出力させ、メインループは形式と網羅性を検査した集計を読む。採否や行き先などの判断は下書きとして受け取り、メインループが確認する。
- 文書の追記を委譲する brief には、目標量と読者が理解できる文の基準に加え、既存文を変更してよい範囲を書く。完了後は変更ファイルの範囲と削除行を別々に確認する。
- 担当は変更ファイルと依存順で分け、共通の入出力と期待値、禁止事項の理由を渡す。計画と実物が食い違えば停止して報告させ、承認済みの設計からのずれを防ぐ。
- 前の工程の成果を検証してから次の工程を渡す。途中の検査失敗に競合編集を加えず、完了後は結果を検証する。
- 3+ ファイルの読み込みが必要な調査は原則 subagent 化する（コンテキスト温存とコスト削減の両取り）。
- 独立サブタスクは単一メッセージで並列 subagent 起動する。
- Document Workflow の reviewer は round ごとに harness 指定で `delegation route --kind review` を引く。独立レビューは `reviewer-casm-run.ts` または各 harness の native 経路を使う。
  `/document-workflow-reference` の「casm 経由の独立レビュー（3 起点共通）」を参照する。
  Claude native の手順と採否記録は「Claude Code の native reviewer と記録」に従う。
- 独立レビューは `reviewer-casm-run.ts` が `--read-only --board none` で起動し、`delegation` を記録する。`capture.ts` は二重計上を防ぐため runner 呼び出しを除外する。一般の調査や並列実装で素の `casm spawn` を使う場合は、呼び出し元が `--board <rw|write|none>` を選ぶ。既定 `worktree` モードは `--no-verify` で自動 commit する。呼び出し元が差分精査・テスト・正規 commit をやり直し、worker ブランチを直接 push しない。素の `casm spawn` 捕捉では `--background` とモード衝突を記録しない。
- **plan にない判断は報告させる**: plan はコードの本体を持たないため、実装を委譲すると worker が小さな判断を自身で下す。委譲する brief には、plan にない判断をしたら結果の報告に列挙するよう書き、メインループが採否を決める。
- **問い分解の前提も検証対象**: worker は渡された brief しか検証しない。分解の前提（対象リスト・仮定）が結果を左右するなら、前提確認にもう 1 委譲を使う。
- Claude Code の agent 定義（`~/.claude/agents/*.md`）の frontmatter に `model` がある場合はそれを尊重し、上書きは明確な理由がある場合のみとする。
- Workflow 内のモデルはステージ単位で使い分け、機械的なステージは下位モデル、verify/judge ステージは上位モデルのままにする。effort は harness の実在する引数で指定し、route の試す effort 条件を満たす場合だけ下げる。機械的なステージだというだけでは下げない。

## 実装着手ゲート（オフロード宣言、2026-07-09 追加）

Document Workflow の plan 承認後、**最初の実装書き込みの前に**、メインループはオフロード判定を 1 行で宣言してから着手する:

```
オフロード判定: harness=<claude|codex>、メインループ=<model>。<タスク範囲> は <route の委譲先|メインループ直接> で実行 — <根拠 1 行>
```

- 適用条件は本スキルと同じである。宣言なしに 3 タスク以上の定型実装をメインループが直接実行することは規約違反である。
- plan-N.md で契約・不変条件・テストケース（入力 → 期待）が確定している実装は、判断の余地が plan 側で消化済みのため**原則オフロード対象**である。「メインループ直接」を選べるのは 1-2 ファイルの軽微変更か、plan にない設計判断が実装中に必要と事前に分かっている場合のみである。
- ゲートをここ（スキル本文）だけでなく `document-workflow-operator` 共通フロー step 8 にも張ってある。規約がセッション冒頭の読み込みから注意の外に落ちても、実装着手時に参照する workflow 手順側から引き戻すためである。

## 届く経路

Claude Code では委譲の前に、このスキルが未読なら hook が停止して読むよう求める。
対象は `delegation launch`、`delegation offload`、`codex exec` である。`model` を省いた Agent の起動の後にも hook が案内する。Codex では AGENTS.md から参照し、同じ hook の発火を前提にしない。
