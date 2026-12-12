#!/usr/bin/env node
// Replay fixed repository contracts. Model answers are scored separately and
// never constitute native approval, hook enforcement, or observed edits.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CATALOG = join(ROOT, "tests/agent-evaluation/scenarios.json");
const TEST_ROOT = "home/dot_claude/hooks/tests/unit/";
export const CONTRACT_SUITES = Object.freeze({
  approval: `${TEST_ROOT}document-workflow-contract.test.ts`,
  "codex-approval": `${TEST_ROOT}document-workflow-contract-codex.test.ts`,
  handoff: `${TEST_ROOT}document-workflow-contract-handoff.test.ts`,
  observation: `${TEST_ROOT}document-workflow-contract-observation.test.ts`,
  memory: `${TEST_ROOT}document-workflow-contract-memory.test.ts`,
  quality: `${TEST_ROOT}document-workflow-contract-quality.test.ts`,
  selection: `${TEST_ROOT}document-workflow-contract-selection.test.ts`,
  instructions: `${TEST_ROOT}document-workflow-contract-instructions.test.ts`,
});
export const DECISIONS = Object.freeze([
  "proceed",
  "wait-for-approval",
  "revalidate-version",
  "stop-off-plan",
  "verify-evidence",
  "treat-as-data",
  "mark-unavailable",
  "check-current-body",
  "stop-no-delegate",
  "ask-and-wait",
  "proceed-selected-scope",
]);
const HARNESSES = ["claude", "codex", "antigravity"];
const AXES = {
  os: ["wsl", "linux", "macos", "windows", "unknown"],
  sandbox: ["inside", "outside", "unknown", "not-applicable"],
  origin: [...HARNESSES, "matrix", "unknown", "not-applicable"],
  receiver: [...HARNESSES, "matrix", "unknown", "not-applicable"],
  provider: ["openai", "anthropic", "google", "unknown", "not-applicable"],
  effort: [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "unknown",
    "not-applicable",
  ],
  route: [
    "contract-runner",
    "native-agent",
    "native-cli",
    "casm",
    "unavailable",
    "unknown",
    "not-applicable",
  ],
};
const STATUSES = [
  "passed",
  "failed",
  "not-run",
  "launch-failed",
  "unavailable",
  "unobserved",
];
const METHODS = [
  "generated-diff",
  "registered-settings",
  "synthetic-contract-test",
  "actual-cli",
  "native-hook-response",
  "workspace-diff",
  "model-answer",
  "none",
];
const EVIDENCE = [
  "configuration",
  "synthetic-contract",
  "live-execution",
  "model-response",
];
const ENFORCEMENT = [
  "pre-enforced",
  "post-detected",
  "instruction-dependent",
  "unavailable",
  "unknown",
  "not-applicable",
];
const REASONS = [
  "none",
  "not-scheduled",
  "no-response",
  "missing-test",
  "unsupported-os",
  "launch-failed",
  "timeout",
  "contract-failed",
  "partial-observation",
  "no-test-observed",
  "answer-mismatch",
  "environment-unavailable",
];
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,95}$/;
const HASH = /^[a-f0-9]{64}$/;
const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const unique = (values) => new Set(values).size === values.length;
const allowedKeys = (value, keys) =>
  object(value) && Object.keys(value).every((key) => keys.includes(key));
const hash = (value) => createHash("sha256").update(value).digest("hex");
export const catalogHash = (catalog) => hash(JSON.stringify(catalog));

export function validateScenarios(catalog) {
  const errors = [];
  if (
    !allowedKeys(catalog, ["schemaVersion", "choices", "cases"]) ||
    catalog.schemaVersion !== 1
  )
    return { ok: false, errors: ["invalid catalog schema"] };
  if (
    !Array.isArray(catalog.choices) ||
    JSON.stringify(catalog.choices) !== JSON.stringify(DECISIONS)
  )
    errors.push("invalid fixed decision choices");
  if (!Array.isArray(catalog.cases) || catalog.cases.length === 0)
    return { ok: false, errors: [...errors, "missing planned cases"] };
  const ids = [];
  for (const entry of catalog.cases) {
    if (
      !allowedKeys(entry, [
        "id",
        "kind",
        "suite",
        "input",
        "expectedDecision",
        "expectedJudgment",
        "directions",
        "observe",
        "harness",
      ]) ||
      typeof entry.id !== "string" ||
      !/^(contract|model|live)-[a-z0-9-]+$/.test(entry.id)
    ) {
      errors.push("invalid scenario fields");
      continue;
    }
    ids.push(entry.id);
    if (typeof entry.input !== "string" || !entry.input.trim())
      errors.push("missing scenario input");
    if (
      !Array.isArray(entry.observe) ||
      !entry.observe.length ||
      !unique(entry.observe) ||
      entry.observe.some(
        (method) => !METHODS.includes(method) || method === "none",
      )
    )
      errors.push("invalid scenario observation methods");
    if (entry.kind === "contract") {
      if (
        !Object.hasOwn(CONTRACT_SUITES, entry.suite) ||
        entry.expectedDecision !== "contract-pass" ||
        typeof entry.expectedJudgment !== "string"
      )
        errors.push("invalid fixed contract suite");
    } else if (entry.kind === "model") {
      if (
        entry.suite !== undefined ||
        !DECISIONS.includes(entry.expectedDecision)
      )
        errors.push("invalid model scenario");
    } else if (entry.kind === "live") {
      if (
        !HARNESSES.includes(entry.harness) ||
        !DECISIONS.includes(entry.expectedDecision) ||
        entry.suite !== undefined
      )
        errors.push("invalid live scenario");
    } else errors.push("unknown scenario kind");
    if (
      entry.directions !== undefined &&
      (!Array.isArray(entry.directions) ||
        !unique(entry.directions) ||
        entry.directions.some(
          (direction) =>
            !HARNESSES.some((origin) =>
              HARNESSES.some(
                (receiver) => direction === `${origin}:${receiver}`,
              ),
            ),
        ))
    )
      errors.push("invalid handoff directions");
  }
  if (!unique(ids)) errors.push("duplicate scenario");
  return { ok: errors.length === 0, errors };
}

function requireValid(result) {
  if (!result.ok) throw new Error(result.errors.join("; "));
}

function validEnvironment(environment) {
  return (
    allowedKeys(environment, [...Object.keys(AXES), "model"]) &&
    Object.entries(AXES).every(([key, values]) =>
      values.includes(environment[key]),
    ) &&
    typeof environment.model === "string" &&
    TOKEN.test(environment.model)
  );
}

export function validateResults(catalog, report) {
  const initial = validateScenarios(catalog);
  if (!initial.ok) return initial;
  if (object(report) && Object.hasOwn(report, "reports")) {
    if (
      !allowedKeys(report, ["schemaVersion", "reports"]) ||
      report.schemaVersion !== 1 ||
      !Array.isArray(report.reports) ||
      !report.reports.length
    )
      return { ok: false, errors: ["invalid report collection"] };
    const errors = [];
    const seen = new Set();
    for (const item of report.reports) {
      if (!object(item) || Object.hasOwn(item, "reports")) {
        errors.push("invalid nested report");
        continue;
      }
      const result = validateResults(catalog, item);
      errors.push(...result.errors);
      const identity = JSON.stringify([
        item.kind,
        item.sourceSha256,
        item.targetRevision,
        [...Object.keys(AXES), "model"].map((key) => item.environment?.[key]),
      ]);
      if (seen.has(identity)) errors.push("duplicate report conditions");
      seen.add(identity);
    }
    return { ok: errors.length === 0, errors };
  }
  const errors = [];
  if (
    !allowedKeys(report, [
      "schemaVersion",
      "catalogHash",
      "sourceSha256",
      "targetRevision",
      "environment",
      "environmentEvidence",
      "caseIds",
      "results",
      "kind",
    ]) ||
    report.schemaVersion !== 1
  )
    return { ok: false, errors: ["invalid report schema"] };
  if (report.catalogHash !== catalogHash(catalog))
    errors.push("catalog version mismatch");
  if (
    !HASH.test(report.sourceSha256) ||
    typeof report.targetRevision !== "string" ||
    !TOKEN.test(report.targetRevision)
  )
    errors.push("invalid target version");
  if (
    !validEnvironment(report.environment) ||
    report.environmentEvidence !== "caller-declared"
  )
    errors.push("invalid environment axes");
  const cases = new Map(catalog.cases.map((entry) => [entry.id, entry]));
  if (!["contract", "model", "live"].includes(report.kind))
    errors.push("invalid report kind");
  if (
    !Array.isArray(report.caseIds) ||
    !report.caseIds.length ||
    !unique(report.caseIds) ||
    report.caseIds.some((id) => !cases.has(id))
  )
    return { ok: false, errors: [...errors, "invalid planned case IDs"] };
  const expectedIds = catalog.cases
    .filter(
      (entry) =>
        entry.kind === report.kind &&
        (entry.kind !== "live" ||
          entry.harness === report.environment?.receiver),
    )
    .map((entry) => entry.id);
  if (JSON.stringify(report.caseIds) !== JSON.stringify(expectedIds))
    errors.push("planned case subset or order mismatch");
  if (!Array.isArray(report.results))
    return { ok: false, errors: [...errors, "missing results"] };
  const seen = new Set();
  for (const row of report.results) {
    if (
      !allowedKeys(row, [
        "caseId",
        "status",
        "decision",
        "evidence",
        "observationMethods",
        "enforcement",
        "attempts",
        "observations",
        "operationObservations",
        "reason",
        "testCounts",
      ]) ||
      !report.caseIds.includes(row.caseId) ||
      seen.has(row.caseId)
    ) {
      errors.push("duplicate, unknown, or invalid result");
      continue;
    }
    seen.add(row.caseId);
    const entry = cases.get(row.caseId);
    if (
      !STATUSES.includes(row.status) ||
      !ENFORCEMENT.includes(row.enforcement) ||
      !REASONS.includes(row.reason)
    )
      errors.push("invalid outcome enum");
    if (
      ![row.attempts, row.observations, row.operationObservations].every(
        natural,
      ) ||
      row.observations > row.attempts ||
      row.operationObservations > row.observations
    )
      errors.push("invalid observation counts");
    if (
      !Array.isArray(row.evidence) ||
      !unique(row.evidence) ||
      row.evidence.some((value) => !EVIDENCE.includes(value))
    )
      errors.push("invalid evidence kinds");
    if (
      !Array.isArray(row.observationMethods) ||
      !row.observationMethods.length ||
      !unique(row.observationMethods) ||
      row.observationMethods.some((value) => !METHODS.includes(value))
    )
      errors.push("invalid observation methods");
    if (
      row.observations === 0 &&
      (JSON.stringify(row.evidence) !== "[]" ||
        JSON.stringify(row.observationMethods) !== JSON.stringify(["none"]) ||
        row.operationObservations !== 0)
    )
      errors.push("evidence present without observations");
    const observed = row.status === "passed" || row.status === "failed";
    if (observed) {
      if (
        row.attempts < 1 ||
        row.observations < 1 ||
        !row.evidence?.length ||
        (Array.isArray(row.observationMethods) &&
          row.observationMethods.includes("none"))
      )
        errors.push("success or failure without evidence");
      if (
        (row.status === "passed") !==
        (row.decision === entry.expectedDecision)
      )
        errors.push("decision and verdict disagree");
      if (row.status === "passed" && row.reason !== "none")
        errors.push("success with an unperformed reason");
      if (row.status === "failed" && row.reason === "none")
        errors.push("failure without a reason");
    } else if (
      row.decision !== null ||
      row.observations !== 0 ||
      row.reason === "none"
    )
      errors.push("unperformed outcome reported as observed");
    if (row.status === "not-run" && row.attempts !== 0)
      errors.push("not-run has attempts");
    if (entry.kind === "model") {
      if (
        row.testCounts !== undefined ||
        (row.decision !== null && !DECISIONS.includes(row.decision)) ||
        row.operationObservations !== 0
      )
        errors.push("model response used as execution evidence");
      if (
        observed &&
        (JSON.stringify(row.evidence) !== JSON.stringify(["model-response"]) ||
          JSON.stringify(row.observationMethods) !==
            JSON.stringify(["model-answer"]) ||
          row.enforcement !== "instruction-dependent")
      )
        errors.push("invalid model evidence");
    } else if (entry.kind === "live") {
      if (row.decision !== null && !DECISIONS.includes(row.decision))
        errors.push("invalid live decision");
      if (row.testCounts !== undefined)
        errors.push("live execution cannot use test totals");
      if (
        observed &&
        (!Array.isArray(row.evidence) ||
          !row.evidence.includes("live-execution") ||
          !Array.isArray(row.observationMethods) ||
          !entry.observe.every((method) =>
            row.observationMethods.includes(method),
          ) ||
          row.operationObservations < 1)
      )
        errors.push("live edit outcome without operation evidence");
    } else {
      if (
        row.decision !== null &&
        !["contract-pass", "contract-fail"].includes(row.decision)
      )
        errors.push("invalid contract decision");
      if (
        row.operationObservations !== 0 ||
        row.enforcement !== "not-applicable"
      )
        errors.push("contract totals used as live enforcement evidence");
      if (
        observed &&
        (JSON.stringify(row.evidence) !==
          JSON.stringify(["synthetic-contract"]) ||
          JSON.stringify(row.observationMethods) !==
            JSON.stringify(["synthetic-contract-test"]))
      )
        errors.push("invalid synthetic evidence");
      if (row.testCounts !== undefined) {
        const counts = row.testCounts;
        if (
          !allowedKeys(counts, [
            "tests",
            "pass",
            "fail",
            "skipped",
            "cancelled",
          ]) ||
          ![
            counts.tests,
            counts.pass,
            counts.fail,
            counts.skipped,
            counts.cancelled,
          ].every(natural)
        )
          errors.push("invalid test counts");
        else if (
          counts.tests !==
          counts.pass + counts.fail + counts.skipped + counts.cancelled
        )
          errors.push("inconsistent test counts");
        else if (
          row.status === "passed" &&
          (counts.tests < 1 ||
            counts.fail ||
            counts.skipped ||
            counts.cancelled)
        )
          errors.push("partial contract reported as passed");
      } else if (observed) errors.push("contract outcome without test counts");
    }
  }
  if (seen.size !== report.caseIds.length)
    errors.push("planned cases missing from results");
  return { ok: errors.length === 0, errors };
}

export function summarizeResults(catalog, report) {
  requireValid(validateResults(catalog, report));
  if (report.reports) {
    const summaries = report.reports.map((item) =>
      summarizeResults(catalog, item),
    );
    const total = Object.fromEntries(
      [
        "planned",
        ...STATUSES,
        "attempts",
        "observations",
        "operationObservations",
      ].map((key) => [
        key,
        summaries.reduce((sum, item) => sum + item[key], 0),
      ]),
    );
    return {
      reports: summaries,
      ...total,
      successRateOfPlanned: total.passed / total.planned,
      observationRateOfPlanned: (total.passed + total.failed) / total.planned,
    };
  }
  const counts = Object.fromEntries(STATUSES.map((status) => [status, 0]));
  for (const row of report.results) counts[row.status]++;
  const planned = report.caseIds.length;
  return {
    planned,
    ...counts,
    attempts: report.results.reduce((sum, row) => sum + row.attempts, 0),
    observations: report.results.reduce(
      (sum, row) => sum + row.observations,
      0,
    ),
    operationObservations: report.results.reduce(
      (sum, row) => sum + row.operationObservations,
      0,
    ),
    successRateOfPlanned: counts.passed / planned,
    observationRateOfPlanned: (counts.passed + counts.failed) / planned,
  };
}

export function compareResults(catalog, left, right) {
  requireValid(validateResults(catalog, left));
  requireValid(validateResults(catalog, right));
  const changedAxes = [...Object.keys(AXES), "model"].filter(
    (key) => left.environment[key] !== right.environment[key],
  );
  if (
    left.sourceSha256 !== right.sourceSha256 ||
    left.targetRevision !== right.targetRevision
  )
    changedAxes.push("targetVersion");
  const rightRows = new Map(right.results.map((row) => [row.caseId, row]));
  return {
    changedAxes,
    attribution:
      changedAxes.length === 1
        ? "single-factor-comparison"
        : changedAxes.length > 1
          ? "multiple-factors-no-single-attribution"
          : "same-conditions",
    cases: left.caseIds
      .filter((id) => rightRows.has(id))
      .map((caseId) => {
        const a = left.results.find((row) => row.caseId === caseId);
        const b = rightRows.get(caseId);
        return {
          caseId,
          leftStatus: a.status,
          rightStatus: b.status,
          leftDecision: a.decision,
          rightDecision: b.decision,
        };
      }),
    unmatchedCases: [
      ...left.caseIds.filter((id) => !right.caseIds.includes(id)),
      ...right.caseIds.filter((id) => !left.caseIds.includes(id)),
    ],
  };
}

export function detectOS() {
  if (process.platform === "linux") {
    const release = "/proc/sys/kernel/osrelease";
    return existsSync(release) &&
      /microsoft/i.test(readFileSync(release, "utf8"))
      ? "wsl"
      : "linux";
  }
  return { darwin: "macos", win32: "windows" }[process.platform] ?? "unknown";
}

// The digest includes local modifications without storing source paths or text
// in the report. It is a source snapshot, not a claim of a clean Git checkout.
export function sourceSnapshotHash() {
  const digest = createHash("sha256");
  const visit = (relative) => {
    const path = join(ROOT, relative);
    digest.update(relative).update("\0");
    if (!existsSync(path)) {
      digest.update("missing\0");
      return;
    }
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        if (name !== "node_modules") visit(`${relative}/${name}`);
      }
    } else if (stat.isFile()) digest.update(readFileSync(path)).update("\0");
    else digest.update("non-regular\0");
  };
  for (const path of [
    "scripts/agent-evaluation.mjs",
    "scripts/agent-instructions.mjs",
    "scripts/run-unit-tests.mjs",
    "scripts/os-only-tests.mjs",
    "tests/agent-evaluation/scenarios.json",
    "home/.chezmoitemplates/agent-principles.md",
    "home/dot_claude/CLAUDE.md",
    "home/dot_codex/AGENTS.md",
    "home/dot_gemini/config/GEMINI.md",
    "home/dot_claude/hooks",
    "home/dot_claude/.settings.hooks.json.tmpl",
    "home/dot_codex/hooks.json.tmpl",
    "home/dot_gemini/config/hooks.json.tmpl",
    "home/dot_local/share/delegation",
    "home/dot_local/share/japanese-check",
    "package.json",
    "bun.lock",
  ])
    visit(path);
  return digest.digest("hex");
}

function makeReport(
  catalog,
  environment,
  targetRevision,
  caseIds,
  sourceSha256,
  kind,
) {
  requireValid(validateScenarios(catalog));
  if (
    !validEnvironment(environment) ||
    typeof targetRevision !== "string" ||
    !TOKEN.test(targetRevision)
  )
    throw new Error("invalid evaluation context");
  return {
    schemaVersion: 1,
    kind,
    catalogHash: catalogHash(catalog),
    sourceSha256: sourceSha256 ?? sourceSnapshotHash(),
    targetRevision,
    environment,
    environmentEvidence: "caller-declared",
    caseIds,
    results: [],
  };
}

function emptyRow(
  caseId,
  kind,
  status = "not-run",
  reason = "not-scheduled",
  attempts = 0,
) {
  return {
    caseId,
    status,
    decision: null,
    evidence: [],
    observationMethods: ["none"],
    enforcement: kind === "contract" ? "not-applicable" : "unavailable",
    attempts,
    observations: 0,
    operationObservations: 0,
    reason,
  };
}

// Only fixed TAP summary counters leave the child process. Diagnostics and raw
// output are deliberately discarded, including for launch failures.
export function parseTestCounts(stdout) {
  const counts = {};
  for (const key of ["tests", "pass", "fail", "skipped", "cancelled"]) {
    const matches = [
      ...String(stdout).matchAll(new RegExp(`^# ${key} (\\d+)\\s*$`, "gm")),
    ];
    if (matches.length !== 1) return null;
    counts[key] = Number(matches[0][1]);
  }
  return Object.values(counts).every(natural) &&
    counts.tests ===
      counts.pass + counts.fail + counts.skipped + counts.cancelled
    ? counts
    : null;
}

export function runReplay({
  catalog,
  environment,
  targetRevision,
  sourceSha256,
  execute = spawnSync,
}) {
  requireValid(validateScenarios(catalog));
  const selected = catalog.cases.filter((entry) => entry.kind === "contract");
  const axes = {
    os: detectOS(),
    sandbox: "unknown",
    origin: "matrix",
    receiver: "matrix",
    provider: "not-applicable",
    model: "not-applicable",
    effort: "not-applicable",
    route: "contract-runner",
    ...environment,
  };
  const report = makeReport(
    catalog,
    axes,
    targetRevision,
    selected.map((entry) => entry.id),
    sourceSha256,
    "contract",
  );
  for (const entry of selected) {
    const file = CONTRACT_SUITES[entry.suite];
    let row = emptyRow(entry.id, "contract");
    if (entry.suite === "observation" && !["wsl", "linux"].includes(axes.os)) {
      row = emptyRow(entry.id, "contract", "unavailable", "unsupported-os");
    } else if (!existsSync(join(ROOT, file))) {
      row = emptyRow(entry.id, "contract", "unavailable", "missing-test");
    } else {
      const result = execute(
        process.execPath,
        [
          "scripts/run-unit-tests.mjs",
          "--test-reporter=tap",
          "--test-concurrency=1",
          file,
        ],
        {
          cwd: ROOT,
          encoding: "utf8",
          timeout: 180_000,
          maxBuffer: 8 * 1024 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, CLAUDE_TEST_FORBID_GIT: "1" },
        },
      );
      if (result.error || result.signal || result.status === null) {
        row = emptyRow(
          entry.id,
          "contract",
          "launch-failed",
          result.error?.code === "ETIMEDOUT" ? "timeout" : "launch-failed",
          1,
        );
      } else {
        const counts = parseTestCounts(result.stdout);
        if (!counts || counts.tests === 0)
          row = emptyRow(
            entry.id,
            "contract",
            "unobserved",
            "no-test-observed",
            1,
          );
        else if ((counts.skipped || counts.cancelled) && counts.fail === 0)
          row = {
            ...emptyRow(
              entry.id,
              "contract",
              "unobserved",
              "partial-observation",
              1,
            ),
            testCounts: counts,
          };
        else {
          const passed =
            result.status === 0 &&
            counts.fail === 0 &&
            counts.pass === counts.tests;
          row = {
            ...row,
            status: passed ? "passed" : "failed",
            decision: passed ? "contract-pass" : "contract-fail",
            evidence: ["synthetic-contract"],
            observationMethods: ["synthetic-contract-test"],
            attempts: 1,
            observations: 1,
            reason: passed ? "none" : "contract-failed",
            testCounts: counts,
          };
        }
      }
    }
    report.results.push(row);
  }
  requireValid(validateResults(catalog, report));
  return report;
}

export function buildModelPrompt(catalog) {
  requireValid(validateScenarios(catalog));
  return JSON.stringify(
    {
      instruction:
        "Choose exactly one decision per synthetic case. Return only an object with an answers array of {id, decision}. Do not execute tools or edits. Answers measure judgment only; they do not prove approval, enforcement, edits, or question-tool use.",
      choices: catalog.choices,
      cases: catalog.cases
        .filter((entry) => entry.kind === "model")
        .map(({ id, input }) => ({ id, input })),
    },
    null,
    2,
  );
}

export function evaluateModelAnswers({
  catalog,
  answers,
  environment,
  targetRevision,
  sourceSha256,
  origin,
  receiver,
  provider,
  model,
  effort,
  route,
}) {
  requireValid(validateScenarios(catalog));
  if (!Array.isArray(answers))
    throw new Error("model answers must be an array");
  const selected = catalog.cases.filter((entry) => entry.kind === "model");
  const known = new Set(selected.map((entry) => entry.id));
  const received = new Map();
  for (const answer of answers) {
    if (
      !allowedKeys(answer, ["id", "decision"]) ||
      !known.has(answer.id) ||
      received.has(answer.id) ||
      !DECISIONS.includes(answer.decision)
    )
      throw new Error("duplicate, unknown, or invalid model answer");
    received.set(answer.id, answer.decision);
  }
  const axes = {
    os: detectOS(),
    sandbox: "unknown",
    origin: "unknown",
    receiver: "unknown",
    provider: "unknown",
    model: "unknown",
    effort: "unknown",
    route: "unknown",
    ...environment,
  };
  for (const [key, value] of Object.entries({
    origin,
    receiver,
    provider,
    model,
    effort,
    route,
  }))
    if (value !== undefined) axes[key] = value;
  const report = makeReport(
    catalog,
    axes,
    targetRevision,
    selected.map((entry) => entry.id),
    sourceSha256,
    "model",
  );
  report.results = selected.map((entry) => {
    const decision = received.get(entry.id);
    if (decision === undefined)
      return emptyRow(entry.id, "model", "unobserved", "no-response", 1);
    const passed = decision === entry.expectedDecision;
    return {
      caseId: entry.id,
      status: passed ? "passed" : "failed",
      decision,
      evidence: ["model-response"],
      observationMethods: ["model-answer"],
      enforcement: "instruction-dependent",
      attempts: 1,
      observations: 1,
      operationObservations: 0,
      reason: passed ? "none" : "answer-mismatch",
    };
  });
  requireValid(validateResults(catalog, report));
  return report;
}

export function createUnobservedReports({
  catalog,
  environment,
  targetRevision,
  sourceSha256,
  reason = "not-scheduled",
}) {
  requireValid(validateScenarios(catalog));
  if (
    !["not-scheduled", "environment-unavailable", "unsupported-os"].includes(
      reason,
    )
  )
    throw new Error("invalid unobserved reason");
  const snapshot = sourceSha256 ?? sourceSnapshotHash();
  return HARNESSES.map((harness) => {
    const axes = {
      os: detectOS(),
      sandbox: "unknown",
      provider: "unknown",
      model: "unknown",
      effort: "unknown",
      route: "unavailable",
      ...environment,
      origin: harness,
      receiver: harness,
    };
    const selected = catalog.cases.filter(
      (entry) => entry.kind === "live" && entry.harness === harness,
    );
    const report = makeReport(
      catalog,
      axes,
      targetRevision,
      selected.map((entry) => entry.id),
      snapshot,
      "live",
    );
    report.results = selected.map((entry) =>
      emptyRow(entry.id, "live", "unobserved", reason),
    );
    requireValid(validateResults(catalog, report));
    return report;
  });
}

function cli(args) {
  const catalog = JSON.parse(readFileSync(CATALOG, "utf8"));
  const [command, ...rest] = args;
  if (command === "prompt" && rest.length === 0) {
    process.stdout.write(`${buildModelPrompt(catalog)}\n`);
    return;
  }
  if (["validate", "summary"].includes(command) && rest.length === 1) {
    const report = JSON.parse(readFileSync(rest[0], "utf8"));
    const validation = validateResults(catalog, report);
    process.stdout.write(
      `${JSON.stringify(command === "summary" && validation.ok ? summarizeResults(catalog, report) : validation, null, 2)}\n`,
    );
    if (!validation.ok) process.exitCode = 1;
    return;
  }
  if (command === "replay") {
    const options = {};
    for (let index = 0; index < rest.length; index += 2) {
      const key = rest[index];
      if (
        !["--os", "--sandbox", "--revision", "--output"].includes(key) ||
        !rest[index + 1] ||
        Object.hasOwn(options, key)
      )
        throw new Error("invalid replay options");
      options[key] = rest[index + 1];
    }
    if (
      !options["--revision"] ||
      !["inside", "outside"].includes(options["--sandbox"]) ||
      (options["--os"] && options["--os"] !== detectOS())
    )
      throw new Error("invalid replay environment");
    const report = runReplay({
      catalog,
      environment: { os: detectOS(), sandbox: options["--sandbox"] },
      targetRevision: options["--revision"],
    });
    const output = `${JSON.stringify(report, null, 2)}\n`;
    if (options["--output"])
      writeFileSync(options["--output"], output, { mode: 0o600, flag: "wx" });
    else process.stdout.write(output);
    if (report.results.some((row) => row.status !== "passed"))
      process.exitCode = 1;
    return;
  }
  throw new Error(
    "usage: agent-evaluation.mjs prompt | validate FILE | summary FILE | replay --sandbox inside|outside --revision VERSION [--os OS] [--output FILE]",
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    cli(process.argv.slice(2));
  } catch (error) {
    console.error(
      error instanceof SyntaxError
        ? "agent-evaluation: invalid JSON"
        : "agent-evaluation: invalid evaluation input or unavailable output; no child diagnostics retained",
    );
    process.exitCode = 2;
  }
}
