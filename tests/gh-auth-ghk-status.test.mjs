import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, test } from "node:test";
import {
  shareSrc,
  realBun,
  opts,
  setup as fixtureSetup,
  LOCKED_INFO,
  repo,
} from "./gh-auth-ghk-fixture.mjs";

function setup(t) {
  const ctx = fixtureSetup(t);
  const bun = path.join(ctx.root, "bin/bun");
  fs.unlinkSync(bun);
  fs.symlinkSync(realBun, bun);
  return ctx;
}

async function runGhk(ctx, args, { extraEnv = {} } = {}) {
  const child = spawn(
    "/bin/bash",
    [path.join(repo, "home/dot_local/share/gh-auth/keys-gh.sh"), ...args],
    {
      env: { ...ctx.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  return {
    status: await new Promise((resolve) => child.on("close", resolve)),
    out,
  };
}
describe(
  "keys gh status",
  { concurrency: process.platform === "darwin" ? 1 : true },
  () => {
    const ORG_SECRET = "ORG-TOKEN-SECRET-VALUE";
    const PAT_SECRET = "PAT-TOKEN-SECRET-VALUE";
    const GHTKN_SECRET = "GHTKN-TOKEN-SECRET-VALUE";

    // The real org agent on the fake runtime dir. load = true gives it a token.
    async function startOrgAgent(ctx, load, kind = "org") {
      const child = spawn(realBun, ["run", path.join(shareSrc, "agent.ts")], {
        env: { ...ctx.env, GH_AUTH_AGENT_KIND: kind },
        stdio: "ignore",
      });
      ctx.onCleanup(() => child.kill("SIGKILL"));
      const socket = path.join(
        process.platform === "darwin"
          ? path.join(ctx.env.HOME, ".cache/gh-auth/run")
          : ctx.lockDir,
        kind === "org" ? "agent.sock" : "pat.sock",
      );
      for (let i = 0; i < 200; i++) {
        const answered = await new Promise((resolve) => {
          const s = net.createConnection(socket, () =>
            s.write(`${JSON.stringify({ op: "get", kind })}\n`),
          );
          s.on("data", () => {
            s.destroy();
            resolve(true);
          });
          s.on("error", () => resolve(false));
        });
        if (answered) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      if (!load) return;
      const future = new Date(Date.now() + 3_600_000).toISOString();
      await new Promise((resolve) => {
        const s = net.createConnection(socket, () =>
          s.write(
            `${JSON.stringify({ op: "load", kind, token: kind === "pat" ? PAT_SECRET : ORG_SECRET, expiresAt: future })}\n`,
          ),
        );
        s.on("data", () => s.end());
        s.on("close", resolve);
      });
    }

    function infoWith(agent) {
      return JSON.stringify({ agent, token: GHTKN_SECRET }, null, 2);
    }

    async function status(ctx) {
      const r = await runGhk(ctx, ["status"], {
        tty: false,
        extraEnv: { FAKE_BUN_STUB: "0", TZ: "Asia/Tokyo" },
      });
      const lines = r.out.split("\n").filter(Boolean);
      assert.equal(r.status, 0, r.out);
      assert.equal(lines.length, 4, r.out);
      assert.ok(!r.out.includes(ORG_SECRET), "org token on screen");
      assert.ok(!r.out.includes(PAT_SECRET), "pat token on screen");
      assert.ok(!r.out.includes(GHTKN_SECRET), "ghtkn token on screen");
      assert.ok(!r.out.includes("MARKER-SECRET"), "marker value on screen");
      return lines;
    }

    test(
      "status uses only peek and preserves the shell token state",
      opts,
      async (t) => {
        const ctx = setup(t);
        ctx.set("info", infoWith({ running: true, locked: false }));
        const dir =
          process.platform === "darwin"
            ? path.join(ctx.env.HOME, ".cache/gh-auth/run")
            : ctx.lockDir;
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const requests = [];
        for (const kind of ["org", "pat"]) {
          const server = net.createServer((s) =>
            s.on("data", (chunk) => {
              requests.push(JSON.parse(chunk.toString()));
              s.end(
                `${JSON.stringify({ ok: true, expiresAt: "2099-01-01T00:00:00Z" })}\n`,
              );
            }),
          );
          await new Promise((resolve) =>
            server.listen(
              path.join(dir, kind === "org" ? "agent.sock" : "pat.sock"),
              resolve,
            ),
          );
          ctx.onCleanup(() => server.close());
        }
        const lines = await status(ctx);
        assert.match(lines[1], /^org: open \(token valid until /);
        const child = spawn(realBun, [path.join(shareSrc, "shell-status.ts")], {
          env: ctx.env,
        });
        let out = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        assert.equal(
          await new Promise((resolve) => child.on("close", resolve)),
          0,
        );
        assert.equal(out, "ghtkn=unlocked org=token pat=token\n");
        assert.equal(requests.length, 4);
        for (const request of requests)
          assert.deepEqual(request, { op: "peek", kind: request.kind });
      },
    );

    test(
      "both open, no marker: status labels the time zone",
      opts,
      async (t) => {
        const ctx = setup(t);
        ctx.set("info", infoWith({ running: true, locked: false }));
        await startOrgAgent(ctx, true);
        await startOrgAgent(ctx, true, "pat");
        const lines = await status(ctx);
        assert.equal(lines[0], "mine (ghtkn): unlocked");
        assert.match(
          lines[1],
          /^org: open \(token valid until \d{4}-\d\d-\d\d \d\d:\d\d JST\)$/,
        );
        assert.match(
          lines[2],
          /^pat: open \(token valid until \d{4}-\d\d-\d\d \d\d:\d\d JST\)$/,
        );
        assert.equal(lines[3], "refresh-pending: none");
      },
    );

    test(
      "a refresh-pending marker is shown after the three agents",
      opts,
      async (t) => {
        const ctx = setup(t);
        ctx.set("info", infoWith({ running: true, locked: true }));
        await startOrgAgent(ctx, false);
        const dir = path.join(ctx.root, "xdg-state/gh-auth");
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(
          path.join(dir, "refresh-pending"),
          `${JSON.stringify({ at: "2026-11-06T00:00:00.000Z", event: "refresh failed", retryCommand: "gh-auth-login-org", token: "MARKER-SECRET" })}\n`,
        );
        const lines = await status(ctx);
        assert.equal(lines[0], "mine (ghtkn): locked");
        assert.equal(lines[1], "org: closed");
        assert.match(
          lines[3],
          /^refresh-pending: .*refresh failed.*run: keys gh login-org$/,
        );
      },
    );

    test("both agents stopped", opts, async (t) => {
      const ctx = setup(t);
      ctx.set("info", infoWith({ running: false }));
      const lines = await status(ctx);
      assert.equal(lines[0], "mine (ghtkn): stopped");
      assert.equal(lines[1], "org: stopped");
      assert.equal(lines[2], "pat: stopped");
    });

    test(
      "an org agent that does not answer is no-answer (0.5 s cap)",
      opts,
      async (t) => {
        const ctx = setup(t);
        ctx.set("info", infoWith({ running: true, locked: false }));
        fs.mkdirSync(
          process.platform === "darwin"
            ? path.join(ctx.env.HOME, ".cache/gh-auth/run")
            : ctx.lockDir,
          { recursive: true, mode: 0o700 },
        );
        const held = [];
        const server = net
          .createServer((s) => held.push(s))
          .listen(
            path.join(
              process.platform === "darwin"
                ? path.join(ctx.env.HOME, ".cache/gh-auth/run")
                : ctx.lockDir,
              "agent.sock",
            ),
          );
        ctx.onCleanup(() => {
          for (const s of held) s.destroy();
          server.close();
        });
        await new Promise((r) => server.on("listening", r));
        const lines = await status(ctx);
        assert.equal(lines[1], "org: no-answer");
      },
    );

    test("an unreadable ghtkn state is unknown", opts, async (t) => {
      const ctx = setup(t); // no info file: the fake ghtkn info exits 1
      const lines = await status(ctx);
      assert.equal(lines[0], "mine (ghtkn): unknown");
    });
  },
);

describe(
  "keys gh arguments",
  { concurrency: process.platform === "darwin" ? 1 : true },
  () => {
    for (const args of [
      ["frobnicate"],
      [],
      ["unlock", "mine", "org"],
      ["unlock", "org", "--manual"],
      ["unlock", "--x"],
      ["lock", "--x"],
      ["lock", "mine", "org"],
      ["status", "extra"],
      ["login-org", "extra"],
    ]) {
      test(
        `keys gh ${args.join(" ")} is a usage error (64) and starts nothing`,
        opts,
        async (t) => {
          const ctx = setup(t);
          ctx.set("info", LOCKED_INFO);
          const r = await runGhk(ctx, args, { tty: false });
          assert.equal(r.status, 64, r.out);
          assert.match(r.out, /Usage: keys gh/);
          assert.deepEqual(ctx.log(), []);
        },
      );
    }

    for (const args of [
      ["--help"],
      ["-h"],
      ["unlock", "--help"],
      ["unlock", "mine", "org", "--help"],
      ["frobnicate", "--help"],
      ["lock", "mine", "--help"],
    ]) {
      test(
        `keys gh ${args.join(" ")} prints the usage, exits 0 and starts nothing`,
        opts,
        async (t) => {
          const ctx = setup(t);
          const r = await runGhk(ctx, args, { tty: false });
          assert.equal(r.status, 0, r.out);
          assert.match(r.out, /Usage: keys gh <subcommand>/);
          assert.match(r.out, /unlock \[mine\|org\] \[--manual\]/);
          assert.deepEqual(ctx.log(), []);
        },
      );
    }

    test(
      "keys gh revoke-old says it is not available yet and exits 64",
      opts,
      async (t) => {
        const ctx = setup(t);
        const r = await runGhk(ctx, ["revoke-old"], { tty: false });
        assert.equal(r.status, 64, r.out);
        assert.match(r.out, /not available yet/);
        assert.deepEqual(ctx.log(), []);
      },
    );
  },
);
