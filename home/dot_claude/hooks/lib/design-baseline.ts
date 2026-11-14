// Legacy cause values remain readable in round-extensions.log.
export const EXTENSION_CAUSES = [
  "landing",
  "kd-changed",
  "blocker",
  "not-narrowing",
] as const;
export type ExtensionCause = (typeof EXTENSION_CAUSES)[number];

export function isExtensionCause(value: string): value is ExtensionCause {
  return (EXTENSION_CAUSES as readonly string[]).includes(value);
}
