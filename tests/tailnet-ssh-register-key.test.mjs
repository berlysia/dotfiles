import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import {
  fingerprint,
  inventoryTemplate,
  parseInventoryItem,
  validateRegisterKeyRequestText,
  buildRegisterKeyEdit,
  registerKey,
} from "../home/dot_local/bin/executable_tailnet-ssh.mts";
import {
  createTailnetFixture,
  legacyInventoryItem,
} from "./lib/tailnet-ssh-fixture.mjs";

const fx = createTailnetFixture();
after(() => fx.cleanup());
const { keyDirectory, key, fixture, scenario } = fx;

function sectionItemFromModel(model) {
  return inventoryTemplate(legacyInventoryItem(model.inventory));
}

function requestText(name, publicKey, host, keyFingerprint = undefined) {
  return JSON.stringify({
    name,
    publicKey,
    ...(keyFingerprint !== undefined ? { keyFingerprint } : {}),
    ...(host ? { host } : {}),
  });
}

function newHost(overrides = {}) {
  return {
    name: "new-host",
    hostname: "new-host.invalid",
    user: "fictional-user",
    platform: process.platform === "darwin" ? "darwin" : "linux",
    localHostname: "new-host-machine.invalid",
    ...overrides,
  };
}

function registrationScenario(t) {
  const model = scenario(t);
  model.inventory.machines.forEach((machine, index) => {
    machine.localHostname = `fixture-machine-${index}.invalid`;
  });
  return model;
}

test("register-key request validation accepts keygen output and strips comments", () => {
  const plain = key(60);
  const parsed = validateRegisterKeyRequestText(
    requestText("new-source", plain, undefined, fingerprint(plain)),
  );
  assert.deepEqual(parsed, {
    name: "new-source",
    publicKey: plain,
    keyFingerprint: fingerprint(plain),
  });

  const commented = `${key(61)} someone@example.invalid`;
  const commentFree = key(61);
  const keygenFingerprint = execFileSync(
    "ssh-keygen",
    ["-l", "-E", "sha256", "-f", join(keyDirectory, "test-61.pub")],
    { encoding: "utf8" },
  ).match(/SHA256:\S+/)?.[0];
  assert.ok(keygenFingerprint);
  assert.deepEqual(
    validateRegisterKeyRequestText(requestText("commented", commented)),
    {
      name: "commented",
      publicKey: commentFree,
      keyFingerprint: keygenFingerprint,
    },
  );
});

test("register-key request validation accepts ECDSA P-256 and rejects RSA", () => {
  const ecdsa = key(62, "ecdsa");
  assert.equal(
    validateRegisterKeyRequestText(requestText("ecdsa", ecdsa)).publicKey,
    ecdsa,
  );
  assert.throws(
    () =>
      validateRegisterKeyRequestText(
        requestText("rsa", "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ=="),
      ),
    /Ed25519 or ECDSA P-256/,
  );
});

test("register-key request validation rejects fingerprint mismatches without echoing values", () => {
  assert.throws(
    () =>
      validateRegisterKeyRequestText(
        requestText(
          "wrong-fingerprint",
          key(63),
          undefined,
          fingerprint(key(64)),
        ),
      ),
    /keyFingerprint does not match publicKey/,
  );
});

test("register-key request errors do not expose unknown keys or private-key content", () => {
  key(65);
  const privateKey = readFileSync(
    join(keyDirectory, "test-65"),
    "utf8",
  ).trimEnd();
  const secondLine = privateKey.split("\n")[1];
  assert.ok(secondLine);

  for (const invalid of [
    JSON.stringify({
      name: "key-with-unknown",
      publicKey: key(65),
      privateKey,
    }),
    JSON.stringify({
      name: "top-key-name",
      publicKey: key(65),
      [secondLine]: "x",
    }),
    JSON.stringify({
      name: "host-key-name",
      publicKey: key(65),
      host: { ...newHost(), [secondLine]: "x" },
    }),
    privateKey,
    JSON.stringify({ name: "private-public-key", publicKey: privateKey }),
  ]) {
    assert.throws(
      () => validateRegisterKeyRequestText(invalid),
      (error) => {
        assert.ok(!error.message.includes(secondLine));
        if (invalid.includes('"privateKey"')) {
          assert.ok(!error.message.includes("privateKey"));
        }
        return true;
      },
    );
  }
  assert.throws(
    () =>
      validateRegisterKeyRequestText(
        JSON.stringify({
          name: "missing-user",
          publicKey: key(65),
          host: { ...newHost(), user: undefined },
        }),
      ),
    /user/,
  );
});

test("register-key request JSON parse errors use a fixed message", () => {
  key(66);
  const privateKey = readFileSync(
    join(keyDirectory, "test-66"),
    "utf8",
  ).trimEnd();
  assert.throws(
    () => validateRegisterKeyRequestText(privateKey),
    (error) => {
      assert.match(error.message, /valid JSON/);
      assert.ok(!error.message.includes(privateKey.split("\n")[1]));
      return true;
    },
  );
});

test("register-key edit builder adds a source-only key without mutating the item", (t) => {
  const model = registrationScenario(t);
  const item = sectionItemFromModel(model);
  const before = structuredClone(item);
  const request = validateRegisterKeyRequestText(
    requestText("new-source", key(67)),
  );
  const result = buildRegisterKeyEdit(item, request);
  assert.equal(result.assignments.length, 4);
  assert.deepEqual(item, before);
  assert.equal(
    parseInventoryItem(result.item).keys.find(
      (entry) => entry.name === request.name,
    ).sourceOnly,
    true,
  );
});

test("register-key edit builder adds a host and maps every host field", (t) => {
  const model = registrationScenario(t);
  const request = validateRegisterKeyRequestText(
    requestText("new-machine-key", key(68), newHost()),
  );
  const result = buildRegisterKeyEdit(sectionItemFromModel(model), request);
  assert.equal(result.assignments.length, 11);
  const inventory = parseInventoryItem(result.item);
  const machine = inventory.machines.find(
    (entry) => entry.name === request.host.name,
  );
  assert.ok(machine);
  assert.equal(machine.keyName, request.name);
  assert.equal(machine.hostname, request.host.hostname);
  assert.equal(machine.user, request.host.user);
  assert.equal(machine.platform, request.host.platform);
  assert.equal(machine.localHostname, request.host.localHostname);
});

test("register-key edit builder rejects duplicate host destination and machine identity", (t) => {
  const model = registrationScenario(t);
  const existing = model.inventory.machines[0];
  assert.throws(
    () =>
      buildRegisterKeyEdit(
        sectionItemFromModel(model),
        validateRegisterKeyRequestText(
          requestText(
            "distinct-key",
            key(69),
            newHost({ hostname: existing.hostname, user: existing.user }),
          ),
        ),
      ),
    /Duplicate machine registration/,
  );

  let normalizedLocalName = existing.localHostname.toUpperCase();
  if (!normalizedLocalName.toLowerCase().endsWith(".local")) {
    normalizedLocalName += ".local";
  }
  assert.throws(
    () =>
      buildRegisterKeyEdit(
        sectionItemFromModel(model),
        validateRegisterKeyRequestText(
          requestText(
            "another-distinct-key",
            key(70),
            newHost({
              platform: existing.platform,
              localHostname: normalizedLocalName,
            }),
          ),
        ),
      ),
    /Duplicate machine registration/,
  );
});

test("register-key edit builder rejects duplicate key names and current or previous keys", (t) => {
  const model = registrationScenario(t);
  assert.throws(
    () =>
      buildRegisterKeyEdit(
        sectionItemFromModel(model),
        validateRegisterKeyRequestText(requestText("controller", key(71))),
      ),
    /Duplicate key name/,
  );
  assert.throws(
    () =>
      buildRegisterKeyEdit(
        sectionItemFromModel(model),
        validateRegisterKeyRequestText(requestText("different-name", key(1))),
      ),
    /A key is registered more than once/,
  );

  model.inventory.machines[0].previousKeys.push({
    publicKey: key(72),
    keyFingerprint: fingerprint(key(72)),
  });
  assert.throws(
    () =>
      buildRegisterKeyEdit(
        sectionItemFromModel(model),
        validateRegisterKeyRequestText(requestText("previous-name", key(72))),
      ),
    /A key is registered more than once/,
  );
});

test("register-key edit builder requires Ed25519 for a host but accepts ECDSA source-only keys", (t) => {
  const model = registrationScenario(t);
  const ecdsa = key(73, "ecdsa");
  assert.throws(
    () =>
      buildRegisterKeyEdit(
        sectionItemFromModel(model),
        validateRegisterKeyRequestText(
          requestText("ecdsa-host", ecdsa, newHost()),
        ),
      ),
    /Ed25519/,
  );
  assert.equal(
    parseInventoryItem(
      buildRegisterKeyEdit(
        sectionItemFromModel(model),
        validateRegisterKeyRequestText(requestText("ecdsa-source", ecdsa)),
      ).item,
    ).keys.find((entry) => entry.name === "ecdsa-source").sourceOnly,
    true,
  );
});

test("register-key edit builder rejects duplicate host aliases and normalized headings", (t) => {
  const model = registrationScenario(t);
  const hostRequest = validateRegisterKeyRequestText(
    requestText(
      "host-key",
      key(74),
      newHost({ name: model.inventory.machines[0].name }),
    ),
  );
  assert.throws(
    () => buildRegisterKeyEdit(sectionItemFromModel(model), hostRequest),
    /Duplicate machine registration/,
  );

  const keyRequest = validateRegisterKeyRequestText(
    requestText("heading-key", key(75)),
  );
  const keyItem = sectionItemFromModel(model);
  const keyHeading = buildRegisterKeyEdit(keyItem, keyRequest).sections[0]
    .label;
  keyItem.sections[0].label = `  ${keyHeading.toUpperCase().replace(" ", "  ")} `;
  assert.throws(
    () => buildRegisterKeyEdit(keyItem, keyRequest),
    /Inventory section heading already exists/,
  );

  const hostItem = sectionItemFromModel(model);
  const hostRequest2 = validateRegisterKeyRequestText(
    requestText("host-heading-key", key(76), newHost()),
  );
  const hostHeading = buildRegisterKeyEdit(hostItem, hostRequest2).sections[1]
    .label;
  hostItem.sections[0].label = hostHeading;
  assert.throws(
    () => buildRegisterKeyEdit(hostItem, hostRequest2),
    /Inventory section heading already exists/,
  );
});

test("register-key edit builder escapes assignment headings and hashes structured values", (t) => {
  const model = registrationScenario(t);
  const item = sectionItemFromModel(model);
  const dotted = buildRegisterKeyEdit(
    item,
    validateRegisterKeyRequestText(requestText("phone.v2", key(77))),
  );
  assert.match(
    dotted.assignments[0],
    /^Key phone\\\.v2 [a-f0-9]{32}\.type\[text\]=key$/,
  );

  const firstRequest = validateRegisterKeyRequestText(
    requestText("stable-key", key(78), newHost({ hostname: "one.invalid" })),
  );
  const secondRequest = validateRegisterKeyRequestText(
    requestText("stable-key", key(78), newHost({ hostname: "two.invalid" })),
  );
  const first = buildRegisterKeyEdit(item, firstRequest);
  const same = buildRegisterKeyEdit(item, firstRequest);
  const changed = buildRegisterKeyEdit(item, secondRequest);
  assert.equal(
    first.sections[0].label.split(" ").at(-1),
    same.sections[0].label.split(" ").at(-1),
  );
  assert.notEqual(
    first.sections[0].label.split(" ").at(-1),
    changed.sections[0].label.split(" ").at(-1),
  );

  const boundaryFirst = validateRegisterKeyRequestText(
    requestText(
      "boundary",
      key(79),
      newHost({ hostname: "a.invalid", user: "bc" }),
    ),
  );
  const boundarySecond = validateRegisterKeyRequestText(
    requestText(
      "boundary",
      key(79),
      newHost({ hostname: "a.invalidb", user: "c" }),
    ),
  );
  assert.notEqual(
    buildRegisterKeyEdit(item, boundaryFirst)
      .sections[0].label.split(" ")
      .at(-1),
    buildRegisterKeyEdit(item, boundarySecond)
      .sections[0].label.split(" ")
      .at(-1),
  );
});

test("register-key edit builder requires item and vault IDs and migrates legacy items first", (t) => {
  const model = registrationScenario(t);
  const item = sectionItemFromModel(model);
  const request = validateRegisterKeyRequestText(
    requestText("missing-id", key(80)),
  );
  assert.throws(
    () => buildRegisterKeyEdit({ ...item, vault: {} }, request),
    /vault\.id/,
  );
  const withoutId = { ...item };
  delete withoutId.id;
  assert.throws(
    () => buildRegisterKeyEdit(withoutId, request),
    /item requires.*id/,
  );
  assert.throws(
    () => buildRegisterKeyEdit(legacyInventoryItem(model.inventory), request),
    /inventory-template/,
  );
});

function registerHarness(t, options = {}) {
  const home = fixture(t);
  const initial =
    options.initialItem ?? sectionItemFromModel(registrationScenario(t));
  const publicKey = options.publicKey ?? key(81);
  const text = requestText(
    options.name ?? "register-key-test",
    publicKey,
    options.host,
  );
  const request = validateRegisterKeyRequestText(text);
  const expected = buildRegisterKeyEdit(initial, request);
  const calls = [];
  const output = [];
  let getCount = 0;
  const run = (command, args) => {
    calls.push({ command, args: [...args] });
    assert.equal(command, "op");
    if (args[1] === "get") {
      getCount++;
      if (getCount === 1) return JSON.stringify(initial);
      if (getCount === 2) {
        if (options.beforeWriteFailure) throw options.beforeWriteFailure;
        return JSON.stringify(
          options.beforeWriteItem
            ? options.beforeWriteItem(structuredClone(initial), expected)
            : initial,
        );
      }
      if (options.finalReadFailure) throw options.finalReadFailure;
      return JSON.stringify(
        options.finalItem
          ? options.finalItem(structuredClone(expected.item), expected)
          : expected.item,
      );
    }
    if (args[1] === "list") {
      return JSON.stringify(
        options.listItems ?? [
          { id: initial.id, title: "Tailnet SSH inventory" },
        ],
      );
    }
    if (args[1] === "edit" && args.includes("--dry-run")) {
      return JSON.stringify(
        options.dryRunItem
          ? options.dryRunItem(structuredClone(expected.item), expected)
          : expected.item,
      );
    }
    if (args[1] === "edit" && options.writeFailure) throw options.writeFailure;
    return "";
  };
  return { home, initial, expected, text, calls, output, run };
}

function runRegisterHarness(harness, options = {}) {
  return registerKey(harness.text, harness.home, harness.run, {
    stdinIsTTY: true,
    stdoutIsTTY: true,
    readConfirmation: () => options.answer ?? "y",
    writeOutput: (text) => harness.output.push(text),
    ...options,
  });
}

function lockPaths(home) {
  const directory = join(home, ".config", "tailnet-ssh");
  return { directory, path: join(directory, "register-key.lock") };
}

function assertLockClean(home) {
  const { directory, path } = lockPaths(home);
  assert.equal(existsSync(path), false);
  assert.deepEqual(readdirSync(directory), []);
}

test("register-key write sequence uses the verified ID and vault for all six calls", (t) => {
  const harness = registerHarness(t, { host: newHost() });
  runRegisterHarness(harness);
  assert.equal(harness.calls.length, 6);
  assert.deepEqual(
    harness.calls.map(({ args }) => args.slice(0, 2)),
    [
      ["item", "get"],
      ["item", "list"],
      ["item", "edit"],
      ["item", "get"],
      ["item", "edit"],
      ["item", "get"],
    ],
  );
  assert.deepEqual(harness.calls[0].args, [
    "item",
    "get",
    "Tailnet SSH inventory",
    "--format",
    "json",
  ]);
  assert.deepEqual(harness.calls[1].args, [
    "item",
    "list",
    "--categories",
    "Secure Note",
    "--format",
    "json",
  ]);
  const editIndices = [2, 3, 4, 5];
  for (const index of editIndices) {
    const args = harness.calls[index].args;
    assert.equal(args[2], harness.initial.id);
    assert.deepEqual(args.slice(3, 5), ["--vault", harness.initial.vault.id]);
  }
  assert.ok(harness.calls[2].args.includes("--dry-run"));
  assert.ok(!harness.calls[4].args.includes("--dry-run"));
  assert.deepEqual(
    harness.calls[2].args.slice(-harness.expected.assignments.length),
    harness.expected.assignments,
  );
  assert.deepEqual(
    harness.calls[4].args.slice(-harness.expected.assignments.length),
    harness.expected.assignments,
  );
  assert.match(harness.output.at(-1), /tailnet-ssh plan/);
  assertLockClean(harness.home);
});

test("register-key asks for a trimmed affirmative answer and cancels otherwise", (t) => {
  for (const answer of ["YES", " yes "]) {
    const harness = registerHarness(t);
    runRegisterHarness(harness, { answer });
    assert.equal(harness.calls.length, 6);
    assertLockClean(harness.home);
  }
  for (const answer of ["n", ""]) {
    const harness = registerHarness(t);
    assert.throws(
      () => runRegisterHarness(harness, { answer }),
      /cancelled.*1Password was not changed/,
    );
    assert.equal(harness.calls.length, 3);
    assertLockClean(harness.home);
  }
});

test("register-key stops before dry-run for duplicate or mismatched inventory titles", (t) => {
  for (const listItems of [
    [
      { id: "inventory-item-id", title: "Tailnet SSH inventory" },
      { id: "second-fictional-id", title: "Tailnet SSH inventory" },
    ],
    [{ id: "different-fictional-id", title: "Tailnet SSH inventory" }],
  ]) {
    const harness = registerHarness(t, { listItems });
    assert.throws(() => runRegisterHarness(harness), /Tailnet SSH inventory/);
    assert.equal(harness.calls.length, 2);
    assertLockClean(harness.home);
  }
});

test("register-key rejects any dry-run change to existing or added inventory data", (t) => {
  const initialItem = sectionItemFromModel(registrationScenario(t));
  const cases = [
    [
      "existing value",
      (item) => {
        item.fields.find(
          (field) => field.section && field.label === "hostname",
        ).value = "changed.invalid";
      },
    ],
    [
      "root vault",
      (item) => {
        item.fields.find((field) => field.label === "vault").value =
          "Different";
      },
    ],
    [
      "missing section",
      (item) => {
        const id = item.sections.at(-1).id;
        item.sections = item.sections.filter((section) => section.id !== id);
        item.fields = item.fields.filter((field) => field.section?.id !== id);
      },
    ],
    [
      "different item id",
      (item) => {
        item.id = "different-fictional-id";
      },
    ],
    [
      "existing field id",
      (item) => {
        item.fields[0].id = "changed-field-id";
      },
    ],
    [
      "existing field label",
      (item) => {
        item.fields[0].label = "changed-label";
      },
    ],
    [
      "existing field section",
      (item) => {
        const field = item.fields.find((entry) => entry.label === "name");
        const other = item.sections.find(
          (section) => section.id !== field.section.id,
        );
        field.section = { id: other.id, label: other.label };
      },
    ],
    [
      "missing existing field",
      (item) => {
        item.fields.splice(0, 1);
      },
    ],
    [
      "new root field",
      (item) => {
        item.fields.push({
          id: "extra-root-field",
          type: "STRING",
          label: "unexpected",
          value: "x",
        });
      },
    ],
    [
      "missing existing section",
      (item) => {
        const id = item.sections[0].id;
        item.sections = item.sections.filter((section) => section.id !== id);
        item.fields = item.fields.filter((field) => field.section?.id !== id);
      },
    ],
    [
      "changed new value",
      (item, expected) => {
        const section = item.sections.find(
          (entry) => entry.label === expected.sections[0].label,
        );
        item.fields.find(
          (field) => field.section?.id === section.id && field.label === "name",
        ).value = "different-name";
      },
    ],
    [
      "new field type",
      (item, expected) => {
        const section = item.sections.find(
          (entry) => entry.label === expected.sections[0].label,
        );
        item.fields.find(
          (field) => field.section?.id === section.id && field.label === "name",
        ).type = "DATE";
      },
    ],
    [
      "empty new section ID",
      (item, expected) => {
        const section = item.sections.find(
          (entry) => entry.label === expected.sections[0].label,
        );
        section.id = "";
        for (const field of item.fields)
          if (field.section?.label === section.label) field.section.id = "";
      },
    ],
    [
      "existing new section ID",
      (item, expected) => {
        const section = item.sections.find(
          (entry) => entry.label === expected.sections[0].label,
        );
        section.id = item.sections[0].id;
        for (const field of item.fields)
          if (field.section?.label === section.label)
            field.section.id = section.id;
      },
    ],
  ];
  for (const [name, mutate] of cases) {
    const harness = registerHarness(t, {
      initialItem,
      host:
        name.includes("new value") || name.includes("new field type")
          ? newHost()
          : undefined,
      dryRunItem: (item, expected) => {
        mutate(item, expected);
        return item;
      },
    });
    assert.throws(
      () => runRegisterHarness(harness),
      /Dry-run verification|inventory|section/i,
      name,
    );
    assert.equal(
      harness.calls.some(
        ({ args }) => args[1] === "edit" && !args.includes("--dry-run"),
      ),
      false,
      name,
    );
    assert.equal(
      harness.output.some((line) => line.includes("Write these sections")),
      false,
      name,
    );
    assertLockClean(harness.home);
  }
});

test("register-key accepts an op-assigned unique section ID and rejects added-heading races", (t) => {
  const harness = registerHarness(t, {
    dryRunItem: (item, expected) => {
      const section = item.sections.find(
        (entry) => entry.label === expected.sections[0].label,
      );
      const changedId = "op-assigned-fictional-section-id";
      section.id = changedId;
      for (const field of item.fields) {
        if (field.section?.label === section.label)
          field.section.id = changedId;
      }
      return item;
    },
  });
  runRegisterHarness(harness);
  assert.equal(harness.calls.length, 6);
  assertLockClean(harness.home);

  const collision = registerHarness(t, {
    beforeWriteItem: (item, expected) => {
      const label = expected.sections[0].label;
      const id = "racing-fictional-section-id";
      item.sections.push({ id, label });
      item.fields.push({
        id: "racing-fictional-field-id",
        type: "STRING",
        label: "type",
        value: "key",
        section: { id, label },
      });
      return item;
    },
  });
  assert.throws(() => runRegisterHarness(collision), /changed|heading|exists/i);
  assert.equal(
    collision.calls.some(({ args }) => args[1] === "edit"),
    true,
  );
  assert.equal(
    collision.calls.some(
      ({ args }) => args[1] === "edit" && !args.includes("--dry-run"),
    ),
    false,
  );
  assertLockClean(collision.home);
});

test("register-key rechecks the inventory before writing and rejects heading collisions", (t) => {
  const changed = registerHarness(t, {
    beforeWriteItem: (item) => {
      item.fields.find((field) => field.label === "vault").value =
        "Changed vault";
      return item;
    },
  });
  assert.throws(() => runRegisterHarness(changed), /inventory changed/i);
  assert.equal(changed.calls.length, 4);
  assert.equal(
    changed.calls.some(
      ({ args }) => args[1] === "edit" && !args.includes("--dry-run"),
    ),
    false,
  );
  assertLockClean(changed.home);

  const collided = registerHarness(t, {
    beforeWriteItem: (item, expected) => {
      const label = expected.sections[0].label;
      item.sections.push({ id: "racing-section-id", label });
      item.fields.push({
        id: "racing-field-id",
        type: "STRING",
        label: "type",
        value: "key",
        section: { id: "racing-section-id", label },
      });
      return item;
    },
  });
  assert.throws(() => runRegisterHarness(collided), /inventory changed/i);
  assert.equal(
    collided.calls.some(
      ({ args }) => args[1] === "edit" && !args.includes("--dry-run"),
    ),
    false,
  );
  assertLockClean(collided.home);
});

test("register-key checks that both stdin and stdout are terminals before asking", (t) => {
  const harness = registerHarness(t);
  let asked = false;
  assert.throws(
    () =>
      runRegisterHarness(harness, {
        stdinIsTTY: true,
        stdoutIsTTY: false,
        readConfirmation: () => {
          asked = true;
          return "y";
        },
      }),
    /interactive terminal/,
  );
  assert.equal(asked, false);
  assert.equal(harness.calls.length, 3);
  assertLockClean(harness.home);
});

test("register-key reports readback mismatches and uncertain writes without suggesting deletion", (t) => {
  const hostnameMismatch = registerHarness(t, {
    host: newHost(),
    finalItem: (item, expected) => {
      const section = item.sections.find(
        (entry) => entry.label === expected.sections[1].label,
      );
      item.fields.find(
        (field) =>
          field.section?.id === section.id && field.label === "hostname",
      ).value = "overwritten.invalid";
      return item;
    },
  });
  assert.throws(
    () => runRegisterHarness(hostnameMismatch),
    (error) => {
      assert.match(error.message, /hostname/);
      assert.ok(
        error.message.includes(hostnameMismatch.expected.sections[1].label),
      );
      assert.ok(!error.message.includes("delete"));
      return true;
    },
  );
  assertLockClean(hostnameMismatch.home);

  const existingChangedAfterWrite = registerHarness(t, {
    finalItem: (item) => {
      item.fields.find(
        (field) => field.section && field.label === "hostname",
      ).value = "changed.invalid";
      return item;
    },
  });
  assert.throws(
    () => runRegisterHarness(existingChangedAfterWrite),
    (error) => {
      assert.match(error.message, /Changes may have been made/);
      assert.match(error.message, /hostname/);
      return true;
    },
  );
  assertLockClean(existingChangedAfterWrite.home);

  const writeFailed = registerHarness(t, {
    writeFailure: new Error("simulated op failure"),
  });
  assert.throws(
    () => runRegisterHarness(writeFailed),
    /op returned an error.*registration is present/,
  );
  assert.equal(writeFailed.calls.at(-1).args[1], "get");
  assertLockClean(writeFailed.home);

  const unreadableAfterWrite = registerHarness(t, {
    writeFailure: new Error("simulated op failure"),
    finalReadFailure: new Error("simulated get failure"),
  });
  assert.throws(
    () => runRegisterHarness(unreadableAfterWrite),
    (error) => {
      assert.match(error.message, /Changes may have been made/);
      assert.ok(
        error.message.includes(unreadableAfterWrite.expected.sections[0].label),
      );
      return true;
    },
  );
  assertLockClean(unreadableAfterWrite.home);
});

test("register-key lock files are never auto-reclaimed and are released only by their owner", (t) => {
  for (const contents of ["424242 deadbeef\n", "", "not a valid lock\n"]) {
    const harness = registerHarness(t);
    const { directory, path } = lockPaths(harness.home);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path, contents, { mode: 0o600 });
    let lockError;
    assert.throws(
      () => runRegisterHarness(harness),
      (error) => {
        lockError = error;
        return /register-key lock is held/.test(error.message);
      },
    );
    assert.equal(harness.calls.length, 0);
    assert.equal(readFileSync(path, "utf8"), contents);
    assert.equal(readdirSync(directory).length, 1);
    if (contents.startsWith("424242")) {
      assert.ok(lockError.message.includes(path));
      assert.match(lockError.message, /424242/);
      assert.match(lockError.message, /manually/);
    }
  }

  const unreadable = registerHarness(t);
  const unreadablePaths = lockPaths(unreadable.home);
  mkdirSync(unreadablePaths.directory, { recursive: true });
  writeFileSync(unreadablePaths.path, "cannot-read-lock", { mode: 0o600 });
  chmodSync(unreadablePaths.path, 0o000);
  assert.throws(
    () => runRegisterHarness(unreadable),
    /register-key lock is held/,
  );
  assert.equal(existsSync(unreadablePaths.path), true);
  chmodSync(unreadablePaths.path, 0o600);

  const replaced = registerHarness(t, {
    answer: "n",
  });
  const { path } = lockPaths(replaced.home);
  const originalRun = replaced.run;
  replaced.run = (command, args, options) => {
    if (args[1] === "get" && args[2] === "Tailnet SSH inventory") {
      writeFileSync(path, "777777 foreign-token\n");
    }
    return originalRun(command, args, options);
  };
  assert.throws(
    () => runRegisterHarness(replaced, { answer: "n" }),
    /cancelled/,
  );
  assert.equal(readFileSync(path, "utf8"), "777777 foreign-token\n");
});

test("register-key removes its lock and temporary file after success, validation failure, cancellation, and op errors", (t) => {
  const success = registerHarness(t);
  runRegisterHarness(success);
  assertLockClean(success.home);

  const dryFailure = registerHarness(t, {
    dryRunItem: (item) => {
      item.fields.find((field) => field.label === "vault").value = "Invalid";
      return item;
    },
  });
  assert.throws(() => runRegisterHarness(dryFailure));
  assertLockClean(dryFailure.home);

  const cancelled = registerHarness(t);
  assert.throws(() => runRegisterHarness(cancelled, { answer: "n" }));
  assertLockClean(cancelled.home);

  const getFailure = registerHarness(t);
  getFailure.run = () => {
    throw new Error("simulated get failure");
  };
  assert.throws(() => runRegisterHarness(getFailure));
  assertLockClean(getFailure.home);

  const editFailure = registerHarness(t, {
    writeFailure: new Error("simulated edit failure"),
  });
  assert.throws(() => runRegisterHarness(editFailure), /op returned an error/);
  assertLockClean(editFailure.home);

  const lockFailure = registerHarness(t);
  const { directory, path } = lockPaths(lockFailure.home);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path, "held by other process", { mode: 0o600 });
  assert.throws(() => runRegisterHarness(lockFailure));
  assert.deepEqual(readdirSync(directory), ["register-key.lock"]);
});

function createRegisterCliHarness(t, options = {}) {
  const model = registrationScenario(t);
  const home = fixture(t);
  const initial = sectionItemFromModel(model);
  const publicKey = options.publicKey ?? key(82);
  const request = requestText(
    options.name ?? "cli-register-key",
    publicKey,
    options.host,
  );
  const validated = validateRegisterKeyRequestText(request);
  const dryRun = buildRegisterKeyEdit(initial, validated).item;
  const bin = join(home, "bin");
  mkdirSync(bin);
  const itemPath = join(home, "item.json");
  const dryRunPath = join(home, "dry-run.json");
  const requestPath = join(home, "request.json");
  const helperPath = join(home, "tailnet-ssh.mts");
  const logPath = join(home, "op.log");
  const markerPath = join(home, "op.marker");
  const getReleasePath = join(home, "get.release");
  const getCountPath = join(home, "get-count");
  writeFileSync(itemPath, JSON.stringify(initial));
  writeFileSync(dryRunPath, JSON.stringify(options.dryRun ?? dryRun));
  writeFileSync(requestPath, request);
  copyFileSync(
    new URL(
      "../home/dot_local/bin/executable_tailnet-ssh.mts",
      import.meta.url,
    ),
    helperPath,
  );
  const opPath = join(bin, "op");
  // Write under a temporary name and rename into place: executing a script
  // right after writing it can fail with ETXTBSY when another test forks while
  // the write descriptor is still open.
  writeFileSync(
    `${opPath}.tmp`,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TAILNET_TEST_LOG, JSON.stringify(args) + "\\n");
if (args[1] === "get") {
  const countPath = process.env.TAILNET_TEST_GET_COUNT;
  const count = Number(fs.existsSync(countPath) ? fs.readFileSync(countPath, "utf8") : "0") + 1;
  fs.writeFileSync(countPath, String(count));
  if (count === 1 && process.env.TAILNET_TEST_MARKER) {
    fs.writeFileSync(process.env.TAILNET_TEST_MARKER, "get");
    if (process.env.TAILNET_TEST_GET_RELEASE) {
      while (!fs.existsSync(process.env.TAILNET_TEST_GET_RELEASE)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  }
  process.stdout.write(fs.readFileSync(process.env.TAILNET_TEST_ITEM, "utf8"));
} else if (args[1] === "list") {
  const item = JSON.parse(fs.readFileSync(process.env.TAILNET_TEST_ITEM, "utf8"));
  process.stdout.write(JSON.stringify([{ id: item.id, title: "Tailnet SSH inventory" }]));
} else if (args[1] === "edit" && args.includes("--dry-run")) {
  process.stdout.write(fs.readFileSync(process.env.TAILNET_TEST_DRY_RUN, "utf8"));
} else if (args[1] === "edit") {
  if (process.env.TAILNET_TEST_EDIT_MARKER) {
    fs.writeFileSync(process.env.TAILNET_TEST_EDIT_MARKER, "edit");
    process.kill(process.ppid, "SIGTERM");
  }
}
`,
    { mode: 0o700 },
  );
  chmodSync(`${opPath}.tmp`, 0o700);
  renameSync(`${opPath}.tmp`, opPath);
  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`,
    TAILNET_TEST_ITEM: itemPath,
    TAILNET_TEST_DRY_RUN: dryRunPath,
    TAILNET_TEST_LOG: logPath,
    TAILNET_TEST_MARKER: options.markerFirstGet ? markerPath : "",
    TAILNET_TEST_GET_RELEASE: options.holdFirstGet ? getReleasePath : "",
    TAILNET_TEST_GET_COUNT: getCountPath,
  };
  return {
    bin,
    dryRun,
    env,
    getCountPath,
    getReleasePath,
    helperPath,
    home,
    initial,
    logPath,
    markerPath,
    opPath,
    requestPath,
  };
}

function spawnRegisterCli(
  harness,
  args = ["register-key", harness.requestPath],
) {
  const child = spawn(process.execPath, [harness.helperPath, ...args], {
    env: harness.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  child.stdin.end();
  return {
    child,
    output: () => ({ stdout, stderr }),
    exited: new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    }),
  };
}

async function waitForFile(path, child, timeoutMs = 2500, output) {
  const deadline = Date.now() + timeoutMs;
  while (
    !existsSync(path) &&
    Date.now() < deadline &&
    child.exitCode === null
  ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(
    existsSync(path),
    `timed out waiting for ${path} (exit ${child.exitCode}; stderr: ${output ? output().stderr : "n/a"})`,
  );
}

test("register-key CLI displays the dry-run and refuses writes with piped stdin", (t) => {
  const harness = createRegisterCliHarness(t, { host: newHost() });
  const result = spawnSync(
    process.execPath,
    [harness.helperPath, "register-key", harness.requestPath],
    { encoding: "utf8", env: harness.env, input: "y\n" },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /^tailnet-ssh: .*interactive terminal/);
  assert.match(result.stdout, /new-host\.invalid/);
  assert.match(result.stdout, /publicKey:/);
  const calls = readFileSync(harness.logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.map((args) => args[1]),
    ["get", "list", "edit"],
  );
  assert.ok(calls[2].includes("--dry-run"));
  assertLockClean(harness.home);
});

test("register-key CLI validates filenames and private-key content before op", (t) => {
  const harness = createRegisterCliHarness(t);
  const textPath = join(harness.home, "request.txt");
  writeFileSync(textPath, readFileSync(harness.requestPath));
  const wrongExtension = spawnSync(
    process.execPath,
    [harness.helperPath, "register-key", textPath],
    { encoding: "utf8", env: harness.env },
  );
  assert.equal(wrongExtension.status, 1);
  assert.match(wrongExtension.stderr, /\.json/);
  assert.equal(existsSync(harness.logPath), false);

  key(83);
  const privateKey = readFileSync(join(keyDirectory, "test-83"), "utf8");
  const extensionless = join(harness.home, "id_rsa");
  writeFileSync(extensionless, privateKey, { mode: 0o600 });
  for (const mode of [0o600, 0o000]) {
    chmodSync(extensionless, mode);
    const result = spawnSync(
      process.execPath,
      [harness.helperPath, "register-key", extensionless],
      { encoding: "utf8", env: harness.env },
    );
    assert.equal(result.status, 1);
    assert.ok(!result.stdout.includes(privateKey.trim()));
    assert.ok(!result.stderr.includes(privateKey.trim()));
  }
  chmodSync(extensionless, 0o600);

  const secretJson = join(harness.home, "id.json");
  writeFileSync(secretJson, privateKey);
  const privateJsonResult = spawnSync(
    process.execPath,
    [harness.helperPath, "register-key", secretJson],
    { encoding: "utf8", env: harness.env },
  );
  assert.equal(privateJsonResult.status, 1);
  assert.ok(!privateJsonResult.stdout.includes(privateKey.trim()));
  assert.ok(!privateJsonResult.stderr.includes(privateKey.trim()));
  assert.equal(existsSync(harness.logPath), false);
});

test("register-key CLI rejects duplicate keys before listing and validates argument counts", (t) => {
  const harness = createRegisterCliHarness(t, { name: "duplicate-cli-key" });
  writeFileSync(harness.requestPath, requestText("duplicate-cli-key", key(1)));
  const duplicate = spawnSync(
    process.execPath,
    [harness.helperPath, "register-key", harness.requestPath],
    { encoding: "utf8", env: harness.env },
  );
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /A key is registered more than once/);
  assert.deepEqual(
    readFileSync(harness.logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).slice(0, 2)),
    [["item", "get"]],
  );

  rmSync(harness.logPath);
  for (const args of [
    ["register-key"],
    ["register-key", harness.requestPath, "extra.json"],
  ]) {
    const result = spawnSync(process.execPath, [harness.helperPath, ...args], {
      encoding: "utf8",
      env: harness.env,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage: tailnet-ssh register-key/);
  }
  assert.equal(existsSync(harness.logPath), false);
});

test("register-key help is side-effect free", (t) => {
  const harness = createRegisterCliHarness(t);
  const result = spawnSync(process.execPath, [harness.helperPath, "--help"], {
    encoding: "utf8",
    env: harness.env,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /register-key <request\.json>/);
  assert.equal(existsSync(harness.logPath), false);
});

test("register-key releases its lock after SIGTERM and SIGINT during op get", async (t) => {
  for (const signal of ["SIGTERM", "SIGINT"]) {
    await t.test(signal, async (st) => {
      const harness = createRegisterCliHarness(st, {
        markerFirstGet: true,
        holdFirstGet: true,
      });
      const running = spawnRegisterCli(harness);
      let result;
      try {
        await waitForFile(
          harness.markerPath,
          running.child,
          2500,
          running.output,
        );
        assert.equal(existsSync(lockPaths(harness.home).path), true);
        running.child.kill(signal);
      } finally {
        writeFileSync(harness.getReleasePath, "released");
        result = await running.exited;
      }
      assert.ok(result.code !== 0 || result.signal !== null);
      assertLockClean(harness.home);
    });
  }
});

test("register-key keeps the lock until a writing edit finishes after SIGTERM", async (t) => {
  const harness = createRegisterCliHarness(t, { host: newHost() });
  const driverPath = join(harness.home, "register-driver.mjs");
  writeFileSync(
    driverPath,
    `import { readFileSync } from "node:fs";
import { registerKey } from "./tailnet-ssh.mts";
try {
  registerKey(readFileSync(process.env.TAILNET_TEST_REQUEST, "utf8"), process.env.HOME, undefined, {
    stdinIsTTY: true,
    stdoutIsTTY: true,
    readConfirmation: () => "y",
    writeOutput: () => {},
  });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
`,
  );
  const expected = buildRegisterKeyEdit(
    harness.initial,
    validateRegisterKeyRequestText(readFileSync(harness.requestPath, "utf8")),
  );
  const finalPath = join(harness.home, "final.json");
  writeFileSync(finalPath, JSON.stringify(expected.item));
  const editMarker = join(harness.home, "edit.marker");
  const editReleasePath = join(harness.home, "edit.release");
  const countedOpPath = join(harness.bin, "op");
  writeFileSync(
    `${countedOpPath}.tmp`,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TAILNET_TEST_LOG, JSON.stringify(args) + "\\n");
if (args[1] === "get") {
  const count = Number(fs.existsSync(process.env.TAILNET_TEST_GET_COUNT) ? fs.readFileSync(process.env.TAILNET_TEST_GET_COUNT, "utf8") : "0") + 1;
  fs.writeFileSync(process.env.TAILNET_TEST_GET_COUNT, String(count));
  process.stdout.write(fs.readFileSync(count === 3 ? process.env.TAILNET_TEST_FINAL : process.env.TAILNET_TEST_ITEM, "utf8"));
} else if (args[1] === "list") {
  const item = JSON.parse(fs.readFileSync(process.env.TAILNET_TEST_ITEM, "utf8"));
  process.stdout.write(JSON.stringify([{ id: item.id, title: "Tailnet SSH inventory" }]));
} else if (args[1] === "edit" && args.includes("--dry-run")) {
  process.stdout.write(fs.readFileSync(process.env.TAILNET_TEST_DRY_RUN, "utf8"));
} else if (args[1] === "edit") {
  fs.writeFileSync(process.env.TAILNET_TEST_EDIT_MARKER, "edit");
  while (!fs.existsSync(process.env.TAILNET_TEST_EDIT_RELEASE)) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
`,
    { mode: 0o700 },
  );
  chmodSync(`${countedOpPath}.tmp`, 0o700);
  renameSync(`${countedOpPath}.tmp`, countedOpPath);
  const driverEnv = {
    ...harness.env,
    TAILNET_TEST_REQUEST: harness.requestPath,
    TAILNET_TEST_FINAL: finalPath,
    TAILNET_TEST_EDIT_MARKER: editMarker,
    TAILNET_TEST_EDIT_RELEASE: editReleasePath,
  };
  const driver = spawn(process.execPath, [driverPath], {
    env: driverEnv,
    stdio: ["ignore", "ignore", "ignore"],
  });
  const driverExit = new Promise((resolve) => driver.once("exit", resolve));
  let exit;
  try {
    await waitForFile(editMarker, driver);
    assert.equal(existsSync(lockPaths(harness.home).path), true);
    driver.kill("SIGTERM");
    const second = spawnSync(
      process.execPath,
      [harness.helperPath, "register-key", harness.requestPath],
      { encoding: "utf8", env: harness.env },
    );
    assert.equal(second.status, 1);
    assert.match(second.stderr, /register-key lock is held/);
    assert.equal(driver.exitCode, null);
    assert.equal(existsSync(lockPaths(harness.home).path), true);
  } finally {
    writeFileSync(editReleasePath, "released");
    exit = await driverExit;
  }
  assert.ok(exit !== 0);
  assertLockClean(harness.home);
});

test("register-key serializes simultaneous CLI processes", async (t) => {
  const concurrent = createRegisterCliHarness(t, {
    markerFirstGet: true,
    holdFirstGet: true,
  });
  const firstRun = spawnRegisterCli(concurrent);
  let secondOutcome;
  try {
    await waitForFile(concurrent.markerPath, firstRun.child);
    const secondRun = spawnRegisterCli(concurrent);
    secondOutcome = await secondRun.exited;
  } finally {
    writeFileSync(concurrent.getReleasePath, "released");
  }
  const firstOutcome = await firstRun.exited;
  const outcomes = [firstOutcome, secondOutcome];
  assert.ok(outcomes.every(({ code }) => code !== 0));
  const calls = readFileSync(concurrent.logPath, "utf8").trim().split("\n");
  assert.equal(calls.length, 3);
  const loggedArgs = calls.map((line) => JSON.parse(line));
  assert.deepEqual(
    loggedArgs.map((args) => args[1]),
    ["get", "list", "edit"],
  );
  assert.ok(loggedArgs[2].includes("--dry-run"));
  assertLockClean(concurrent.home);
});
