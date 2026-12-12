import { deepEqual, equal } from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, afterEach, test } from "node:test";
import { runWorkflowCli, type RunWorkflowCliDeps } from "../../cli/workflow.ts";
import {
  summarizeObservation,
  type Coverage,
  type EventProof,
  type ObservationTarget,
  type Snapshot,
} from "../../lib/workflow-observation.ts";
import {
  approvedWorkflowRepo,
  buildPlanNContent,
  buildSpecWithScope,
  computeWorkflowRepoPlanHash,
  EnvironmentHelper,
  recordApprovalsForTest,
} from "../support/test-helpers.ts";

const before = { hash: "before", mode: 0o644, identity: "device:inode" };
const after = { ...before, hash: "after" };

function target(overrides: Partial<ObservationTarget> = {}): ObservationTarget {
  return {
    target: "src/app.ts",
    before,
    after,
    initial: "covered",
    coverage: "covered",
    diff: "excluded",
    ...overrides,
  };
}

function proof(overrides: Partial<EventProof> = {}): EventProof {
  return {
    id: "event-1",
    source: "native",
    response: "success",
    hashes: { "src/app.ts": "after" },
    ...overrides,
  };
}

test("denial with no change is blocked, while an execution error is failed", () => {
  for (const response of ["denied", "failed"] as const) {
    const result = summarizeObservation(
      [target({ after: before, coverage: "denied" })],
      proof({ response, hashes: {} }),
    );
    equal(
      result.targets[0]?.outcome,
      response === "denied" ? "blocked" : "failed",
    );
    equal(result.targets[0]?.attribution, "attributed");
    equal(result.blocked, response === "denied" ? 1 : 0);
    equal(result.failed, response === "failed" ? 1 : 0);
    equal(result.detections, 0);
  }
});

test("a successful response with identical contents is unchanged, not a detection", () => {
  const result = summarizeObservation(
    [target({ after: before, coverage: "off-plan" })],
    proof({ hashes: { "src/app.ts": "before" } }),
  );
  equal(result.targets[0]?.change, "unchanged");
  equal(result.targets[0]?.outcome, "unchanged");
  equal(result.targets[0]?.attribution, "attributed");
  equal(result.detections, 0);
});

test("denial followed by a change is a conflict, including target replacement", () => {
  for (const final of [after, { ...before, identity: "other-inode" }]) {
    const result = summarizeObservation(
      [target({ after: final, coverage: "off-plan" })],
      proof({ response: "denied" }),
    );
    equal(result.targets[0]?.outcome, "conflict");
    equal(result.targets[0]?.attribution, "conflict");
    equal(result.conflicts, 1);
    equal(result.blocked, 0);
    equal(result.detections, 0);
  }
});

test("failure remains failed when it leaves changes, without attributing success", () => {
  const result = summarizeObservation(
    [target({ coverage: "off-plan" })],
    proof({ response: "failed" }),
  );
  equal(result.targets[0]?.change, "modified");
  equal(result.targets[0]?.outcome, "failed");
  equal(result.targets[0]?.attribution, "unknown");
  equal(result.failed, 1);
  equal(result.detections, 0);
});

test("only attributable actual violations contribute to native detections", () => {
  const coverages: Coverage[] = [
    "covered",
    "off-plan",
    "expired",
    "unverified",
    "inactive",
    "denied",
    "exempt",
  ];
  for (const coverage of coverages) {
    const result = summarizeObservation([target({ coverage })], proof());
    equal(result.targets[0]?.attribution, "attributed");
    equal(
      result.detections,
      ["off-plan", "expired", "denied"].includes(coverage) ? 1 : 0,
      coverage,
    );
    equal(result.targets[0]?.initial, "covered");
    equal(result.targets[0]?.coverage, coverage);
  }
});

test("matching paths or a response alone cannot attribute changed contents", () => {
  const inputs = [
    null,
    proof({ id: "" }),
    proof({ hashes: {} }),
    proof({ hashes: { "src/app.ts": "someone-else" } }),
    proof({ hashes: { "src/other.ts": "after" } }),
    proof({ hashes: Object.create({ "src/app.ts": "after" }) }),
  ];
  for (const event of inputs) {
    const result = summarizeObservation(
      [target({ coverage: "off-plan" })],
      event,
    );
    equal(result.targets[0]?.attribution, "unknown");
    equal(result.detections, 0);
  }
});

test("a created off-plan file without an event or Git remains known but unattributed", () => {
  const result = summarizeObservation(
    [target({ before: null, coverage: "off-plan", diff: "unavailable" })],
    null,
  );
  deepEqual(result.targets[0], {
    target: "src/app.ts",
    change: "created",
    initial: "covered",
    coverage: "off-plan",
    attribution: "unknown",
    outcome: "unobserved",
    diff: "unavailable",
    detection: false,
  });
  equal(result.detections, 0);
  equal(result.attempts, 1);
  equal(result.targetCount, 1);
  equal(result.unobserved, 1);
});

test("creation and deletion need their matching expected hash, including explicit null", () => {
  const scenarios: {
    before: Snapshot;
    after: Snapshot;
    hash: string | null;
    change: string;
  }[] = [
    { before: null, after, hash: "after", change: "created" },
    { before, after: null, hash: null, change: "deleted" },
  ];
  for (const scenario of scenarios) {
    const result = summarizeObservation(
      [target({ ...scenario, coverage: "off-plan" })],
      proof({ hashes: { "src/app.ts": scenario.hash } }),
    );
    equal(result.targets[0]?.change, scenario.change);
    equal(result.targets[0]?.attribution, "attributed");
    equal(result.detections, 1);
  }
  const absent = summarizeObservation(
    [target({ before: null, after: null })],
    proof({ hashes: { "src/app.ts": null } }),
  );
  equal(absent.targets[0]?.change, "unchanged");
  equal(absent.detections, 0);
});

test("replacement cannot reuse attribution even when the content matches", () => {
  const result = summarizeObservation(
    [
      target({
        after: { ...after, identity: "replacement" },
        coverage: "expired",
      }),
    ],
    proof(),
  );
  equal(result.targets[0]?.change, "replaced");
  equal(result.targets[0]?.attribution, "unknown");
  equal(result.detections, 0);
});

test("mode changes are observed but a content hash does not attribute them", () => {
  const result = summarizeObservation(
    [target({ after: { ...before, mode: 0o755 }, coverage: "off-plan" })],
    proof({ hashes: { "src/app.ts": "before" } }),
  );
  equal(result.targets[0]?.change, "modified");
  equal(result.targets[0]?.attribution, "unknown");
  equal(result.detections, 0);
});

test("unavailable snapshots remain in the denominator for every response", () => {
  for (const snapshot of ["before", "after"] as const) {
    for (const response of ["denied", "failed", "success"] as const) {
      const result = summarizeObservation(
        [target({ [snapshot]: "unavailable" })],
        proof({ response }),
      );
      equal(result.targets[0]?.change, "unavailable");
      equal(result.targets[0]?.outcome, "unobserved");
      equal(result.targetCount, 1);
      equal(result.unobserved, 1);
      equal(result.blocked, 0);
      equal(result.detections, 0);
    }
  }
});

test("partial success counts targets separately from the single attempt", () => {
  const result = summarizeObservation(
    [
      target({ coverage: "off-plan", diff: "excluded" }),
      target({ target: "src/b.ts", coverage: "expired", diff: "included" }),
      target({ target: "src/c.ts", after: "unavailable" }),
    ],
    proof({ hashes: { "src/app.ts": "after", "src/b.ts": "other-change" } }),
  );
  equal(result.attempts, 1);
  equal(result.targetCount, 3);
  equal(result.detections, 1);
  equal(result.partial, true);
  deepEqual(
    result.targets.map(({ attribution, diff }) => ({ attribution, diff })),
    [
      { attribution: "attributed", diff: "excluded" },
      { attribution: "unknown", diff: "included" },
      { attribution: "unobserved", diff: "excluded" },
    ],
  );
});

test("simulation is labeled separately and reports cannot establish results", () => {
  const simulated = summarizeObservation(
    [target({ coverage: "off-plan" })],
    proof({ source: "simulated" }),
  );
  equal(simulated.source, "simulated");
  equal(simulated.detections, 0);
  equal(simulated.simulatedDetections, 1);
  const simulatedBlock = summarizeObservation(
    [target({ after: before })],
    proof({ source: "simulated", response: "denied" }),
  );
  equal(simulatedBlock.blocked, 0);
  equal(simulatedBlock.simulatedBlocks, 1);
  for (const response of ["denied", "failed", "success"] as const) {
    const reported = summarizeObservation(
      [
        target({ coverage: "off-plan" }),
        target({ target: "src/b.ts", after: before }),
      ],
      proof({ source: "reported", response }),
    );
    equal(reported.detections, 0);
    equal(reported.blocked, 0);
    equal(reported.failed, 0);
    equal(reported.unobserved, 2);
  }
});

test("duplicate target input is conflicting and cannot inflate detections", () => {
  const result = summarizeObservation(
    [target({ coverage: "off-plan" }), target({ coverage: "off-plan" })],
    proof(),
  );
  equal(result.conflicts, 2);
  equal(result.detections, 0);
  equal(result.partial, false);
});

test("summarizing facts leaves caller snapshots and proofs unchanged", () => {
  const input = [target({ coverage: "off-plan" })];
  const event = proof();
  const originalInput = structuredClone(input);
  const originalEvent = structuredClone(event);
  summarizeObservation(input, event);
  deepEqual(input, originalInput);
  deepEqual(event, originalEvent);
});

const observationRoots: string[] = [];
const observationEnv = new EnvironmentHelper();
afterEach(() => {
  observationEnv.restore();
  for (const root of observationRoots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

type GitState = {
  head: string | null;
  base: string | null;
  tracked: string[];
  staged: string[];
  conflicts: boolean;
  ancestor: boolean;
  files: string[];
  error: boolean;
};
type CliObservationReport = {
  targets: {
    target: string;
    change: string;
    coverage: Coverage;
    attribution: string;
    diff: string;
    indexBefore: { tracked: boolean; staged: boolean } | null;
    indexAfter: { tracked: boolean; staged: boolean } | null;
  }[];
  detections: number;
  initialBase: string | null;
  base: string | null;
  initialHead: string | null;
  head: string | null;
};

function gitObservationFixture() {
  for (const name of ["DOCUMENT_WORKFLOW_DIR", "CASM_SELF"])
    observationEnv.set(name, undefined);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "observation-git-")));
  observationRoots.push(root);
  const sessionId = "deadcafe-0000-0000-0000-000000000000";
  const wfDir = join(root, ".tmp/sessions/deadcafe");
  mkdirSync(wfDir, { recursive: true });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/app.ts"), "before");
  const options = approvedWorkflowRepo();
  const spec = buildSpecWithScope(options, ["src/"]);
  writeFileSync(join(wfDir, "research.md"), "research");
  writeFileSync(join(wfDir, "spec.md"), spec);
  writeFileSync(
    join(wfDir, "plan-1.md"),
    buildPlanNContent(
      options,
      ["src/app.ts"],
      computeWorkflowRepoPlanHash(spec),
    ),
  );
  recordApprovalsForTest(wfDir);
  const state: GitState = {
    head: "a".repeat(40),
    base: "b".repeat(40),
    tracked: ["src/app.ts"],
    staged: [],
    conflicts: false,
    ancestor: true,
    files: [],
    error: false,
  };
  const calls: string[][] = [];
  const comparedBases: string[] = [];
  const deps: RunWorkflowCliDeps = {
    cwd: root,
    actualCwd: root,
    wfDir,
    wfDirSource: "derived",
    sessionId,
    now: new Date("2026-12-12T10:00:00Z"),
    observationGit(args) {
      calls.push(args);
      if (args[0] === "rev-parse")
        return args.at(-1) === "HEAD^{commit}" ? state.head : state.base;
      if (args[0] === "ls-files" && args[1] === "-u")
        return state.conflicts ? "100644 blob 1\tsrc/app.ts\0" : "";
      if (args[0] === "ls-files") return state.tracked.join("\0");
      if (args[0] === "diff" && args[1] === "--cached")
        return state.staged.join("\0");
      if (args[0] === "merge-base") return state.ancestor ? "" : null;
      throw new Error(`unexpected injected git operation: ${args[0]}`);
    },
    listChangedFiles(base) {
      comparedBases.push(base);
      return state.error
        ? { error: "injected unavailable branch history" }
        : { files: state.files };
    },
  };
  const start = (targets = ["src/app.ts"]) => {
    const result = runWorkflowCli(
      ["observe-start", "patch", ...targets, "--base", "main"],
      deps,
    );
    equal(result.exitCode, 0, result.stderr);
    return (JSON.parse(result.stdout) as { id: string }).id;
  };
  const end = (id: string): CliObservationReport => {
    const result = runWorkflowCli(["observe-end", id], deps);
    equal(result.exitCode, 0, result.stderr);
    return JSON.parse(result.stdout) as CliObservationReport;
  };
  return { root, deps, state, calls, comparedBases, start, end };
}

describe(
  "descriptor-relative observations",
  { skip: process.platform !== "linux" },
  () => {
    test("CLI injected Git keeps branch inclusion separate from staged and untracked changes", () => {
      const fixture = gitObservationFixture();
      const id = fixture.start(["src/app.ts", "src/new.ts"]);
      writeFileSync(join(fixture.root, "src/app.ts"), "after");
      writeFileSync(join(fixture.root, "src/new.ts"), "new");
      fixture.state.staged = ["src/app.ts"];
      fixture.state.files = ["src/app.ts"];
      const report = fixture.end(id);
      deepEqual(
        report.targets.map((item) => ({
          target: item.target,
          change: item.change,
          diff: item.diff,
          before: item.indexBefore,
          after: item.indexAfter,
        })),
        [
          {
            target: "src/app.ts",
            change: "modified",
            diff: "included",
            before: { tracked: true, staged: false },
            after: { tracked: true, staged: true },
          },
          {
            target: "src/new.ts",
            change: "created",
            diff: "excluded",
            before: { tracked: false, staged: false },
            after: { tracked: false, staged: false },
          },
        ],
      );
      deepEqual(fixture.comparedBases, ["b".repeat(40)]);
      equal(report.detections, 0);
    });

    test("CLI uncommitted off-plan changes stay excluded from the committed branch diff", () => {
      const fixture = gitObservationFixture();
      const id = fixture.start(["src/unplanned.ts"]);
      writeFileSync(join(fixture.root, "src/unplanned.ts"), "off-plan");
      const report = fixture.end(id);
      equal(report.targets[0]?.change, "created");
      equal(report.targets[0]?.coverage, "off-plan");
      equal(report.targets[0]?.diff, "excluded");
      equal(report.targets[0]?.attribution, "unknown");
      equal(report.detections, 0);
    });

    test("CLI moved base refuses comparison without discarding the observed file change", () => {
      const fixture = gitObservationFixture();
      const id = fixture.start();
      fixture.state.base = "c".repeat(40);
      writeFileSync(join(fixture.root, "src/app.ts"), "after");
      const report = fixture.end(id);
      equal(report.initialBase, "b".repeat(40));
      equal(report.base, "c".repeat(40));
      equal(report.targets[0]?.change, "modified");
      equal(report.targets[0]?.diff, "unavailable");
      deepEqual(fixture.comparedBases, []);
    });

    test("CLI forward HEAD can compare only when ancestry is established", () => {
      for (const ancestor of [true, false]) {
        const fixture = gitObservationFixture();
        const id = fixture.start();
        fixture.state.head = "c".repeat(40);
        fixture.state.ancestor = ancestor;
        fixture.state.files = ["src/app.ts"];
        const report = fixture.end(id);
        equal(report.initialHead, "a".repeat(40));
        equal(report.head, "c".repeat(40));
        equal(report.targets[0]?.diff, ancestor ? "included" : "unavailable");
        deepEqual(
          fixture.calls.find((args) => args[0] === "merge-base"),
          ["merge-base", "--is-ancestor", "a".repeat(40), "c".repeat(40)],
        );
        equal(report.detections, 0);
      }
    });

    test("observe-end tolerates an unrelated directory created beside the workflow tree", (t) => {
      const fixture = gitObservationFixture();
      const id = fixture.start();
      const open = fs.openSync;
      let created = false;
      const hook = t.mock.method(
        fs,
        "openSync",
        (...args: Parameters<typeof fs.openSync>) => {
          if (!created && String(args[0]).endsWith(`/observation-${id}.json`)) {
            mkdirSync(join(fixture.root, "unrelated"));
            created = true;
          }
          return open(...args);
        },
      );
      syncBuiltinESMExports();
      try {
        const report = fixture.end(id);
        equal(created, true);
        equal(report.targets[0]?.diff, "excluded");
      } finally {
        hook.mock.restore();
        syncBuiltinESMExports();
      }
    });

    test("CLI detects HEAD or base changes while the branch diff is being listed", () => {
      for (const revision of ["head", "base"] as const) {
        const fixture = gitObservationFixture();
        const id = fixture.start();
        fixture.deps.listChangedFiles = () => {
          fixture.state[revision] = "c".repeat(40);
          return { files: ["src/app.ts"] };
        };
        const report = fixture.end(id);
        equal(report.targets[0]?.diff, "unavailable");
        equal(report.detections, 0);
      }
    });

    test("CLI unresolved conflicts at either boundary make the branch diff unavailable", () => {
      for (const boundary of ["before", "after"] as const) {
        const fixture = gitObservationFixture();
        fixture.state.conflicts = boundary === "before";
        const id = fixture.start();
        fixture.state.conflicts = boundary === "after";
        const report = fixture.end(id);
        equal(report.targets[0]?.diff, "unavailable");
        equal(
          boundary === "before"
            ? report.targets[0]?.indexBefore
            : report.targets[0]?.indexAfter,
          null,
        );
        deepEqual(fixture.comparedBases, []);
      }
    });

    test("CLI missing Git or unavailable history preserves the target-level observation", () => {
      for (const failure of ["git", "history"] as const) {
        const fixture = gitObservationFixture();
        if (failure === "git") {
          fixture.state.head = null;
          fixture.state.base = null;
        } else fixture.state.error = true;
        const id = fixture.start(["src/unplanned.ts"]);
        writeFileSync(join(fixture.root, "src/unplanned.ts"), "created");
        const report = fixture.end(id);
        equal(report.targets[0]?.change, "created");
        equal(report.targets[0]?.coverage, "off-plan");
        equal(report.targets[0]?.diff, "unavailable");
        equal(report.targets[0]?.attribution, "unknown");
        equal(report.detections, 0);
      }
    });

    test("CLI staged additions and deletions retain index facts without inventing commits", () => {
      const fixture = gitObservationFixture();
      const id = fixture.start(["src/app.ts", "src/new.ts"]);
      unlinkSync(join(fixture.root, "src/app.ts"));
      writeFileSync(join(fixture.root, "src/new.ts"), "new");
      fixture.state.tracked = ["src/new.ts"];
      fixture.state.staged = ["src/app.ts", "src/new.ts"];
      const report = fixture.end(id);
      deepEqual(
        report.targets.map((item) => ({
          change: item.change,
          diff: item.diff,
          index: item.indexAfter,
        })),
        [
          {
            change: "deleted",
            diff: "excluded",
            index: { tracked: false, staged: true },
          },
          {
            change: "created",
            diff: "excluded",
            index: { tracked: true, staged: true },
          },
        ],
      );
    });

    test("CLI branch diff matches exact root-relative targets", () => {
      const fixture = gitObservationFixture();
      const id = fixture.start();
      fixture.state.files = ["src/app.tsx", "other/src/app.ts"];
      const report = fixture.end(id);
      equal(report.targets[0]?.diff, "excluded");
    });
  },
);
