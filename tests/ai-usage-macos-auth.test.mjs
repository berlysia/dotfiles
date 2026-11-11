import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  readAntigravityKeychain,
  readClaudeKeychain,
  readCursorDesktop,
} from "../home/dot_local/share/ai-usage/macos-auth.ts";

test("Claude reads OAuth from Keychain without exposing failed command output", () => {
  assert.equal(
    readClaudeKeychain(() => ({
      status: 0,
      stdout: JSON.stringify({ claudeAiOauth: { accessToken: "fixture" } }),
    })),
    "fixture",
  );
  assert.throws(
    () => readClaudeKeychain(() => ({ status: 1, stdout: "private fixture" })),
    /^Error: Claude Keychain credential unavailable$/,
  );
  assert.throws(
    () => readClaudeKeychain(() => ({ status: 0, stdout: "private fixture" })),
    /^Error: Invalid Claude Keychain credential$/,
  );
});

test("Cursor reads only its access token from the existing desktop database", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cursor-auth-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "state.vscdb");
  assert.equal(readCursorDesktop(file), undefined);
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
  db.prepare("INSERT INTO ItemTable VALUES (?,?)").run(
    "cursorAuth/accessToken",
    "fixture",
  );
  db.close();
  assert.equal(readCursorDesktop(file), "fixture");
});

test("Antigravity decodes the go-keyring envelope and does not expose malformed credentials", () => {
  const credential = {
    token: { access_token: "fixture", expiry: "2026-11-12T01:29:03+09:00" },
  };
  const encoded = `go-keyring-base64:${Buffer.from(JSON.stringify(credential)).toString("base64")}`;
  assert.deepEqual(
    readAntigravityKeychain(() => ({ status: 0, stdout: encoded })),
    credential,
  );
  assert.throws(
    () =>
      readAntigravityKeychain(() => ({ status: 0, stdout: "private fixture" })),
    /^Error: Invalid Antigravity Keychain credential$/,
  );
  assert.equal(
    readAntigravityKeychain(() => ({ status: 44, stdout: "" })),
    undefined,
  );
});
