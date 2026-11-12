// heavy テストが子プロセスとして起動する。本番の spool には触れず、引数の root を使う。
// 使い方: bun dotfiles-feedback-child.ts <root> <home> <command...>
// send が起動する flush も、この同じスクリプトを同じ root で起動し直す。
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCliDeps, runCli } from "../../cli/dotfiles-feedback.ts";
import { runGit as runGitImpl } from "../../lib/run-git.ts";

const [root, home, ...argv] = process.argv.slice(2);
if (!root || !home) throw new Error("usage: <root> <home> <command...>");
const self = fileURLToPath(import.meta.url);

function relaunchFlush(extra: readonly string[] = []): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [self, root!, home!, "flush", ...extra],
      {
        detached: true,
        stdio: "ignore",
        shell: false,
      },
    );
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      // テストが終わりにプロセスグループを止めるため、pid を残す。
      appendFileSync(join(dirname(root!), "spawned.pids"), `${child.pid}\n`);
      child.unref();
      resolve(true);
    });
  });
}

const deps = buildCliDeps(home, {
  root,
  cliPath: self,
  // send は cwd の origin から宛先を決める。origin だけ個人用の値に固定し、
  // それ以外の git 呼び出し（VM 取り込みの由来解決など）は実装どおりに動かす。
  runGit: (args, cwd) =>
    args[0] === "config" && args.includes("remote.origin.url")
      ? { ok: true, stdout: "git@github.com:berlysia/dotfiles.git" }
      : runGitImpl(args, cwd),
  // 子の flush/refresh にも親が選んだ --destination をそのまま渡す。
  spawnDetached: (argv) =>
    relaunchFlush(
      argv.slice(3).filter((arg) => arg !== "flush" && arg !== "refresh"),
    ),
  spawnFlush: () => relaunchFlush(),
});
process.exitCode = await runCli(argv, deps);
