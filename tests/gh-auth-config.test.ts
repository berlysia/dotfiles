import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_AGENT_LIFETIME_MINUTES,
  parseConfig,
  readConfig,
} from "../home/dot_local/share/gh-auth/lib/config.ts";

const shipped = path.join(
  import.meta.dirname,
  "../home/dot_config/gh-auth/config.json",
);

function base(overrides: Record<string, unknown> = {}) {
  return {
    agentLifetimeMinutes: 450,
    companyOrgs: ["dwango"],
    onePassword: { vault: "", orgOauthItem: "", defaultPatItem: "" },
    promptOnShellStart: false,
    ...overrides,
  };
}

test("the shipped config.json is valid and keeps the shell prompt off", () => {
  const result = readConfig(shipped);
  assert.ok(result.ok, result.ok ? "" : result.reason);
  assert.equal(result.config.agentLifetimeMinutes, 450);
  assert.equal(result.config.promptOnShellStart, false);
  assert.ok(result.config.companyOrgs.includes("tskaigi"));
});

test("7h30m passes and 7h50m (8h minus 10m) fails", () => {
  assert.equal(MAX_AGENT_LIFETIME_MINUTES, 470);
  assert.equal(parseConfig(base({ agentLifetimeMinutes: 450 })).ok, true);
  assert.equal(parseConfig(base({ agentLifetimeMinutes: 469 })).ok, true);
  assert.equal(parseConfig(base({ agentLifetimeMinutes: 470 })).ok, false);
  assert.equal(parseConfig(base({ agentLifetimeMinutes: 0 })).ok, false);
  assert.equal(parseConfig(base({ agentLifetimeMinutes: "450" })).ok, false);
});

test("rejects uppercase or empty org names and missing fields", () => {
  assert.equal(parseConfig(base({ companyOrgs: ["Dwango"] })).ok, false);
  assert.equal(parseConfig(base({ companyOrgs: [""] })).ok, false);
  assert.equal(parseConfig(base({ promptOnShellStart: "no" })).ok, false);
  assert.equal(parseConfig(base({ onePassword: {} })).ok, false);
  assert.equal(parseConfig([]).ok, false);
});

test("a missing or broken file is a failure, not a default", () => {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-auth-config-")),
  );
  try {
    assert.equal(readConfig(path.join(dir, "absent.json")).ok, false);
    const broken = path.join(dir, "broken.json");
    fs.writeFileSync(broken, "{");
    assert.equal(readConfig(broken).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
