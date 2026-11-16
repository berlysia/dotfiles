import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ok } from "node:assert";
import { describe, it } from "node:test";

// Every agent description is loaded into the parent's context on each session,
// so the length is capped. These two were already short and are only held to
// the general cap; all the others were shrunk and stay under the tight cap.
const UNSHRUNK_AGENTS = new Set(["review-reframer", "coupling-evaluator"]);
const GENERAL_CAP = 800;
const SHRUNK_CAP = 250;

const AGENTS_DIR = join(import.meta.dirname, "../../../agents");

function readDescription(text: string): string | undefined {
  const frontmatter = text.split("---")[1] ?? "";
  const line = /^description:[ \t]*(.*)$/m.exec(frontmatter)?.[1]?.trim();
  if (line === undefined) return undefined;
  if (line.startsWith('"') && line.endsWith('"')) {
    return JSON.parse(line) as string;
  }
  if (line.startsWith("'") && line.endsWith("'")) {
    return line.slice(1, -1).replaceAll("''", "'");
  }
  return line;
}

const agentFiles = readdirSync(AGENTS_DIR).filter((file) =>
  file.endsWith(".md"),
);

describe("agent description length", () => {
  it("finds agent definitions", () => {
    ok(agentFiles.length > 0, "no agent files found");
  });

  for (const file of agentFiles) {
    const name = file.replace(/\.md$/, "");
    it(`${name} description stays within its cap`, () => {
      const description = readDescription(
        readFileSync(join(AGENTS_DIR, file), "utf8"),
      );
      ok(description !== undefined, `${name}: description is missing`);
      const cap = UNSHRUNK_AGENTS.has(name) ? GENERAL_CAP : SHRUNK_CAP;
      ok(
        description.length <= cap,
        `${name}: description is ${description.length} chars, cap ${cap}`,
      );
    });
  }
});
