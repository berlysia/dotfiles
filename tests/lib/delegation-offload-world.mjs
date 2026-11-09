import { writeFakeBin } from "../../home/dot_claude/hooks/tests/support/fake-bin.ts";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import * as offloadModule from "../../home/dot_local/share/delegation/offload.ts";
import {
  buildVerifiedRecord,
  collectOffloadInputs,
  offloadDirPath,
  requiredTargetsOf,
} from "../../home/dot_local/share/delegation/offload.ts";

export const FIXTURE_KEY = "fixture-fixture-fixture";

export function makeDb(path, rows, { wal = false, columns } = {}) {
  const db = new DatabaseSync(path);
  if (wal) {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA wal_autocheckpoint = 0");
  }
  if (rows !== null) {
    db.exec(
      `CREATE TABLE credential (${columns ?? "integration_id TEXT, active INTEGER, value TEXT"})`,
    );
    for (const [id, active] of rows) {
      db.prepare(
        "INSERT INTO credential (integration_id, active, value) VALUES (?, ?, ?)",
      ).run(id, active, FIXTURE_KEY);
    }
  }
  chmodSync(path, 0o600);
  return db;
}

export const GO_KIMI = "opencode-go/kimi-k2.7-code";
export const CURRENT_MODEL = GO_KIMI;
export const LEGACY_GLM = "zai-coding-plan/glm-5.3";
export const SARASHINA_MODEL = "sarashina/sarashina3.2-mini-thinking";

export const REASON_LINE = /^reason=(not-own-repo|owner-unverifiable)$/m;

export const OFFLOAD_WORLD_ENV_KEYS = new Set([
  "HOME",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "ZAI_API_KEY",
  "ZAI_CODING_API_KEY",
  "SARASHINA_API_KEY",
]);

function isOffloadWorldEnv(key) {
  return OFFLOAD_WORLD_ENV_KEYS.has(key) || key.startsWith("OPENCODE_");
}

async function withGitTopLevelStub(repo, fn, getOrigin = () => null) {
  const original = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) => {
    // The owner check reads the origin with `git -C <root> remote get-url origin`.
    if (
      command === "git" &&
      args?.[0] === "-C" &&
      args?.[1] === repo &&
      args?.[2] === "remote" &&
      args?.[3] === "get-url"
    ) {
      const origin = getOrigin();
      return {
        error: undefined,
        status: origin === null ? 2 : 0,
        signal: null,
        output: [],
        pid: 0,
        stdout: origin === null ? "" : `${origin}\n`,
        stderr: "",
      };
    }
    if (
      command === "git" &&
      args?.[0] === "rev-parse" &&
      args?.[1] === "--show-toplevel" &&
      options?.cwd === repo
    ) {
      return {
        error: undefined,
        status: 0,
        signal: null,
        output: [],
        pid: 0,
        stdout: repo,
        stderr: "",
      };
    }
    return Reflect.apply(original, childProcess, [command, args, options]);
  };
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
  }
}

/**
 * Write the seven files the entrance requires in the record (both plugins, the
 * four offload-run files, a bwrap on PATH) and return them as record targets.
 * `binDir` must be on `env.PATH`, before any real bwrap.
 */
export function seedEntranceFiles(env, binDir) {
  mkdirSync(binDir, { recursive: true });
  const bwrap = join(binDir, "bwrap");
  writeFileSync(bwrap, "#!/bin/sh\n", { mode: 0o755 });
  chmodSync(bwrap, 0o755);
  const plugins = join(env.HOME, ".config", "opencode", "plugins");
  const delegation = join(env.HOME, ".local", "share", "delegation");
  mkdirSync(plugins, { recursive: true });
  mkdirSync(delegation, { recursive: true });
  for (const t of requiredTargetsOf(env)) {
    if (t.label !== "bwrap") writeFileSync(t.path, `${t.label} fixture\n`);
  }
  return requiredTargetsOf(env).map((t) => ({
    path: t.path,
    sha256: createHash("sha256").update(readFileSync(t.path)).digest("hex"),
  }));
}

export async function withOffloadWorld(fn) {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "delegation-offload-world-")),
  );
  const saved = {};
  for (const key of Object.keys(process.env)) {
    if (isOffloadWorldEnv(key)) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  }

  const w = {
    root,
    bin: join(root, "bin"),
    repo: join(root, "work", "repo"),
    legacy: join(root, ".opencode"),
    authDir: join(root, ".local", "share", "opencode"),
    configDir: join(root, ".config", "opencode"),
    brief: join(root, "brief.md"),
    marker: join(root, "start-marker"),
    executable: join(root, "bin", "opencode"),
    env: {
      HOME: root,
      XDG_DATA_HOME: join(root, ".local", "share"),
      XDG_CONFIG_HOME: join(root, ".config"),
      PATH: `${join(root, "bin")}:/usr/bin:/bin`,
    },
  };
  Object.assign(process.env, {
    HOME: w.env.HOME,
    XDG_DATA_HOME: w.env.XDG_DATA_HOME,
    XDG_CONFIG_HOME: w.env.XDG_CONFIG_HOME,
  });

  const fakeSource = (versionHook = "", revision = 0) => `#!${process.execPath}
const fs = require("node:fs");
const revision = ${revision};
if (process.argv[2] === "--version") {
${versionHook}
  process.stdout.write("2.2.0\\n");
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(w.marker)}, String(revision));
process.exit(0);
`;
  w.fakeSource = fakeSource;
  w.writeFake = ({ versionHook = "", revision = 0 } = {}) => {
    const source = fakeSource(versionHook, revision);
    writeFileSync(w.executable, source, { mode: 0o755 });
    chmodSync(w.executable, 0o755);
    return source;
  };
  w.writeRecord = (models = [CURRENT_MODEL]) => {
    const inputs = collectOffloadInputs(w.env);
    assert.equal(inputs.realpath, w.executable);
    const record = buildVerifiedRecord({
      inputs,
      version: "2.2.0",
      models,
      targets: seedEntranceFiles(w.env, w.bin),
      now: new Date("2026-10-30T00:00:00.000Z"),
    });
    offloadModule.writeVerifiedRecord(w.env, record);
    // Rows are usable only while their provider is stored.
    const stored = Object.fromEntries(
      models
        .map((m) => m.split("/")[0])
        .map((provider) => [provider, { key: "fixture" }]),
    );
    writeFileSync(join(w.authDir, "auth.json"), JSON.stringify(stored), {
      mode: 0o600,
    });
    return record;
  };
  w.run = async ({
    exposure = "external-ok",
    model = CURRENT_MODEL,
    variant,
    brief = w.brief,
    dir = w.repo,
    owner = {},
    harness,
    session,
  } = {}) => {
    let stderr = "";
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => {
      stderr += Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk);
      return true;
    };
    try {
      const code = await offloadModule.runOffload(
        [
          "--exposure",
          exposure,
          "--model",
          model,
          ...(variant === undefined ? [] : ["--variant", variant]),
          "--brief-file",
          brief,
          "--dir",
          dir,
          ...(harness === undefined ? [] : ["--harness", harness]),
          ...(session === undefined ? [] : ["--session", session]),
        ],
        { env: w.env, cwd: w.root, owner: { gh: w.gh, ...owner } },
      );
      return { code, stderr };
    } finally {
      process.stderr.write = originalWrite;
    }
  };
  // Fake gh for the private-ok owner check: `api user` prints the login, and
  // `repo view` prints the JSON in `view` (null: exit 1). Calls are appended
  // to w.ghLog, one line per call, with the working directory.
  w.gh = join(root, "bin", "fake-gh");
  w.ghLog = join(root, "gh-calls.log");
  w.writeGh = ({ login = "berlysia", view = undefined, extra = "" } = {}) => {
    const body =
      view === undefined
        ? JSON.stringify({
            owner: { id: "x", login: "berlysia" },
            isInOrganization: false,
          })
        : view;
    writeFileSync(`${w.gh}.login`, `${login}\n`);
    writeFileSync(`${w.gh}.view`, `${body ?? ""}\n`);
    writeFileSync(`${w.gh}.status`, body === null ? "1" : "0");
    const action = extra ? 'pwd -P >> "$(dirname "$0")/../gh-pwd.log"' : "";
    writeFakeBin(
      w.gh,
      `#!/bin/sh
echo "$1 $2 $(pwd)" >> "$(dirname "$0")/../gh-calls.log"
${action}
if [ "$1" = api ]; then cat "$0.login"; exit 0; fi
[ "$(cat "$0.status")" = 0 ] || exit 1
cat "$0.view"
`,
    );
  };
  w.ghCalls = () =>
    existsSync(w.ghLog)
      ? readFileSync(w.ghLog, "utf8").split("\n").filter(Boolean)
      : [];
  w.origin = "git@github.com:berlysia/dotfiles.git";
  w.logResults = () => {
    const path = join(offloadDirPath(w.env), "offload.log");
    return existsSync(path)
      ? readFileSync(path, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  };

  try {
    mkdirSync(w.bin, { recursive: true });
    mkdirSync(w.repo, { recursive: true });
    mkdirSync(join(w.legacy, "bin"), { recursive: true });
    mkdirSync(join(w.legacy, "node_modules"));
    mkdirSync(w.authDir, { recursive: true, mode: 0o700 });
    chmodSync(w.authDir, 0o700);
    mkdirSync(w.configDir, { recursive: true });
    writeFileSync(
      join(w.legacy, "package.json"),
      JSON.stringify({ dependencies: { "@opencode-ai/plugin": "2.2.0" } }),
    );
    writeFileSync(join(w.legacy, ".gitignore"), "node_modules\n");
    writeFileSync(join(w.configDir, "opencode.jsonc"), "{}\n");
    writeFileSync(w.brief, "Reply with OK.\n", { mode: 0o600 });
    w.writeFake();
    w.writeGh();
    return await withGitTopLevelStub(
      w.repo,
      () => fn(w),
      () => w.origin,
    );
  } finally {
    for (const key of Object.keys(process.env)) {
      if (isOffloadWorldEnv(key)) delete process.env[key];
    }
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  }
}
