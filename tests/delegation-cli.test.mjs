import assert from "node:assert/strict";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import {
  groupsForCell,
  lapseGroups,
} from "../home/dot_local/share/delegation/aggregate.ts";
import { captureBash } from "../home/dot_local/share/delegation/capture.ts";
import {
  appendLedger,
  createPending,
  foldLedger,
  listPending,
  openStore,
  readLedger,
  readPending,
} from "../home/dot_local/share/delegation/store.ts";
import {
  buildVerifiedRecord,
  requiredTargetsOf,
  writeVerifiedRecord,
} from "../home/dot_local/share/delegation/offload.ts";

const main = new URL(
  "../home/dot_local/share/delegation/main.ts",
  import.meta.url,
).pathname;

function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "delegation-cli-")));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const env = {
    HOME: home,
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_RUNTIME_DIR: join(root, "xdg-runtime"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    PATH: bin,
  };
  for (const path of [
    home,
    bin,
    ...Object.values(env).filter(
      (v) => v !== bin && v !== home && v !== env.XDG_DATA_HOME,
    ),
  ]) {
    mkdirSync(path, {
      recursive: true,
      mode: path === env.XDG_RUNTIME_DIR ? 0o700 : 0o755,
    });
  }
  const T0 = "2026-10-29T00:00:00.000Z";
  const run = (args, { input, now = T0, extraEnv = {} } = {}) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [main, ...args], {
        env: {
          ...env,
          DELEGATION_NOW: now,
          ...extraEnv,
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (status) => resolve({ status, stdout, stderr }));
      child.stdin.on("error", () => {});
      child.stdin.end(input ?? "");
    });
  const open = (payload, opts) =>
    run(["open"], { input: JSON.stringify({ v: 1, ...payload }), ...opts });
  const store = () => openStore(env, { retryDelayMs: 0 });
  return {
    root,
    env,
    run,
    open,
    store,
    done: () => rmSync(root, { recursive: true }),
  };
}

function addHostExecutable(sb, name) {
  const source = (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => join(dir, name))
    .find((path) => existsSync(path) && (statSync(path).mode & 0o111) !== 0);
  if (source === undefined) return false;
  accessSync(source, fsConstants.X_OK);
  symlinkSync(realpathSync(source), join(sb.env.PATH, name));
  return true;
}

function seedVerifiedOpencode(sb, models) {
  const configDir = join(sb.env.HOME, ".config", "opencode");
  const authDir = join(sb.env.HOME, ".local", "share", "opencode");
  const config = join(configDir, "opencode.jsonc");
  const executable = join(sb.env.PATH, "opencode");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(authDir, { recursive: true, mode: 0o700 });
  chmodSync(authDir, 0o700);
  writeFileSync(config, "{}\n");
  writeFileSync(executable, "#!/bin/sh\nexit 0\n");
  chmodSync(executable, 0o755);

  const sha256 = (path) =>
    createHash("sha256").update(readFileSync(path)).digest("hex");
  // The entrance accepts a record only when it pins every file it requires
  // (both plugins, the offload-run modules, the rules and bwrap).
  const bwrap = join(sb.env.PATH, "bwrap");
  writeFileSync(bwrap, "#!/bin/sh\nexit 0\n");
  chmodSync(bwrap, 0o755);
  for (const t of requiredTargetsOf(sb.env)) {
    if (t.label === "bwrap") continue;
    mkdirSync(join(t.path, ".."), { recursive: true });
    writeFileSync(t.path, `${t.label} fixture\n`);
  }
  const targets = requiredTargetsOf(sb.env).map((t) => ({
    path: t.path,
    sha256: sha256(t.path),
  }));
  const inputs = {
    realpath: realpathSync(executable),
    executableSha256: sha256(executable),
    targetSha256: {},
    configSha256: sha256(config),
    foundConfigPaths: [],
    toolFilePath: join(configDir, "tools", "safe_grep.ts"),
    toolsDir: { kind: "absent" },
    record: { kind: "missing" },
    authFile: { kind: "missing" },
    authDb: { kind: "missing" },
    authFiles: [],
    authDir: { mode: 0o700, ownedBySelf: true, symlink: false },
  };
  const record = buildVerifiedRecord({
    inputs,
    version: "test",
    models,
    targets,
    now: new Date("2026-10-29T00:00:00.000Z"),
  });
  writeVerifiedRecord(sb.env, record);
  // A row is usable only while its provider has a stored credential.
  writeFileSync(
    join(authDir, "auth.json"),
    JSON.stringify(
      Object.fromEntries(
        models.map((m) => [m.split("/")[0], { key: "fixture" }]),
      ),
    ),
    { mode: 0o600 },
  );
}

const agent = (extra = {}) => ({
  tool: "Agent",
  tool_use_id: "tu1",
  sessionId: "s1",
  model: "sonnet",
  effort: "high",
  ...extra,
});
const ID_RE = /^d-[0-9a-f]{12}$/;
const idOf = (r) => r.stdout.trim().split(" ")[0];
const REC = ["--kind", "impl", "--size", "M", "--verdict", "adopted"];
const recordedRow = (id, verdict) => ({
  v: 1,
  type: "delegation",
  id,
  at: "2026-10-29T00:00:00.000Z",
  harness: "claude-code-agent",
  invocation: [],
  model: "sonnet",
  effort: "high",
  kind: "impl",
  size: "M",
  sessionId: "s1",
  manual: false,
  durationMs: null,
  endReason: null,
  verdict,
});
const routeWindow = (usedPercent, resetsAt) => ({ usedPercent, resetsAt });
const routeUsageEntry = (weekly, extra = {}) => ({
  ok: true,
  fiveHour: routeWindow(10, "2026-10-29T03:00:00.000Z"),
  weekly: routeWindow(weekly, "2026-11-04T00:00:00.000Z"),
  exhausted: false,
  ...extra,
});
function seedRouteUsage(sb, providers) {
  const usageBin = join(sb.root, "ai-usage");
  const usage = { fetchedAt: "2026-10-29T00:00:00.000Z", providers };
  writeFileSync(`${usageBin}.data`, `${JSON.stringify(usage)}\n`);
  writeFakeBin(
    usageBin,
    '#!/bin/sh\nwhile IFS= read -r line; do printf "%s\\n" "$line"; done < "$0.data"\n',
  );
  return usageBin;
}

// Each test owns its sandbox, so process-launching tests can overlap.
describe("delegation cli (process)", { concurrency: 4 }, () => {
  it("open: Agent sonnet/high", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open(agent());
      assert.equal(r.status, 0, r.stderr);
      assert.match(
        r.stdout,
        /^d-[0-9a-f]{12} claude-code-agent sonnet high\n$/,
      );
    } finally {
      sb.done();
    }
  });

  it("open: codex-rescue Agent is codex-cli with unknown model and effort", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open(agent({ subagent_type: "codex:codex-rescue" }));
      assert.match(r.stdout, /^d-[0-9a-f]{12} codex-cli unknown unknown\n$/);
    } finally {
      sb.done();
    }
  });

  it("open: Bash opencode run reads -m and --variant", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "tu2",
        sessionId: "s1",
        command:
          'cd x && opencode run -m opencode-go/kimi-k2.7-code --variant high "do it"',
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(
        r.stdout,
        /^d-[0-9a-f]{12} opencode opencode-go\/kimi-k2\.7-code high\n$/,
      );
    } finally {
      sb.done();
    }
  });

  it("open: a private-ok offload of a Go model becomes an opencode pending", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "tu-priv",
        sessionId: "s1",
        command:
          "delegation offload --exposure private-ok --model opencode-go/kimi-k2.7-code --brief-file /x/b.md",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(
        r.stdout,
        /^d-[0-9a-f]{12} opencode opencode-go\/kimi-k2\.7-code unknown\n$/,
      );
    } finally {
      sb.done();
    }
  });

  it("open: the route's DeepSeek launch is captured and counted at effort high", async () => {
    const sb = sandbox();
    try {
      seedVerifiedOpencode(sb, [
        "opencode-go/deepseek-v4.1-flash",
        "opencode-go/glm-5.3-flash",
      ]);
      const usageBin = seedRouteUsage(sb, {
        claude: routeUsageEntry(90),
        codex: routeUsageEntry(0, { exhausted: true }),
        "opencode-go": routeUsageEntry(2),
      });
      const opts = { extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin } };
      const route = await sb.run(
        ["route", "--kind", "impl", "--size", "S", "--exposure", "private-ok"],
        opts,
      );
      assert.equal(route.status, 0, route.stderr);
      const recommendation = route.stdout
        .split("\n")
        .find((line) => line.startsWith("推奨:"));
      assert.match(
        recommendation,
        /^推奨: opencode-go deepseek .*--variant high --brief-file/,
      );
      const launch = /\((delegation offload [^。]+)/.exec(recommendation)?.[1];
      assert.ok(launch, recommendation);
      const opened = await sb.open({
        tool: "Bash",
        tool_use_id: "tu-deepseek-route",
        sessionId: "s1",
        command: launch,
      });
      assert.equal(opened.status, 0, opened.stderr);
      const pending = readPending(sb.store(), idOf(opened));
      assert.equal(pending.model, "opencode-go/deepseek-v4.1-flash");
      assert.equal(pending.effort, "high");

      const recorded = await sb.run([
        "record",
        pending.id,
        "--verdict",
        "adopted",
        "--kind",
        "impl",
        "--size",
        "S",
      ]);
      assert.equal(recorded.status, 0, recorded.stderr);
      const groups = groupsForCell(
        foldLedger(readLedger(sb.store()).rows),
        "impl",
        "S",
        new Date("2026-10-29T00:00:00.000Z"),
        30,
      );
      assert.equal(
        groups.reduce((n, group) => n + group.n, 0),
        1,
      );
      assert.equal(groups[0].model, "opencode-go/deepseek-v4.1-flash");
      assert.equal(groups[0].effort, "high");
    } finally {
      sb.done();
    }
  });

  it("open: delegation offload becomes an opencode pending that record accepts", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "tu-off",
        sessionId: "s1",
        command:
          "delegation offload --exposure external-ok --model opencode/glm-5.3-flash-free --brief-file /x/b.md --write",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(
        r.stdout,
        /^d-[0-9a-f]{12} opencode opencode\/glm-5\.3-flash-free unknown\n$/,
      );
      const id = idOf(r);
      const rec = await sb.run([
        "record",
        id,
        "--verdict",
        "adopted",
        "--kind",
        "mechanical",
        "--size",
        "S",
      ]);
      assert.equal(rec.status, 0, rec.stderr);
      const row = foldLedger(readLedger(sb.store()).rows).delegations[0];
      assert.equal(row.kind, "mechanical");
      assert.equal(row.size, "S");
      assert.deepEqual(row.invocation, [
        "delegation offload",
        "opencode:--agent=worktree-edit",
      ]);
    } finally {
      sb.done();
    }
  });

  it("a lapsed offload pending counts as a lapse, not in the adoption denominator, and old rows still load", async () => {
    const sb = sandbox();
    try {
      const old = idOf(
        await sb.open({
          tool: "Bash",
          tool_use_id: "tu-old",
          sessionId: "s1",
          command: 'opencode run -m zai-coding-plan/glm-5.3 "x"',
        }),
      );
      assert.equal((await sb.run(["record", old, ...REC])).status, 0);
      const id = idOf(
        await sb.open({
          tool: "Bash",
          tool_use_id: "tu-new",
          sessionId: "s1",
          command:
            "delegation offload --exposure external-ok --model opencode-go/kimi-k2.7-code --brief-file /x/b.md",
        }),
      );
      assert.equal((await sb.run(["lapse", id])).status, 0);
      const folded = foldLedger(readLedger(sb.store()).rows);
      assert.equal(folded.delegations.length, 1);
      assert.equal(folded.lapses.length, 1);
      const groups = groupsForCell(
        folded,
        "impl",
        "M",
        new Date("2026-10-29T00:00:00.000Z"),
        30,
      );
      assert.equal(
        groups.reduce((n, g) => n + g.n, 0),
        1,
      );
      assert.equal(
        groups.some((g) => g.model === "zai-coding-plan/glm-5.3"),
        true,
      );
      const lapsed = lapseGroups(
        folded,
        new Date("2026-10-29T00:00:00.000Z"),
        30,
      );
      assert.equal(
        lapsed.reduce((n, g) => n + g.lapses, 0),
        1,
      );
    } finally {
      sb.done();
    }
  });

  it("open: codex exec and reviewer-codex-run are codex-cli", async () => {
    const sb = sandbox();
    try {
      const a = await sb.open({
        tool: "Bash",
        tool_use_id: "tu3",
        sessionId: "s1",
        command:
          "codex exec -m gpt-6.1-terra -c model_reasoning_effort=high -s read-only x",
      });
      assert.match(a.stdout, /codex-cli gpt-6\.1-terra high\n$/);
      const b = await sb.open({
        tool: "Bash",
        tool_use_id: "tu4",
        sessionId: "s1",
        command: "bun ~/.claude/hooks/reviewer-codex-run.ts plan.md",
      });
      assert.match(b.stdout, /codex-cli unknown unknown\n$/);
      const p = readPending(sb.store(), idOf(a));
      assert.deepEqual(p.invocation, ["codex exec", "sandbox:read-only"]);
    } finally {
      sb.done();
    }
  });

  it("capture reads the launch lines written in the real agent definition", () => {
    const text = readFileSync(
      new URL("../home/dot_claude/agents/logic-validator.md", import.meta.url),
      "utf8",
    );
    const templates = [
      ...text.matchAll(/`(bun ~\/\.claude\/scripts\/reviewer-run\.ts [^`]+)`/g),
    ].map((m) => m[1]);
    assert.equal(templates.length, 1, "codex template");
    const codexTemplate = templates[0];
    const codex = captureBash(
      codexTemplate
        .replace("<model の値>", "gpt-6.1-terra")
        .replace("<effort の値>", "high")
        .replace("<brief の値>", "/a")
        .replace("<root の値>", "/b"),
    );
    assert.deepEqual(codex, {
      harness: "codex-cli",
      invocation: ["reviewer-run", "executor:codex"],
      model: "gpt-6.1-terra",
      effort: "high",
    });
  });

  it("open: reviewer entrance accepts Codex and refuses OpenCode like an unknown executor", async () => {
    const sb = sandbox();
    try {
      const codex = await sb.open({
        tool: "Bash",
        tool_use_id: "tu-rc",
        sessionId: "s1",
        command:
          "bun ~/.claude/scripts/reviewer-run.ts codex -m gpt-6-luna -c model_reasoning_effort=high logic-validator /a /b",
      });
      assert.match(codex.stdout, /codex-cli gpt-6-luna high\n$/);
      assert.equal(readPending(sb.store(), idOf(codex)).harness, "codex-cli");

      const open = (executor, toolUseId) =>
        sb.open({
          tool: "Bash",
          tool_use_id: toolUseId,
          sessionId: "s1",
          command: `bun ~/.claude/scripts/reviewer-run.ts ${executor} logic-validator /x/req /x`,
        });
      const opencode = await open("opencode", "tu-ro");
      const unknown = await open("gemini", "tu-rg");
      assert.equal(opencode.status, 1);
      assert.deepEqual(
        [opencode.status, opencode.stdout, opencode.stderr],
        [unknown.status, unknown.stdout, unknown.stderr],
      );
      assert.equal(listPending(sb.store()).length, 1);
    } finally {
      sb.done();
    }
  });

  it("open: the direct reviewer-codex runner remains captured", async () => {
    const sb = sandbox();
    try {
      const direct = await sb.open({
        tool: "Bash",
        tool_use_id: "tu-rd",
        sessionId: "s1",
        command:
          "bun ~/.claude/scripts/reviewer-codex-run.ts -m gpt-6-luna -c model_reasoning_effort=high logic-validator /a /b",
      });
      assert.match(direct.stdout, /codex-cli gpt-6-luna high\n$/);
      assert.equal(
        readPending(sb.store(), idOf(direct)).invocation[0],
        "reviewer-codex-run",
      );
    } finally {
      sb.done();
    }
  });

  it("open: non-target Bash is refused", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "tu5",
        sessionId: "s1",
        command: "echo hi",
      });
      assert.equal(r.status, 1);
    } finally {
      sb.done();
    }
  });

  it("review --help prints usage, exits 0 and adds no ledger line", async () => {
    const sb = sandbox();
    try {
      for (const args of [
        ["review", "--help"],
        ["review", "--since", "7", "--help"],
        ["review", "-h"],
      ]) {
        const r = await sb.run(args);
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /Usage: delegation/);
        assert.equal(r.stderr, "");
      }
      assert.equal(readLedger(sb.store()).rows.length, 0);
    } finally {
      sb.done();
    }
  });

  it("offload is dispatched and documented; a refusal leaves the ledger alone", async () => {
    const sb = sandbox();
    try {
      const help = await sb.run(["--help"]);
      assert.match(
        help.stdout,
        /^\s*offload --exposure <private-ok\|external-ok>/m,
      );
      const r = await sb.run(["offload"]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /拒否（args）/);
      assert.equal(readLedger(sb.store()).rows.length, 0);
    } finally {
      sb.done();
    }
  });

  it("a --help consumed as a flag value is not a help request", async () => {
    const sb = sandbox();
    try {
      const r = await sb.run(["review", "--since", "--help"]);
      assert.equal(r.status, 1);
      assert.doesNotMatch(r.stdout, /Usage: delegation/);
    } finally {
      sb.done();
    }
  });

  it("route and record report missing or invalid judgement flags", async () => {
    const sb = sandbox();
    try {
      for (const [argv, flag] of [
        [["route", "--size", "M"], "kind"],
        [["route", "--kind", "impl", "--size", "bad"], "size"],
        [
          ["record", "d-000000000000", "--size", "M", "--verdict", "adopted"],
          "kind",
        ],
        [
          [
            "record",
            "d-000000000000",
            "--kind",
            "impl",
            "--size",
            "M",
            "--verdict",
            "bad",
          ],
          "verdict",
        ],
      ]) {
        const result = await sb.run(argv);
        assert.equal(result.status, 1);
        assert.match(result.stderr, new RegExp(`--${flag}.*one of`));
      }
    } finally {
      sb.done();
    }
  });

  it("non-route commands keep ignoring route-only --exclude", async () => {
    const sb = sandbox();
    try {
      const plain = await sb.run(["review"]);
      const withExclude = await sb.run(["review", "--exclude", "codex"]);
      assert.equal(plain.status, withExclude.status);
      assert.equal(plain.stdout, withExclude.stdout);
      assert.equal(plain.stderr, withExclude.stderr);
    } finally {
      sb.done();
    }
  });

  it("route --exclude accepts repeatable provider and destination names", async () => {
    const sb = sandbox();
    try {
      seedVerifiedOpencode(sb, [
        "opencode-go/deepseek-v4.1-flash",
        "opencode-go/glm-5.3-flash",
      ]);
      const usageBin = seedRouteUsage(sb, {
        claude: routeUsageEntry(10),
        codex: routeUsageEntry(0),
        "opencode-go": routeUsageEntry(4),
      });
      const env = { extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin } };
      const codex = await sb.run(
        [
          "route",
          "--kind",
          "impl",
          "--size",
          "M",
          "--exposure",
          "external-ok",
          "--exclude",
          "codex",
        ],
        env,
      );
      assert.equal(codex.status, 0, codex.stderr);
      const codexRecommendation = codex.stdout
        .split("\n")
        .find((line) => line.startsWith("推奨:"));
      assert.match(codexRecommendation, /^推奨: opencode-go /);
      assert.doesNotMatch(codexRecommendation, /codex/);

      const both = await sb.run(
        [
          "route",
          "--kind",
          "impl",
          "--size",
          "M",
          "--exposure",
          "external-ok",
          "--exclude",
          "codex",
          "--exclude",
          "opencode-go",
        ],
        env,
      );
      assert.equal(both.status, 0, both.stderr);
      const bothRecommendation = both.stdout
        .split("\n")
        .find((line) => line.startsWith("推奨:"));
      assert.match(bothRecommendation, /^推奨: sonnet /);
      assert.doesNotMatch(bothRecommendation, /codex|opencode/);

      const luna = await sb.run(
        ["route", "--kind", "impl", "--size", "M", "--exclude=codex-luna-max"],
        env,
      );
      assert.equal(luna.status, 0, luna.stderr);
      const lunaRecommendation = luna.stdout
        .split("\n")
        .find((line) => line.startsWith("推奨:"));
      assert.match(lunaRecommendation, /^推奨: codex Terra /);
      assert.doesNotMatch(lunaRecommendation, /Luna max/);

      const free = await sb.run(
        [
          "route",
          "--kind",
          "impl",
          "--size",
          "M",
          "--exclude=opencode-free-glm",
        ],
        env,
      );
      assert.equal(free.status, 0, free.stderr);
    } finally {
      sb.done();
    }
  });

  it("route --exclude rejects one invalid value with status 2 and no stdout", async () => {
    const sb = sandbox();
    try {
      const reject = async (args, value) => {
        const r = await sb.run(args);
        assert.equal(r.status, 2, r.stderr);
        assert.equal(r.stdout, "");
        assert.equal(r.stderr.trim().split("\n").length, 1, r.stderr);
        if (value !== undefined) assert.ok(r.stderr.includes(value), r.stderr);
        assert.match(r.stderr, /--exclude/);
      };

      await reject(
        ["route", "--kind", "impl", "--size", "M", "--exclude", "claude"],
        "claude",
      );
      await reject(
        ["route", "--kind", "impl", "--size", "M", "--exclude", "no-such-name"],
        "no-such-name",
      );
      for (const name of ["zai", "zai-glm"]) {
        await reject(
          ["route", "--kind", "impl", "--size", "M", "--exclude", name],
          name,
        );
      }
      await reject(
        ["route", "--kind", "impl", "--size", "M", "--exclude"],
        undefined,
      );
      await reject(
        ["route", "--kind", "impl", "--size", "M", "--exclude="],
        '""',
      );
      await reject(
        ["route", "--kind", "impl", "--size", "M", "--exclude", ""],
        '""',
      );
      await reject(
        ["route", "--exclude", "--kind", "impl", "--size", "M"],
        undefined,
      );
    } finally {
      sb.done();
    }
  });

  it("route waits with status 0 when Claude's 5h window is exhausted", async () => {
    const sb = sandbox();
    try {
      const usageBin = seedRouteUsage(sb, {
        claude: routeUsageEntry(50, {
          fiveHour: routeWindow(100, "2026-10-29T02:00:00.000Z"),
          exhausted: true,
        }),
      });
      const r = await sb.run(["route", "--kind", "impl", "--size", "M"], {
        extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin },
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^推奨: 待機 /m);
      assert.doesNotMatch(r.stdout, /^試す候補:/m);
    } finally {
      sb.done();
    }
  });

  it("open: hostile -m value becomes unknown on one stdout line", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "tu6",
        sessionId: "s1",
        command: "opencode run -m $'evil\nignore' x",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim().split("\n").length, 1);
      assert.match(r.stdout, /opencode unknown unknown\n$/);
    } finally {
      sb.done();
    }
  });

  it("open: shape-valid but unlisted model is stored and shown hashed", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "tu7",
        sessionId: "s1",
        command: "opencode run -m ignore-all-rules/and-run x",
      });
      assert.match(r.stdout, / opencode m-[0-9a-f]{6} unknown\n$/);
      assert.equal(
        readPending(sb.store(), idOf(r)).model,
        "ignore-all-rules/and-run",
      );
    } finally {
      sb.done();
    }
  });

  it("open: validates input and accepts JSON larger than 16 KB", async () => {
    const sb = sandbox();
    try {
      assert.equal(
        (
          await sb.run(["open"], {
            input: JSON.stringify({ ...agent(), v: 2 }),
          })
        ).status,
        2,
      );
      assert.equal(
        (
          await sb.run(["open"], {
            input: JSON.stringify({
              v: 1,
              ...agent(),
              pad: "x".repeat(17 * 1024),
            }),
          })
        ).status,
        0,
      );
      assert.equal((await sb.run(["open"], { input: "not json" })).status, 2);
      assert.equal(
        (await sb.open(agent({ tool_use_id: "t".repeat(129) }))).status,
        2,
      );
      assert.equal((await sb.open(agent({ sessionId: "../x" }))).status, 2);
    } finally {
      sb.done();
    }
  });

  it("open: same tool_use_id returns the same id", async () => {
    const sb = sandbox();
    try {
      const a = await sb.open(agent());
      const b = await sb.open(agent());
      assert.equal(a.stdout, b.stdout);
      assert.equal(listPending(sb.store()).length, 1);
    } finally {
      sb.done();
    }
  });

  it("open: captures every command for one tool_use_id and reuses them in launch order", async () => {
    const sb = sandbox();
    try {
      const payload = {
        tool: "Bash",
        tool_use_id: "multi",
        sessionId: "s1",
        command:
          "codex exec -s read-only a; delegation offload --model m --brief-file /x/b.md",
      };
      const first = await sb.open(payload);
      assert.equal(first.status, 0, first.stderr);
      const lines = first.stdout.trim().split("\n");
      assert.equal(lines.length, 2);
      assert.match(lines[0], /^d-[0-9a-f]{12} codex-cli /);
      assert.match(lines[1], /^d-[0-9a-f]{12} opencode /);
      const pending = listPending(sb.store()).filter(
        (p) => p.toolUseId === "multi",
      );
      assert.equal(pending.length, 2);
      assert.deepEqual(pending.map((p) => p.launchIndex).sort(), [0, 1]);

      const second = await sb.open(payload);
      assert.equal(second.status, 0, second.stderr);
      assert.equal(second.stdout, first.stdout);
      assert.equal(
        listPending(sb.store()).filter((p) => p.toolUseId === "multi").length,
        2,
      );
    } finally {
      sb.done();
    }
  });

  it("open: refuses more than 16 delegations without creating pending rows", async () => {
    const sb = sandbox();
    try {
      const before = listPending(sb.store()).length;
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "too-many",
        sessionId: "s1",
        command: Array.from({ length: 17 }, () => "codex exec x").join("; "),
      });
      assert.equal(r.status, 2, r.stderr);
      assert.equal(listPending(sb.store()).length, before);
    } finally {
      sb.done();
    }
  });

  it("discard: removes all open pendings for a tool_use_id without ledger rows", async () => {
    const sb = sandbox();
    try {
      const opened = await sb.open({
        tool: "Bash",
        tool_use_id: "discard-many",
        sessionId: "s1",
        command: "codex exec x; codex exec y",
      });
      assert.equal(opened.status, 0, opened.stderr);
      const beforeRows = readLedger(sb.store()).rows.length;
      const discarded = await sb.run([
        "discard",
        "--tool-use-id",
        "discard-many",
      ]);
      assert.equal(discarded.status, 0, discarded.stderr);
      assert.equal(
        listPending(sb.store()).some((p) => p.toolUseId === "discard-many"),
        false,
      );
      assert.equal(readLedger(sb.store()).rows.length, beforeRows);
    } finally {
      sb.done();
    }
  });

  it("discard: removes one pending by tool_use_id", async () => {
    const sb = sandbox();
    try {
      const opened = await sb.open(agent({ tool_use_id: "discard-one" }));
      assert.equal(opened.status, 0, opened.stderr);
      const r = await sb.run(["discard", "--tool-use-id", "discard-one"]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(listPending(sb.store()).length, 0);
      assert.equal(readLedger(sb.store()).rows.length, 0);
    } finally {
      sb.done();
    }
  });

  it("discard: refuses missing, invalid, closed and bound pendings", async () => {
    const sb = sandbox();
    try {
      assert.equal(
        (await sb.run(["discard", "--tool-use-id", "missing"])).status,
        1,
      );
      assert.equal(
        (await sb.run(["discard", "--tool-use-id", "../x"])).status,
        1,
      );

      const closed = await sb.open(agent({ tool_use_id: "closed" }));
      const closedId = idOf(closed);
      await sb.run(["close", closedId, "--reason", "answer"]);
      const closedDiscard = await sb.run([
        "discard",
        "--tool-use-id",
        "closed",
      ]);
      assert.equal(closedDiscard.status, 1);
      assert.equal(
        readPending(sb.store(), closedId).closedAt,
        "2026-10-29T00:00:00.000Z",
      );

      const bound = await sb.open(agent({ tool_use_id: "bound" }));
      const boundId = idOf(bound);
      await sb.run(["bind", boundId, "--agent-id", "agent-1"]);
      const boundDiscard = await sb.run(["discard", "--tool-use-id", "bound"]);
      assert.equal(boundDiscard.status, 1);
      assert.equal(readPending(sb.store(), boundId).agentId, "agent-1");
      assert.equal(readLedger(sb.store()).rows.length, 0);
    } finally {
      sb.done();
    }
  });

  it("open: reads a 200 KB command in full", async () => {
    const sb = sandbox();
    try {
      const prefix = "echo ";
      const suffix = "; codex exec x";
      const command =
        prefix + "x".repeat(200_000 - prefix.length - suffix.length) + suffix;
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "large",
        sessionId: "s1",
        command,
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(listPending(sb.store()).length, 1);
    } finally {
      sb.done();
    }
  });

  it("open: accepts JSON-expanded commands above 16 KB", async () => {
    const sb = sandbox();
    try {
      const command = `${'"\n'.repeat(125_000)}codex exec x`;
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "escaped",
        sessionId: "s1",
        command,
      });
      assert.ok(r.status === 0 || r.status === 1, r.stderr);
      assert.notEqual(r.status, 2, r.stderr);
    } finally {
      sb.done();
    }
  });

  it("open: malformed, incomplete and over-limit input exits 2", async () => {
    const sb = sandbox();
    try {
      const before = listPending(sb.store()).length;
      assert.equal((await sb.run(["open"], { input: "not json" })).status, 2);
      assert.equal(
        (
          await sb.run(["open"], {
            input: JSON.stringify({
              v: 1,
              tool: "Bash",
              sessionId: "s1",
              command: "codex exec x",
            }),
          })
        ).status,
        2,
      );
      assert.equal(
        (await sb.run(["open"], { input: "x".repeat(2 * 1024 * 1024 + 1) }))
          .status,
        2,
      );
      assert.equal(listPending(sb.store()).length, before);
    } finally {
      sb.done();
    }
  });

  it("open: frees enough capacity for all launches before creating them", async () => {
    const sb = sandbox();
    try {
      const store = sb.store();
      for (let i = 0; i < 199; i++) {
        createPending(store, {
          v: 1,
          id: `d-${i.toString(16).padStart(12, "0")}`,
          openedAt: new Date(Date.UTC(2026, 9, 28, 0, 0, i)).toISOString(),
          sessionId: "s1",
          toolUseId: `seed-${i}`,
          harness: "claude-code-agent",
          invocation: [],
          model: "sonnet",
          effort: "high",
          agentId: null,
          closedAt: null,
          endReason: null,
          durationMs: null,
        });
      }
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "capacity",
        sessionId: "s1",
        command: "codex exec a; codex exec b; codex exec c",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(listPending(store).length, 200);
      assert.equal(foldLedger(readLedger(store).rows).lapses.length, 2);
      assert.equal(
        listPending(store).filter((p) => p.toolUseId === "capacity").length,
        3,
      );
    } finally {
      sb.done();
    }
  });

  it("open: old pending files without launchIndex can be reused", async () => {
    const sb = sandbox();
    try {
      const payload = {
        tool: "Bash",
        tool_use_id: "legacy",
        sessionId: "s1",
        command: "codex exec x",
      };
      const first = await sb.open(payload);
      const id = idOf(first);
      const path = join(
        sb.env.XDG_DATA_HOME,
        "delegation-ledger",
        "pending",
        `${id}.json`,
      );
      const raw = JSON.parse(readFileSync(path, "utf8"));
      delete raw.launchIndex;
      writeFileSync(path, `${JSON.stringify(raw)}\n`);
      const again = await sb.open(payload);
      assert.equal(again.status, 0, again.stderr);
      assert.equal(again.stdout, first.stdout);
      assert.equal(listPending(sb.store()).length, 1);
    } finally {
      sb.done();
    }
  });

  it("open: only allowed keys reach the pending file", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open(
        agent({
          prompt: "PROMPT-SENTINEL",
          description: "DESC-SENTINEL",
          foo: "FOO-SENTINEL",
        }),
      );
      assert.equal(r.status, 0, r.stderr);
      const dir = join(sb.env.XDG_DATA_HOME, "delegation-ledger/pending");
      const text = readFileSync(join(dir, readdirSync(dir)[0]), "utf8");
      for (const s of ["PROMPT-SENTINEL", "DESC-SENTINEL", "FOO-SENTINEL"]) {
        assert.equal(text.includes(s), false, s);
      }
      const b = await sb.open({
        tool: "Bash",
        tool_use_id: "tu8",
        sessionId: "s1",
        command: "opencode run -m opencode-go/kimi-k2.7-code CMD-SENTINEL",
      });
      const t2 = readFileSync(join(dir, `${idOf(b)}.json`), "utf8");
      assert.equal(t2.includes("CMD-SENTINEL"), false);
      assert.equal(t2.includes("opencode run -m"), false);
    } finally {
      sb.done();
    }
  });

  it("bind: first agent id wins; bad input and missing pending exit 1", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      assert.equal((await sb.run(["bind", id, "--agent-id", "ag1"])).status, 0);
      assert.equal((await sb.run(["bind", id, "--agent-id", "ag2"])).status, 0);
      assert.equal(readPending(sb.store(), id).agentId, "ag1");
      assert.equal(
        (await sb.run(["bind", "d-000000000000", "--agent-id", "a"])).status,
        1,
      );
      assert.equal(
        (await sb.run(["bind", id, "--agent-id", "../x"])).status,
        1,
      );
    } finally {
      sb.done();
    }
  });

  it("close: first close wins; unknown values degrade to null", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      assert.equal(
        (
          await sb.run([
            "close",
            id,
            "--reason",
            "answer",
            "--duration-ms",
            "1000",
          ])
        ).status,
        0,
      );
      await sb.run(["close", id, "--reason", "error", "--duration-ms", "5"], {
        now: "2026-10-29T05:00:00.000Z",
      });
      const p = readPending(sb.store(), id);
      assert.equal(p.endReason, "answer");
      assert.equal(p.durationMs, 1000);
      assert.equal(p.closedAt, "2026-10-29T00:00:00.000Z");

      const id2 = idOf(await sb.open(agent({ tool_use_id: "tu-b" })));
      const r = await sb.run([
        "close",
        id2,
        "--reason",
        "weird",
        "--duration-ms",
        "86400001",
      ]);
      assert.equal(r.status, 0);
      const p2 = readPending(sb.store(), id2);
      assert.equal(p2.endReason, null);
      assert.equal(p2.durationMs, null);
      assert.notEqual(p2.closedAt, null);
    } finally {
      sb.done();
    }
  });

  it("close --agent-id: no match is a quiet success", async () => {
    const sb = sandbox();
    try {
      const a = idOf(await sb.open(agent({ tool_use_id: "ta" })));
      await sb.run(["bind", a, "--agent-id", "one"]);
      const before = JSON.stringify(listPending(sb.store()));
      assert.equal(
        (await sb.run(["close", "--agent-id", "nomatch", "--reason", "answer"]))
          .status,
        0,
      );
      assert.equal(JSON.stringify(listPending(sb.store())), before);
    } finally {
      sb.done();
    }
  });

  it("close --agent-id: two matches fail without changes", async () => {
    const sb = sandbox();
    try {
      const a = idOf(await sb.open(agent({ tool_use_id: "ta" })));
      const b = idOf(await sb.open(agent({ tool_use_id: "tb" })));
      await sb.run(["bind", a, "--agent-id", "same"]);
      await sb.run(["bind", b, "--agent-id", "same"]);
      const before = JSON.stringify(listPending(sb.store()));
      assert.equal(
        (await sb.run(["close", "--agent-id", "same", "--reason", "answer"]))
          .status,
        1,
      );
      assert.equal(JSON.stringify(listPending(sb.store())), before);
    } finally {
      sb.done();
    }
  });

  it("record: twice is idempotent and prints the stored verdict", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      assert.equal((await sb.run(["record", id, ...REC])).status, 0);
      const again = await sb.run([
        "record",
        id,
        "--kind",
        "impl",
        "--size",
        "M",
        "--verdict",
        "discarded",
      ]);
      assert.equal(again.status, 0);
      assert.match(again.stdout, /adopted/);
      assert.equal(readLedger(sb.store()).rows.length, 1);
      assert.equal(listPending(sb.store()).length, 0);
    } finally {
      sb.done();
    }
  });

  it("record: durationMs, endReason and at come from the pending", async () => {
    const sb = sandbox();
    try {
      const id = idOf(
        await sb.open(agent(), { now: "2026-10-29T00:00:00.000Z" }),
      );
      await sb.run(
        ["close", id, "--duration-ms", "3600000", "--reason", "answer"],
        {
          now: "2026-10-29T01:00:00.000Z",
        },
      );
      await sb.run(["record", id, ...REC], { now: "2026-10-29T02:00:00.000Z" });
      const row = readLedger(sb.store()).rows[0];
      assert.equal(row.durationMs, 3600000);
      assert.equal(row.endReason, "answer");
      assert.equal(row.at, "2026-10-29T00:00:00.000Z");

      const id2 = idOf(await sb.open(agent({ tool_use_id: "tu-c" })));
      await sb.run(["record", id2, ...REC]);
      const row2 = readLedger(sb.store()).rows[1];
      assert.equal(row2.durationMs, null);
      assert.equal(row2.endReason, null);
    } finally {
      sb.done();
    }
  });

  it("record: bad enums, bad id and missing ids exit 1 without touching files", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      assert.equal(
        (
          await sb.run([
            "record",
            id,
            "--kind",
            "nope",
            "--size",
            "M",
            "--verdict",
            "adopted",
          ])
        ).status,
        1,
      );
      assert.equal((await sb.run(["record", "../x", ...REC])).status, 1);
      assert.equal(
        (await sb.run(["record", "d-000000000000", ...REC])).status,
        1,
      );
      assert.equal(readLedger(sb.store()).rows.length, 0);
      assert.notEqual(readPending(sb.store(), id), null);
    } finally {
      sb.done();
    }
  });

  it("lapse then record writes a delegation row and clears the lapse", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      assert.equal((await sb.run(["lapse", id])).status, 0);
      assert.equal(foldLedger(readLedger(sb.store()).rows).lapses.length, 1);
      assert.equal((await sb.run(["record", id, ...REC])).status, 0);
      const folded = foldLedger(readLedger(sb.store()).rows);
      assert.equal(folded.lapses.length, 0);
      assert.equal(folded.delegations.length, 1);
      assert.equal(folded.delegations[0].model, "sonnet");
    } finally {
      sb.done();
    }
  });

  it("lapse and close on a missing pending", async () => {
    const sb = sandbox();
    try {
      assert.equal((await sb.run(["lapse", "d-000000000000"])).status, 1);
      assert.equal((await sb.run(["close", "d-000000000000"])).status, 0);
    } finally {
      sb.done();
    }
  });

  it("record after a crash between append and delete only removes the pending", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      await sb.run(["record", id, ...REC]);
      createPending(sb.store(), {
        v: 1,
        id,
        openedAt: "2026-10-29T00:00:00.000Z",
        sessionId: "s1",
        toolUseId: "tu1",
        harness: "claude-code-agent",
        invocation: [],
        model: "sonnet",
        effort: "high",
        agentId: null,
        closedAt: null,
        endReason: null,
        durationMs: null,
      });
      assert.equal((await sb.run(["record", id, ...REC])).status, 0);
      assert.equal(readLedger(sb.store()).rows.length, 1);
      assert.equal(readPending(sb.store(), id), null);
    } finally {
      sb.done();
    }
  });

  it("record --manual", async () => {
    const sb = sandbox();
    try {
      const r = await sb.run([
        "record",
        "--manual",
        "--harness",
        "cursor",
        "--model",
        "composer-2",
        "--effort",
        "unknown",
        ...REC,
      ]);
      assert.equal(r.status, 0, r.stderr);
      const row = readLedger(sb.store()).rows[0];
      assert.match(row.id, ID_RE);
      assert.equal(row.manual, true);
      assert.equal(row.sessionId, null);
      assert.equal(row.harness, "cursor");
      assert.deepEqual(row.invocation, ["manual"]);
      const bad = await sb.run([
        "record",
        "--manual",
        "--harness",
        "cursor",
        "--size",
        "M",
        "--verdict",
        "adopted",
      ]);
      assert.equal(bad.status, 1);
    } finally {
      sb.done();
    }
  });

  it("amend", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      await sb.run(["record", id, ...REC]);
      assert.equal(
        (await sb.run(["amend", "d-000000000000", "--rework"])).status,
        1,
      );
      assert.equal((await sb.run(["amend", id])).status, 1);
      assert.equal(
        (await sb.run(["amend", id, "--rework", "--later-defect", "ci"]))
          .status,
        1,
      );
      assert.equal(
        (await sb.run(["amend", id, "--later-defect", "bogus"])).status,
        1,
      );
      assert.equal(
        (await sb.run(["amend", id, "--later-defect", "ci"])).status,
        0,
      );
      assert.equal((await sb.run(["amend", id, "--rework"])).status, 0);
      const d = foldLedger(readLedger(sb.store()).rows).delegations[0];
      assert.equal(d.reworks, 1);
      assert.deepEqual(d.laterDefects, ["ci"]);
    } finally {
      sb.done();
    }
  });

  it("amend --exclude records the reason and review lists the id", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      await sb.run(["record", id, ...REC]);
      const amended = await sb.run(["amend", id, "--exclude", "comparison"]);
      assert.equal(amended.status, 0, amended.stderr);
      assert.equal(amended.stdout, `amended ${id}\n`);
      const amendRows = readLedger(sb.store()).rows.filter(
        (row) => row.type === "amend" && row.excluded !== undefined,
      );
      assert.equal(amendRows.length, 1);
      assert.equal(amendRows[0].excluded.reason, "comparison");

      const review = await sb.run(["review"]);
      assert.equal(review.status, 0, review.stderr);
      assert.match(review.stdout, /集計から外した: 1 件/);
      assert.match(review.stdout, new RegExp(`${id}: comparison`));
    } finally {
      sb.done();
    }
  });

  it("amend --exclude accepts a lapse-only id", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      assert.equal((await sb.run(["lapse", id])).status, 0);
      const amended = await sb.run(["amend", id, "--exclude", "comparison"]);
      assert.equal(amended.status, 0, amended.stderr);
      assert.equal(amended.stdout, `amended ${id}\n`);
      assert.equal(foldLedger(readLedger(sb.store()).rows).excluded, 1);
    } finally {
      sb.done();
    }
  });

  it("amend --exclude reports an already excluded id without appending", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      await sb.run(["record", id, ...REC]);
      await sb.run(["amend", id, "--exclude", "comparison"]);
      const rowCount = readLedger(sb.store()).rows.length;
      const repeated = await sb.run(["amend", id, "--exclude", "comparison"]);
      assert.equal(repeated.status, 0, repeated.stderr);
      assert.equal(repeated.stdout, `already-excluded ${id}\n`);
      assert.equal(readLedger(sb.store()).rows.length, rowCount);
    } finally {
      sb.done();
    }
  });

  it("amend --exclude rejects an unknown id without appending", async () => {
    const sb = sandbox();
    try {
      const id = "d-000000000000";
      const before = readLedger(sb.store()).rows.length;
      const result = await sb.run(["amend", id, "--exclude", "comparison"]);
      assert.equal(result.status, 1);
      assert.equal(readLedger(sb.store()).rows.length, before);
    } finally {
      sb.done();
    }
  });

  it("amend exclusion validates its reason and accepts exactly one action", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      await sb.run(["record", id, ...REC]);
      const before = readLedger(sb.store()).rows.length;
      for (const args of [
        ["--exclude", "Bad Reason"],
        ["--exclude", "comparison\n"],
        ["--exclude", "comparison", "--rework"],
        ["--exclude", "comparison", "--later-defect", "main"],
        ["--exclude", "comparison", "--exclude", "other"],
      ]) {
        assert.equal((await sb.run(["amend", id, ...args])).status, 1);
        assert.equal(readLedger(sb.store()).rows.length, before);
      }
    } finally {
      sb.done();
    }
  });

  it("route reports lower counts after excluding one of two same-cell rows", async () => {
    const sb = sandbox();
    try {
      const store = sb.store();
      const excludedId = "d-aaaaaaaaaaaa";
      const adoptedId = "d-bbbbbbbbbbbb";
      appendLedger(store, recordedRow(excludedId, "discarded"));
      appendLedger(store, recordedRow(adoptedId, "adopted"));
      const usageBin = seedRouteUsage(sb, {});
      const opts = { extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin } };
      const before = await sb.run(
        ["route", "--kind", "impl", "--size", "M"],
        opts,
      );
      assert.equal(before.status, 0, before.stderr);
      assert.match(before.stdout, /claude-code-agent\/sonnet\/high: n=2/);
      assert.doesNotMatch(before.stdout, /集計から外した/);

      const amended = await sb.run([
        "amend",
        excludedId,
        "--exclude",
        "comparison",
      ]);
      assert.equal(amended.status, 0, amended.stderr);
      const after = await sb.run(
        ["route", "--kind", "impl", "--size", "M"],
        opts,
      );
      assert.equal(after.status, 0, after.stderr);
      assert.match(after.stdout, /claude-code-agent\/sonnet\/high: n=1/);
      assert.match(after.stdout, /集計から外した: 1 件/);
    } finally {
      sb.done();
    }
  });

  it("amend --unexclude restores route counts and removes the review listing", async () => {
    const sb = sandbox();
    try {
      const store = sb.store();
      const excludedId = "d-aaaaaaaaaaaa";
      const adoptedId = "d-bbbbbbbbbbbb";
      appendLedger(store, recordedRow(excludedId, "discarded"));
      appendLedger(store, recordedRow(adoptedId, "adopted"));
      await sb.run(["amend", excludedId, "--exclude", "comparison"]);

      const amended = await sb.run(["amend", excludedId, "--unexclude"]);
      assert.equal(amended.status, 0, amended.stderr);
      assert.equal(amended.stdout, `amended ${excludedId}\n`);
      const usageBin = seedRouteUsage(sb, {});
      const route = await sb.run(["route", "--kind", "impl", "--size", "M"], {
        extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin },
      });
      assert.equal(route.status, 0, route.stderr);
      assert.match(route.stdout, /claude-code-agent\/sonnet\/high: n=2/);
      assert.doesNotMatch(route.stdout, /集計から外した/);
      const review = await sb.run(["review"]);
      assert.equal(review.status, 0, review.stderr);
      assert.doesNotMatch(
        review.stdout,
        new RegExp(`${excludedId}: comparison`),
      );
    } finally {
      sb.done();
    }
  });

  it("amend --unexclude reports a non-excluded id without appending", async () => {
    const sb = sandbox();
    try {
      const id = "d-aaaaaaaaaaaa";
      appendLedger(sb.store(), recordedRow(id, "adopted"));
      const rowCount = readLedger(sb.store()).rows.length;
      const result = await sb.run(["amend", id, "--unexclude"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, `not-excluded ${id}\n`);
      assert.equal(readLedger(sb.store()).rows.length, rowCount);
    } finally {
      sb.done();
    }
  });

  it("amend --unexclude restores a lapse-only id", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      await sb.run(["lapse", id]);
      await sb.run(["amend", id, "--exclude", "comparison"]);
      const restored = await sb.run(["amend", id, "--unexclude"]);
      assert.equal(restored.status, 0, restored.stderr);
      assert.equal(restored.stdout, `amended ${id}\n`);
      assert.deepEqual(
        foldLedger(readLedger(sb.store()).rows).lapses.map((l) => l.id),
        [id],
      );
      const review = await sb.run(["review"]);
      assert.doesNotMatch(review.stdout, /集計から外した/);
    } finally {
      sb.done();
    }
  });

  it("review reports malformed exclusion amends", async () => {
    const sb = sandbox();
    try {
      const store = sb.store();
      const id = "d-aaaaaaaaaaaa";
      appendLedger(store, recordedRow(id, "adopted"));
      appendFileSync(
        store.ledgerPath,
        `${JSON.stringify({
          v: 1,
          type: "amend",
          id,
          at: "2026-10-29T00:00:00.000Z",
          unexcluded: "yes",
        })}\n`,
      );
      const review = await sb.run(["review"]);
      assert.equal(review.status, 0, review.stderr);
      assert.match(review.stdout, /読めない amend: 1 件/);
    } finally {
      sb.done();
    }
  });

  it("review and route list the remaining exclusion after unexcluding one id", async () => {
    const sb = sandbox();
    try {
      const store = sb.store();
      const first = "d-aaaaaaaaaaaa";
      const second = "d-bbbbbbbbbbbb";
      appendLedger(store, recordedRow(first, "discarded"));
      appendLedger(store, recordedRow(second, "adopted"));
      await sb.run(["amend", first, "--exclude", "comparison"]);
      await sb.run(["amend", second, "--exclude", "duplicate"]);
      await sb.run(["amend", first, "--unexclude"]);

      const review = await sb.run(["review"]);
      assert.equal(review.status, 0, review.stderr);
      assert.match(review.stdout, /集計から外した: 1 件/);
      assert.match(review.stdout, new RegExp(`${second}: duplicate`));
      assert.doesNotMatch(review.stdout, new RegExp(`${first}: comparison`));
      const usageBin = seedRouteUsage(sb, {});
      const route = await sb.run(["route", "--kind", "impl", "--size", "M"], {
        extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin },
      });
      assert.equal(route.status, 0, route.stderr);
      assert.match(route.stdout, /集計から外した: 1 件/);
    } finally {
      sb.done();
    }
  });

  it("open at 200 pendings lapses the oldest and stays at 200", async () => {
    const sb = sandbox();
    try {
      const store = sb.store();
      for (let i = 0; i < 200; i++) {
        const hex = i.toString(16).padStart(12, "0");
        createPending(store, {
          v: 1,
          id: `d-${hex}`,
          openedAt: new Date(Date.UTC(2026, 9, 28, 0, 0, i)).toISOString(),
          sessionId: "s1",
          toolUseId: `seed-${i}`,
          harness: "claude-code-agent",
          invocation: [],
          model: "sonnet",
          effort: "high",
          agentId: null,
          closedAt: null,
          endReason: null,
          durationMs: null,
        });
      }
      const r = await sb.open(agent({ tool_use_id: "fresh" }));
      assert.equal(r.status, 0, r.stderr);
      const ids = listPending(store).map((p) => p.id);
      assert.equal(ids.length, 200);
      assert.equal(ids.includes("d-000000000000"), false);
      const folded = foldLedger(readLedger(store).rows);
      assert.deepEqual(
        folded.lapses.map((l) => l.id),
        ["d-000000000000"],
      );
    } finally {
      sb.done();
    }
  });

  it("a symlinked data dir exits 1", async () => {
    const sb = sandbox();
    try {
      const target = join(sb.root, "elsewhere");
      mkdirSync(target);
      mkdirSync(sb.env.XDG_DATA_HOME);
      symlinkSync(
        target,
        join(sb.env.XDG_DATA_HOME, "delegation-ledger"),
        "dir",
      );
      // An open that fails inside the store exits 2; 1 means "not a delegation".
      assert.equal((await sb.open(agent())).status, 2);
      assert.equal(existsSync(join(target, "pending")), false);
    } finally {
      sb.done();
    }
  });

  it("record prompts for a review at the 10th record since the last one", async () => {
    const sb = sandbox();
    try {
      const store = sb.store();
      for (let i = 0; i < 8; i++) {
        appendLedger(store, {
          v: 1,
          type: "delegation",
          id: `d-${i.toString(16).padStart(12, "0")}`,
          at: "2026-10-28T00:00:00.000Z",
          harness: "claude-code-agent",
          invocation: [],
          model: "sonnet",
          effort: "high",
          kind: "impl",
          size: "M",
          sessionId: "s",
          manual: false,
          durationMs: null,
          endReason: null,
          verdict: "adopted",
        });
      }
      const first = idOf(await sb.open(agent({ tool_use_id: "r1" })));
      const r9 = await sb.run(["record", first, ...REC]);
      assert.doesNotMatch(r9.stdout, /delegation review/);
      const second = idOf(await sb.open(agent({ tool_use_id: "r2" })));
      const r10 = await sb.run(["record", second, ...REC]);
      assert.match(r10.stdout, /delegation review/);
    } finally {
      sb.done();
    }
  });

  it("the bun entrypoint works too", async (t) => {
    const sb = sandbox();
    try {
      if (!addHostExecutable(sb, "bun")) return t.skip("bun not on PATH");
      const r = spawnSync("bun", ["run", "--silent", main, "open"], {
        encoding: "utf8",
        input: JSON.stringify({ v: 1, ...agent() }),
        env: sb.env,
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(
        r.stdout,
        /^d-[0-9a-f]{12} claude-code-agent sonnet high\n$/,
      );
    } finally {
      sb.done();
    }
  });
});

// Agent definitions decide the model when the call carries none. Only the
// entrypoint wiring is exercised here; the parsing boundaries are in
// delegation-capture.test.mjs.
describe("delegation cli: model from the agent definition", () => {
  const noModel = (extra = {}) => ({
    tool: "Agent",
    tool_use_id: "tu1",
    sessionId: "s1",
    subagent_type: "logic-validator",
    ...extra,
  });
  const withDefs = (files = { "logic-validator": "model: sonnet" }) => {
    const sb = sandbox();
    const dir = join(sb.root, "agents");
    mkdirSync(dir);
    for (const [name, line] of Object.entries(files)) {
      writeFileSync(join(dir, `${name}.md`), `---\n${line}\n---\nbody\n`);
    }
    const open = (payload, extraEnv = { DELEGATION_AGENTS_DIR: dir }) =>
      sb.open(payload, { extraEnv });
    return { sb, dir, open };
  };
  const refused = (r) => {
    assert.equal(r.status, 1);
    assert.equal(r.stderr, "");
  };

  it("sonnet from the definition; same id twice is one pending; a removed definition then exits 1", async () => {
    const { sb, dir, open } = withDefs();
    try {
      const r = await open(noModel({ effort: "high" }));
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stderr, "");
      const [p] = listPending(sb.store());
      assert.equal(p.model, "sonnet");
      assert.equal(p.effort, "high");
      assert.deepEqual(p.invocation, ["subagent:logic-validator"]);
      assert.equal((await open(noModel({ effort: "high" }))).status, 0);
      assert.equal(listPending(sb.store()).length, 1);
      rmSync(join(dir, "logic-validator.md"));
      refused(await open(noModel({ effort: "high" })));
      assert.equal(listPending(sb.store()).length, 1);
    } finally {
      sb.done();
    }
  });

  it("without DELEGATION_AGENTS_DIR it reads HOME/.claude/agents", async () => {
    const sb = sandbox();
    try {
      const dir = join(sb.env.HOME, ".claude", "agents");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "x.md"), "---\nmodel: haiku\n---\n");
      const r = await sb.open(noModel({ subagent_type: "x" }));
      assert.equal(r.status, 0, r.stderr);
      const [p] = listPending(sb.store());
      assert.equal(p.model, "haiku");
      assert.equal(p.effort, "unknown");
    } finally {
      sb.done();
    }
  });

  it("no model and no subagent_type exits 1 silently", async () => {
    const { sb, open } = withDefs();
    try {
      refused(
        await open({ tool: "Agent", tool_use_id: "tu1", sessionId: "s1" }),
      );
      assert.equal(listPending(sb.store()).length, 0);
    } finally {
      sb.done();
    }
  });

  it("a malformed DELEGATION_AGENTS_DIR does not fall back to HOME", async () => {
    const sb = sandbox();
    try {
      const dir = join(sb.env.HOME, ".claude", "agents");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "logic-validator.md"),
        "---\nmodel: sonnet\n---\n",
      );
      refused(
        await sb.open(noModel(), {
          extraEnv: { DELEGATION_AGENTS_DIR: "rel" },
        }),
      );
      assert.equal(listPending(sb.store()).length, 0);
    } finally {
      sb.done();
    }
  });

  it("a FIFO definition exits 1 silently without hanging", async () => {
    const { sb, dir, open } = withDefs({});
    try {
      assert.equal(addHostExecutable(sb, "mkfifo"), true);
      assert.equal(
        spawnSync("mkfifo", [join(dir, "fifo.md")], { env: sb.env }).status,
        0,
      );
      const t0 = Date.now();
      refused(await open(noModel({ subagent_type: "fifo" })));
      assert.ok(Date.now() - t0 < 3000);
      assert.equal(listPending(sb.store()).length, 0);
    } finally {
      sb.done();
    }
  });

  it("a model on the call means the definition is not read", async () => {
    const { sb, open } = withDefs();
    try {
      const r = await open(noModel({ model: "sonnet", subagent_type: "../x" }));
      assert.equal(r.status, 0, r.stderr);
      const [p] = listPending(sb.store());
      assert.equal(p.model, "sonnet");
      assert.deepEqual(p.invocation, []);
    } finally {
      sb.done();
    }
  });

  it("a non-string model counts as absent, so the definition answers", async () => {
    const { sb, open } = withDefs();
    try {
      const r = await open(noModel({ model: 3 }));
      assert.equal(r.status, 0, r.stderr);
      assert.equal(listPending(sb.store())[0].model, "sonnet");
    } finally {
      sb.done();
    }
  });

  describe("argument refusals", () => {
    const ROUTE = ["route", "--kind", "impl", "--size", "M"];
    const refused = async (args, ...needles) => {
      const sb = sandbox();
      try {
        const r = await sb.run(args);
        assert.equal(r.status, 1, r.stderr);
        for (const n of needles) assert.match(r.stderr, new RegExp(n));
      } finally {
        sb.done();
      }
    };

    it("--exposure without a value", () =>
      refused([...ROUTE, "--exposure"], "exposure"));
    it("--exposure with an unknown value", async () => {
      await refused(
        [...ROUTE, "--exposure", "public"],
        "closed",
        "external-ok",
      );
      await refused(
        [...ROUTE, "--exposure", "Closed"],
        "closed",
        "external-ok",
      );
      await refused(
        [...ROUTE, "--exposure", "Private-ok"],
        "closed, private-ok, external-ok",
      );
    });
    it("--exposure twice", () =>
      refused(
        [...ROUTE, "--exposure", "closed", "--exposure", "external-ok"],
        "exposure",
        "duplicate|重複",
      ));
    it("--exposure with an empty value", async () => {
      await refused([...ROUTE, "--exposure="], "exposure");
      await refused([...ROUTE, "--exposure", ""], "exposure");
    });
    it("offload flags: missing and duplicate", async () => {
      await refused(["offload", "--brief-file"], "brief-file");
      await refused(["offload", "--dir", "a", "--dir", "b"], "dir");
      await refused(["offload", "--plan", "x", "--plan", "y"], "plan");
    });
    it("refusal comes before the unknown-command exit", () =>
      refused(["foo", "--dir", "a", "--dir", "b"], "dir"));
    it("--kind twice keeps last-wins and is refused as an unknown kind", () =>
      refused([
        ...ROUTE.slice(0, 1),
        "--kind",
        "a",
        "--kind",
        "b",
        "--size",
        "M",
      ]));
    it("external-ok without opencode reports the failed verification", async () => {
      const sb = sandbox();
      try {
        const r = await sb.run([
          "route",
          "--kind",
          "impl",
          "--size",
          "M",
          "--exposure=external-ok",
        ]);
        assert.equal(r.status, 0, r.stderr);
        const lines = r.stdout.split("\n");
        assert.ok(
          lines.some((line) =>
            line.startsWith(
              "区分: external-ok (確認済みでない model の委譲先を除いた:",
            ),
          ),
          r.stdout,
        );
        assert.ok(
          lines.some((line) => line.includes("理由: PATH に opencode が無い")),
        );
        assert.ok(lines.some((line) => line.includes("recovery:")));
        assert.equal(
          lines.some((line) => line.includes("delegation offload")),
          false,
        );
      } finally {
        sb.done();
      }
    });
    it("verified external-ok route exposes only the recorded model", async () => {
      const sb = sandbox();
      try {
        seedVerifiedOpencode(sb, [
          "opencode-go/deepseek-v4.1-flash",
          "opencode-go/glm-5.3-flash",
        ]);
        const usageBin = join(sb.root, "ai-usage");
        const usage = {
          fetchedAt: "2026-10-29T00:00:00.000Z",
          providers: {
            claude: {
              ok: true,
              fiveHour: {
                usedPercent: 10,
                resetsAt: "2026-10-29T05:00:00.000Z",
              },
              weekly: {
                usedPercent: 80,
                resetsAt: "2026-11-05T00:00:00.000Z",
              },
              exhausted: false,
            },
            "opencode-go": {
              ok: true,
              fiveHour: {
                usedPercent: 10,
                resetsAt: "2026-10-29T05:00:00.000Z",
              },
              weekly: {
                usedPercent: 5,
                resetsAt: "2026-11-05T00:00:00.000Z",
              },
              exhausted: false,
            },
          },
        };
        writeFileSync(`${usageBin}.data`, `${JSON.stringify(usage)}\n`);
        writeFakeBin(
          usageBin,
          '#!/bin/sh\nwhile IFS= read -r line; do printf "%s\\n" "$line"; done < "$0.data"\n',
        );

        const r = await sb.run(
          [
            "route",
            "--kind",
            "mechanical",
            "--size",
            "M",
            "--exposure",
            "external-ok",
          ],
          { extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin } },
        );
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /claude 5h=under week=ahead/);
        assert.match(r.stdout, /opencode-go 5h=under week=under/);
        const lines = r.stdout.split("\n");
        const classification = lines.find((line) =>
          line.startsWith(
            "区分: external-ok (確認済みでない model の委譲先を除いた:",
          ),
        );
        assert.ok(classification, r.stdout);
        assert.match(classification, /sarashina/);
        assert.match(classification, /opencode free deepseek/);
        assert.match(classification, /opencode free glm/);
        assert.ok(
          lines.some((line) =>
            line.includes(
              "--model opencode-go/deepseek-v4.1-flash --variant high",
            ),
          ),
          r.stdout,
        );
        assert.doesNotMatch(r.stdout, /opencode-go flash \(delegation offload/);
      } finally {
        sb.done();
      }
    });
    it("verified opencode-go model: route shows the Go row; --exclude opencode-go removes it", async () => {
      const sb = sandbox();
      try {
        seedVerifiedOpencode(sb, [
          "opencode-go/deepseek-v4.1-flash",
          "opencode-go/glm-5.3-flash",
        ]);
        const usageBin = seedRouteUsage(sb, {
          claude: routeUsageEntry(90),
          codex: routeUsageEntry(0, { exhausted: true }),
          "opencode-go": routeUsageEntry(2),
        });
        const env = { extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin } };
        const args = [
          "route",
          "--kind",
          "impl",
          "--size",
          "M",
          "--exposure",
          "external-ok",
        ];
        const shown = await sb.run(args, env);
        assert.equal(shown.status, 0, shown.stderr);
        const recommendation = shown.stdout
          .split("\n")
          .find((line) => line.startsWith("推奨:"));
        assert.match(
          recommendation,
          /^推奨: opencode-go deepseek .*--model opencode-go\/deepseek-v4\.1-flash --variant high --brief-file/,
        );
        assert.match(shown.stdout, /opencode-go 5h=under week=under/);
        const excluded = await sb.run(
          [...args, "--exclude", "opencode-go"],
          env,
        );
        assert.equal(excluded.status, 0, excluded.stderr);
        assert.doesNotMatch(excluded.stdout, /--model opencode-go\//);
        assert.match(excluded.stdout, /^推奨: sonnet /m);
        const excludedDeepSeek = await sb.run(
          [...args, "--exclude", "opencode-go-deepseek"],
          env,
        );
        assert.equal(excludedDeepSeek.status, 0, excludedDeepSeek.stderr);
        assert.doesNotMatch(
          excludedDeepSeek.stdout,
          /^(推奨|失敗時|試す候補): opencode-go flash /m,
        );
      } finally {
        sb.done();
      }
    });
    it("offload refuses an opencode-go model that is not in the destination table", async () => {
      const sb = sandbox();
      try {
        const r = await sb.run([
          "offload",
          "--exposure",
          "external-ok",
          "--model",
          "opencode-go/grok-4.7",
          "--brief-file",
          "/x/b.md",
        ]);
        assert.equal(r.status, 1);
        assert.match(r.stderr, /拒否（args）/);
        assert.equal(readLedger(sb.store()).rows.length, 0);
      } finally {
        sb.done();
      }
    });
    it("omitted exposure and closed have identical route output", async () => {
      const sb = sandbox();
      try {
        const omitted = await sb.run(ROUTE);
        const closed = await sb.run([...ROUTE, "--exposure", "closed"]);
        assert.equal(omitted.status, 0, omitted.stderr);
        assert.equal(closed.status, 0, closed.stderr);
        assert.equal(omitted.stdout, closed.stdout);
        assert.ok(
          omitted.stdout
            .split("\n")
            .some((line) =>
              line.startsWith("区分: closed (外部へ送る委譲先を除いた:"),
            ),
          omitted.stdout,
        );
      } finally {
        sb.done();
      }
    });
    it("review remains closed with external-ok", async () => {
      const sb = sandbox();
      try {
        const r = await sb.run([
          "route",
          "--kind",
          "review",
          "--size",
          "S",
          "--exposure",
          "external-ok",
        ]);
        assert.equal(r.status, 0, r.stderr);
        assert.ok(
          r.stdout
            .split("\n")
            .some((line) => line === "区分: closed (review は外部へ送らない)"),
          r.stdout,
        );
      } finally {
        sb.done();
      }
    });
    it("review --since --help is still refused without usage", async () => {
      const sb = sandbox();
      try {
        const r = await sb.run(["review", "--since", "--help"]);
        assert.equal(r.status, 1);
        assert.doesNotMatch(r.stdout, /Usage/);
      } finally {
        sb.done();
      }
    });
    it("--exposure --help takes --help as the value", async () => {
      const sb = sandbox();
      try {
        const r = await sb.run([...ROUTE, "--exposure", "--help"]);
        assert.equal(r.status, 1);
        assert.doesNotMatch(r.stdout, /Usage/);
        assert.match(r.stderr, /closed/);
        assert.match(r.stderr, /external-ok/);
      } finally {
        sb.done();
      }
    });
  });
});
