import { runInNewContext } from "node:vm";
import path from "node:path";
// Call an entrypoint in this test process, keeping its real parsers and control
// flow. Only OS boundaries are replaced. Never fall through to a real command.
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";

class Exit extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

export async function callMain(main, { env, args = [], tty = true, run, pty }) {
  const savedEnv = { ...process.env };
  const savedArgv = process.argv;
  const open = fs.openSync;
  const read = fs.readFileSync;
  const mocks = [];
  let out = "";
  try {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, env);
    process.argv = [process.execPath, "gh-auth-test", ...args];
    mocks.push(
      mock.method(childProcess, "spawnSync", (file, argv, options = {}) => {
        const result = run(file, argv, options);
        return {
          pid: 0,
          signal: null,
          output: [null, result.stdout ?? "", result.stderr ?? ""],
          stdout: "",
          stderr: "",
          ...result,
        };
      }),
    );
    mocks.push(
      mock.method(fs, "openSync", (file, ...rest) => {
        if (file !== "/dev/tty") return open(file, ...rest);
        if (!tty)
          throw Object.assign(new Error("no terminal"), { code: "ENXIO" });
        return open("/dev/null", ...rest);
      }),
    );
    mocks.push(
      mock.method(fs, "readFileSync", (file, ...rest) =>
        file === "/proc/self/limits"
          ? "Max core file size        0 0 bytes\n"
          : read(file, ...rest),
      ),
    );
    mocks.push(
      mock.method(process, "exit", (code = 0) => {
        throw new Exit(code);
      }),
    );
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      mocks.push(
        mock.method(stream, "write", (chunk) => {
          if (typeof chunk !== "string") return write(chunk);
          out += chunk;
          return true;
        }),
      );
    }
    syncBuiltinESMExports();
    try {
      await main(pty);
      return { status: 0, out };
    } catch (error) {
      if (!(error instanceof Exit)) {
        console.error("direct gh-auth entrypoint raised an unexpected error");
        throw error;
      }
      return { status: error.code, out };
    }
  } finally {
    for (const method of mocks.reverse()) method.mock.restore();
    syncBuiltinESMExports();
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    process.argv = savedArgv;
  }
}

// Execute a test-owned Bun fake without paying for a fresh interpreter. An
// explicit require map prevents a fake from escaping into unlisted commands.
export function runFakeBun(source, args, env, { input = "" } = {}) {
  let stdout = "",
    stderr = "",
    status = 0;
  const exited = {};
  try {
    runInNewContext(source.replace(/^#!.*\n/, ""), {
      require: (name) => {
        if (name === "node:fs")
          return {
            ...fs,
            readFileSync: (file, ...rest) =>
              file === 0 ? input : fs.readFileSync(file, ...rest),
          };
        if (name === "node:path") return path;
        throw new Error(`unexpected fake import: ${name}`);
      },
      process: {
        env,
        argv: ["bun", "fake", ...args],
        ppid: process.pid,
        stdout: {
          write: (text) => {
            stdout += text;
          },
        },
        stderr: {
          write: (text) => {
            stderr += text;
          },
        },
        exit: (code) => {
          status = code;
          throw exited;
        },
      },
    });
  } catch (error) {
    if (error !== exited) {
      console.error("fake command raised an unexpected error");
      throw error;
    }
  }
  return { status, stdout, stderr };
}

// Malformed launchd replies exercise the production parser, for either agent.
export function launchdJob(home, kind, failure) {
  return `job = {\n program = ${failure === "bun" ? "/wrong/bun" : `${home}/.local/share/mise/shims/bun`}\n${failure === "missing" ? "" : ` arguments = {\n${home}/.local/share/mise/shims/bun\n${failure === "supervisor" ? "/wrong/lifetime.ts" : `${home}/.local/share/gh-auth/lifetime.ts`}\n${failure === "short" ? "" : failure === "kind" ? `${kind === "org" ? "pat" : "org"}\n` : `${kind}\n`} }\n`}${failure === "truncated" ? "" : "}\n"}`;
}
