// 共有（agent-collection）の通信経路を、子プロセスの中で 1 コマンドだけ動かす入口。
//
// 親（agent-collection-ghtkn-cli.test.ts）は一時 bare repo を宛先にし、配送が git を
// 起動する境界（runGit）を包んで argv と env を記録する。本番の CLI はこの口を渡さない
// （設定の https://… と本物の git だけを使う）。
//
// 引数: <home> <remote> <record> <result> <share の引数...>
// 出力: result に ShareCliResult の JSON。終了コードは CLI の結果と同じ。
import { appendFileSync, writeFileSync } from "node:fs";
import {
  createShareExecution,
  runShareCli,
} from "../../cli/learnings-share.ts";
import {
  createTransportRunGit,
  type TransportGitCall,
} from "../../lib/agent-collection/git-transport.ts";
import { defaultStoreDir } from "../../lib/agent-learnings/core/store.ts";
import { runGit } from "../../lib/run-git.ts";

const [home, remote, record, resultPath, ...argv] = process.argv.slice(2);

if (
  home === undefined ||
  remote === undefined ||
  record === undefined ||
  resultPath === undefined
) {
  process.stderr.write(
    "usage: agent-collection-ghtkn-cli.child.ts <home> <remote> <record> <result> <args...>\n",
  );
  process.exitCode = 99;
} else {
  // 記録するのは argv と、資格情報が env 経由でだけ渡っていることを見るための 2 つ。
  const real = createTransportRunGit();
  const execution = createShareExecution({
    home,
    env: process.env,
    test: {
      remotes: { personal: remote },
      runGit: (call: TransportGitCall) => {
        appendFileSync(
          record,
          `${JSON.stringify({
            argv: call.argv,
            credentialKey: call.env["GIT_CONFIG_KEY_0"] ?? null,
            credentialValue: call.env["GIT_CONFIG_VALUE_0"] ?? null,
          })}\n`,
        );
        return real(call);
      },
    },
  });
  const result =
    execution === undefined
      ? { exitCode: 98, stdout: "", stderr: "通信の設定が無い\n" }
      : await runShareCli(argv, {
          cwd: home,
          home,
          store: defaultStoreDir(home),
          now: new Date(),
          runGit,
          human: true,
          execution,
        });
  writeFileSync(resultPath, JSON.stringify(result));
  if (result.stdout !== "") process.stdout.write(result.stdout);
  if (result.stderr !== "") process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
