import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  defaultOrgsPath,
  readOrgs,
} from "../home/dot_local/share/gh-auth/lib/orgs.ts";

test("reads and validates the locally used orgs", () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-orgs-")),
  );
  const file = path.join(root, "orgs.json");
  try {
    for (const orgs of [["dwango", "tskaigi"], [], ["x"]]) {
      fs.writeFileSync(file, JSON.stringify({ help: "ignored", orgs }));
      assert.deepEqual(readOrgs(file), { ok: true, orgs });
    }
    for (const value of [
      { orgs: null },
      { orgs: ["Dwango"] },
      { orgs: [""] },
      { orgs: "dwango" },
      [],
      "invalid json",
    ]) {
      fs.writeFileSync(
        file,
        typeof value === "string" ? value : JSON.stringify(value),
      );
      const result = readOrgs(file);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.ok(result.reason.includes(file));
        assert.ok(result.reason.includes('"orgs"'));
      }
    }
    fs.unlinkSync(file);
    const missing = readOrgs(file);
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.match(missing.reason, /ENOENT/);
      assert.ok(missing.reason.includes(file));
      assert.match(missing.reason, /chezmoi apply/);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("default path uses HOME and ignores XDG_CONFIG_HOME", () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-orgs-home-")),
  );
  const oldHome = process.env.HOME;
  const oldXdg = process.env.XDG_CONFIG_HOME;
  try {
    process.env.HOME = root;
    process.env.XDG_CONFIG_HOME = path.join(root, "other");
    assert.equal(
      defaultOrgsPath(),
      path.join(root, ".config/gh-auth/orgs.json"),
    );
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldXdg;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
