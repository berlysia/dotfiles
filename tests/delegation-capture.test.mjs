import assert from "node:assert/strict";
import {
  mkdirSync,
  readFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { EXECUTORS } from "../home/dot_claude/scripts/reviewer-run.ts";
import {
  AGENT_DEF_MODELS,
  agentsDirFrom,
  captureAgent,
  captureBash,
  captureAgentFromDefinition,
  ENTRANCE_HARNESSES,
  captureBashAll,
  parseAgentModel,
  readAgentModel,
} from "../home/dot_local/share/delegation/capture.ts";
import { normalizeModel } from "../home/dot_local/share/delegation/schema.ts";
import { offloadAgentName } from "../home/dot_local/share/delegation/constants.ts";
import { DESTINATIONS } from "../home/dot_local/share/delegation/destinations.ts";
import { buildOpencodeArgv } from "../home/dot_local/share/delegation/offload.ts";

const fm = (...lines) => ["---", ...lines, "---", "body"].join("\n");

describe("parseAgentModel", () => {
  const accept = [
    ["plain", fm("model: sonnet"), "sonnet"],
    ["double quoted", fm('model: "opus"'), "opus"],
    ["single quoted", fm("model: 'haiku'"), "haiku"],
    ["fable", fm("model: fable"), "fable"],
    ["trailing space", fm("model: sonnet   "), "sonnet"],
    ["padded quoted", fm('model:   "sonnet"  '), "sonnet"],
    ["CRLF", fm("model: sonnet").replaceAll("\n", "\r\n"), "sonnet"],
    ["one BOM", "﻿" + fm("model: sonnet"), "sonnet"],
    ["tab after colon", fm("model:\tsonnet"), "sonnet"],
    [
      "second model after the closing line",
      fm("model: sonnet") + "\nmodel: opus\n",
      "sonnet",
    ],
  ];
  for (const [name, text, want] of accept) {
    it(`accepts ${name}`, () => assert.equal(parseAgentModel(text), want));
  }
  const refuse = [
    ["inherit", fm("model: inherit")],
    ["unlisted", fm("model: gpt-5")],
    ["empty", fm("model:")],
    ["open quote", fm('model: "sonnet')],
    ["trailing comment", fm("model: sonnet # x")],
    ["tab inside", fm("model: sonnet\tx")],
    ["no model line", fm("name: x")],
    ["two model lines", fm("model: sonnet", "model: opus")],
    ["Model only", fm("Model: sonnet")],
    ["models only", fm("models: sonnet")],
    ["indented only", fm("  model: sonnet")],
    ["commented only", fm("# model: sonnet")],
    ["unclosed", "---\nmodel: sonnet\n"],
    ["opening with trailing space", "--- \nmodel: sonnet\n---\n"],
    ["closing with text only", "---\nmodel: sonnet\n--- x\n"],
    ["no opening", "model: sonnet\n---\n"],
    ["empty text", ""],
    ["body only", "---\nname: x\n---\nmodel: sonnet\n"],
    ["two BOMs", "﻿﻿" + fm("model: sonnet")],
    ["no space after colon", fm("model:sonnet")],
    ["spaces only", fm("model:   ")],
  ];
  for (const [name, text] of refuse) {
    it(`refuses ${name}`, () => assert.equal(parseAgentModel(text), null));
  }
  it("AGENT_DEF_MODELS are all known to the schema", () => {
    for (const v of AGENT_DEF_MODELS) {
      assert.notEqual(normalizeModel("claude-code-agent", v), "unknown");
    }
  });
});

describe("agentsDirFrom", () => {
  it("takes a clean absolute override", () => {
    assert.equal(agentsDirFrom({ DELEGATION_AGENTS_DIR: "/t/a" }), "/t/a");
  });
  for (const bad of ["rel/x", "/a/../b", "/a//b", "/a/b/", "/", ""]) {
    it(`refuses override ${JSON.stringify(bad)} without falling back to HOME`, () => {
      assert.equal(
        agentsDirFrom({ DELEGATION_AGENTS_DIR: bad, HOME: "/h" }),
        null,
      );
    });
  }
  it("derives from HOME", () => {
    assert.equal(agentsDirFrom({ HOME: "/h" }), "/h/.claude/agents");
    assert.equal(agentsDirFrom({ HOME: "/h/" }), "/h/.claude/agents");
  });
  for (const h of [undefined, "", "rel"]) {
    it(`refuses HOME ${JSON.stringify(h)}`, () => {
      assert.equal(agentsDirFrom(h === undefined ? {} : { HOME: h }), null);
    });
  }
});

describe("readAgentModel", () => {
  const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "deleg-cap-")));
  const def = (dir, name, text = fm("model: sonnet")) =>
    writeFileSync(join(dir, `${name}.md`), text);

  it("reads a definition", () => {
    const d = tmp();
    try {
      def(d, "logic-validator");
      assert.equal(readAgentModel(d, "logic-validator"), "sonnet");
    } finally {
      rmSync(d, { recursive: true });
    }
  });

  it("caps at 64KB exactly", () => {
    const d = tmp();
    try {
      const head = fm("model: sonnet");
      const pad = (n) => head + "x".repeat(n - Buffer.byteLength(head));
      def(d, "ok", pad(65536));
      def(d, "big", pad(65537));
      assert.equal(readAgentModel(d, "ok"), "sonnet");
      assert.equal(readAgentModel(d, "big"), null);
    } finally {
      rmSync(d, { recursive: true });
    }
  });

  // Keep this table identical to the one in
  // mods/delegation-budget/hooks/track.test.ts.
  const BAD_NAMES = [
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
    3,
    undefined,
  ];
  it("refuses bad names and never reads outside the dir", () => {
    const root = tmp();
    try {
      const d = join(root, "agents");
      mkdirSync(d);
      writeFileSync(join(root, "x.md"), fm("model: sonnet"));
      for (const n of ["a_b", "plugin:x", "Logic", "Explore", "a.b"]) {
        writeFileSync(join(d, `${n}.md`), fm("model: sonnet"));
      }
      for (const n of BAD_NAMES)
        assert.equal(readAgentModel(d, n), null, String(n));
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  it("refuses symlink, directory, missing", () => {
    const d = tmp();
    try {
      writeFileSync(join(d, "real.txt"), fm("model: sonnet"));
      symlinkSync(join(d, "real.txt"), join(d, "link.md"));
      mkdirSync(join(d, "dir.md"));
      assert.equal(readAgentModel(d, "link"), null);
      assert.equal(readAgentModel(d, "dir"), null);
      assert.equal(readAgentModel(d, "missing"), null);
    } finally {
      rmSync(d, { recursive: true });
    }
  });

  it("accepts an agents dir that is itself a symlink", () => {
    const d = tmp();
    try {
      mkdirSync(join(d, "real"));
      def(join(d, "real"), "x");
      symlinkSync(join(d, "real"), join(d, "agents"));
      assert.equal(readAgentModel(join(d, "agents"), "x"), "sonnet");
    } finally {
      rmSync(d, { recursive: true });
    }
  });
});

// A model on the call is taken as it is; cmdOpen never reads a definition then.
describe("captureAgent with a model on the call", () => {
  const cases = [
    ["opus", "opus", "subagent:logic-validator"],
    ["inherit", "inherit", "subagent:logic-validator"],
    ["", "unknown", "subagent:logic-validator"],
  ];
  for (const [model, want] of cases) {
    it(`model ${JSON.stringify(model)} -> ${want}`, () => {
      const c = captureAgent({ subagentType: "logic-validator", model });
      assert.equal(c.model, want);
      assert.deepEqual(c.invocation, ["subagent:logic-validator"]);
    });
  }
  it("sonnet with subagent_type ../x -> sonnet, empty invocation", () => {
    const c = captureAgent({ subagentType: "../x", model: "sonnet" });
    assert.equal(c.model, "sonnet");
    assert.deepEqual(c.invocation, []);
  });
  it("definition capture keeps effort and unknown fallback", () => {
    assert.equal(
      captureAgentFromDefinition("x", "haiku", "high").effort,
      "high",
    );
    assert.equal(captureAgentFromDefinition("x", "haiku").effort, "unknown");
  });
});

describe("captureBash: delegation offload", () => {
  const OFFLOAD =
    "delegation offload --exposure external-ok --model opencode/glm-5.3-flash-free --brief-file /x/b.md";
  it("--write picks worktree-edit and the model comes from --model", () => {
    assert.deepEqual(captureBash(`${OFFLOAD} --write`), {
      harness: "opencode",
      invocation: ["delegation offload", "opencode:--agent=worktree-edit"],
      model: "opencode/glm-5.3-flash-free",
      effort: "unknown",
    });
  });
  it("without --write the agent is worktree-read, whatever the path to the command", () => {
    const c = captureBash(
      "~/.local/bin/delegation offload --exposure external-ok --model opencode-go/kimi-k2.7-code --brief-file /x/b.md",
    );
    assert.deepEqual(c.invocation, [
      "delegation offload",
      "opencode:--agent=worktree-read",
    ]);
    assert.equal(c.model, "opencode-go/kimi-k2.7-code");
  });
  it("--variant is recorded as the effort", () => {
    assert.equal(captureBash(`${OFFLOAD} --variant xhigh`).effort, "xhigh");
    assert.equal(captureBash(`${OFFLOAD} --variant turbo`).effort, "unknown");
    assert.equal(captureBash(OFFLOAD).effort, "unknown");
    assert.equal(
      captureBash(`${OFFLOAD} --variant max`).model,
      captureBash(OFFLOAD).model,
    );
    assert.ok(!captureBash(`${OFFLOAD} --variant max`).model.includes("#"));
  });
  it("the DeepSeek route launch records effort high", () => {
    const display = DESTINATIONS["opencode-go-deepseek"].display;
    const launch = /\((delegation offload [^。]+)/.exec(display)?.[1];
    assert.ok(launch, display);
    const captured = captureBash(launch.replace("<絶対パス>", "/x/b.md"));
    assert.equal(captured.model, "opencode-go/deepseek-v4.1-flash");
    assert.equal(captured.effort, "high");
  });
  it("a private-ok launch is captured like an external-ok one", () => {
    const c = captureBash(
      "delegation offload --exposure private-ok --model opencode-go/kimi-k2.7-code --brief-file /x/b.md",
    );
    assert.deepEqual(c, {
      harness: "opencode",
      invocation: ["delegation offload", "opencode:--agent=worktree-read"],
      model: "opencode-go/kimi-k2.7-code",
      effort: "unknown",
    });
  });
  it("other delegation subcommands are not delegations", () => {
    assert.equal(captureBash("delegation route --kind impl"), null);
    assert.equal(captureBash("delegation record d-000000000000"), null);
    assert.equal(captureBash("ls delegation"), null);
  });
  it("the agent word and the entry's --agent come from the same function", () => {
    for (const write of [true, false]) {
      const c = captureBash(`${OFFLOAD}${write ? " --write" : ""}`);
      assert.equal(
        c.invocation[1],
        `opencode:--agent=${offloadAgentName(write)}`,
      );
      assert.equal(
        buildOpencodeArgv({ model: "m", write, brief: "b" })[3],
        offloadAgentName(write),
      );
    }
  });
  it("capture.ts and track.ts do not import offload.ts", () => {
    for (const rel of [
      "../home/dot_local/share/delegation/capture.ts",
      "../mods/delegation-budget/hooks/track.ts",
    ]) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      const targets = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
      for (const t of targets) assert.equal(t.includes("offload"), false, t);
    }
  });
});

describe("captureBashAll", () => {
  const codex = (command) =>
    captureBashAll(command).map((entry) => ({
      harness: entry.harness,
      invocation: entry.invocation,
      model: entry.model,
      effort: entry.effort,
    }));
  const codexExpected = {
    harness: "codex-cli",
    invocation: ["codex exec", "sandbox:read-only"],
    model: normalizeModel("codex-cli", "gpt-x"),
    effort: "unknown",
  };
  const codexDefault = {
    ...codexExpected,
    model: normalizeModel("codex-cli", undefined),
  };
  const offloadExpected = {
    harness: "opencode",
    invocation: ["delegation offload", "opencode:--agent=worktree-read"],
    model: normalizeModel("opencode", "m"),
    effort: "unknown",
  };

  for (const slug of ["scope-justification-reviewer", "logic-validator"]) {
    it(`ignores the runner command from ${slug}`, () => {
      const definition = readFileSync(
        new URL(`../home/dot_claude/agents/${slug}.md`, import.meta.url),
        "utf8",
      );
      const command = definition.match(
        /`(bun ~\/\.claude\/scripts\/[^`]+)`/,
      )?.[1];
      assert.ok(command);
      const entries = captureBashAll(
        command
          .replace("<model の値>", "gpt-6-luna")
          .replace("<effort の値>", "max")
          .replace("<brief の値>", "/tmp/request/brief.md")
          .replace("<root の値>", "/tmp/root"),
      );
      assert.deepEqual(entries, []);
    });
  }

  it("ignores delegation words in quotes, comments, escaped separators and heredoc bodies", () => {
    assert.deepEqual(codex('git commit -m "note; codex exec is slow"'), []);
    assert.deepEqual(codex("echo 'a && opencode run x'"), []);
    assert.deepEqual(codex("printf '%s\\n' foo\\;codex exec x"), []);
    assert.deepEqual(codex("echo ok # ; codex exec x"), []);
    assert.deepEqual(codex("cat <<'EOF'\ncodex exec x\nEOF"), []);
    assert.deepEqual(codex("cat <<-EOF\n\tcodex exec x\n\tEOF"), []);
  });

  it("skips environment assignments and env options before the command", () => {
    assert.deepEqual(codex("FOO=1 codex exec -m gpt-x -s read-only p"), [
      codexExpected,
    ]);
    assert.deepEqual(codex("env -u HOME codex exec -s read-only p"), [
      { ...codexExpected, model: normalizeModel("codex-cli", undefined) },
    ]);
    assert.deepEqual(
      captureBashAll(
        "env -i FOO=1 BAR=2 delegation offload --model m --brief-file /x/b.md",
      ),
      [offloadExpected],
    );
  });

  it("ignores help and version flags before -- for each launch entrance", () => {
    for (const command of [
      "codex exec -V",
      "codex exec --help",
      "opencode run -h",
      "codex exec --version",
      "delegation offload --help",
      "bun /x/reviewer-codex-run.ts --help",
    ]) {
      assert.deepEqual(captureBashAll(command), [], command);
    }
    assert.deepEqual(codex("codex exec -s read-only -- --help"), [
      codexDefault,
    ]);
  });

  it("captures every delegation in source order across shell separators", () => {
    const two = [codexDefault, offloadExpected];
    const command =
      "codex exec -s read-only a; delegation offload --model m --brief-file /x/b.md";
    assert.deepEqual(captureBashAll(command), two);
    assert.equal(captureBash(command), null);
    assert.deepEqual(
      captureBashAll(
        "codex exec -s read-only a & delegation offload --model m --brief-file /x/b.md",
      ),
      two,
    );
    for (const source of [
      "codex exec a || codex exec b",
      "codex exec a | codex exec b",
      "codex exec a\ncodex exec b",
    ]) {
      assert.equal(captureBashAll(source).length, 2, source);
    }
    assert.deepEqual(codex("codex exec -s read-only a && echo done"), [
      codexDefault,
    ]);
    assert.equal(
      captureBashAll("cat <<EOF >/x/f\na\nEOF\ncodex exec -s read-only x")
        .length,
      1,
    );
    assert.deepEqual(codex("cat <<A <<'B'\nx\nA\ncodex exec y\nB"), []);
  });

  it("handles continued lines and redirects without treating them as separators", () => {
    assert.deepEqual(codex("codex \\\n  exec -s read-only x"), [codexDefault]);
    assert.deepEqual(codex("codex exec -s read-only a 2>&1 | tee /x/log"), [
      codexDefault,
    ]);
    assert.deepEqual(codex("codex exec -s read-only a &>/x/log"), [
      codexDefault,
    ]);
    assert.deepEqual(codex("echo a#b; codex exec -s read-only x"), [
      codexDefault,
    ]);
    assert.equal(captureBashAll('codex exec "abc').length, 1);
  });

  it("keeps captureBash for exactly one hit and returns null for none or many", () => {
    assert.equal(captureBash("codex exec --help"), null);
    assert.deepEqual(captureBash("codex exec -s read-only x"), codexDefault);
    assert.equal(captureBash("codex exec a; codex exec b"), null);
  });
});

describe("reviewer entrance table", () => {
  it("capture's executor-to-harness mapping equals the entrance's table", () => {
    assert.deepEqual(
      ENTRANCE_HARNESSES,
      Object.fromEntries(EXECUTORS.map((row) => [row.executor, row.harness])),
    );
  });
});

describe("reviewer runner commands are not captured", () => {
  for (const runner of [
    "bun ~/.claude/scripts/reviewer-codex-run.ts a b",
    "bun ~/.claude/scripts/reviewer-casm-run.ts --agent codex a b",
    "~/.claude/scripts/reviewer-casm-run.ts --agent claude a b",
    "bun /home/u/.claude/scripts/reviewer-run.ts codex a b",
    "delegation launch --model gpt-6.1-terra --effort high --brief-file /x/b.md",
    "~/.local/bin/delegation launch --write --model gpt-6.1-terra --effort high --brief-file /x/b.md",
    "bun --config=/dev/null run --silent ~/.local/share/delegation/main.ts launch --model gpt-6.1-terra --effort high --brief-file /x/b.md",
  ]) {
    for (const command of [
      runner,
      `cd /x && ${runner}`,
      `echo x; ${runner}`,
      `echo x | ${runner}`,
      `${runner} && echo done`,
    ]) {
      it(`ignores ${command}`, () =>
        assert.deepEqual(captureBashAll(command), []));
    }
    it(`keeps other segments beside ${runner}`, () => {
      const hits = captureBashAll(
        `${runner}; codex exec -m gpt-6-luna -c model_reasoning_effort=max -s read-only "x"; delegation offload --model m --brief-file /x/b.md; opencode run b`,
      );
      assert.deepEqual(
        hits.map((hit) => hit.invocation[0]),
        ["codex exec", "delegation offload", "opencode run"],
      );
    });
  }
  it("keeps direct codex exec capture", () => {
    assert.deepEqual(
      captureBashAll(
        'codex exec -m gpt-6-luna -c model_reasoning_effort=max -s read-only "x"',
      ),
      [
        {
          harness: "codex-cli",
          invocation: ["codex exec", "sandbox:read-only"],
          model: "gpt-6-luna",
          effort: "max",
        },
      ],
    );
  });
});

describe("captureBashAll: casm spawn", () => {
  it("captures claude, codex, and opencode spawns with #variant and real modes", () => {
    assert.deepEqual(
      captureBashAll(
        "casm spawn claude --model sonnet --effort high --read-only -- -",
      ),
      [
        {
          harness: "claude-cli",
          invocation: ["casm spawn", "agent:claude", "mode:read-only"],
          model: "sonnet",
          effort: "high",
        },
      ],
    );
    assert.deepEqual(
      captureBashAll(
        'casm spawn opencode --model opencode-go/deepseek-v4.1-flash#high -- "x"',
      ),
      [
        {
          harness: "opencode",
          invocation: ["casm spawn", "agent:opencode", "mode:worktree"],
          model: "opencode-go/deepseek-v4.1-flash",
          effort: "high",
        },
      ],
    );
    assert.deepEqual(
      captureBashAll(
        "casm spawn codex --write --model gpt-6-luna --effort max -- --read-only",
      ),
      [
        {
          harness: "codex-cli",
          invocation: ["casm spawn", "agent:codex", "mode:in-place"],
          model: "gpt-6-luna",
          effort: "max",
        },
      ],
    );
  });

  it("does not mistake --board write for mode or positional agent", () => {
    assert.deepEqual(captureBashAll('casm spawn claude --board write -- "x"'), [
      {
        harness: "claude-cli",
        invocation: ["casm spawn", "agent:claude", "mode:worktree"],
        model: "unknown",
        effort: "unknown",
      },
    ]);
  });

  it("ignores --background, conflicting modes, --help, non-spawn, and unknown agents", () => {
    for (const command of [
      'casm spawn claude --effort high --background -- "x"',
      'casm spawn codex --read-only --in-place -- "x"',
      'casm spawn codex --read-only --write -- "x"',
      "casm spawn claude --help",
      "casm status claude:1234",
      "casm wait claude:1234",
      'casm spawn gemini -- "x"',
    ]) {
      assert.deepEqual(captureBashAll(command), [], command);
    }
  });
});
