export function clean(value: string): string {
  return Array.from(value.replace(/\r\n|[\r\n]/g, " "))
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return !(
        code < 32 ||
        (code >= 127 && code <= 159) ||
        code === 0x061c ||
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
      );
    })
    .slice(0, 120)
    .join("");
}
export function parseTaskNotification(text: string): {
  taskId: string;
  status: "completed" | "failed" | "killed" | "unknown";
  durationMs?: number;
} | null {
  const values = (tag: string) =>
    Array.from(
      text.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g")),
      (m) => m[1] ?? "",
    );
  const ids = values("task-id");
  const id = ids[0] ?? "";
  if (ids.length !== 1 || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  const statuses = values("status");
  const s = statuses.length === 1 ? statuses[0] : "";
  const status =
    s === "completed" || s === "failed" || s === "killed" ? s : "unknown";
  const durations = values("duration_ms");
  const n =
    durations.length === 1 && /^\d+$/.test(durations[0] ?? "")
      ? Number(durations[0])
      : NaN;
  return {
    taskId: id,
    status,
    ...(Number.isSafeInteger(n) && n <= 86400000 ? { durationMs: n } : {}),
  };
}
