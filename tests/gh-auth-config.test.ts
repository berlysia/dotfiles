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

test("ghtknPassphraseItem is optional: missing means empty, empty passes", () => {
  const missing = parseConfig(base());
  assert.ok(missing.ok);
  assert.equal(missing.config.onePassword.ghtknPassphraseItem, "");
  const empty = parseConfig(
    base({
      onePassword: {
        vault: "",
        orgOauthItem: "",
        defaultPatItem: "",
        ghtknPassphraseItem: "",
      },
    }),
  );
  assert.ok(empty.ok);
  const set = parseConfig(
    base({
      onePassword: {
        vault: "v",
        orgOauthItem: "",
        defaultPatItem: "",
        ghtknPassphraseItem: "abc123",
      },
    }),
  );
  assert.ok(set.ok);
  assert.equal(set.config.onePassword.ghtknPassphraseItem, "abc123");
});

test("a non-string ghtknPassphraseItem is a failure that names the key", () => {
  for (const bad of [1, true, ["x"], {}]) {
    const result = parseConfig(
      base({
        onePassword: {
          vault: "",
          orgOauthItem: "",
          defaultPatItem: "",
          ghtknPassphraseItem: bad,
        },
      }),
    );
    assert.equal(result.ok, false, JSON.stringify(bad));
    assert.match(result.ok ? "" : result.reason, /ghtknPassphraseItem/);
  }
});

// config.ts coalesces with `??`, so an explicit null is read as "missing".
test("a null ghtknPassphraseItem is a failure, like any non-string", {}, () => {
  const result = parseConfig(
    base({
      onePassword: {
        vault: "",
        orgOauthItem: "",
        defaultPatItem: "",
        ghtknPassphraseItem: null,
      },
    }),
  );
  assert.equal(result.ok, false);
});

test("the three older onePassword keys stay required", () => {
  for (const key of ["vault", "orgOauthItem", "defaultPatItem"]) {
    const onePassword: Record<string, unknown> = {
      vault: "",
      orgOauthItem: "",
      defaultPatItem: "",
      ghtknPassphraseItem: "",
    };
    delete onePassword[key];
    assert.equal(parseConfig(base({ onePassword })).ok, false, key);
  }
});

test("the shipped config.json carries ghtknPassphraseItem as a string", () => {
  const result = readConfig(shipped);
  assert.ok(result.ok);
  assert.equal(typeof result.config.onePassword.ghtknPassphraseItem, "string");
});
