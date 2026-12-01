/** Shared pre-launch path-boundary checks and terminal-safe diagnostics for
 * offload.ts and launch.ts. Inputs to within and checkHomeDirBoundary must
 * already be canonicalized with realpathSync. */
import { join, relative } from "node:path";

export const CHEZMOI_REL = join(".local", "share", "chezmoi");
export function within(parent: string, child: string): boolean {
  return (
    child === parent || child.startsWith(parent === "/" ? "/" : `${parent}/`)
  );
}
export function checkHomeDirBoundary(
  dirReal: string,
  homeReal: string,
):
  | { ok: true }
  | { ok: false; kind: "home-or-ancestor" | "hidden-home-subdir" } {
  if (within(dirReal, homeReal)) return { ok: false, kind: "home-or-ancestor" };
  if (within(homeReal, dirReal)) {
    const rel = relative(homeReal, dirReal);
    if (
      rel.split("/").some((segment) => segment.startsWith(".")) &&
      !(rel === CHEZMOI_REL || rel.startsWith(`${CHEZMOI_REL}/`))
    )
      return { ok: false, kind: "hidden-home-subdir" };
  }
  return { ok: true };
}
const BIDI_CONTROL_CODES = new Set([
  0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066,
  0x2067, 0x2068, 0x2069,
]);

export function sanitizeTerminalLine(text: string): string {
  return Array.from(text, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      BIDI_CONTROL_CODES.has(code)
      ? "?"
      : ch;
  }).join("");
}
