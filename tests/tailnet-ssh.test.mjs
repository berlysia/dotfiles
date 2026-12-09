import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { spawnSync, execFileSync } from "node:child_process";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
import {
  applySettings,
  replaceBlock,
  validateSettings,
  syncFrom1Password,
  bootstrapFrom1Password,
  bootstrapClientFrom1Password,
  inventoryTemplate,
  parseInventoryItem,
  fingerprint,
  generateLocalKey,
  localKeyPath,
} from "../home/dot_local/bin/executable_tailnet-ssh.mts";
import {
  createTailnetFixture,
  legacyInventoryItem,
} from "./lib/tailnet-ssh-fixture.mjs";

const fx = createTailnetFixture();
after(() => fx.cleanup());
const { keyDirectory, key, settings, fixture, scenario, identity, authorized } =
  fx;

function sectionIdFor(item, type, name) {
  const section = item.sections.find((entry) => {
    const fields = item.fields.filter(
      (field) => field.section?.id === entry.id,
    );
    return (
      fields.some((field) => field.label === "type" && field.value === type) &&
      fields.some((field) => field.label === "name" && field.value === name)
    );
  });
  assert.ok(section, `missing ${type} section: ${name}`);
  return section.id;
}

function appendSection(item, id, label, values) {
  item.sections.push({ id, label });
  for (const [fieldLabel, value] of Object.entries(values)) {
    item.fields.push({
      id: `${id}-${fieldLabel}`,
      type: "STRING",
      label: fieldLabel,
      value,
      section: { id, label },
    });
  }
}

function removeSection(item, id) {
  item.sections = item.sections.filter((section) => section.id !== id);
  item.fields = item.fields.filter((field) => field.section?.id !== id);
}

function setSectionField(item, id, label, value, type = "STRING") {
  const field = item.fields.find(
    (entry) => entry.section?.id === id && entry.label === label,
  );
  assert.ok(field, `missing field ${label}`);
  field.value = value;
  field.type = type;
}

function sectionItemFromModel(model) {
  return inventoryTemplate(legacyInventoryItem(model.inventory));
}

test("the distributed TypeScript helper imports settings outside the repository", (t) => {
  const home = fixture(t);
  const script = join(home, "tailnet-ssh.mts");
  copyFileSync(
    new URL(
      "../home/dot_local/bin/executable_tailnet-ssh.mts",
      import.meta.url,
    ),
    script,
  );
  const result = spawnSync(process.execPath, [script, "import"], {
    input: JSON.stringify(settings()),
    encoding: "utf8",
    env: { ...process.env, HOME: home },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    JSON.parse(
      readFileSync(join(home, ".config/tailnet-ssh/settings.json"), "utf8"),
    ),
    settings(),
  );
  assert.match(readFileSync(join(home, ".ssh/config"), "utf8"), /Host example/);
});

test("existing SSH access survives repeated applies and key rotation removes the old managed key", (t) => {
  const home = fixture(t);
  const configPath = join(home, ".ssh/config");
  const authorizedPath = join(home, ".ssh/authorized_keys");
  const existingConfig =
    "Include ~/.orbstack/ssh/config\n\nHost *\n    ServerAliveInterval 30\n";
  const existingKey = `restrict ${key(3)} unmanaged\n`;
  writeFileSync(configPath, existingConfig);
  writeFileSync(authorizedPath, existingKey);
  applySettings(home, settings(), "darwin");
  const config = readFileSync(configPath, "utf8");
  const authorized = readFileSync(authorizedPath, "utf8");
  assert.ok(config.endsWith(existingConfig));
  assert.ok(authorized.startsWith(existingKey));
  assert.match(config, /IdentitiesOnly yes/);
  assert.match(config, /IdentityAgent none/);
  assert.match(authorized, /from="100\.64\.0\.0\/10,fd7a:115c:a1e0::\/48"/);
  applySettings(home, settings(), "darwin");
  assert.equal(readFileSync(configPath, "utf8"), config);
  assert.equal(readFileSync(authorizedPath, "utf8"), authorized);
  const rotated = { ...settings(), authorizedKeys: [key(2)] };
  applySettings(home, rotated, "darwin");
  const after = readFileSync(authorizedPath, "utf8");
  assert.ok(after.startsWith(existingKey));
  assert.ok(!after.includes(key(1)));
  assert.ok(after.includes(key(2)));
  assert.equal(statSync(authorizedPath).mode & 0o777, 0o600);
  assert.equal(statSync(configPath).mode & 0o777, 0o600);
  assert.equal(
    statSync(join(home, ".ssh/tailnet-login.pub")).mode & 0o777,
    0o600,
  );
  assert.equal(statSync(join(home, ".ssh")).mode & 0o777, 0o700);
});

test("Windows writes only the client configuration and keeps authorized_keys as it is", (t) => {
  const home = fixture(t);
  const authorizedPath = join(home, ".ssh/authorized_keys");
  const existingKey = `restrict ${key(3)} unmanaged\n`;
  writeFileSync(authorizedPath, existingKey);
  applySettings(home, settings(), "win32");
  const config = readFileSync(join(home, ".ssh/config"), "utf8");
  assert.match(config, /Host example/);
  assert.match(config, /IdentityAgent none/);
  assert.match(config, /ForwardAgent no/);
  assert.equal(readFileSync(authorizedPath, "utf8"), existingKey);
  const fresh = fixture(t);
  applySettings(fresh, settings(), "win32");
  assert.ok(!existsSync(join(fresh, ".ssh/authorized_keys")));
});

test("Windows leaves the key access check to ssh-keygen and explains a refusal", (t) => {
  const home = fixture(t);
  // ssh-keygen refuses a key that others can read; on Windows it reads the ACL.
  chmodSync(localKeyPath(home, key(1)), 0o644);
  assert.throws(
    () => applySettings(home, settings(), "win32"),
    /leave only your own access/,
  );
  assert.ok(!existsSync(join(home, ".ssh/config")));
});

test("WSL disables the shared agent and duplicate public keys are consolidated", (t) => {
  const home = fixture(t);
  const input = settings();
  input.authorizedKeys.push(key(1));
  applySettings(home, input, "linux");
  assert.ok(
    readFileSync(join(home, ".ssh/config"), "utf8").includes(
      "IdentityAgent none",
    ),
  );
  assert.equal(
    readFileSync(join(home, ".ssh/authorized_keys"), "utf8").split(key(1))
      .length,
    2,
  );
});

test("malformed markers abort before any SSH files change", (t) => {
  const home = fixture(t);
  const configPath = join(home, ".ssh/config");
  const authorizedPath = join(home, ".ssh/authorized_keys");
  writeFileSync(configPath, "Host example\n");
  writeFileSync(authorizedPath, "# BEGIN chezmoi tailnet-ssh\nexisting\n");
  assert.throws(() => applySettings(home, settings()), /Malformed/);
  assert.equal(readFileSync(configPath, "utf8"), "Host example\n");
  assert.equal(
    readFileSync(authorizedPath, "utf8"),
    "# BEGIN chezmoi tailnet-ssh\nexisting\n",
  );
});

test("removing all managed keys preserves unmanaged keys", () => {
  assert.equal(
    replaceBlock(
      "keep\n# BEGIN chezmoi tailnet-ssh\nremove\n# END chezmoi tailnet-ssh\n",
      [],
    ),
    "keep\n",
  );
});

test("host directives, secret keys and invalid key blobs are rejected", () => {
  assert.throws(() =>
    validateSettings({ ...settings(), clientPublicKey: "PRIVATE KEY" }),
  );
  assert.throws(() =>
    validateSettings({ ...settings(), clientPublicKey: "ssh-ed25519 AAAA" }),
  );
  assert.throws(() =>
    validateSettings({
      ...settings(),
      hosts: [{ name: "*", hostname: "example", user: "example" }],
    }),
  );
  assert.throws(() =>
    validateSettings({
      ...settings(),
      hosts: [
        {
          name: "example",
          hostname: "example\nProxyCommand evil",
          user: "example",
        },
      ],
    }),
  );
  assert.throws(() =>
    validateSettings({
      ...settings(),
      hosts: [...settings().hosts, ...settings().hosts],
    }),
  );
});

test("a symlink, including a dangling one, must not be replaced", (t) => {
  const home = fixture(t);
  symlinkSync(join(home, "missing"), join(home, ".ssh/config"));
  assert.throws(() => applySettings(home, settings()), /regular file/);
});

test("tailnet SSH uses a machine-local private key and disables the shared agent", (t) => {
  const home = fixture(t);
  applySettings(home, settings(), "darwin");
  const config = readFileSync(join(home, ".ssh/config"), "utf8");
  assert.match(config, /IdentityAgent none/);
  assert.match(config, /IdentityFile ~\/.ssh\/tailnet-keys\/[a-f0-9]{64}/);
  assert.ok(!config.includes("1password"));
});

test("a missing local private key cannot fall back to a shared agent", (t) => {
  const home = fixture(t);
  rmSync(localKeyPath(home, key(1)));
  assert.throws(() => applySettings(home, settings()), /local private key/i);
});

test("generated private keys stay in their originating home and only public information is exported", (t) => {
  const home = fixture(t);
  const other = fixture(t);
  const generated = generateLocalKey(home);
  assert.deepEqual(Object.keys(generated).sort(), [
    "keyFingerprint",
    "publicKey",
  ]);
  assert.equal(generated.keyFingerprint, fingerprint(generated.publicKey));
  const privatePath = localKeyPath(home, generated.publicKey);
  assert.equal(statSync(privatePath).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(privatePath)).mode & 0o777, 0o700);
  assert.ok(!existsSync(localKeyPath(other, generated.publicKey)));
  assert.equal(
    execFileSync("ssh-keygen", ["-y", "-P", "", "-f", privatePath], {
      encoding: "utf8",
    }).trim(),
    generated.publicKey,
  );
});

test("private-key mismatches and permissive file modes abort before changing SSH configuration", (t) => {
  const home = fixture(t);
  const path = localKeyPath(home, key(1));
  chmodSync(path, 0o644);
  assert.throws(() => applySettings(home, settings()), /permissions 600/);
  chmodSync(path, 0o600);
  key(2);
  copyFileSync(join(keyDirectory, "test-2"), path);
  assert.throws(() => applySettings(home, settings()), /does not match/);
  assert.ok(!existsSync(join(home, ".ssh/config")));
});

test("unmanaged defaults cannot override tailnet local-key selection or lose their scope", (t) => {
  const home = fixture(t);
  const config = join(home, ".ssh/config");
  writeFileSync(
    config,
    "Host *\n    IdentityAgent /pretend/shared-agent\n    ForwardAgent yes\n",
  );
  applySettings(home, settings());
  const tailnet = execFileSync("ssh", ["-G", "-F", config, "example"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const other = execFileSync("ssh", ["-G", "-F", config, "unmanaged"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  assert.match(tailnet, /^identityagent none$/m);
  assert.match(tailnet, /^forwardagent no$/m);
  assert.match(other, /^identityagent \/pretend\/shared-agent$/m);
  assert.match(other, /^forwardagent yes$/m);
});

test("a key substituted on a receiver is rejected before any machine changes", (t) => {
  const model = scenario(t);
  writeFileSync(join(model.homes[1], ".ssh/tailnet-login.pub"), key(9));
  const before = authorized(model.home);
  assert.throws(
    () => syncFrom1Password(model.home, model.run),
    /unregistered client key/i,
  );
  assert.equal(model.uploads.length, 0);
  assert.equal(authorized(model.home), before);
});

test("plan prints the approval command in its dotfiles form", (t) => {
  const model = scenario(t, { rotation: true });
  const lines = [];
  const log = t.mock.method(console, "log", (...a) => lines.push(a.join(" ")));
  const plan = syncFrom1Password(model.home, model.run);
  log.mock.restore();
  assert.ok(
    lines.includes(`dotfiles tailnet-ssh sync --approve ${plan.digest}`),
    lines.join("\n"),
  );
});

test("a usage error starts with the dotfiles form", (t) => {
  const model = scenario(t);
  const helper = join(model.home, "tailnet-ssh.mts");
  copyFileSync(
    new URL(
      "../home/dot_local/bin/executable_tailnet-ssh.mts",
      import.meta.url,
    ),
    helper,
  );
  const r = spawnSync(process.execPath, [helper, "keygen", "extra"], {
    encoding: "utf8",
    env: { ...process.env, HOME: model.home },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Usage: dotfiles tailnet-ssh keygen/);
});

test("plan and sync without approval cannot mutate SSH settings or install helpers", (t) => {
  const model = scenario(t, { rotation: true });
  const before = model.homes.map(authorized);
  const plan = syncFrom1Password(model.home, model.run);
  assert.match(plan.digest, /^[a-f0-9]{64}$/);
  assert.equal(model.uploads.length, 0);
  assert.deepEqual(model.homes.map(authorized), before);
  assert.deepEqual(model.homes.map(identity), model.initialKeys);
});

test("missing or mismatched 1Password key fingerprints fail closed", (t) => {
  const model = scenario(t);
  model.inventory.machines[0].keyFingerprint = fingerprint(key(9));
  assert.throws(
    () => syncFrom1Password(model.home, model.run),
    /fingerprint mismatch/,
  );
  delete model.inventory.machines[0].keyFingerprint;
  assert.throws(
    () => syncFrom1Password(model.home, model.run),
    /Invalid key fingerprint/,
  );
  assert.equal(model.uploads.length, 0);
});

test("the plan explicitly reports newly authorized temporary keys", (t) => {
  const model = scenario(t);
  model.inventory.machines[1].previousKeys.push({
    publicKey: key(9),
    keyFingerprint: fingerprint(key(9)),
  });
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(line));
  syncFrom1Password(model.home, model.run);
  assert.ok(lines.includes(`  temporary add ${fingerprint(key(9))}`));
  assert.ok(lines.includes(`  previous public key ${fingerprint(key(9))}`));
  assert.equal(model.uploads.length, 0);
});

test("legacy inventories and duplicate machines are rejected", (t) => {
  const model = scenario(t);
  delete model.inventory.version;
  assert.throws(() => syncFrom1Password(model.home, model.run), /version 3/);
  model.inventory.version = 3;
  model.inventory.machines.push({ ...model.inventory.machines[0] });
  assert.throws(
    () => syncFrom1Password(model.home, model.run),
    /Duplicate machine/,
  );
  assert.equal(model.uploads.length, 0);
});

test("legacy inventory templates preserve item metadata and normalize identically", (t) => {
  const model = scenario(t, { rotation: true });
  const source = legacyInventoryItem(model.inventory);
  source.version = 17;
  const converted = inventoryTemplate(source);
  assert.equal(converted.id, source.id);
  assert.equal(converted.title, source.title);
  assert.deepEqual(converted.vault, source.vault);
  assert.deepEqual(converted.tags, source.tags);
  assert.equal(converted.version, 17);
  assert.equal(
    converted.fields.find((field) => field.label === "notesPlain").value,
    undefined,
  );
  assert.equal(converted.sections.length, 4);
  assert.deepEqual(parseInventoryItem(source), parseInventoryItem(converted));
  for (const section of converted.sections) section.label = "表示用の見出し";
  const oldBootstrap = bootstrapFrom1Password("receiver1", model.run);
  const oldPlan = syncFrom1Password(model.home, model.run);
  model.opItem = converted;
  assert.deepEqual(
    bootstrapFrom1Password("receiver1", model.run),
    oldBootstrap,
  );
  assert.deepEqual(syncFrom1Password(model.home, model.run), oldPlan);
  assert.deepEqual(inventoryTemplate(converted), converted);
});

test("bootstrap-client gives a source-only key the hosts and accepts no keys", (t) => {
  const model = scenario(t);
  const item = sectionItemFromModel(model);
  const windowsKey = key(11);
  appendSection(item, "windows-key", "Windows", {
    type: "key",
    name: "windows",
    publicKey: windowsKey,
    keyFingerprint: fingerprint(windowsKey),
  });
  model.opItem = item;
  const input = bootstrapClientFrom1Password("windows", model.run);
  assert.equal(input.clientPublicKey, windowsKey);
  assert.deepEqual(input.authorizedKeys, []);
  assert.equal(input.localName, undefined);
  assert.deepEqual(
    input.hosts.map((host) => host.name),
    model.inventory.machines.map((machine) => machine.name),
  );
  assert.throws(
    () => bootstrapClientFrom1Password("controller", model.run),
    /use bootstrap/,
  );
  assert.throws(
    () => bootstrapClientFrom1Password("unknown", model.run),
    /not registered/,
  );
  assert.equal(model.uploads.length, 0);
});

test("source-only keys and their previous keys remain authorized without host probes", (t) => {
  const model = scenario(t, { rotation: true });
  const item = sectionItemFromModel(model);
  const phoneKey = key(9, "ecdsa");
  const phonePreviousKey = key(10);
  appendSection(item, "phone-key", "My phone", {
    type: "key",
    name: "phone",
    publicKey: phoneKey,
    keyFingerprint: fingerprint(phoneKey),
    previousPublicKey1: phonePreviousKey,
    previousKeyFingerprint1: fingerprint(phonePreviousKey),
    previousLegacyAgent1: "",
  });
  delete item.fields.find(
    (field) =>
      field.section?.id === "phone-key" &&
      field.label === "previousLegacyAgent1",
  ).value;
  model.opItem = item;

  const normalized = parseInventoryItem(item);
  assert.equal(normalized.machines.length, 2);
  assert.equal(normalized.keys.length, 3);
  assert.equal(
    normalized.keys.find((entry) => entry.name === "phone").sourceOnly,
    true,
  );
  const plan = syncFrom1Password(model.home, model.run);
  assert.equal(plan.targets.length, 2);
  assert.deepEqual(
    new Set(plan.targets[0].final.authorizedKeys),
    new Set([key(4), key(5), phoneKey, phonePreviousKey]),
  );
  assert.deepEqual(
    new Set(plan.targets[0].stage.authorizedKeys),
    new Set([key(1), key(2), key(4), key(5), phoneKey, phonePreviousKey]),
  );
  syncFrom1Password(model.home, model.run, plan.digest);
  assert.equal(model.probes.length, 1);
  assert.equal(model.probes[0].target, 1);
  assert.deepEqual(
    new Set(model.uploads.at(-1).payload.settings.authorizedKeys),
    new Set([key(4), key(5), phoneKey, phonePreviousKey]),
  );
  // Reading a block that already contains the phone key must work too.
  assert.equal(syncFrom1Password(model.home, model.run).targets.length, 2);
});

test("ECDSA P-256 fingerprints match OpenSSH and invalid blobs fail closed", () => {
  const ec = key(11, "ecdsa");
  const expected = execFileSync("ssh-keygen", ["-lf", "-", "-E", "sha256"], {
    input: ec,
    encoding: "utf8",
  }).split(" ")[1];
  assert.equal(fingerprint(ec), expected);
  assert.throws(
    () => validateSettings({ ...settings(), clientPublicKey: ec }),
    /Ed25519/,
  );
  for (const offset of [4, 27, 39, 40]) {
    const blob = Buffer.from(ec.split(" ")[1], "base64");
    blob[offset] ^= 1;
    assert.throws(() =>
      fingerprint(`ecdsa-sha2-nistp256 ${blob.toString("base64")}`),
    );
  }
  assert.throws(() => fingerprint("ecdsa-sha2-nistp256 AAAA"));
  assert.throws(() => fingerprint(`${ec} comment`));
});

test("managed hosts cannot reference ECDSA identities or previous keys", (t) => {
  for (const previous of [false, true]) {
    const model = scenario(t);
    const machine = model.inventory.machines[0];
    const ec = key(12, "ecdsa");
    if (previous)
      machine.previousKeys = [
        { publicKey: ec, keyFingerprint: fingerprint(ec) },
      ];
    else
      Object.assign(machine, {
        publicKey: ec,
        keyFingerprint: fingerprint(ec),
      });
    assert.throws(
      () => parseInventoryItem(legacyInventoryItem(model.inventory)),
      /Ed25519/,
    );
  }
});

test("deleting a host keeps its key authorized, while deleting both removes it", (t) => {
  const model = scenario(t);
  const hostOnly = sectionItemFromModel(model);
  removeSection(hostOnly, sectionIdFor(hostOnly, "host", "receiver1"));
  model.opItem = hostOnly;
  assert.deepEqual(
    new Set(bootstrapFrom1Password("controller", model.run).authorizedKeys),
    new Set([key(1), key(2)]),
  );

  const hostAndKey = sectionItemFromModel(model);
  removeSection(hostAndKey, sectionIdFor(hostAndKey, "host", "receiver1"));
  removeSection(hostAndKey, sectionIdFor(hostAndKey, "key", "receiver1"));
  model.opItem = hostAndKey;
  assert.deepEqual(
    bootstrapFrom1Password("controller", model.run).authorizedKeys,
    [key(1)],
  );
});

test("a referenced key cannot be deleted until its host reference changes", (t) => {
  const model = scenario(t);
  const item = sectionItemFromModel(model);
  removeSection(item, sectionIdFor(item, "key", "receiver1"));
  model.opItem = item;
  assert.throws(
    () => bootstrapFrom1Password("controller", model.run),
    /Unknown keyName/,
  );
  assert.equal(model.uploads.length, 0);
});

test("section inventory rejects incomplete, ambiguous, and unknown fields", (t) => {
  const model = scenario(t);
  const base = sectionItemFromModel(model);
  const hostId = sectionIdFor(base, "host", "controller");
  const keyId = sectionIdFor(base, "key", "controller");
  const cases = [
    [
      "missing version",
      (item) => {
        item.fields = item.fields.filter(
          (field) => !(field.label === "version" && !field.section),
        );
      },
      /version 4/,
    ],
    [
      "wrong version",
      (item) => {
        item.fields.find((field) => field.label === "version").value = "3";
      },
      /version 4/,
    ],
    [
      "missing host name",
      (item) => {
        item.fields = item.fields.filter(
          (field) => !(field.section?.id === hostId && field.label === "name"),
        );
      },
      /Invalid machine name/,
    ],
    [
      "duplicate label",
      (item) => {
        const field = item.fields.find(
          (entry) => entry.section?.id === hostId && entry.label === "name",
        );
        item.fields.push({ ...field, id: "duplicate-field" });
      },
      /Duplicate field/,
    ],
    [
      "duplicate section id",
      (item) => {
        item.sections.push({ ...item.sections[0], label: "another heading" });
      },
      /Duplicate inventory section id/,
    ],
    [
      "unknown section reference",
      (item) => {
        item.fields.find((field) => field.section?.id === hostId).section.id =
          "missing-section";
      },
      /Unknown inventory section reference/,
    ],
    [
      "unknown host field",
      (item) => {
        appendSection(item, "unknown-field", "Host", {
          type: "host",
          name: "host2",
          hostname: "host2.invalid",
          user: "example",
          platform: process.platform,
          localHostname: "host2",
          keyName: "controller",
          privateKey: "secret",
        });
      },
      /Unknown host inventory field/,
    ],
    [
      "empty section",
      (item) => {
        item.sections.push({ id: "empty", label: "Empty" });
      },
      /Inventory section is empty/,
    ],
    [
      "non-string field",
      (item) => {
        setSectionField(item, hostId, "name", 5);
      },
      /STRING values/,
    ],
    [
      "wrong field type",
      (item) => {
        setSectionField(item, hostId, "name", "controller", "OBJECT");
      },
      /STRING values/,
    ],
    [
      "missing key pair",
      (item) => {
        appendSection(item, "bad-previous", "Key", {
          type: "key",
          name: "other",
          publicKey: key(9),
          keyFingerprint: fingerprint(key(9)),
          previousPublicKey1: key(10),
        });
      },
      /paired/,
    ],
    [
      "nonconsecutive key numbers",
      (item) => {
        const oldKey = key(10);
        appendSection(item, "bad-numbering", "Key", {
          type: "key",
          name: "other",
          publicKey: key(9),
          keyFingerprint: fingerprint(key(9)),
          previousPublicKey2: oldKey,
          previousKeyFingerprint2: fingerprint(oldKey),
        });
      },
      /numbered consecutively/,
    ],
    [
      "duplicate host key reference",
      (item) => {
        setSectionField(
          item,
          sectionIdFor(item, "host", "receiver1"),
          "keyName",
          "controller",
        );
      },
      /only one host/,
    ],
    [
      "source-only legacy agent",
      (item) => {
        const oldKey = key(10);
        appendSection(item, "phone-key", "Phone", {
          type: "key",
          name: "phone",
          publicKey: key(9),
          keyFingerprint: fingerprint(key(9)),
          previousPublicKey1: oldKey,
          previousKeyFingerprint1: fingerprint(oldKey),
          previousLegacyAgent1: "true",
        });
      },
      /Source-only keys cannot use legacy agents/,
    ],
  ];
  for (const [name, mutate, expected] of cases) {
    const invalid = structuredClone(base);
    mutate(invalid);
    assert.throws(() => parseInventoryItem(invalid), expected, name);
  }

  const hiddenNotes = structuredClone(base);
  const section = hiddenNotes.sections.find((entry) => entry.id === keyId);
  hiddenNotes.fields.push({
    id: "hidden-notes",
    type: "STRING",
    label: "notesPlain",
    value: "",
    purpose: "NOTES",
    section: { id: section.id, label: section.label },
  });
  assert.throws(
    () => parseInventoryItem(hiddenNotes),
    /Unknown key inventory field/,
  );
});

test("inventory-template CLI help and conversion perform only a read", (t) => {
  const model = scenario(t);
  const home = fixture(t);
  const bin = join(home, "bin");
  mkdirSync(bin);
  const itemPath = join(home, "item.json");
  const logPath = join(home, "op.log");
  writeFileSync(itemPath, JSON.stringify(legacyInventoryItem(model.inventory)));
  const opPath = join(bin, "op");
  writeFakeBin(
    opPath,
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$TAILNET_TEST_LOG"\ncat "$TAILNET_TEST_ITEM"\n',
  );
  const helper = join(home, "tailnet-ssh.mts");
  copyFileSync(
    new URL(
      "../home/dot_local/bin/executable_tailnet-ssh.mts",
      import.meta.url,
    ),
    helper,
  );
  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`,
    TAILNET_TEST_ITEM: itemPath,
    TAILNET_TEST_LOG: logPath,
  };
  const help = spawnSync(process.execPath, [helper, "--help"], {
    encoding: "utf8",
    env,
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /inventory-template/);
  assert.ok(help.stdout.startsWith("Usage: dotfiles tailnet-ssh [command]"));
  assert.equal(existsSync(logPath), false);

  const result = spawnSync(process.execPath, [helper, "inventory-template"], {
    encoding: "utf8",
    env,
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(
    output.fields.find((field) => field.label === "notesPlain").value,
    undefined,
  );
  assert.deepEqual(output.tags, ["tailnet-ssh"]);
  assert.equal(
    readFileSync(logPath, "utf8"),
    "item get Tailnet SSH inventory --format json\n",
  );
  assert.equal(
    JSON.parse(readFileSync(itemPath, "utf8")).fields[0].value,
    JSON.stringify(model.inventory),
  );
});

test("private-key fields and SSH Key item references are rejected in the shared inventory", (t) => {
  const model = scenario(t);
  model.inventory.machines[0].privateKey = "PRIVATE KEY";
  assert.throws(
    () => syncFrom1Password(model.home, model.run),
    /public information only/,
  );
  delete model.inventory.machines[0].privateKey;
  model.inventory.machines[0].keyItem = "sharedSecretItem";
  assert.throws(
    () => syncFrom1Password(model.home, model.run),
    /public information only/,
  );
  assert.equal(model.uploads.length, 0);
});

test("an unknown controller identity is never used to contact receivers", (t) => {
  const model = scenario(t);
  writeFileSync(join(model.home, ".ssh/tailnet-login.pub"), key(9));
  // Use the original 1Password response while forbidding SSH entirely.
  const run = (command, args) => {
    assert.equal(command, "op");
    assert.deepEqual(args, [
      "item",
      "get",
      "Tailnet SSH inventory",
      "--format",
      "json",
    ]);
    return JSON.stringify(legacyInventoryItem(model.inventory));
  };
  assert.throws(
    () => syncFrom1Password(model.home, run),
    /Unregistered client key/,
  );
});

const ONE_PASSWORD_SOCKET =
  "~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock";

function forwardingConfig(t, { client, platform, identityMode, omitPlatform }) {
  const home = fixture(t);
  const input = settings();
  if (identityMode) input.identityMode = identityMode;
  if (!omitPlatform) input.hosts[0].platform = platform;
  applySettings(home, input, client);
  return readFileSync(join(home, ".ssh/config"), "utf8");
}

test("a macOS client forwards the 1Password agent to Linux hosts only", (t) => {
  const config = forwardingConfig(t, { client: "darwin", platform: "linux" });
  assert.ok(config.includes(`    ForwardAgent "${ONE_PASSWORD_SOCKET}"\n`));
  assert.ok(!config.includes("ForwardAgent no"));
});

test("a macOS client does not forward to macOS hosts", (t) => {
  const config = forwardingConfig(t, { client: "darwin", platform: "darwin" });
  assert.ok(config.includes("    ForwardAgent no\n"));
  assert.ok(!config.includes(ONE_PASSWORD_SOCKET));
});

test("a Linux client never forwards, even to Linux hosts", (t) => {
  const config = forwardingConfig(t, { client: "linux", platform: "linux" });
  assert.ok(config.includes("    ForwardAgent no\n"));
  assert.ok(!config.includes(ONE_PASSWORD_SOCKET));
});

test("forwarding is independent of the identity mode", (t) => {
  const local = forwardingConfig(t, {
    client: "darwin",
    platform: "linux",
    identityMode: "local",
  });
  assert.ok(local.includes(`    ForwardAgent "${ONE_PASSWORD_SOCKET}"\n`));
  // ssh drops the forwarding request when IdentityAgent is none, so a
  // forwarding block names the agent; the login key stays the local file.
  assert.ok(local.includes(`    IdentityAgent "${ONE_PASSWORD_SOCKET}"\n`));
  assert.ok(!local.includes("IdentityAgent none"));
  assert.ok(local.includes("    IdentitiesOnly yes\n"));
  assert.match(local, /    IdentityFile ~\/\.ssh\/tailnet-keys\//);
  assert.equal(local.match(/IdentityAgent/g).length, 1);
  const localNoForward = forwardingConfig(t, {
    client: "darwin",
    platform: "darwin",
    identityMode: "local",
  });
  assert.ok(localNoForward.includes("    IdentityAgent none\n"));
  const legacy = forwardingConfig(t, {
    client: "darwin",
    platform: "linux",
    identityMode: "legacy-agent",
  });
  assert.ok(legacy.includes(`    ForwardAgent "${ONE_PASSWORD_SOCKET}"\n`));
  assert.ok(legacy.includes(`    IdentityAgent "${ONE_PASSWORD_SOCKET}"\n`));
  assert.ok(!legacy.includes("IdentityAgent none"));
  assert.equal(legacy.match(/IdentityAgent/g).length, 1);
});

test("settings written before host platforms existed parse and do not forward", (t) => {
  const old = settings();
  assert.equal(old.hosts[0].platform, undefined);
  assert.equal(validateSettings(old).hosts[0].platform, undefined);
  const config = forwardingConfig(t, { client: "darwin", omitPlatform: true });
  assert.ok(config.includes("    ForwardAgent no\n"));
  assert.ok(!config.includes(ONE_PASSWORD_SOCKET));
});

test("an unknown host platform is rejected", () => {
  const input = settings();
  input.hosts[0].platform = "windows";
  assert.throws(() => validateSettings(input), /Invalid host platform/);
});

test("settings built from the inventory carry each host's platform", (t) => {
  const model = scenario(t);
  const hosts = bootstrapFrom1Password("controller", model.run).hosts;
  assert.deepEqual(
    hosts.map((host) => host.platform),
    model.inventory.machines.map((machine) => machine.platform),
  );
});

test("a macOS client puts post-quantum key exchange first for every host", (t) => {
  const home = fixture(t);
  const configPath = join(home, ".ssh/config");
  writeFileSync(configPath, "Host *\n    ServerAliveInterval 30\n");
  applySettings(home, settings(), "darwin");
  const config = readFileSync(configPath, "utf8");
  const kex = "KexAlgorithms ^mlkem768x25519-sha256,sntrup761x25519-sha512";
  // Global only when it comes before the first Host line; ssh keeps the first
  // value, so it must also precede the preserved user config.
  assert.ok(config.indexOf(kex) < config.indexOf("\nHost "));
  assert.ok(config.startsWith(`# BEGIN chezmoi tailnet-ssh\n${kex}\n`));
  assert.equal(config.split(kex).length, 2);
  applySettings(home, settings(), "darwin");
  assert.equal(readFileSync(configPath, "utf8"), config);
});

test("Linux and Windows clients leave key exchange to OpenSSH's defaults", (t) => {
  for (const platform of ["linux", "win32"]) {
    const home = fixture(t);
    applySettings(home, settings(), platform);
    assert.ok(
      !readFileSync(join(home, ".ssh/config"), "utf8").includes(
        "KexAlgorithms",
      ),
    );
  }
});
