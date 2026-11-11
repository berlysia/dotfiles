import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  keyId,
  parseAgentListing,
  parseKeyLine,
  parseKeyList,
  parseSigningKeyValue,
} from "../home/dot_local/share/ssh-route/lib/keys.ts";

const routeLib = resolve("home/dot_local/share/ssh-route/lib/route.sh");

const A =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1";
const B =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB2";
const SK =
  "sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIA";

test("a template with comments only holds no public keys", () => {
  const r = parseKeyList("# one public key per line\n\n# more help\n");
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /no public keys/);
});

test("two lines that differ only in the comment are one key", () => {
  const r = parseKeyList(`${A} first\n${A} second\n${B}\n`);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.deepEqual(r.value.map(keyId), [
      A.replace(/ +/, " "),
      B.replace(/ +/, " "),
    ]);
    assert.equal(r.value[0]?.comment, "first");
  }
});

test("blank lines and # lines are skipped", () => {
  const r = parseKeyList(`\n# note\n   \n${A}\n`);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value.length, 1);
});

test("a line with an option in front is an error naming the line", () => {
  const r = parseKeyList(`${A}\ncommand="x" ${A}\n`);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /line 2/);
});

test("an option word that is not a key type followed by a key type is an error", () => {
  const r = parseKeyList(`restrict ${A}\n`);
  assert.equal(r.ok, false);
});

test("a line with a type only is an error", () => {
  const r = parseKeyList("ssh-ed25519\n");
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /line 1/);
});

test("a hardware key type is read as one key without listing the types", () => {
  const r = parseKeyList(`${SK} token-comment\n`);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.value.length, 1);
    assert.equal(r.value[0]?.type, "sk-ssh-ed25519@openssh.com");
    assert.equal(r.value[0]?.comment, "token-comment");
  }
});

test("a comment may hold spaces", () => {
  assert.equal(parseKeyLine(`${A} my laptop key`)?.comment, "my laptop key");
});

test("ssh-add -L output is read as a key list", () => {
  assert.deepEqual(parseAgentListing(`${A} c1\n${B} c2\n`).map(keyId), [
    keyId(parseKeyLine(A)!),
    keyId(parseKeyLine(B)!),
  ]);
});

test("a signing key value is a key, key:: plus a key, or a file", () => {
  const files = new Map([
    ["/h/k.pub", `${A} file-comment\n`],
    ["/h/priv", "-----BEGIN OPENSSH PRIVATE KEY-----\n"],
    ["/h/priv.pub", `${B}\n`],
  ]);
  const read = (p: string) => files.get(p) ?? null;
  const id = (v: string) => {
    const r = parseSigningKeyValue(v, "/h", read);
    return r ? keyId(r) : null;
  };
  const a = keyId(parseKeyLine(A)!);
  assert.equal(id(A), a);
  assert.equal(id(`key::${A}`), a);
  assert.equal(id("~/k.pub"), a);
  assert.equal(id("/h/k.pub"), a);
  assert.equal(id("/h/priv"), keyId(parseKeyLine(B)!));
  assert.equal(id("abc"), null);
  assert.equal(id("/h/missing"), null);
  assert.equal(id("key::abc"), null);
});

// The deployed route.sh decides authentication by the same list; the two
// readers must agree on which keys are listed.
test("route.sh and keys.ts agree on which keys the list holds", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ssh-route-keys-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const list = [
    "# header",
    "",
    `${A} commented`,
    `${A} same-key-other-comment`,
    `${SK} hardware`,
    "",
  ].join("\n");
  writeFileSync(join(dir, "keys"), list);
  const parsed = parseKeyList(list);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const listed = new Set(parsed.value.map(keyId));
  const C =
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC3";
  for (const probe of [`${A} other`, A, SK, B, C, `${SK}x`]) {
    const script = `. "$1"; route_listing=$2; route_listing_set=1; route_agent_holds_listed_key`;
    const r = spawnSync("bash", ["-c", script, "bash", routeLib, probe], {
      env: { ...process.env, SSH_ROUTE_KEYS: join(dir, "keys") },
      encoding: "utf8",
    });
    const key = parseKeyLine(probe);
    assert.equal(
      r.status === 0,
      key !== null && listed.has(keyId(key)),
      `probe ${probe}`,
    );
  }
});
