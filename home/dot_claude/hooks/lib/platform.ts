// The single place in hooks/lib that branches on process.platform for
// Linux/macOS differences. Callers get one function per question and never
// check the OS themselves, so supporting a third OS is a change here only.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** Name Claude Code writes as `pidDomain` in ~/.claude/sessions/<pid>.json. */
export function pidDomainName(): string {
  return process.platform === "darwin" ? "darwin" : "linux";
}

// Tokens after the last ")" start at field 3 (state), so field 22 (starttime) is the 20th.
const LINUX_START_TIME_INDEX = 19;

function readLinuxProcessStart(pid: number): string | undefined {
  let line: string;
  try {
    line = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ENOENT" || code === "ESRCH") return undefined;
    throw error;
  }
  // comm may itself contain ")" or spaces, so anchor on the last ")".
  const close = line.lastIndexOf(")");
  if (close === -1) throw new Error("unparsable /proc stat line");
  const tokens = line
    .slice(close + 1)
    .split(/\s+/)
    .filter((token) => token !== "");
  const start = tokens[LINUX_START_TIME_INDEX];
  if (start === undefined) throw new Error("short /proc stat line");
  return start;
}

function readDarwinProcessStart(pid: number): string | undefined {
  try {
    // LC_ALL=C: under a Japanese locale lstart prints "月 11/ 9 ..." and would
    // never equal the string Claude Code recorded. TZ=UTC for the same reason:
    // Claude Code records lstart in UTC (verified against a real session file
    // on a JST machine: file 01:50:51, local ps 10:50:51), so local time never
    // matches outside UTC. Absolute /bin/ps and a fixed PATH so a ps shadowed
    // earlier in PATH cannot answer for us.
    const out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3_000,
      encoding: "utf8",
    }).trim();
    return out === "" ? undefined : out;
  } catch (error) {
    // ps exits 1 for a pid that does not exist. Anything else (ps missing,
    // timeout, signal) is "could not tell", which must not read as "dead".
    if ((error as { status?: unknown } | null)?.status === 1) return undefined;
    throw error;
  }
}

/**
 * Start identity of a process in the same form Claude Code writes as
 * `procStart`: Linux = field 22 of /proc/<pid>/stat (clock ticks), macOS =
 * `ps -o lstart=` text. Returns undefined when the pid does not exist and
 * throws when that cannot be determined.
 *
 * Why not Date/etime arithmetic: the recorded value is compared as an opaque
 * string, so the layer must reproduce it exactly rather than a derived time.
 */
export function readProcessStart(pid: number): string | undefined {
  return process.platform === "linux"
    ? readLinuxProcessStart(pid)
    : readDarwinProcessStart(pid);
}

const DIGITS = /^[0-9]{1,20}$/;
// "Mon Nov  9 01:50:51 2026" (day padded with a space).
const LSTART =
  /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ 0-9][0-9] [0-9]{2}:[0-9]{2}:[0-9]{2} [0-9]{4}$/;

/** Shape check only; accepts both forms on every OS. */
export function isProcessStartShape(value: string): boolean {
  return DIGITS.test(value) || LSTART.test(value);
}

/**
 * Orders two start identities of the same form: negative when `a` started
 * earlier. Returns 0 for equal or for mixed/unparsable forms, leaving the
 * caller's tie-breaker to decide. BigInt for ticks because a 20-digit value
 * can exceed 2^53.
 */
export function compareProcessStart(a: string, b: string): number {
  if (DIGITS.test(a) && DIGITS.test(b)) {
    const x = BigInt(a);
    const y = BigInt(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (LSTART.test(a) && LSTART.test(b)) {
    const x = Date.parse(a);
    const y = Date.parse(b);
    if (Number.isNaN(x) || Number.isNaN(y)) return 0;
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return 0;
}
