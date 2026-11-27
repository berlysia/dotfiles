import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { changesContracts } from "../lib/contract-delta.ts";
import { computeStampHash } from "../lib/document-hash.ts";
import {
  isRegularDocument,
  recordNone,
  recordRun,
  readEvidence,
} from "../lib/test-evidence.ts";
import {
  evaluateEvidence,
  evidenceRejectionText,
} from "../lib/workflow-approval.ts";
import { resolveCliDeps, resolveTargetWfDir } from "./workflow.ts";

const USAGE =
  "usage: workflow-test-evidence <doc> [--wf-dir <dir>] -- <command> [args...] | --none --reason <reason>\n";

export async function runEvidenceCli(argv: string[]): Promise<number> {
  if (argv[0] === "--help" || argv[0] === "-h") {
    process.stdout.write(USAGE);
    return 0;
  }
  const doc = argv[0];
  if (!doc || !/^plan(?:-\d+)?\.md$/.test(doc)) {
    process.stderr.write("invalid plan document name\n");
    return 2;
  }
  let index = 1;
  let wfDir: string | undefined;
  if (argv[index] === "--wf-dir") {
    wfDir = argv[index + 1];
    index += 2;
    if (!wfDir) {
      process.stderr.write("--wf-dir needs a value\n");
      return 2;
    }
  }
  let reason: string | undefined;
  let command: string[] | undefined;
  if (
    argv[index] === "--none" &&
    argv[index + 1] === "--reason" &&
    argv.length === index + 3
  )
    reason = argv[index + 2];
  else if (argv[index] === "--" && argv.length > index + 1)
    command = argv.slice(index + 1);
  if (
    (!reason?.trim() && !command) ||
    (reason !== undefined && !reason.trim())
  ) {
    process.stderr.write(USAGE);
    return 2;
  }
  const resolved = resolveCliDeps(wfDir ? ["--wf-dir", wfDir] : [], new Date());
  if ("error" in resolved) {
    process.stderr.write(`${resolved.error}\n`);
    return 2;
  }
  const target = resolveTargetWfDir(
    wfDir ? { "wf-dir": wfDir } : {},
    resolved.deps,
  );
  if ("error" in target) {
    process.stderr.write(`${target.error}\n`);
    return 2;
  }
  if (resolved.warning) process.stderr.write(`${resolved.warning}\n`);
  if (target.warning) process.stderr.write(`${target.warning}\n`);
  const docPath = resolve(target.wfDir, doc);
  if (!isRegularDocument(docPath)) {
    process.stderr.write("document must be an existing regular file\n");
    return 2;
  }
  let hash: string | null;
  try {
    hash = computeStampHash(readFileSync(docPath, "utf8"));
  } catch (error) {
    process.stderr.write(`cannot read document: ${String(error)}\n`);
    return 2;
  }
  if (!hash) {
    process.stderr.write("document has no Review Status\n");
    return 2;
  }
  if (command) {
    const exit = await recordRun(target.wfDir, doc, hash, command);
    if (exit === 0) {
      const result = evaluateEvidence(readEvidence(target.wfDir), doc, hash);
      process.stdout.write(
        result.ok
          ? "stamp will accept this record\n"
          : `stamp will not accept this record: ${evidenceRejectionText(result)}\n`,
      );
    }
    return exit;
  }
  // A plan that adds or changes a contract must show its new test failing
  // (DW-22). plan-N.md carries no delta of its own; it realizes its spec's.
  const deltaSource =
    doc === "plan.md" ? docPath : resolve(target.wfDir, "spec.md");
  let deltaText = "";
  try {
    deltaText = readFileSync(deltaSource, "utf8");
  } catch {
    deltaText = "";
  }
  if (changesContracts(deltaText)) {
    process.stderr.write(
      `--none refused: the Contract Delta of ${doc === "plan.md" ? "plan.md" : "spec.md"} adds or changes a contract, so record the new test failing: workflow-test-evidence ${doc} -- <command>\n`,
    );
    return 2;
  }
  try {
    recordNone(target.wfDir, doc, hash, reason ?? "");
  } catch (error) {
    process.stderr.write(`could not append evidence: ${String(error)}\n`);
    return 1;
  }
  process.stdout.write(`recorded: exit=- hash=${hash.slice(0, 12)}\n`);
  return 0;
}

if (import.meta.main)
  process.exitCode = await runEvidenceCli(process.argv.slice(2));
