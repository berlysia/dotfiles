/**
 * Folds the bar view of `ai-usage` back to one line per provider, e.g.
 * "Codex  5h 33% (12/06 14:00)  week 72%", so tests about which windows and
 * values appear do not depend on the bar glyphs or the elapsed marker.
 */

export const BAR = "[█▏▎▍▌▋▊▉░┃]{20}";

const BAR_LINE = new RegExp(
  `^(.*?)\\s+${BAR} {2}used\\s+(\\d+)% {2}time\\s+\\S+(?: {2}resets (.+))?$`,
);

export function compactUsage(text) {
  const providers = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const head = /^(\S+) {2,}(.*)$/.exec(line);
    const rest = head ? head[2] : line.trimStart();
    if (head) providers.push({ name: head[1], parts: [] });
    const current = providers.at(-1);
    if (!current) throw new Error(`continuation without a provider: ${line}`);
    const bar = BAR_LINE.exec(rest);
    current.parts.push(
      bar ? `${bar[1].trim()} ${bar[2]}%${bar[3] ? ` (${bar[3]})` : ""}` : rest,
    );
  }
  return providers
    .map(({ name, parts }) => `${name}  ${parts.join("  ")}\n`)
    .join("");
}
