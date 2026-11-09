export type Liveness = "alive" | "dead" | "unknown";

/**
 * Returns the process start identity (see lib/platform.ts), undefined when the
 * pid does not exist, and throws when that cannot be determined.
 */
export type ReadProcessStart = (pid: number) => string | undefined;

// Compares the start identity as well as the pid so a recycled pid reads as dead.
export function liveness(
  pid: number,
  procStart: string,
  readProcessStart: ReadProcessStart,
): Liveness {
  let current: string | undefined;
  try {
    current = readProcessStart(pid);
  } catch {
    return "unknown";
  }
  if (current === undefined) return "dead";
  return current === procStart ? "alive" : "dead";
}
