import { readFileSync } from "node:fs";

// The unlock and login tools hold a refresh token in memory, so a core dump
// must not be written. Bun has no setrlimit; the bash wrappers run
// `ulimit -c 0` and the tools refuse to run when that did not happen.
export function coreLimitIsZero(limitsText?: string): boolean {
  let text = limitsText;
  if (text === undefined) {
    try {
      text = readFileSync("/proc/self/limits", "utf8");
    } catch {
      return false;
    }
  }
  const line = text.split("\n").find((l) => l.startsWith("Max core file size"));
  if (!line) return false;
  const [soft, hard] = line
    .replace("Max core file size", "")
    .trim()
    .split(/\s+/);
  return soft === "0" && hard === "0";
}
