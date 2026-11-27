/**
 * The `## Contract Delta` section of a Document Workflow design document
 * (spec.md, single-layer plan.md): the contracts the change adds, changes or
 * removes, each with what guards it, or one `なし` row with the reason the
 * change touches no contract. stamp requires the section (DW-21) and
 * workflow-test-evidence reads it to refuse `--none` for a contract change
 * (DW-22). Whether a row is true is a review question; this module only
 * reads what was written.
 */

export type ContractDeltaKind = "足す" | "変える" | "消す" | "なし";

export interface ContractDeltaRow {
  kind: ContractDeltaKind;
  /** The text after `<kind>: `. */
  text: string;
}

export type ContractDeltaResult =
  | { ok: true; rows: ContractDeltaRow[] }
  | { ok: false; reason: string };

export const CONTRACT_DELTA_HEADING = "## Contract Delta";

export const CONTRACT_DELTA_FORMAT = [
  "`## Contract Delta` に 1 行 1 契約で書く:",
  "- 足す|変える|消す: <契約の ID または名前> — <観測できる振る舞い>（守るもの: <テストの題または check id>）",
  "契約を変えない作業は 1 行だけ: - なし: <理由>",
].join("\n");

const ROW = /^- (足す|変える|消す|なし): (.*)$/;
const GUARD = /（守るもの:\s*\S[^）]*）\s*$/;

/** Lines of the section body outside fenced code blocks, or null without the section. */
function sectionLines(content: string): string[] | null {
  const lines = content.split("\n");
  const start = lines.findIndex((l) => l === CONTRACT_DELTA_HEADING);
  if (start === -1) return null;
  const body: string[] = [];
  let fenced = false;
  for (const line of lines.slice(start + 1)) {
    if (/^## /.test(line)) break;
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (!fenced) body.push(line);
  }
  return body;
}

export function parseContractDelta(content: string): ContractDeltaResult {
  const lines = sectionLines(content);
  if (lines === null)
    return { ok: false, reason: "no `## Contract Delta` section" };
  const rows: ContractDeltaRow[] = [];
  for (const [index, line] of lines.entries()) {
    const m = ROW.exec(line);
    if (!m) continue;
    const kind = m[1] as ContractDeltaKind;
    const text = (m[2] ?? "").trim();
    const where = `Contract Delta line ${index + 1}`;
    if (kind === "なし" && text === "")
      return { ok: false, reason: `${where}: なし needs a reason` };
    if ((kind === "足す" || kind === "変える") && !GUARD.test(text))
      return {
        ok: false,
        reason: `${where}: ${kind} needs a non-empty （守るもの: ...） at the end`,
      };
    if (text === "") return { ok: false, reason: `${where}: ${kind} is empty` };
    rows.push({ kind, text });
  }
  if (rows.length === 0)
    return {
      ok: false,
      reason: "`## Contract Delta` has no 足す/変える/消す/なし row",
    };
  return { ok: true, rows };
}

/**
 * Whether the section has a 足す or 変える row, well-formed or not. Such a
 * change needs a failing test, so `workflow-test-evidence --none` is refused
 * for it (DW-22). A malformed row still counts: stamp rejects its form.
 */
export function changesContracts(content: string): boolean {
  return (sectionLines(content) ?? []).some((line) => {
    const kind = ROW.exec(line)?.[1];
    return kind === "足す" || kind === "変える";
  });
}
