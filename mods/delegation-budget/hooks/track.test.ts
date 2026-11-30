import { describe, expect, test } from "claude-code/testing";
import {
  bashReason,
  checkStateOf,
  buildOpenStdin,
  classifyAgentResult,
  durationArg,
  isTrackedAgent,
  isBashCandidate,
  NON_DELEGATION_SUBCOMMANDS,
  openFailureNotice,
  parseOpenStdoutAll,
  parseTaskNotification,
  reminderLine,
  pushBounded,
  truncateUtf8,
} from "./track";

// Keep the subagent_type table identical to BAD_NAMES in
// tests/delegation-capture.test.mjs: the regex is copied, not shared.
const BAD_SUBAGENT_TYPES = [
  "../x",
  "a/b",
  "a.b",
  "Logic",
  "Explore",
  "plugin:x",
  "a_b",
  "a".repeat(41),
  "",
  "a\0b",
  "a\nb",
  "x\n",
];

describe("track", () => {
  test("isTrackedAgent: model-less agents are candidates, other models are not", () => {
    expect(isTrackedAgent({ subagent_type: "logic-validator" })).toBe(true);
    expect(isTrackedAgent({ model: "sonnet", subagent_type: "Explore" })).toBe(
      true,
    );
    expect(isTrackedAgent({ subagent_type: "codex:codex-rescue" })).toBe(true);
    for (const model of ["haiku", "", 3]) {
      expect(isTrackedAgent({ model, subagent_type: "logic-validator" })).toBe(
        false,
      );
    }
    for (const t of BAD_SUBAGENT_TYPES) {
      expect(isTrackedAgent({ subagent_type: t })).toBe(false);
    }
    expect(isTrackedAgent({})).toBe(false);
  });

  test("isBashCandidate looks at the head of each section", () => {
    expect(isBashCandidate("cd x && opencode run -m y")).toBe(true);
    expect(isBashCandidate("echo hi | codex exec")).toBe(true);
    expect(isBashCandidate("bun a.ts")).toBe(true);
    expect(isBashCandidate("ls\nbun x")).toBe(true);
    expect(isBashCandidate("echo opencode")).toBe(true);
    expect(isBashCandidate("git log | grep codex")).toBe(true);
    expect(isBashCandidate("FOO=1 codex exec x")).toBe(true);
    expect(isBashCandidate("git commit -m 'note; codex exec' ")).toBe(true);
    expect(isBashCandidate("ls -la")).toBe(false);
    expect(isBashCandidate(undefined)).toBe(false);
  });

  test("isBashCandidate accepts delegation offload by basename and subcommand", () => {
    expect(isBashCandidate("delegation offload --model x")).toBe(true);
    expect(isBashCandidate("/home/u/.local/bin/delegation offload --x")).toBe(
      true,
    );
    expect(isBashCandidate("cd x && delegation offload")).toBe(true);
    expect(isBashCandidate("delegation route --kind impl")).toBe(false);
    expect(isBashCandidate("delegation record d-1")).toBe(false);
    expect(
      isBashCandidate(
        "delegation launch --model gpt-6.1-terra --effort high --brief-file /x/b.md",
      ),
    ).toBe(false);
    expect(
      isBashCandidate("~/.local/bin/delegation launch --write --model x"),
    ).toBe(false);
    expect(isBashCandidate("casm spawn claude --read-only -- x")).toBe(true);
    expect(isBashCandidate("/home/u/.local/bin/casm spawn codex -- x")).toBe(
      true,
    );
    expect(isBashCandidate("casm wait claude:1234")).toBe(false);
    expect(isBashCandidate("casm status claude:1234")).toBe(false);
    expect(isBashCandidate("casm ls --json")).toBe(false);
    expect(isBashCandidate("casm cancel claude:1234")).toBe(false);
    expect(isBashCandidate("ls delegation")).toBe(true);
    expect(isBashCandidate("mydelegation offload")).toBe(false);
  });

  test("isBashCandidate drops only known non-delegation subcommands", () => {
    for (const name of NON_DELEGATION_SUBCOMMANDS) {
      expect(isBashCandidate(`delegation ${name} d-1 --x`)).toBe(false);
      expect(isBashCandidate(`~/.local/bin/delegation ${name}`)).toBe(false);
    }
    expect(isBashCandidate("delegation record d-x --kind review")).toBe(false);
    // Not a delegation, but kept: the CLI makes the final call.
    expect(isBashCandidate("diff -rq . ~/.local/share/delegation")).toBe(true);
    expect(isBashCandidate("delegation offload --exposure private-ok x")).toBe(
      true,
    );
    expect(isBashCandidate("env X=1 delegation offload x")).toBe(true);
    expect(isBashCandidate("cd x && delegation offload x")).toBe(true);
    expect(isBashCandidate("~/.local/bin/delegation offload x")).toBe(true);
    expect(isBashCandidate("delegation --exposure x offload")).toBe(true);
    expect(isBashCandidate("delegation")).toBe(true);
    expect(isBashCandidate("delegation foo")).toBe(true);
    // An excluded section does not hide a real one in the same command.
    expect(
      isBashCandidate("delegation record d-1 && delegation offload x"),
    ).toBe(true);
    expect(isBashCandidate("delegation record d-1; codex exec x")).toBe(true);
    // The next word is read within a section only.
    expect(isBashCandidate("delegation; record d-1")).toBe(true);
  });

  test("openFailureNotice names the toolUseId and the commands; an odd id becomes ?", () => {
    const line = openFailureNotice("toolu_abc");
    expect(line).toContain("toolUseId: toolu_abc)");
    expect(line).toContain("delegation pending");
    expect(line).toContain("delegation record");
    expect(openFailureNotice("x\ny z")).toContain("toolUseId: ?)");
  });

  test("classifyAgentResult follows the probe", () => {
    expect(
      classifyAgentResult({ status: "async_launched", agentId: "a1" }),
    ).toEqual({
      kind: "background",
      agentId: "a1",
    });
    expect(classifyAgentResult({ isAsync: true, agentId: "a1" }).kind).toBe(
      "background",
    );
    // A foreground result carries agentId too.
    expect(
      classifyAgentResult({ status: "completed", agentId: "a1", content: [] })
        .kind,
    ).toBe("foreground");
    expect(classifyAgentResult({ agentId: "a1" }).kind).toBe("unknown");
    expect(
      classifyAgentResult({ status: "async_launched", agentId: "../x" }).kind,
    ).toBe("unknown");
    expect(classifyAgentResult("text").kind).toBe("unknown");
  });

  test("bashReason", () => {
    expect(bashReason(true)).toBe("error");
    expect(bashReason(undefined)).toBe("answer");
  });

  test("truncateUtf8 cuts on a character boundary", () => {
    expect(truncateUtf8("あいう", 7)).toBe("あい");
    expect(truncateUtf8("abc", 2)).toBe("ab");
  });

  test("buildOpenStdin keeps commands through 256 KB and truncates above it", () => {
    const command = `echo ${"x".repeat(20_000)}`;
    expect(
      JSON.parse(
        buildOpenStdin({ tool: "Bash", tool_use_id: "t1", command }, "s1"),
      ).command,
    ).toBe(command);
    const multibyte = `あ${"x".repeat(256 * 1024)}`;
    const body = JSON.parse(
      buildOpenStdin(
        { tool: "Bash", tool_use_id: "t1", command: multibyte },
        "s1",
      ),
    );
    expect(new TextEncoder().encode(body.command).length).toBe(256 * 1024);
    expect(body.command).not.toBe(multibyte);
  });

  test("parseOpenStdoutAll validates every row and the 16-line byte limit", () => {
    const rows = [
      "d-000000000001 opencode model high",
      "d-000000000002 codex-cli gpt-6-luna unknown",
      "d-000000000003 claude-cli sonnet high",
    ];
    expect(
      parseOpenStdoutAll(`${rows.join("\n")}\n`)?.map((r) => r.id),
    ).toEqual(["d-000000000001", "d-000000000002", "d-000000000003"]);
    expect(parseOpenStdoutAll(`${rows[0]}\nmalformed\n`)).toBeNull();
    expect(
      parseOpenStdoutAll(
        Array.from(
          { length: 17 },
          (_, i) =>
            `d-${i.toString(16).padStart(12, "0")} codex-cli model high`,
        ).join("\n"),
      ),
    ).toBeNull();
    const boundary = Array.from(
      { length: 16 },
      (_, i) =>
        `d-${i.toString(16).padStart(12, "0")} other ${"x".repeat(170)} unknown`,
    ).join("\n");
    expect(new TextEncoder().encode(`${boundary}\n`).length).toBe(3200);
    expect(parseOpenStdoutAll(`${boundary}\n`)).toHaveLength(16);
    expect(parseOpenStdoutAll(`${boundary}\nx`)).toBeNull();
  });

  test("pushBounded drops the oldest", () => {
    expect(pushBounded([1, 2, 3], 4, 3)).toEqual([2, 3, 4]);
  });

  test("durationArg is a non-negative integer", () => {
    expect(durationArg(100, 1334.4)).toBe("1234");
    expect(durationArg(200, 100)).toBe("0");
  });

  test("checkStateOf reads allow, ask and deny; anything else is unknown", () => {
    for (const decision of ["allow", "ask", "deny"]) {
      expect(checkStateOf({ decision })).toBe(decision);
    }
    for (const bad of [{}, { decision: "maybe" }, null, undefined, "deny", 3]) {
      expect(checkStateOf(bad)).toBe("unknown");
    }
  });
});

describe("background Bash notification", () => {
  for (const [status, reason] of [
    ["completed", "answer"],
    ["failed", "error"],
    ["killed", "aborted"],
    ["other", undefined],
  ]) {
    test(`parseTaskNotification maps ${status}`, () => {
      expect(
        parseTaskNotification(
          `<tool-use-id>toolu_A</tool-use-id><status>${status}</status>`,
        ),
      ).toEqual({ toolUseId: "toolu_A", reason });
    });
  }
  test("parseTaskNotification requires exactly one valid tool-use-id", () => {
    for (const text of [
      "",
      "<status>completed</status>",
      "<tool-use-id>x</tool-use-id><tool-use-id>x</tool-use-id>",
      "<tool-use-id>bad id</tool-use-id>",
      "<tool-use-id>x\n</tool-use-id>",
    ])
      expect(parseTaskNotification(text)).toBeNull();
  });
  test("parseTaskNotification leaves a missing or ambiguous status unknown", () => {
    for (const suffix of [
      "",
      "<status>completed</status><status>failed</status>",
    ])
      expect(
        parseTaskNotification(`<tool-use-id>toolu_A</tool-use-id>${suffix}`),
      ).toEqual({ toolUseId: "toolu_A", reason: undefined });
  });
});

test("reminderLine includes the record arguments and reworks while keeping its id prefix", () => {
  const line = reminderLine({
    id: "d-0123456789ab",
    harness: "codex-cli",
    model: "gpt-6-luna",
    effort: "max",
  });
  expect(line.startsWith("[delegation] d-0123456789ab ")).toBe(true);
  expect(line).toContain("--reworks");
  expect(line).toBe(
    "[delegation] d-0123456789ab (codex-cli/gpt-6-luna/max) 完了。delegation record d-0123456789ab --kind <k> --size <S|M|L> --verdict <v> --reworks <回数> で記録",
  );
});
