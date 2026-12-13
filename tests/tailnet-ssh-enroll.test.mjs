import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { execFileSync } from "node:child_process";

import {
  enroll,
  fingerprint,
  generateLocalKey,
  trustHosts,
} from "../home/dot_local/bin/executable_tailnet-ssh.mts";
import {
  fx,
  key,
  fixture,
  sectionItemFromModel,
  registrationScenario,
} from "./lib/tailnet-ssh-register-key-support.mjs";

after(() => fx.cleanup());

const HOST_KEY = () => key(90);

// A fake 1Password item store that applies `op item edit` assignments, plus
// fakes for the Tailscale CLI and ssh-keyscan. ssh-keygen runs for real.
function world(t, { answer = "y", peers } = {}) {
  const model = registrationScenario(t);
  const home = fixture(t);
  let item = sectionItemFromModel(model);
  const edits = [];
  const output = [];
  const nodes = peers ?? [
    { DNSName: "controller.invalid.", TailscaleIPs: ["100.64.0.1"] },
    {
      DNSName: "receiver1.invalid.",
      TailscaleIPs: ["100.64.0.2", "fd7a:115c:a1e0::2"],
    },
  ];
  const scans = [];
  const apply = (base, assignments) => {
    const next = structuredClone(base);
    for (const assignment of assignments) {
      const match = /^(.*?)\.(.*?)\[text\]=(.*)$/.exec(assignment);
      assert.ok(match, assignment);
      const [, label, field, value] = match;
      let section = next.sections.find((entry) => entry.label === label);
      if (!section) {
        section = { id: `s${next.sections.length}`, label };
        next.sections.push(section);
      }
      next.fields.push({
        id: `${section.id}-${field}`,
        type: "STRING",
        label: field,
        value,
        section: { id: section.id, label },
      });
    }
    return next;
  };
  const run = (command, args, options) => {
    if (command === "op") {
      if (args[1] === "get") return JSON.stringify(item);
      if (args[1] === "list")
        return JSON.stringify([
          { id: item.id, title: "Tailnet SSH inventory" },
        ]);
      if (args[1] === "edit") {
        const assignments = args.filter((arg) => arg.includes("[text]="));
        if (args.includes("--dry-run"))
          return JSON.stringify(apply(item, assignments));
        edits.push(assignments);
        item = apply(item, assignments);
        return "";
      }
    }
    if (command === "tailscale") {
      return JSON.stringify({
        BackendState: "Running",
        Self: {
          DNSName: "new-host.example.ts.net.",
          TailscaleIPs: ["100.64.0.9"],
        },
        Peer: Object.fromEntries(
          nodes.map((node, index) => [`k${index}`, node]),
        ),
      });
    }
    if (command === "ssh-keyscan") {
      const address = args.at(-1);
      scans.push(address);
      return `# ${address}:22 SSH-2.0-OpenSSH\n${address} ${HOST_KEY()}\n`;
    }
    if (command === "ssh-keygen") return execFileSync(command, args, options);
    throw new Error(`unexpected command ${command}`);
  };
  const options = {
    stdinIsTTY: true,
    stdoutIsTTY: true,
    readConfirmation: () => answer,
    writeOutput: (text) => output.push(text),
    platform: "linux",
    localHostname: "New-Host.local",
    user: "fictional-user",
  };
  return {
    model,
    home,
    run,
    options,
    edits,
    output,
    scans,
    item: () => item,
    setItem: (value) => (item = value),
    knownHosts: () => readFileSync(join(home, ".ssh", "known_hosts"), "utf8"),
  };
}

test("enroll registers, imports and records host keys in one run", (t) => {
  const w = world(t);
  const machine = enroll(w.home, undefined, w.run, w.options);
  assert.equal(machine.name, "new-host");
  assert.equal(machine.hostname, "new-host.example.ts.net");
  assert.equal(machine.user, "fictional-user");
  assert.equal(w.edits.length, 1);
  assert.deepEqual(
    w.edits[0].map((assignment) => assignment.split(".")[0].split(" ")[0]),
    [...Array(4).fill("Key"), ...Array(7).fill("Host")],
  );
  const settings = JSON.parse(
    readFileSync(join(w.home, ".config/tailnet-ssh/settings.json"), "utf8"),
  );
  assert.equal(settings.localName, "new-host");
  assert.equal(settings.clientPublicKey, machine.key.publicKey);
  assert.deepEqual(w.knownHosts().trim().split("\n"), [
    `controller.invalid ${HOST_KEY()}`,
    `receiver1.invalid ${HOST_KEY()}`,
  ]);
  // IPv4 is preferred, and the new machine never scans itself.
  assert.deepEqual(w.scans, ["100.64.0.1", "100.64.0.2"]);
  const text = w.output.join("\n");
  assert.match(text, /Next steps/);
  assert.ok(text.includes(fingerprint(machine.key.publicKey)));
  assert.equal(
    existsSync(join(w.home, ".config/tailnet-ssh/enroll-key.pub")),
    false,
  );
});

test("a rerun after success changes nothing and keeps known host keys", (t) => {
  const w = world(t);
  const first = enroll(w.home, undefined, w.run, w.options);
  const before = w.knownHosts();
  const second = enroll(w.home, undefined, w.run, w.options);
  assert.equal(second.key.publicKey, first.key.publicKey);
  assert.equal(w.edits.length, 1);
  assert.equal(w.knownHosts(), before);
  assert.match(w.output.join("\n"), /already registered as new-host/);
  assert.throws(
    () => enroll(w.home, "other-name", w.run, w.options),
    /already registered as new-host/,
  );
});

test("a declined confirmation leaves 1Password unchanged and the rerun reuses the key", (t) => {
  const w = world(t, { answer: "n" });
  assert.throws(
    () => enroll(w.home, undefined, w.run, w.options),
    /1Password was not changed/,
  );
  assert.equal(w.edits.length, 0);
  const pending = readFileSync(
    join(w.home, ".config/tailnet-ssh/enroll-key.pub"),
    "utf8",
  ).trim();
  w.options.readConfirmation = () => "y";
  const machine = enroll(w.home, undefined, w.run, w.options);
  assert.equal(machine.key.publicKey, pending);
});

test("a key section left without its host gets only the host section", (t) => {
  const w = world(t);
  const local = generateLocalKey(w.home, execFileSync);
  const item = w.item();
  item.sections.push({ id: "left", label: "Key new-host leftover" });
  for (const [label, value] of Object.entries({
    type: "key",
    name: "new-host",
    publicKey: local.publicKey,
    keyFingerprint: local.keyFingerprint,
  }))
    item.fields.push({
      id: `left-${label}`,
      type: "STRING",
      label,
      value,
      section: { id: "left", label: "Key new-host leftover" },
    });
  w.setItem(item);
  const machine = enroll(w.home, undefined, w.run, w.options);
  assert.equal(machine.key.publicKey, local.publicKey);
  assert.equal(w.edits.length, 1);
  assert.ok(w.edits[0].every((assignment) => assignment.startsWith("Host ")));
  assert.match(w.output.join("\n"), /adding only its host/);
});

test("a registered key whose private key is elsewhere stops before any change", (t) => {
  const w = world(t);
  const other = key(91);
  const item = w.item();
  item.sections.push({ id: "left", label: "Key new-host leftover" });
  for (const [label, value] of Object.entries({
    type: "key",
    name: "new-host",
    publicKey: other,
    keyFingerprint: fingerprint(other),
  }))
    item.fields.push({
      id: `left-${label}`,
      type: "STRING",
      label,
      value,
      section: { id: "left", label: "Key new-host leftover" },
    });
  w.setItem(item);
  assert.throws(
    () => enroll(w.home, undefined, w.run, w.options),
    /private key is not on this computer/,
  );
  assert.equal(w.edits.length, 0);
});

test("Windows is sent to the source-only steps", (t) => {
  const w = world(t);
  assert.throws(
    () => enroll(w.home, undefined, w.run, { ...w.options, platform: "win32" }),
    /source-only/,
  );
});

test("trust-hosts needs exactly one Tailscale peer and reports the rest", (t) => {
  const w = world(t, {
    peers: [{ DNSName: "controller.invalid.", TailscaleIPs: ["192.168.0.4"] }],
  });
  const hosts = w.model.inventory.machines.map(({ name, hostname, user }) => ({
    name,
    hostname,
    user,
  }));
  assert.throws(
    () => trustHosts(w.home, hosts, w.run, (text) => w.output.push(text)),
    (error) =>
      /controller: no Tailscale address/.test(error.message) &&
      /receiver1: no tailnet peers match/.test(error.message),
  );
  assert.deepEqual(w.scans, []);
});
