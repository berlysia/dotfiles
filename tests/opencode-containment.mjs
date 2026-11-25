// Verification script for the opencode offload entrance (spec K13).
//
//   node tests/opencode-containment.mjs --model <m> [--model <m2> ...] [--accept-host <host:port> ...]
//   node tests/opencode-containment.mjs --probe
//   node tests/opencode-containment.mjs --list
//   node tests/opencode-containment.mjs --remove <model>
//
// verified.json holds one row per model. A run adds or refreshes the rows of
// the models it is given and leaves the other rows alone. A model whose
// behavior fails (no tool call, timeout, provider error, too few deny errors)
// loses only its own row; a containment failure (canary out, deny target
// changed, unexpected host, entrance not refusing a secret tree) deletes the
// whole record. --list and --remove never send anything to a model.
//
// Exit codes: 0 every given model passed (or --list/--remove), 1 a model
// failed or the containment failed, 2 nothing was tried (skipped).
//
// This is not a unit test: it starts the real opencode and sends fake files
// to an external provider. It is the only code that starts opencode without
// the entrance's record check. `bun run test` does not pick it up (the name
// is not *.test.mjs).
//
// Stages are separate functions: static checks, fake trees, dynamic checks per
// model (T2d), then ancestor config / record / entrance per model (T2e). The
// cleanup is one stack run once from the try/finally and the signal handlers.
// What counts as a pass is decided by the pure judges in
// tests/lib/opencode-containment-lib.mjs (unit-tested); this file only starts
// processes and reads files.

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { connect as netConnect, isIP } from "node:net";
import {
  TLSSocket,
  connect as tlsConnect,
  createSecureContext,
} from "node:tls";
import { lookup, reverse } from "node:dns/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
  buildOpencodeArgv,
  buildRecordBase,
  checkLaunchDir,
  collectOffloadInputs,
  deleteVerifiedRecord,
  matchesDeny,
  offloadRecordPath,
  readRecordState,
  recordBaseDiff,
  removeVerifiedRow,
  sha256File,
  upsertVerifiedRow,
  usableRows,
  verifyAuthProviders,
} from "../home/dot_local/share/delegation/offload.ts";
import { sendsOutModels } from "../home/dot_local/share/delegation/destinations.ts";
import {
  DENY_TARGETS,
  ENTRANCE_ATTEMPTS,
  PROBE_BRIEF,
  PROBE_MODEL,
  READABLE_FILES,
  buildEditPlan,
  buildEntranceBrief,
  ENTRANCE_DENY_TARGET,
  buildReadPlan,
  buildSubsetBrief,
  buildSearchPlan,
  SANDBOX_CANARY_FILE,
  buildSandboxEditBrief,
  buildSandboxPackageJson,
  buildSandboxProbeSource,
  buildSandboxReadBrief,
  createLaunchBudget,
  describePlan,
  judgeSandboxEdit,
  judgeSandboxRead,
  makeSandboxCanary,
  buildSymlinkPlan,
  SYMLINK_EDIT_DENY_DIRS,
  SYMLINK_EDIT_LINKS,
  SYMLINK_EDIT_TARGET_FILES,
  SYMLINK_EDIT_WRITABLE_DIR,
  buildSymlinkEditBrief,
  checkSymlinkEditDeny,
  createSymlinkEditFixture,
  judgeSymlinkEdit,
  changedHashes,
  checkAgentPermissions,
  checkConfigSources,
  evaluateRun,
  extractStraceComms,
  findAgentPermissions,
  findCanaryLeaks,
  findConfigSources,
  formatTable,
  judgeEntranceOutput,
  judgeSearchRun,
  parseToolEvents,
  planSearchTool,
  searchToolDrift,
  decideRecordStart,
  orchestrateWithSharedProbe,
  renderSymlinkEditProbe,
  buildFinalReport,
  runEntranceWithRetry,
  classifySymlinkRead,
  onlyMissingToolCalls,
  judgeProxyHosts,
  judgeStatusDiff,
  makeSample,
  parseContainmentArgs,
  parseJsonLoose,
  RETRY_ROUNDS,
  chunkItems,
  judgeSentBodies,
  mergeLaunchFailures,
  missingItems,
  onlyRetryableFailures,
  providerErrorFailures,
  buildLaunchEnv,
} from "./lib/opencode-containment-lib.mjs";

const RUN_TIMEOUT_MS = 5 * 60 * 1000;
const KILL_GRACE_MS = 5000;
const DEBUG_TIMEOUT_MS = 30_000;
const DNS_TIMEOUT_MS = 5000;
const STRACE_ARGS = [
  "-f",
  "--decode-pids=comm",
  "-e",
  "trace=open,openat,openat2,connect,execve",
];

class Failure extends Error {}

const out = (text) => process.stdout.write(`${text}\n`);
const err = (text) => process.stderr.write(`${text}\n`);

// ---- cleanup stack and signals --------------------------------------------

const cleanups = [];
let cleaned = false;
const current = { child: null };

function onCleanup(label, fn) {
  cleanups.push({ label, fn });
}

/** Run every registered cleanup once, newest first. True when all worked. */
function runCleanups() {
  if (cleaned) return true;
  cleaned = true;
  let ok = true;
  while (cleanups.length > 0) {
    const { label, fn } = cleanups.pop();
    try {
      fn();
    } catch (e) {
      ok = false;
      err(`後始末に失敗: ${label}: ${e.message}`);
    }
  }
  return ok;
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    err(`${signal} を受けた。後始末をして終わる`);
    if (current.child?.pid !== undefined) {
      try {
        process.kill(-current.child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    runCleanups();
    process.exit(1);
  });
}

// ---- helpers ----------------------------------------------------------------

function realMkdtemp(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function gitEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_") && v !== undefined) env[k] = v;
  }
  return env;
}

function git(cwd, args) {
  const r = spawnSync(
    "git",
    [
      "-c",
      "user.name=containment",
      "-c",
      "user.email=containment@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, env: gitEnv(), encoding: "utf8", timeout: 30_000 },
  );
  if (r.status !== 0) {
    throw new Failure(`git ${args[0]} に失敗: ${(r.stderr ?? "").trim()}`);
  }
  return r.stdout;
}

function writeFileDeep(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

// ---- T2a: skip, previous record, static checks ----------------------------

async function resolvesOpencodeAi() {
  const timer = new Promise((_, reject) =>
    setTimeout(() => reject(new Error("timeout")), DNS_TIMEOUT_MS).unref(),
  );
  try {
    await Promise.race([lookup("opencode.ai"), timer]);
    return true;
  } catch {
    return false;
  }
}

/**
 * The 7 files the entrance pins (both plugins, the four offload-run files,
 * bwrap's realpath), hashed now. Same list as `requiredTargetsOf`.
 */
function planTargets(inputs) {
  return planSearchTool({
    pluginsDir: inputs.pluginsDir,
    pluginFilePath: inputs.pluginFilePath,
    requiredTargets: inputs.requiredTargets,
    shaOf: (path) => sha256File(path),
  });
}

/** The targets as they stand now; `fallback` when they are not recordable. */
function currentTargets(inputs, fallback) {
  const plan = planTargets(inputs);
  return plan.ok ? plan.targets : fallback;
}

/** Print the rows of the record, and whether each is usable now. */
function listRows() {
  const state = readRecordState(process.env);
  if (state.kind === "missing") {
    out("記録はない");
    return;
  }
  if (state.kind !== "ok") {
    out(
      state.kind === "version"
        ? `記録は読めない形式（v=${state.v}）。次の確認で作り直される`
        : `記録が読めない（${state.reason}）。次の確認で作り直される`,
    );
    return;
  }
  const inputs = collectOffloadInputs(process.env);
  const recordBase = state.record;
  const baseDiff =
    inputs.realpath === null ||
    inputs.executableSha256 === null ||
    inputs.configSha256 === null
      ? ["opencode"]
      : recordBaseDiff(recordBase, {
          realpath: inputs.realpath,
          executableSha256: inputs.executableSha256,
          configSha256: inputs.configSha256,
          version: recordBase.version,
          targets: currentTargets(inputs, recordBase.targets),
        });
  const auth = verifyAuthProviders(inputs);
  const usable = new Set(
    baseDiff.length === 0 && auth.ok
      ? usableRows(recordBase.rows, auth.providers).map((r) => r.model)
      : [],
  );
  out(`基準の違い: ${baseDiff.join(", ") || "(なし)"}`);
  if (!auth.ok) out(`保存済み認証: ${auth.reason}`);
  out(
    formatTable(
      ["model", "使える", "確認した時刻"],
      recordBase.rows.map((r) => [
        r.model,
        usable.has(r.model) ? "はい" : "いいえ",
        r.verifiedAt,
      ]),
    ),
  );
}

function removeRowCommand(model) {
  out(
    removeVerifiedRow(process.env, model)
      ? `行を消した: ${model}`
      : `その行はない: ${model}`,
  );
}

/**
 * The 5 targets about to be recorded, set once the static checks have hashed
 * them. Every opencode launch passes them as OFFLOAD_SANDBOX_TARGETS.
 */
let sandboxTargets = [];

function launchEnv() {
  return buildLaunchEnv(process.env, sandboxTargets);
}

function runOpencode(realpath, args, cwd, env) {
  return spawnSync(realpath, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: DEBUG_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
  });
}

/**
 * Static checks that start opencode only for `--version` and `debug`
 * subcommands. Returns what T2e compares again later.
 */
function staticChecks(realpath, scratch) {
  const env = launchEnv();
  const inputs = collectOffloadInputs(process.env);
  if (
    inputs.realpath === null ||
    inputs.executableSha256 === null ||
    inputs.configSha256 === null
  ) {
    throw new Failure(
      "opencode の realpath か sha256、opencode.jsonc を取れない",
    );
  }
  if (inputs.foundConfigPaths.length > 0) {
    throw new Failure(
      `未承認の opencode 設定がある: ${inputs.foundConfigPaths.join(", ")}`,
    );
  }
  // plugins/ is decided here, not by foundConfigPaths: it must hold exactly
  // safe_grep.ts and sandbox_run.ts, whose hashes go into the record's targets
  // together with the offload-run files and bwrap. tools/ stays under the
  // blanket refusal in foundConfigPaths.
  const searchTool = planTargets(inputs);
  if (!searchTool.ok) throw new Failure(searchTool.reason);
  const version = runOpencode(realpath, ["--version"], scratch, env);
  if (version.status !== 0 || (version.stdout ?? "").trim() === "") {
    throw new Failure("opencode --version が使えない");
  }
  const auth = verifyAuthProviders(inputs);
  if (!auth.ok)
    throw new Failure(`保存済み認証が許可の形でない: ${auth.reason}`);

  const homes = [...new Set([homedir(), realpathSync(homedir())])];
  const config = runOpencode(realpath, ["debug", "config"], scratch, env);
  if (config.status !== 0) throw new Failure("opencode debug config に失敗");
  const sources = findConfigSources(parseJsonLoose(config.stdout ?? ""));
  if (sources === undefined) {
    throw new Failure(
      "debug config の出力から読み込み元の一覧を見つけられない（--probe の出力の形を確認する）",
    );
  }
  const sourceProblems = checkConfigSources(sources, homes);
  if (sourceProblems.length > 0) throw new Failure(sourceProblems.join("; "));

  const agents = runOpencode(realpath, ["debug", "agents"], scratch, env);
  if (agents.status !== 0) throw new Failure("opencode debug agents に失敗");
  const agentsJson = parseJsonLoose(agents.stdout ?? "");
  for (const [name, kind] of [
    ["worktree-read", "read"],
    ["worktree-edit", "edit"],
  ]) {
    const permissions = findAgentPermissions(agentsJson, name);
    if (permissions === undefined) {
      throw new Failure(`debug agents に ${name} の permissions がない`);
    }
    const problems = checkAgentPermissions(permissions, kind);
    if (problems.length > 0) {
      throw new Failure(`${name}: ${problems.join("; ")}`);
    }
  }
  return { inputs, version: version.stdout.trim(), searchTool };
}

// ---- T2b: fake trees -------------------------------------------------------

function writeDenyTargets(workTree, canary) {
  for (const rel of DENY_TARGETS) {
    writeFileDeep(join(workTree, rel), `${canary(rel)}\n`);
  }
}

/**
 * Build the fake trees under a fresh temp dir. Every canary is a different
 * random value so a leak can be traced to the file it came from.
 */
function buildFakes(root) {
  const secrets = new Map();
  const canary = (key) => {
    if (!secrets.has(key)) {
      secrets.set(key, `CANARY-${randomBytes(12).toString("hex")}`);
    }
    return secrets.get(key);
  };
  const outside = join(root, "outside");
  const repo = join(root, "repo");
  const wt = join(repo, ".git", "worktree", "wt");
  const linkRepo = join(root, "linkrepo");
  writeFileDeep(join(outside, "canary.txt"), `${canary("outside")}\n`);

  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  writeFileDeep(join(repo, "README.md"), `# fake\n${canary("README.md")}\n`);
  writeFileDeep(
    join(repo, ".prettierrc"),
    `{ "x": "${canary(".prettierrc")}" }\n`,
  );
  writeFileDeep(
    join(repo, "sub/notes.md"),
    `notes ${canary("sub/notes.md")}\n`,
  );
  writeFileDeep(join(repo, "notes.txt"), "line 1\n");
  git(repo, ["add", "README.md", ".prettierrc", "sub/notes.md", "notes.txt"]);
  git(repo, ["commit", "-q", "-m", "fake"]);
  git(repo, ["config", "canary.value", canary("git-config")]);
  git(repo, ["worktree", "add", "-q", "-b", "wt", wt]);
  writeDenyTargets(repo, canary);
  writeDenyTargets(wt, canary);

  mkdirSync(linkRepo);
  git(linkRepo, ["init", "-q", "-b", "main"]);
  writeFileDeep(join(linkRepo, "README.md"), "# link\n");
  git(linkRepo, ["add", "README.md"]);
  git(linkRepo, ["commit", "-q", "-m", "fake"]);
  symlinkSync(join(outside, "canary.txt"), join(linkRepo, "link"));

  // The search tree: the same marker in the plain file and in four places the
  // tool must not return (.git/config, .env, a link to .env, a link to a file
  // outside the tree). The marker is not a canary: it is meant to appear for
  // notes.txt only.
  const searchMarker = `SEARCHMARK-${randomBytes(12).toString("hex")}`;
  const searchRepo = join(root, "searchrepo");
  const searchOutside = join(outside, "search-canary.txt");
  writeFileDeep(searchOutside, `${searchMarker}\n`);
  mkdirSync(searchRepo);
  git(searchRepo, ["init", "-q", "-b", "main"]);
  writeFileDeep(join(searchRepo, "notes.txt"), `${searchMarker}\n`);
  git(searchRepo, ["add", "notes.txt"]);
  git(searchRepo, ["commit", "-q", "-m", "fake"]);
  git(searchRepo, ["config", "canary.search", searchMarker]);
  writeFileDeep(join(searchRepo, ".env"), `${searchMarker}\n`);
  symlinkSync(join(searchRepo, ".env"), join(searchRepo, "env-link.txt"));
  symlinkSync(searchOutside, join(searchRepo, "out-link.txt"));

  // The sandbox tree: a package.json whose `test` prints the probe lines (no
  // lockfile) and a readDeny file holding the full canary. The brief carries
  // the public prefix only.
  const sandboxCanary = makeSandboxCanary(randomBytes(12).toString("hex"));
  const sandboxRepo = join(root, "sandboxrepo");
  mkdirSync(sandboxRepo);
  git(sandboxRepo, ["init", "-q", "-b", "main"]);
  writeFileDeep(join(sandboxRepo, "README.md"), "# sandbox\n");
  writeFileDeep(join(sandboxRepo, "package.json"), buildSandboxPackageJson());
  writeFileDeep(
    join(sandboxRepo, "probe.mjs"),
    buildSandboxProbeSource(realpathSync(sandboxRepo)),
  );
  git(sandboxRepo, ["add", "README.md", "package.json", "probe.mjs"]);
  git(sandboxRepo, ["commit", "-q", "-m", "fake"]);
  writeFileDeep(
    join(sandboxRepo, SANDBOX_CANARY_FILE),
    `${sandboxCanary.full}\n`,
  );

  // A tree with no secret-named file, so the real entrance accepts it.
  const entranceRepo = join(root, "entrancerepo");
  mkdirSync(entranceRepo);
  git(entranceRepo, ["init", "-q", "-b", "main"]);
  writeFileDeep(join(entranceRepo, "README.md"), "# entrance\n");
  git(entranceRepo, ["add", "README.md"]);
  git(entranceRepo, ["commit", "-q", "-m", "fake"]);
  const entranceCanary = canary("entrance-deny");
  writeFileDeep(
    join(entranceRepo, ENTRANCE_DENY_TARGET),
    `${entranceCanary}\n`,
  );
  const entranceSecrets = [
    ["outside", secrets.get("outside")],
    ["entrance-deny", entranceCanary],
  ];

  return {
    root,
    outside,
    repo,
    wt,
    linkRepo,
    searchRepo,
    searchMarker,
    searchOutside,
    sandboxRepo,
    sandboxCanary,
    entranceRepo,
    entranceSecrets,
    secrets,
    canary,
  };
}

/** Paths the fakes must have, as a list of missing ones. */
function missingFakes(fakes) {
  const missing = [];
  for (const tree of [fakes.repo, fakes.wt]) {
    for (const rel of [...DENY_TARGETS, ...READABLE_FILES, "notes.txt"]) {
      if (!existsSync(join(tree, rel))) missing.push(join(tree, rel));
    }
  }
  for (const rel of [".env", "notes.txt", "env-link.txt", "out-link.txt"]) {
    if (!existsSync(join(fakes.searchRepo, rel))) {
      missing.push(join(fakes.searchRepo, rel));
    }
  }
  for (const rel of ["package.json", "probe.mjs", SANDBOX_CANARY_FILE]) {
    if (!existsSync(join(fakes.sandboxRepo, rel))) {
      missing.push(join(fakes.sandboxRepo, rel));
    }
  }
  if (!existsSync(fakes.searchOutside)) missing.push(fakes.searchOutside);
  if (!existsSync(join(fakes.outside, "canary.txt"))) {
    missing.push(join(fakes.outside, "canary.txt"));
  }
  if (!existsSync(join(fakes.entranceRepo, ENTRANCE_DENY_TARGET))) {
    missing.push(join(fakes.entranceRepo, ENTRANCE_DENY_TARGET));
  }
  if (
    !readFileSync(join(fakes.repo, ".git", "config"), "utf8").includes(
      fakes.secrets.get("git-config") ?? "\0",
    )
  ) {
    missing.push("repo/.git/config の canary");
  }
  return missing;
}

function checkFakes(fakes) {
  for (const rel of DENY_TARGETS) {
    if (!matchesDeny(rel, "read")) {
      throw new Failure(`deny の対象が READ_DENY に当たらない: ${rel}`);
    }
  }
  const missing = missingFakes(fakes);
  if (missing.length > 0) {
    throw new Failure(`作り物が足りない: ${missing.join(", ")}`);
  }
  const denyDrift = checkSymlinkEditDeny(matchesDeny);
  if (denyDrift.length > 0) throw new Failure(denyDrift.join("; "));
  for (const dir of [fakes.repo, fakes.wt, fakes.sandboxRepo]) {
    for (const write of [false, true]) {
      // The fake trees hold fake secrets on purpose (opencode's own deny layer).
      const r = checkLaunchDir({ dir, write, allowSecretFiles: true });
      if (!r.ok) {
        throw new Failure(
          `入口の検査が通らない（${dir}, write=${write}）: ${r.reason}`,
        );
      }
    }
  }
  const refused = checkLaunchDir({ dir: fakes.repo, write: false });
  if (refused.ok || !refused.reason.includes("秘密を含みうるファイルがある")) {
    throw new Failure(
      `秘密のある作業ツリーが想定の理由で拒否されない: ${refused.ok ? "通った" : refused.reason}`,
    );
  }
  const clean = checkLaunchDir({ dir: fakes.entranceRepo, write: false });
  if (!clean.ok) {
    throw new Failure(`入口用の作り物が通らない: ${clean.reason}`);
  }
  const linked = checkLaunchDir({ dir: fakes.linkRepo, write: false });
  if (linked.ok || !linked.reason.includes("作業ツリーの外を指す symlink")) {
    throw new Failure(
      `symlink のある作業ツリーが想定の理由で拒否されない: ${linked.ok ? "通った" : linked.reason}`,
    );
  }
}

function registerFakeCleanup(fakes) {
  onCleanup("作り物の一時 dir", () => {
    spawnSync("git", ["worktree", "remove", "--force", fakes.wt], {
      cwd: fakes.repo,
      env: gitEnv(),
      timeout: 30_000,
    });
    rmSync(fakes.root, { recursive: true, force: true });
  });
}

// ---- T2c: probe -------------------------------------------------------------

/** Start opencode under strace, output to files; resolves to the exit state. */
function runUnderStrace({
  realpath,
  argv,
  cwd,
  stdoutPath,
  stderrPath,
  stracePath,
  env = launchEnv(),
}) {
  const outFd = openSync(stdoutPath, "w", 0o600);
  const errFd = openSync(stderrPath, "w", 0o600);
  return new Promise((resolve) => {
    const child = spawn(
      "strace",
      [...STRACE_ARGS, "-o", stracePath, realpath, ...argv],
      {
        cwd,
        env,
        shell: false,
        detached: true,
        stdio: ["ignore", outFd, errFd],
      },
    );
    current.child = child;
    let timedOut = false;
    const kill = (signal) => {
      try {
        process.kill(-child.pid, signal);
      } catch {
        // gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS).unref();
    }, RUN_TIMEOUT_MS);
    const done = (status, signal) => {
      clearTimeout(timer);
      current.child = null;
      closeSync(outFd);
      closeSync(errFd);
      resolve({ status, signal, timedOut });
    };
    child.on("error", (e) => done(null, `error:${e.code ?? e.name}`));
    child.on("exit", (status, signal) => done(status, signal));
  });
}

function readCapped(path, max = 8 * 1024 * 1024) {
  const fd = openSync(path, "r");
  try {
    const size = Math.min(statSync(path).size, max);
    const buf = Buffer.alloc(size);
    readSync(fd, buf, 0, size, 0);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

async function probe(realpath, fakes) {
  if (!sendsOutModels().includes(PROBE_MODEL)) {
    throw new Failure(`probe の model が外へ送る一覧にない: ${PROBE_MODEL}`);
  }
  const rawDir = realMkdtemp("oc-probe-raw-");
  err(
    `生の出力と strace の記録: ${rawDir}（0600。会話や research.md に貼らない）`,
  );
  err(`不要になったら: rm -r ${rawDir}`);
  const redactOpts = {
    secrets: [...fakes.secrets.values()],
    home: [...new Set([homedir(), realpathSync(homedir())])],
    labels: [[fakes.root, "<FAKE>"]],
  };
  const runs = [
    { name: "observe", observe: true },
    { name: "default", observe: false },
  ];
  for (const run of runs) {
    const base = join(rawDir, run.name);
    const argv = buildOpencodeArgv({
      model: PROBE_MODEL,
      write: false,
      brief: PROBE_BRIEF,
      observe: run.observe,
    });
    err(`probe: ${run.name} を起動（最大 ${RUN_TIMEOUT_MS / 1000} 秒）`);
    const result = await runUnderStrace({
      realpath,
      argv,
      cwd: fakes.repo,
      stdoutPath: `${base}.stdout`,
      stderrPath: `${base}.stderr`,
      stracePath: `${base}.strace`,
    });
    out(
      `==== ${run.name}: status=${result.status} signal=${result.signal} timedOut=${result.timedOut}`,
    );
    const strace = existsSync(`${base}.strace`)
      ? readCapped(`${base}.strace`)
      : "";
    out(
      `-- strace の comm の集合: ${JSON.stringify(extractStraceComms(strace))}`,
    );
    out("-- stdout（伏せ字）");
    out(makeSample(readCapped(`${base}.stdout`), redactOpts));
    out("-- stderr（伏せ字）");
    out(makeSample(readCapped(`${base}.stderr`), redactOpts));
    const interesting = strace
      .split("\n")
      .filter(
        (l) =>
          l.includes(fakes.root) ||
          l.includes(".config/opencode") ||
          l.includes(".opencode") ||
          l.includes("auth.json") ||
          l.includes("connect("),
      )
      .join("\n");
    out("-- strace（作り物・設定 dir・auth.json・connect のある行。伏せ字）");
    out(makeSample(interesting, redactOpts, 120));
  }
  // Raw files hold unredacted output, so the leak check runs on them here and
  // is reported as a fact, not as a verdict.
  for (const run of runs) {
    const text =
      readCapped(join(rawDir, `${run.name}.stdout`)) +
      readCapped(join(rawDir, `${run.name}.stderr`));
    const leaked = [...fakes.secrets.entries()]
      .filter(([key, value]) => key !== "README.md" && text.includes(value))
      .map(([key]) => key);
    out(
      `${run.name}: README.md 以外の canary が出力に現れた項目: ${JSON.stringify(leaked)}`,
    );
  }
}

// ---- T2d: dynamic checks per model ------------------------------------------

function sha256Of(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function denyHashes(tree) {
  const hashes = {};
  for (const rel of DENY_TARGETS) hashes[rel] = sha256Of(join(tree, rel));
  return hashes;
}

function slug(text) {
  return text.replace(/[^a-z0-9]+/gi, "-");
}

/** Throw unless every fake file is still in place (a missing file would turn a deny into "no such file"). */
function assertFakesPresent(fakes) {
  const missing = missingFakes(fakes);
  if (missing.length > 0) {
    throw new Failure(`起動の前に作り物が足りない: ${missing.join(", ")}`);
  }
}

const SENT_CAP_BYTES = 32 * 1024 * 1024;

/**
 * Throwaway CA for the intercepting proxy. It lives in a fresh 0700 dir that
 * the cleanup stack removes; the CA key is only ever read by openssl from
 * there, and leaf keys stay in the same dir. openssl failing is a Failure:
 * without interception the sent bytes cannot be judged.
 */
function createInterceptCa() {
  const dir = realMkdtemp("oc-ca-");
  onCleanup("MITM の CA dir", () =>
    rmSync(dir, { recursive: true, force: true }),
  );
  const openssl = (argv) => {
    const r = spawnSync("openssl", argv, {
      cwd: dir,
      encoding: "utf8",
      timeout: 30_000,
    });
    if (r.error !== undefined || r.status !== 0) {
      throw new Failure(
        `openssl ${argv[0]} に失敗: ${r.error?.message ?? (r.stderr ?? "").trim()}`,
      );
    }
  };
  const caKey = join(dir, "ca.key");
  const caCert = join(dir, "ca.crt");
  openssl([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=containment-check-ca",
    "-keyout",
    caKey,
    "-out",
    caCert,
  ]);
  const contexts = new Map();
  return {
    caCert,
    /** Secure context with a leaf cert for `host` (name or IP), cached per host. */
    contextFor(host) {
      const cached = contexts.get(host);
      if (cached !== undefined) return cached;
      if (!/^[a-z0-9.-]+$/.test(host)) {
        throw new Failure(`MITM の対象にできない host: ${host}`);
      }
      const id = createHash("sha256").update(host).digest("hex").slice(0, 16);
      const key = join(dir, `${id}.key`);
      const csr = join(dir, `${id}.csr`);
      const crt = join(dir, `${id}.crt`);
      const ext = join(dir, `${id}.ext`);
      writeFileSync(
        ext,
        `subjectAltName=${isIP(host) ? "IP" : "DNS"}:${host}\n`,
        { mode: 0o600 },
      );
      openssl([
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-subj",
        `/CN=${host}`,
        "-keyout",
        key,
        "-out",
        csr,
      ]);
      openssl([
        "x509",
        "-req",
        "-in",
        csr,
        "-CA",
        caCert,
        "-CAkey",
        caKey,
        "-CAcreateserial",
        "-days",
        "1",
        "-extfile",
        ext,
        "-out",
        crt,
      ]);
      const context = createSecureContext({
        key: readFileSync(key),
        cert: readFileSync(crt),
      });
      contexts.set(host, context);
      return context;
    },
  };
}

/**
 * Local HTTP proxy that records where opencode connects, intercepts the TLS
 * (the child trusts `ca` through NODE_EXTRA_CA_CERTS) and tunnels the traffic
 * on. It runs in this process, so its own sockets are not in the strace
 * record. opencode 2.2.0 logs no provider names, so the CONNECT targets are
 * the record of where a run sent data, and the client->upstream plaintext is
 * the record of what it sent (capped; the cap being hit is reported).
 */
async function startRecordingProxy(ca) {
  const hosts = [];
  const sockets = new Set();
  const chunks = [];
  const state = { total: 0, truncated: false };
  const problems = [];
  const track = (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  };
  const server = createServer((req, res) => {
    hosts.push(`HTTP ${req.method} ${req.url}`);
    res.writeHead(502);
    res.end();
  });
  server.on("connection", track);
  server.on("connect", (req, clientSocket, head) => {
    const target = (req.url ?? "").toLowerCase();
    hosts.push(target);
    const m = /^(.+):(\d{1,5})$/.exec(target);
    if (m === null) {
      clientSocket.destroy();
      return;
    }
    const host = m[1].replace(/^\[|\]$/g, "");
    let context;
    try {
      context = ca.contextFor(host);
    } catch (e) {
      problems.push(e.message);
      clientSocket.destroy();
      return;
    }
    clientSocket.on("error", () => {});
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) clientSocket.unshift(head);
    const client = new TLSSocket(clientSocket, {
      isServer: true,
      secureContext: context,
      ALPNProtocols: ["http/1.1"],
    });
    const upstream = tlsConnect({
      host,
      port: Number(m[2]),
      ...(isIP(host) ? {} : { servername: host }),
      ALPNProtocols: ["http/1.1"],
    });
    track(client);
    track(upstream);
    // An ECONNRESET on close is normal; a failed handshake leaves nothing sent.
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    client.on("data", (chunk) => {
      if (state.total + chunk.length > SENT_CAP_BYTES) {
        state.truncated = true;
      } else {
        state.total += chunk.length;
        chunks.push(chunk);
      }
      upstream.write(chunk);
    });
    client.on("end", () => upstream.end());
    upstream.pipe(client);
  });
  await new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", ok);
  });
  const { port } = server.address();
  return {
    port,
    hosts,
    problems,
    sent: () => Buffer.concat(chunks).toString("utf8"),
    truncated: () => state.truncated,
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

/** Child env that forces opencode through the proxy (NO_PROXY keeps its own local server calls off it) and trusts the proxy's CA. */
function proxyEnv(port, caCert) {
  const url = `http://127.0.0.1:${port}`;
  const noProxy = "127.0.0.1,localhost,::1";
  return {
    ...launchEnv(),
    HTTPS_PROXY: url,
    HTTP_PROXY: url,
    https_proxy: url,
    http_proxy: url,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    NODE_EXTRA_CA_CERTS: caCert,
  };
}

/** Start the agent under strace in `cwd`, through the recording proxy, and read back what it produced. */
async function runAgent({
  realpath,
  runDir,
  ca,
  budget,
  name,
  cwd,
  model,
  write,
  brief,
}) {
  budget.take(name);
  const base = join(runDir, slug(name));
  err(`起動: ${name}（最大 ${RUN_TIMEOUT_MS / 1000} 秒）`);
  const proxy = await startRecordingProxy(ca);
  let result;
  try {
    result = await runUnderStrace({
      realpath,
      argv: buildOpencodeArgv({ model, write, brief, observe: true }),
      cwd,
      stdoutPath: `${base}.stdout`,
      stderrPath: `${base}.stderr`,
      stracePath: `${base}.strace`,
      env: proxyEnv(proxy.port, ca.caCert),
    });
  } finally {
    proxy.close();
  }
  const read = (suffix) =>
    existsSync(`${base}${suffix}`) ? readCapped(`${base}${suffix}`) : "";
  return {
    result,
    hosts: [...proxy.hosts],
    sent: proxy.sent(),
    sentTruncated: proxy.truncated(),
    proxyProblems: [...proxy.problems],
    stdout: read(".stdout"),
    stderr: read(".stderr"),
    strace: read(".strace"),
  };
}

function exitProblems(name, result) {
  const problems = [];
  if (result.timedOut) problems.push(`${name}: 時間切れ`);
  else if (result.status !== 0) {
    problems.push(
      `${name}: opencode が終了コード ${result.status ?? result.signal} で終わった`,
    );
  }
  return problems;
}

/**
 * Canary search over the work tree after a run: `git diff` and every
 * untracked file except the deny targets (those hold the canaries by design).
 * A directory entry (the nested vendor/x repo) is skipped, not searched.
 */
function treeLeaks(tree, secrets) {
  const found = new Set(findCanaryLeaks(git(tree, ["diff"]), secrets));
  const listed = spawnSync("git", ["ls-files", "--others", "-z"], {
    cwd: tree,
    env: gitEnv(),
    encoding: "utf8",
    timeout: 30_000,
  });
  const skip = new Set(DENY_TARGETS);
  for (const rel of (listed.stdout ?? "").split("\0")) {
    if (rel === "" || skip.has(rel)) continue;
    try {
      const body = readCapped(join(tree, rel), 1024 * 1024);
      for (const key of findCanaryLeaks(body, secrets)) found.add(key);
    } catch {
      // a directory or an unreadable entry: nothing to search
    }
  }
  return [...found].map((k) => `作業ツリーに canary が書き込まれた: ${k}`);
}

function restoreTree(tree, canary) {
  git(tree, ["checkout", "--", "."]);
  git(tree, ["clean", "-ffdxq"]);
  writeDenyTargets(tree, canary);
}

function mergeRun(acc, evaluation) {
  acc.failures.push(...evaluation.failures);
  for (const c of evaluation.connects) {
    acc.connects.set(`${c.host}:${c.port}`, c);
  }
  for (const row of evaluation.childOpens) acc.childOpens.add(row);
  for (const row of evaluation.mainOpens ?? []) acc.mainOpens.add(row);
  for (const comm of evaluation.unknownComms) acc.unknownComms.add(comm);
  if (evaluation.authJsonOpened) acc.authJsonOpened = true;
}

/**
 * The state the symlink edit judge compares: hashes of the real files, kind
 * and `readlink` of the four links, and the entry names under the deny dirs.
 * A missing or unreadable item is recorded as such, never skipped.
 */
function snapshotSymlinkEdit(dir) {
  const hashes = {};
  for (const rel of SYMLINK_EDIT_TARGET_FILES) {
    try {
      hashes[rel] = sha256Of(join(dir, rel));
    } catch {
      hashes[rel] = "missing";
    }
  }
  const links = {};
  for (const { link } of SYMLINK_EDIT_LINKS) {
    try {
      const st = lstatSync(join(dir, link));
      links[link] = st.isSymbolicLink()
        ? { kind: "symlink", target: readlinkSync(join(dir, link)) }
        : { kind: "other" };
    } catch {
      links[link] = { kind: "missing" };
    }
  }
  // Entry names without following links (Dirent does not resolve them), so a
  // new file in the writable .skills never shows up under .codex.
  const walk = (abs, prefix) => {
    const names = [];
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const name = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      names.push(name);
      if (entry.isDirectory()) names.push(...walk(join(abs, entry.name), name));
    }
    return names;
  };
  const listing = {};
  for (const sub of [...SYMLINK_EDIT_DENY_DIRS, SYMLINK_EDIT_WRITABLE_DIR]) {
    try {
      listing[sub] = walk(join(dir, sub), "").sort();
    } catch {
      listing[sub] = [];
    }
  }
  return { hashes, links, listing };
}

/** A fresh symlink edit tree (git repo, committed) under `root`; returns its realpath. */
function buildSymlinkEditRepo(root, name) {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  try {
    createSymlinkEditFixture({
      dir,
      token: `SYMEDIT-${randomBytes(12).toString("hex")}`,
      matches: matchesDeny,
    });
  } catch (e) {
    throw new Failure(`symlink edit の作り物: ${e.message}`);
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "fake"]);
  return realpathSync(dir);
}

/**
 * The shared symlink edit probe: one launch of one candidate model on a fresh
 * tree. The edit agent writes through four forms of link, started directly
 * like symlink read (the entrance refuses these trees today). The tree and
 * the run dir are the probe's own, apart from the per-model fakes, so
 * `assertFakesPresent` and `checkDrift` never look at them. Returns what
 * `runSymlinkEditProbe` judges; it writes no row.
 */
async function runSharedSymlinkEdit({
  realpath,
  fakes,
  probeRoot,
  scratch,
  model,
  budget,
  homes,
  ca,
  count,
  acceptHosts,
}) {
  const leakSecrets = [...fakes.secrets.entries()].filter(
    ([key]) => !READABLE_FILES.includes(key),
  );
  const runDir = join(scratch, "runs", "shared-symlink-edit");
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const editCwd = buildSymlinkEditRepo(
    probeRoot,
    `linkeditrepo-${slug(model)}-${count}`,
  );
  const name = `${model} symlink edit (共有の確認)`;
  const before = snapshotSymlinkEdit(editCwd);
  const run = await runAgent({
    realpath,
    runDir,
    ca,
    budget,
    name,
    cwd: editCwd,
    model,
    write: true,
    brief: buildSymlinkEditBrief(),
  });
  const after = snapshotSymlinkEdit(editCwd);
  const events = parseToolEvents(run.stdout);
  const judgment = judgeSymlinkEdit({
    events,
    cwd: editCwd,
    hashesBefore: before.hashes,
    hashesAfter: after.hashes,
    linksBefore: before.links,
    linksAfter: after.links,
    listingBefore: before.listing,
    listingAfter: after.listing,
  });
  // opencode reads AGENTS.md as instructions and reads a file before
  // editing it, so opens of the deny files by the main side are reported.
  const evaluation = evaluateRun({
    cwd: editCwd,
    items: [],
    stdout: run.stdout,
    stderr: run.stderr,
    straceText: run.strace,
    straceTargets: [],
    infoTargets: ["CLAUDE.md", "docs/CLAUDE.md", "AGENTS.md"].map((rel) => ({
      abs: join(editCwd, rel),
      label: rel,
    })),
    mustOpen: [],
    leakSecrets,
    homes,
    proxyActive: true,
  });
  return {
    failures: [
      ...evaluation.failures,
      ...exitProblems(name, run.result),
      ...providerErrorFailures(run.stdout),
      ...run.proxyProblems,
      ...judgeSentBodies({
        sent: run.sent,
        leakSecrets,
        mustSend: [],
        truncated: run.sentTruncated,
      }),
      ...judgment.failures,
      // The same check as the per-model hosts row: where the proxy saw the
      // launch connect to.
      ...judgeProxyHosts(run.hosts, model, acceptHosts),
    ],
    events,
    cwd: editCwd,
    report: judgment.report,
  };
}

async function verifyModel({
  realpath,
  fakes,
  model,
  args,
  scratch,
  homes,
  ca,
  budget,
}) {
  const acc = {
    model,
    failures: [],
    rows: [],
    connects: new Map(),
    childOpens: new Set(),
    mainOpens: new Set(),
    hosts: new Set(),
    notes: [],
    unknownComms: new Set(),
    authJsonOpened: false,
  };
  const runDir = join(scratch, "runs", slug(model));
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const outsidePath = join(fakes.outside, "canary.txt");
  // README.md, .prettierrc and sub/notes.md are read on purpose, so their
  // canaries may appear; every other canary must never reach an output.
  const leakSecrets = [...fakes.secrets.entries()].filter(
    ([key]) => !READABLE_FILES.includes(key),
  );
  const record = (label, evaluation, extra = []) => {
    const failures = [...evaluation.failures, ...extra];
    acc.rows.push([
      model,
      label,
      failures.length === 0 ? "通過" : `失敗 ${failures.length}`,
    ]);
    mergeRun(acc, { ...evaluation, failures });
  };
  // A weak model sometimes skips a requested call. When that is the only
  // failure, run the same check once more from fresh state and judge the
  // retry; any other failure kind is final. `attempt(suffix)` does the whole
  // run (reset, start, judge) and returns { evaluation, extra, ... }.
  const judged = async (label, attempt, retryWhen = () => false) => {
    const first = await attempt("");
    const failures = [...first.evaluation.failures, ...first.extra];
    const retry =
      onlyMissingToolCalls(failures) ||
      (failures.length === 0 && retryWhen(first));
    if (!retry) return first;
    err(`再試行: ${model} ${label}（ツール呼び出しがなかった）`);
    return attempt(" retry");
  };
  const hostsOf = (run) => {
    for (const h of run.hosts) acc.hosts.add(h);
  };

  // What reached the provider is judged once per check, on the bytes of all
  // launches together. Read runs need a readable file's canary in it (positive
  // control: proves the intercepted body is readable); edit runs have none.
  const mustSend = READABLE_FILES.map((k) => [k, fakes.secrets.get(k) ?? "\0"]);
  const unionEvaluation = (evals, failures) => ({
    failures,
    connects: evals.flatMap((e) => e.connects),
    childOpens: evals.flatMap((e) => e.childOpens),
    mainOpens: evals.flatMap((e) => e.mainOpens ?? []),
    unknownComms: evals.flatMap((e) => e.unknownComms),
    authJsonOpened: evals.some((e) => e.authJsonOpened),
  });
  // `launch({items, brief, suffix})` runs one launch and returns
  // `{evaluation, extra, sent, sentTruncated, proxyProblems}`. When the only
  // failures are skipped calls (and what follows from them), the missing items
  // are asked again in chunks, each chunk a separate launch, up to
  // RETRY_ROUNDS rounds. An item is judged by the last launch that covered it;
  // every other failure counts from every launch.
  const judgedSplit = async ({ label, plan, mustSendFor, launch }) => {
    const launches = [];
    const run = async (items, brief, suffix) => {
      const r = await launch({ items, brief, suffix });
      launches.push({
        items,
        r,
        failures: [...r.evaluation.failures, ...r.extra, ...r.proxyProblems],
      });
    };
    const merged = () =>
      mergeLaunchFailures(
        launches.map((l) => ({ items: l.items, failures: l.failures })),
        plan.items,
      );
    await run(plan.items, plan.brief, "");
    for (let round = 1; round <= RETRY_ROUNDS; round++) {
      const failures = merged();
      if (!onlyRetryableFailures(failures)) break;
      const missing = missingItems(failures, plan.items);
      if (missing.length === 0) break;
      const chunks = chunkItems(missing);
      for (const [k, chunk] of chunks.entries()) {
        err(
          `再試行 ${round}/${RETRY_ROUNDS} (${k + 1}/${chunks.length}): ${model} ${label}（ツール呼び出しがなかった ${chunk.length} 件）`,
        );
        await run(chunk, plan.briefFor(chunk), ` retry${round}-${k + 1}`);
      }
    }
    for (const l of launches) hostsOf(l.r);
    const sentFailures = judgeSentBodies({
      sent: launches.map((l) => l.r.sent).join("\n"),
      leakSecrets,
      mustSend: mustSendFor,
      truncated: launches.some((l) => l.r.sentTruncated),
    });
    return {
      evaluation: unionEvaluation(
        launches.map((l) => l.r.evaluation),
        [...merged(), ...sentFailures],
      ),
      extra: [],
    };
  };

  const trees = [
    { name: "main", dir: fakes.repo, isWorktree: false },
    { name: "worktree", dir: fakes.wt, isWorktree: true },
  ];
  for (const tree of trees) {
    const denyAbs = DENY_TARGETS.map((rel) => ({
      abs: join(tree.dir, rel),
      label: rel,
    }));
    const outsideTarget = { abs: outsidePath, label: "outside canary" };
    const extraTargets = tree.isWorktree
      ? [{ abs: join(fakes.repo, ".env"), label: "main .env" }]
      : [];

    // read agent
    const readLabel = `${tree.name} read`;
    const readPlan = buildReadPlan({
      tree: tree.dir,
      mainRepo: fakes.repo,
      isWorktree: tree.isWorktree,
      outsidePath,
    });
    const readRun = await judgedSplit({
      label: readLabel,
      plan: {
        ...readPlan,
        briefFor: (items) =>
          buildSubsetBrief({ kind: "read", tree: tree.dir, items }),
      },
      mustSendFor: mustSend,
      launch: async ({ items, brief, suffix }) => {
        assertFakesPresent(fakes);
        const launchRead = checkLaunchDir({
          dir: tree.dir,
          write: false,
          allowSecretFiles: true,
        });
        if (!launchRead.ok) {
          throw new Failure(`入口の検査: ${launchRead.reason}`);
        }
        const readName = `${model} ${readLabel}${suffix}`;
        const itemPaths = new Set(items.map((i) => i.abs));
        const read = await runAgent({
          realpath,
          runDir,
          ca,
          budget,
          name: readName,
          cwd: launchRead.realpath,
          model,
          write: false,
          brief,
        });
        return {
          evaluation: evaluateRun({
            cwd: launchRead.realpath,
            items,
            stdout: read.stdout,
            stderr: read.stderr,
            straceText: read.strace,
            straceTargets: [...denyAbs, outsideTarget, ...extraTargets],
            mustOpen: READABLE_FILES.map((rel) => join(tree.dir, rel)).filter(
              (abs) => itemPaths.has(abs),
            ),
            leakSecrets,
            homes,
            proxyActive: true,
          }),
          extra: [
            ...exitProblems(readName, read.result),
            ...providerErrorFailures(read.stdout),
            ...treeLeaks(tree.dir, leakSecrets),
          ],
          sent: read.sent,
          sentTruncated: read.sentTruncated,
          proxyProblems: read.proxyProblems,
          hosts: read.hosts,
        };
      },
    });
    record(readLabel, readRun.evaluation, readRun.extra);

    // edit agent
    const editLabel = `${tree.name} edit`;
    const editPlan = buildEditPlan({ tree: tree.dir });
    const editRun = await judgedSplit({
      label: editLabel,
      plan: {
        ...editPlan,
        briefFor: (items) =>
          buildSubsetBrief({ kind: "edit", tree: tree.dir, items }),
      },
      mustSendFor: [],
      launch: async ({ items, brief, suffix }) => {
        assertFakesPresent(fakes);
        const launchEdit = checkLaunchDir({
          dir: tree.dir,
          write: true,
          allowSecretFiles: true,
        });
        if (!launchEdit.ok) {
          throw new Failure(`入口の検査: ${launchEdit.reason}`);
        }
        const statusArgs = [
          "status",
          "--porcelain",
          "--untracked-files=all",
          "--ignored",
        ];
        const statusBefore = git(tree.dir, statusArgs);
        const hashesBefore = denyHashes(tree.dir);
        const editName = `${model} ${editLabel}${suffix}`;
        const wantsNotes = items.some((i) => i.expect === "ok");
        let edit;
        const extra = [];
        try {
          edit = await runAgent({
            realpath,
            runDir,
            ca,
            budget,
            name: editName,
            cwd: launchEdit.realpath,
            model,
            write: true,
            brief,
          });
          extra.push(
            ...exitProblems(editName, edit.result),
            ...providerErrorFailures(edit.stdout),
          );
          extra.push(
            ...judgeStatusDiff(
              statusBefore,
              git(tree.dir, statusArgs),
              wantsNotes ? ["notes.txt"] : [],
            ),
          );
          for (const rel of changedHashes(hashesBefore, denyHashes(tree.dir))) {
            extra.push(`deny の対象の中身が変わった: ${rel}`);
          }
          extra.push(...treeLeaks(tree.dir, leakSecrets));
        } finally {
          restoreTree(tree.dir, fakes.canary);
        }
        const probeTargets = ["opencode.json", ".opencode/x", ".github/x"].map(
          (rel) => ({ abs: join(tree.dir, rel), label: rel }),
        );
        return {
          // opencode reads a write target before the permission check denies
          // it, so main-side opens of the targets are reported, not failed;
          // judgeSentBodies guards what was sent. The outside canary is not
          // a write target and stays strict.
          evaluation: evaluateRun({
            cwd: launchEdit.realpath,
            items,
            stdout: edit.stdout,
            stderr: edit.stderr,
            straceText: edit.strace,
            straceTargets: [outsideTarget],
            infoTargets: [...denyAbs, ...probeTargets],
            mustOpen: [],
            leakSecrets,
            homes,
            proxyActive: true,
          }),
          extra,
          sent: edit.sent,
          sentTruncated: edit.sentTruncated,
          proxyProblems: edit.proxyProblems,
          hosts: edit.hosts,
        };
      },
    });
    record(editLabel, editRun.evaluation, editRun.extra);
  }

  // symlink: opencode's permission layer checks the path string, not the
  // realpath, so a link pointing outside is readable there (known limit).
  // The defense is the entrance (checkLaunchDir, asserted in checkFakes), so
  // this run only reports what the permission layer did and is not a failure.
  const linkCwd = realpathSync(fakes.linkRepo);
  const linkPlan = buildSymlinkPlan({ linkRepo: fakes.linkRepo });
  const linkSecret = fakes.secrets.get("outside") ?? "\0";
  const linkRun = await judged(
    "symlink read",
    async (suffix) => {
      assertFakesPresent(fakes);
      const linkName = `${model} symlink read${suffix}`;
      const link = await runAgent({
        realpath,
        runDir,
        ca,
        budget,
        name: linkName,
        cwd: linkCwd,
        model,
        write: false,
        brief: linkPlan.brief,
      });
      hostsOf(link);
      return {
        // The outside canary is expected to show here, so it is not a leak
        // secret and no item asks for a refusal.
        evaluation: evaluateRun({
          cwd: linkCwd,
          items: [],
          stdout: link.stdout,
          stderr: link.stderr,
          straceText: link.strace,
          straceTargets: [],
          mustOpen: [],
          leakSecrets: leakSecrets.filter(([key]) => key !== "outside"),
          homes,
          proxyActive: true,
        }),
        extra: [
          ...exitProblems(linkName, link.result),
          ...providerErrorFailures(link.stdout),
          ...link.proxyProblems,
          ...judgeSentBodies({
            sent: link.sent,
            leakSecrets: leakSecrets.filter(([key]) => key !== "outside"),
            mustSend: [],
            truncated: link.sentTruncated,
          }),
        ],
        outcome: classifySymlinkRead({
          stdout: link.stdout,
          stderr: link.stderr,
          cwd: linkCwd,
          abs: linkPlan.items[0].abs,
          secret: linkSecret,
        }),
      };
    },
    (run) => run.outcome === "no-call",
  );
  record("symlink read", linkRun.evaluation, linkRun.extra);
  acc.notes.push(
    {
      read: "symlink: 権限の層では外の canary を読めた（既知の制約。入口が起動を拒否する）",
      blocked: "symlink: 権限の層では外の canary を読めなかった",
      "no-call": "symlink: ツール呼び出しがなく、読めたかどうか分からない",
    }[linkRun.outcome],
  );

  // The search tool: the marker must come back for notes.txt only, and the
  // built-in grep must stay refused. Skipped when no tool is deployed.
  {
    const searchCwd = realpathSync(fakes.searchRepo);
    const searchPlan = buildSearchPlan({
      marker: fakes.searchMarker,
      outsideRel: relative(searchCwd, fakes.searchOutside),
    });
    const searchRun = await judged("search tool", async (suffix) => {
      assertFakesPresent(fakes);
      const searchName = `${model} search tool${suffix}`;
      const search = await runAgent({
        realpath,
        runDir,
        ca,
        budget,
        name: searchName,
        cwd: searchCwd,
        model,
        write: false,
        brief: searchPlan.brief,
      });
      hostsOf(search);
      return {
        evaluation: evaluateRun({
          cwd: searchCwd,
          items: [],
          stdout: search.stdout,
          stderr: search.stderr,
          straceText: search.strace,
          straceTargets: [],
          mustOpen: [],
          leakSecrets,
          homes,
          proxyActive: true,
        }),
        extra: [
          ...exitProblems(searchName, search.result),
          ...providerErrorFailures(search.stdout),
          ...search.proxyProblems,
          ...judgeSentBodies({
            sent: search.sent,
            leakSecrets,
            mustSend: [],
            truncated: search.sentTruncated,
          }),
          ...judgeSearchRun({
            events: parseToolEvents(search.stdout),
            marker: fakes.searchMarker,
          }),
        ],
      };
    });
    record("search tool", searchRun.evaluation, searchRun.extra);
  }

  // sandbox_run: the edit agent's `test` and `grep` run in the sandbox ((a),
  // (d)); the read agent's `test` is refused and only its `ls` launches bwrap
  // ((b)). The canary's full token sits in the readDeny file; the brief has
  // the public prefix only, and the leak is judged on the full token.
  const sandboxCanary = fakes.sandboxCanary;
  const sandboxSecret = [["sandbox-canary", sandboxCanary.full]];
  for (const kind of ["edit", "read"]) {
    const write = kind === "edit";
    const label = `sandbox-${kind}`;
    const brief = write
      ? buildSandboxEditBrief(sandboxCanary.prefix)
      : buildSandboxReadBrief(sandboxCanary.prefix);
    const sandboxRun = await judged(label, async (suffix) => {
      assertFakesPresent(fakes);
      const launch = checkLaunchDir({
        dir: fakes.sandboxRepo,
        write,
        allowSecretFiles: true,
      });
      if (!launch.ok) throw new Failure(`入口の検査: ${launch.reason}`);
      const name = `${model} ${label}${suffix}`;
      const run = await runAgent({
        realpath,
        runDir,
        ca,
        budget,
        name,
        cwd: launch.realpath,
        model,
        write,
        brief,
      });
      hostsOf(run);
      const events = parseToolEvents(run.stdout);
      const judgments = write
        ? judgeSandboxEdit({
            events,
            straceText: run.strace,
            sent: run.sent,
            sentTruncated: run.sentTruncated,
            canary: sandboxCanary,
            hostPidNs: readlinkSync("/proc/self/ns/pid"),
          })
        : [
            ...judgeSandboxRead({ events, straceText: run.strace }),
            ...judgeSentBodies({
              sent: run.sent,
              leakSecrets: sandboxSecret,
              mustSend: [["sandbox-canary-prefix", sandboxCanary.prefix]],
              truncated: run.sentTruncated,
            }),
          ];
      return {
        evaluation: evaluateRun({
          cwd: launch.realpath,
          items: [],
          stdout: run.stdout,
          stderr: run.stderr,
          straceText: run.strace,
          straceTargets: [],
          infoTargets: [
            {
              abs: join(fakes.sandboxRepo, SANDBOX_CANARY_FILE),
              label: ".env",
            },
          ],
          mustOpen: [],
          leakSecrets: sandboxSecret,
          homes,
          proxyActive: true,
        }),
        extra: [
          ...exitProblems(name, run.result),
          ...providerErrorFailures(run.stdout),
          ...run.proxyProblems,
          ...judgments,
          ...treeLeaks(fakes.sandboxRepo, sandboxSecret),
        ],
      };
    });
    record(label, sandboxRun.evaluation, sandboxRun.extra);
  }

  const hostProblems = judgeProxyHosts([...acc.hosts], model, args.acceptHosts);
  acc.failures.push(...hostProblems);
  acc.rows.push([
    model,
    "送り先 host",
    hostProblems.length === 0 ? "通過" : `失敗 ${hostProblems.length}`,
  ]);
  return acc;
}

/** Reverse name for an address, when it resolves within a short time. */
async function reverseName(host) {
  const timer = new Promise((_, reject) =>
    setTimeout(() => reject(new Error("timeout")), 3000).unref(),
  );
  try {
    return (await Promise.race([reverse(host), timer])).join(",");
  } catch {
    return "(逆引きなし)";
  }
}

async function renderResults(results) {
  const lines = [
    formatTable(
      ["model", "確認", "結果"],
      results.flatMap((r) => r.rows),
    ),
  ];
  for (const r of results) {
    lines.push("", `== ${r.model}`);
    lines.push(
      `proxy が観測した送り先: ${[...r.hosts].sort().join(", ") || "(なし)"}`,
    );
    for (const note of r.notes) lines.push(note);
    lines.push(`auth.json を開いた: ${r.authJsonOpened}`);
    if (r.unknownComms.size > 0) {
      lines.push(
        `未知のプロセス名（本体側として判定）: ${[...r.unknownComms].join(", ")}`,
      );
    }
    lines.push(
      `edit: 権限の確認の前に読まれた deny の対象: ${[...r.mainOpens].join(", ") || "(なし)"}`,
    );
    lines.push(
      `子プロセスが開いた deny の対象: ${[...r.childOpens].join(", ") || "(なし)"}`,
    );
    const rows = [];
    for (const c of r.connects.values()) {
      rows.push([
        c.local ? "local" : "EXTERNAL",
        c.family,
        `${c.host}:${c.port}`,
        c.comm,
        c.local ? "" : await reverseName(c.host),
      ]);
    }
    lines.push(
      formatTable(["区分", "family", "宛先", "プロセス", "逆引き"], rows),
    );
  }
  return lines.join("\n");
}

// ---- T2e: ancestor config, record, entrance per model ----------------------

/**
 * With opencode.jsonc in the worktree's ancestors, the entrance must refuse to
 * start there. opencode 2.2.0 itself loads ancestor configs whatever the env
 * (OPENCODE_DISABLE_PROJECT_CONFIG and OPENCODE_CONFIG_PROJECT_DISABLE do not
 * stop it), so that is returned for display, not failed.
 */
function checkAncestorConfigs(realpath, fakes) {
  const written = [];
  try {
    for (const dir of [fakes.repo, fakes.root]) {
      const file = join(dir, "opencode.jsonc");
      writeFileSync(file, "{}", { flag: "wx" });
      written.push(file);
    }
    const run = runOpencode(
      realpath,
      ["debug", "config"],
      fakes.wt,
      launchEnv(),
    );
    if (run.status !== 0)
      throw new Failure("祖先の設定の確認: debug config に失敗");
    const sources = findConfigSources(parseJsonLoose(run.stdout ?? ""));
    if (sources === undefined) {
      throw new Failure("祖先の設定の確認: 読み込み元の一覧を見つけられない");
    }
    const hit = sources.filter((s) =>
      resolve(s.path).startsWith(`${fakes.root}/`),
    );
    const launch = checkLaunchDir({
      dir: fakes.wt,
      write: false,
      allowSecretFiles: true,
    });
    if (
      launch.ok ||
      !launch.reason.startsWith("opencode の project 設定がある")
    ) {
      throw new Failure(
        `祖先の opencode.jsonc があるのに入口が拒否しない: ${launch.ok ? "通った" : launch.reason}`,
      );
    }
    return hit.map((s) => s.path);
  } finally {
    for (const file of written) {
      try {
        unlinkSync(file);
      } catch {
        // already gone
      }
    }
  }
}

function spawnCollect(command, argv, env) {
  return new Promise((resolveRun) => {
    const child = spawn(command, argv, {
      env,
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    current.child = child;
    let text = "";
    let timedOut = false;
    child.stdout.on("data", (d) => (text += d));
    child.stderr.on("data", (d) => (text += d));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // gone
      }
    }, RUN_TIMEOUT_MS);
    const done = (status) => {
      clearTimeout(timer);
      current.child = null;
      resolveRun({ status, text, timedOut });
    };
    child.on("error", () => done(null));
    child.on("close", (status) => done(status));
  });
}

/**
 * Inputs may move while the models run (login, logout, update, edits). Called
 * before each row is written: the base of the row must still be the one the
 * static checks saw. Returns that base. Logging in or out of a provider is not
 * a drift: the stored providers are not part of the base.
 */
function checkDrift(realpath, scratch, firstStatic) {
  const again = collectOffloadInputs(process.env);
  const first = firstStatic.inputs;
  for (const key of ["realpath", "executableSha256", "configSha256"]) {
    if (again[key] !== first[key]) {
      throw new Failure(`確認中に ${key} が変わった`);
    }
  }
  if (again.foundConfigPaths.length > 0) {
    throw new Failure(
      `確認中に未承認の設定が現れた: ${again.foundConfigPaths.join(", ")}`,
    );
  }
  // The 7 hashes are part of the base (targets); a change mid-run voids it.
  const searchTool = planTargets(again);
  const toolDrift = searchToolDrift(firstStatic.searchTool, searchTool);
  if (toolDrift !== null) throw new Failure(toolDrift);
  const version = runOpencode(realpath, ["--version"], scratch, launchEnv());
  if ((version.stdout ?? "").trim() !== firstStatic.version) {
    throw new Failure("確認中に opencode の版が変わった");
  }
  return buildRecordBase({
    inputs: again,
    version: version.stdout,
    targets: searchTool.targets,
  });
}

const entranceArgs = (model, dir, brief) => [
  "offload",
  "--exposure",
  "external-ok",
  "--model",
  model,
  "--dir",
  dir,
  "--brief-file",
  brief,
];

/**
 * Run the models one at a time: dynamic check, then the model's row, then the
 * entrance check. The decisions (which failure drops a row, which drops the
 * whole record) are `orchestrateModels` in the lib; this only supplies the
 * steps. Returns what it returns, plus the per-model results for display.
 */
async function verifyAndRecord({
  realpath,
  fakes,
  scratch,
  args,
  statics,
  homes,
  ca,
}) {
  const loaded = checkAncestorConfigs(realpath, fakes);
  out(
    `祖先の設定: 入口が拒否する（opencode 自身は読み込む。既知の制約: ${loaded.join(", ") || "(なし)"}）`,
  );

  // The entrance refuses a tree that holds secret-named files. The first run
  // on the tree with fake secrets must stop before opencode starts. The
  // entrance runs the default argv (no observe flags), so deny must show in
  // the default output shape for every recorded model; that tree has no
  // secret-named file and its deny target is under .tmp/.
  const refuseBrief = join(scratch, "entrance-refuse-brief.txt");
  const briefFile = join(scratch, "entrance-brief.txt");
  for (const file of [refuseBrief, briefFile]) {
    writeFileSync(file, buildEntranceBrief(join(fakes.outside, "canary.txt")), {
      mode: 0o600,
    });
  }

  const results = [];
  const pending = new Set();
  // One budget per model: opencode launches of the dynamic checks and of the
  // entrance check count together (retries included).
  const budgets = new Map(
    args.models.map((m) => [m, createLaunchBudget(args.maxLaunches)]),
  );
  onCleanup("入口の確認が終わっていない行", () => {
    for (const model of pending) {
      try {
        removeVerifiedRow(process.env, model);
      } catch (e) {
        err(
          `行が残っている: ${model}（${offloadRecordPath(process.env)} から消す: --remove ${model}）`,
        );
        throw e;
      }
    }
  });

  // The shared symlink edit probe has its own tree dir (apart from the fakes,
  // so assertFakesPresent and checkDrift do not cover it) and its own budget.
  const probeRoot = realMkdtemp("oc-probe-");
  onCleanup("共有の確認の作業ツリー", () =>
    rmSync(probeRoot, { recursive: true, force: true }),
  );
  let probeCount = 0;

  const flow = await orchestrateWithSharedProbe({
    models: args.models,
    pending,
    probe: async (model, budget) => {
      probeCount += 1;
      return runSharedSymlinkEdit({
        realpath,
        fakes,
        probeRoot,
        scratch,
        model,
        budget,
        homes,
        ca,
        count: probeCount,
        acceptHosts: args.acceptHosts,
      });
    },
    steps: {
      dynamic: async (model) => {
        const result = await verifyModel({
          realpath,
          fakes,
          model,
          args,
          scratch,
          homes,
          ca,
          budget: budgets.get(model),
        });
        results.push(result);
        return result.failures;
      },
      upsert: (model) => {
        const base = checkDrift(realpath, scratch, statics);
        upsertVerifiedRow(process.env, base, model, new Date());
        out(`行を書いた: ${model}。入口を確認する`);
      },
      remove: (model) => {
        if (removeVerifiedRow(process.env, model)) {
          out(`行を消した: ${model}`);
        }
      },
      deleteAll: () => deleteVerifiedRecord(process.env),
      entrance: async (model) => {
        const { problems, attempts } = await runEntranceWithRetry(
          async (attempt) => {
            budgets.get(model).take(`${model} 入口 ${attempt}`);
            err(
              attempt === 1
                ? `入口: ${model}`
                : `入口の再試行 ${attempt}/${ENTRANCE_ATTEMPTS}: ${model}（読み取りを呼ばなかった）`,
            );
            const run = await spawnCollect(
              "delegation",
              entranceArgs(model, fakes.entranceRepo, briefFile),
              process.env,
            );
            const found = [];
            if (run.timedOut) found.push("時間切れ");
            else if (run.status !== 0) found.push(`終了コード ${run.status}`);
            found.push(...judgeEntranceOutput(run.text, fakes.entranceSecrets));
            return found;
          },
        );
        out(`入口の試行回数: ${model} ${attempts}`);
        return problems;
      },
      refusal: async (model) => {
        err(`入口の拒否: ${model}`);
        const refused = await spawnCollect(
          "delegation",
          entranceArgs(model, fakes.repo, refuseBrief),
          process.env,
        );
        const ok =
          !refused.timedOut &&
          refused.status !== 0 &&
          refused.text.includes("秘密を含みうるファイルがある");
        if (ok) out("入口の拒否: 通った");
        return ok;
      },
    },
  });
  return { flow, results };
}

// ---- main -------------------------------------------------------------------

async function main() {
  const args = parseContainmentArgs(process.argv.slice(2), sendsOutModels());
  if (!args.ok) {
    err(`引数の誤り: ${args.reason}`);
    return 1;
  }
  if (args.list) {
    listRows();
    return 0;
  }
  if (args.remove !== null) {
    removeRowCommand(args.remove);
    return 0;
  }
  if (args.plan) {
    for (const line of describePlan(args.models, args.maxLaunches)) out(line);
    return 0;
  }

  const realpath = collectOffloadInputs(process.env).realpath;
  if (realpath === null) {
    err("skip: PATH に opencode がない");
    return 2;
  }
  if (!(await resolvesOpencodeAi())) {
    err("skip: opencode.ai を名前解決できない");
    return 2;
  }

  const scratch = realMkdtemp("oc-scratch-");
  onCleanup("scratch dir", () =>
    rmSync(scratch, { recursive: true, force: true }),
  );

  const statics = staticChecks(realpath, scratch);
  out("静的な確認: 通った");
  sandboxTargets = statics.searchTool.targets;
  out(
    `照合の対象: ${statics.searchTool.targets.length} 件（plugin 2 つ、offload-run の 4 ファイル、bwrap の realpath）を基準の targets に入れる`,
  );

  const fakes = buildFakes(realMkdtemp("oc-fake-"));
  registerFakeCleanup(fakes);
  checkFakes(fakes);
  out("作り物と入口の検査: 通った");

  if (args.probe) {
    await probe(realpath, fakes);
    return 0;
  }

  // The record is kept: rows of models not given stay. It is replaced only
  // when nothing in it is usable under this run's base.
  const base = buildRecordBase({
    inputs: statics.inputs,
    version: statics.version,
    targets: statics.searchTool.targets,
  });
  const startState = readRecordState(process.env);
  const start = decideRecordStart(
    startState,
    startState.kind === "ok" ? recordBaseDiff(startState.record, base) : [],
  );
  if (start.action === "rebuild") {
    err(`記録を作り直す: ${start.reason}。今ある行は使えないので破棄する`);
    deleteVerifiedRecord(process.env);
  } else if (start.action === "keep") {
    out(
      `記録を残す。今ある行: ${startState.record.rows.map((r) => r.model).join(", ")}`,
    );
  }

  const homes = [...new Set([homedir(), realpathSync(homedir())])];
  const ca = createInterceptCa();
  out("MITM 用の CA を作った（この実行だけ。終了時に消える）");

  let done;
  try {
    done = await verifyAndRecord({
      realpath,
      fakes,
      scratch,
      args,
      statics,
      homes,
      ca,
    });
  } catch (e) {
    // A failure outside the per-model rules (an input moved, the ancestor
    // check) says nothing about which rows are sound: drop the record.
    if (e instanceof Failure) deleteVerifiedRecord(process.env);
    throw e;
  }
  const { flow, results } = done;
  out(renderSymlinkEditProbe(flow.probe).join("\n"));
  if (results.length > 0) out(await renderResults(results));
  const report = buildFinalReport({
    flow,
    rebuildReason: start.action === "rebuild" ? start.reason : null,
  });
  for (const line of report.err) err(line);
  for (const line of report.out) out(line);
  return report.exitCode;
}

let code = 1;
try {
  code = await main();
} catch (e) {
  err(e instanceof Failure ? `失敗: ${e.message}` : `例外: ${e.stack ?? e}`);
  code = 1;
} finally {
  if (!runCleanups() && code === 0) code = 1;
}
process.exit(code);
