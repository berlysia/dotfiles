import { coreLimitsZero } from "./platform.ts";

// The unlock and login tools hold a refresh token in memory, so a core dump
// must not be written. Bun has no setrlimit; the bash wrappers run
// `ulimit -c 0` and the tools refuse to run when that did not happen.
export function coreLimitIsZero(limitsText?: string): boolean {
  return limitsText === undefined
    ? coreLimitsZero()
    : coreLimitsZero("linux", () => limitsText);
}
