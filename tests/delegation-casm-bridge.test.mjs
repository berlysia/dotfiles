import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readLedger } from "../home/dot_local/share/delegation/store.ts";
import {
  routeUsageEntry,
  sandbox,
  seedRouteUsage,
} from "./lib/delegation-cli-support.mjs";

const request = (extra = {}) =>
  JSON.stringify({
    v: 1,
    kind: "impl",
    size: "S",
    title: "t",
    agents: ["claude", "codex"],
    ...extra,
  });
async function route(sb, usage, input) {
  const usageBin = seedRouteUsage(sb, usage);
  return sb.run(["casm-route"], {
    input,
    extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin },
  });
}
const roomy = { claude: routeUsageEntry(2), codex: routeUsageEntry(2) };

describe("delegation casm-route", () => {
  it("answers claude sonnet when codex has no room", async () => {
    const sb = sandbox();
    try {
      const r = await route(
        sb,
        {
          claude: routeUsageEntry(2),
          codex: routeUsageEntry(100, { exhausted: true }),
        },
        request(),
      );
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), {
        v: 1,
        agent: "claude",
        model: "sonnet",
        effort: null,
      });
      assert.equal(r.stdout.split("\n").length, 2);
    } finally {
      sb.done();
    }
  });
  it("answers codex with model and effort when route recommends codex", async () => {
    const sb = sandbox();
    try {
      const r = await route(
        sb,
        { claude: routeUsageEntry(90), codex: routeUsageEntry(2) },
        request(),
      );
      assert.equal(r.status, 0, r.stderr);
      const out = JSON.parse(r.stdout);
      assert.equal(out.agent, "codex");
      assert.match(out.model, /^gpt-/);
      assert.equal(typeof out.effort, "string");
    } finally {
      sb.done();
    }
  });
  it("falls back to the project's agents when the pick is not among them", async () => {
    const sb = sandbox();
    try {
      const r = await route(sb, roomy, request({ agents: ["opencode"] }));
      assert.deepEqual(JSON.parse(r.stdout), {
        v: 1,
        agent: "opencode",
        model: null,
        effort: null,
      });
    } finally {
      sb.done();
    }
  });
  it("answers wait with the reset time when nothing is usable", async () => {
    const sb = sandbox();
    try {
      const r = await route(
        sb,
        {
          claude: routeUsageEntry(100, { exhausted: true }),
          codex: routeUsageEntry(100, { exhausted: true }),
        },
        request({ kind: "research" }),
      );
      assert.equal(r.status, 0, r.stderr);
      const out = JSON.parse(r.stdout);
      assert.equal(out.wait, true);
      assert.ok(out.until === null || !Number.isNaN(Date.parse(out.until)));
    } finally {
      sb.done();
    }
  });
  it("rejects a kind outside the list, and arguments", async () => {
    const sb = sandbox();
    try {
      assert.equal(
        (await route(sb, roomy, request({ kind: "foo" }))).status,
        2,
      );
      assert.equal((await route(sb, roomy, "not json")).status, 2);
      assert.equal((await sb.run(["casm-route", "--kind", "impl"])).status, 2);
    } finally {
      sb.done();
    }
  });
});

describe("delegation casm-record", () => {
  const outcome = (extra = {}) =>
    JSON.stringify({
      v: 1,
      thread: "t-0123abcd",
      agent: "codex",
      model: "gpt-6-luna",
      effort: "max",
      kind: "impl",
      size: "S",
      verdict: "adopted",
      turns: 2,
      ...extra,
    });
  it("records a manual row for codex", async () => {
    const sb = sandbox();
    try {
      const r = await sb.run(["casm-record"], { input: outcome() });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^recorded d-[0-9a-f]{12}\n$/);
      const rows = readLedger(sb.store()).rows.filter(
        (row) => row.type === "delegation",
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0].harness, "codex-cli");
      assert.equal(rows[0].manual, true);
      assert.equal(rows[0].verdict, "adopted");
    } finally {
      sb.done();
    }
  });
  it("skips agents with no harness and threads that were not routed", async () => {
    const sb = sandbox();
    try {
      for (const input of [
        outcome({ agent: "opencode" }),
        outcome({ kind: null, size: null }),
      ]) {
        const r = await sb.run(["casm-record"], { input });
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.stdout, "skipped\n");
      }
      assert.equal(
        readLedger(sb.store()).rows.filter((row) => row.type === "delegation")
          .length,
        0,
      );
    } finally {
      sb.done();
    }
  });
  it("rejects a verdict outside the list", async () => {
    const sb = sandbox();
    try {
      const r = await sb.run(["casm-record"], {
        input: outcome({ verdict: "great" }),
      });
      assert.equal(r.status, 2);
    } finally {
      sb.done();
    }
  });
});
