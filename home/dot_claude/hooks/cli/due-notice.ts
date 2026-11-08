// CLI roots at process.cwd(); Claude's hook uses getProjectRoot(), which can
// point above cwd when the session is working in a repository subdirectory.
import {
  buildDueNotice,
  FAILED_LINE,
  localToday,
  parseDueIndex,
  readDueIndex,
} from "../lib/due-notice.ts";

const USAGE =
  "usage: due-notice\nShow one line of overdue entries from cwd's docs/plans/due.md.\nExit codes: 0 completed (including unreadable index), 2 invalid arguments.";
const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
  process.stdout.write(`${USAGE}\n`);
} else if (args.length > 0) {
  console.error(USAGE);
  process.exitCode = 2;
} else {
  try {
    const index = readDueIndex(process.cwd());
    if (index.kind === "failed") process.stdout.write(`${FAILED_LINE}\n`);
    else if (index.kind === "text") {
      const { entries, invalid } = parseDueIndex(index.text);
      const notice = buildDueNotice(entries, invalid, localToday(new Date()));
      if (notice) process.stdout.write(`${notice}\n`);
    }
  } catch {
    process.stdout.write(`${FAILED_LINE}\n`);
  }
}
