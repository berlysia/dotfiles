import { strictEqual, ok } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildCollectionStatus,
  credentialsNextLine,
  renderCollectionStatus,
} from "../../lib/agent-collection/status.ts";
import { runShareCli } from "../../cli/learnings-share.ts";
import type { RunGit } from "../../lib/run-git.ts";
import { machineIdPath } from "../../lib/agent-collection/journal.ts";

const HOME_CONFIG = {
  version: 1,
  learningsEnabled: true,
  destinations: [
    {
      id: "company",
      feedbackRepo: null,
      learningsRepo: "github.com/acme/learnings",
      authProfile: "work",
    },
  ],
  authProfiles: {
    work: {
      kind: "token-env",
      host: "github.com",
      expectedLogin: "octocat",
      tokenEnv: "WORK_TOKEN",
    },
  },
  routes: [{ sourceOwner: "github.com/acme", destination: "company" }],
};

function withHome(
  fn: (input: { home: string; repo: string; store: string }) => Promise<void>,
) {
  return async (): Promise<void> => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "agent-collection-status-")),
    );
    const home = join(root, "home");
    const repo = join(root, "repo");
    const store = join(home, ".local/share/agent-learnings");
    mkdirSync(join(home, ".config/agent-collection"), { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(store, { recursive: true });
    writeFileSync(
      join(home, ".config/agent-collection/config.json"),
      JSON.stringify(HOME_CONFIG),
    );
    try {
      await fn({ home, repo, store });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

const fakeGit: RunGit = (args, cwd) => {
  if (args[0] === "config") {
    return { ok: true, stdout: "https://github.com/acme/app.git" };
  }
  if (args[0] === "rev-parse") return { ok: true, stdout: `${cwd}/.git` };
  return { ok: false, status: 128 };
};

describe("collection status", () => {
  it(
    "unset/false/true keeps source routing separate from communication status",
    withHome(async ({ home, repo, store }) => {
      const baseConfig = { ...HOME_CONFIG, learningsEnabled: undefined };
      for (const enabled of [undefined, false, true]) {
        writeFileSync(
          join(home, ".config/agent-collection/config.json"),
          JSON.stringify({
            ...baseConfig,
            ...(enabled === undefined ? {} : { learningsEnabled: enabled }),
          }),
        );
        const result = await runShareCli(["status", "--json"], {
          home,
          cwd: repo,
          store,
          now: new Date("2026-11-12T00:00:00Z"),
          runGit: fakeGit,
          human: false,
        });
        strictEqual(result.exitCode, 0, result.stderr);
        const view = JSON.parse(result.stdout) as {
          learningsEnabled: boolean;
          route: { kind: string; reason?: string };
        };
        strictEqual(view.learningsEnabled, enabled === true);
        strictEqual(
          view.route.kind,
          enabled === true ? "routed" : "local-only",
        );
        if (enabled !== true) strictEqual(view.route.reason, "disabled");
        const rendered = await runShareCli(["status"], {
          home,
          cwd: repo,
          store,
          now: new Date("2026-11-12T00:00:00Z"),
          runGit: fakeGit,
          human: false,
        });
        ok(
          rendered.stdout.includes(
            enabled === true ? "学びの通信: 有効" : "学びの通信: 無効",
          ),
          rendered.stdout,
        );
        ok(!existsSync(machineIdPath(store)));
      }
    }),
  );
  it(
    "routed source と宛先・learningsEnabled を出し、machine ID を作らない",
    withHome(async ({ home, repo, store }) => {
      const decision = {
        kind: "routed" as const,
        sourceRepo: "github.com/acme/app",
        destination: {
          id: "company",
          repo: "github.com/acme/learnings",
          authProfile: "work",
          policyHash: "a".repeat(64),
        },
      };
      const view = await buildCollectionStatus({
        home,
        store,
        route: decision,
        learningsEnabled: true,
      });
      strictEqual(view.learningsEnabled, true);
      strictEqual(view.destination?.destinationId, "company");
      strictEqual(view.destination?.pending.length, 0);
      strictEqual(view.destination?.catalog.state, "missing");
      const text = renderCollectionStatus(view);
      ok(text.includes("route: routed"));
      ok(text.includes("学びの通信: 有効"));
      ok(text.includes("未受信"));
      ok(!existsSync(machineIdPath(store)));
    }),
  );

  it(
    "local-only では宛先を出さず、保留の journal を理由つきで出す",
    withHome(async ({ home, store }) => {
      mkdirSync(join(store, "collection-journal"), { recursive: true });
      writeFileSync(
        join(
          store,
          "collection-journal/6f1e6b1c-1111-4111-8111-111111111111.json",
        ),
        JSON.stringify({
          version: 1,
          transactionId: "6f1e6b1c-1111-4111-8111-111111111111",
          machineId: "11111111-1111-4111-8111-111111111111",
          repoKey: "github.com/acme/app",
          localId: "L-000000000001",
          operation: "add",
          move: null,
          payloadHash: "b".repeat(64),
          route: { kind: "unrouted", reason: "local-only" },
        }),
      );
      const view = await buildCollectionStatus({
        home,
        store,
        route: { kind: "local-only", reason: "no-sync" },
      });
      strictEqual(view.destination, null);
      strictEqual(view.journal.held.length, 1);
      const text = renderCollectionStatus(view);
      ok(text.includes("local-only"));
      ok(text.includes("保留 6f1e6b1c"));
    }),
  );

  it(
    "status は有効な空を 0 で返し、不正な引数は 1 で返す",
    withHome(async ({ home, repo, store }) => {
      const deps = {
        cwd: repo,
        home,
        store,
        now: new Date("2026-11-11T00:00:00Z"),
        runGit: fakeGit,
        human: false,
      };
      const status = await runShareCli(["status"], deps);
      strictEqual(status.exitCode, 0);
      ok(status.stdout.includes("route: routed"));
      const invalid = await runShareCli(["status", "--unknown"], deps);
      strictEqual(invalid.exitCode, 1);
      const route = await runShareCli(["route"], deps);
      strictEqual(route.exitCode, 0);
      ok(route.stdout.includes("company"));
    }),
  );
});

describe("credentials next line", () => {
  it("資格情報の失敗 3 種に、それぞれ固定の復旧の行を返す", () => {
    strictEqual(
      credentialsNextLine("credentials-locked"),
      "next: keys gh unlock mine（AI は待つなら keys gh wait mine を background で）",
    );
    strictEqual(
      credentialsNextLine("credentials-agent-down"),
      "next: ghtkn agent を起動してから keys gh unlock mine",
    );
    strictEqual(
      credentialsNextLine("credentials-unavailable"),
      "next: 対話端末で keys gh unlock mine",
    );
  });

  it("資格情報以外の理由と、prototype の名前には行を返さない", () => {
    for (const reason of ["auth", "gh-missing", "other", "toString", ""])
      strictEqual(credentialsNextLine(reason), null, reason);
  });
});
