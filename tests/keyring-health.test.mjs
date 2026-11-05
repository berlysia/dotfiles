// Sources keyring_health.sh the way human.sh does, against a fake busctl.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const script = path.join(
  import.meta.dirname,
  "../home/dot_shell_common/keyring_health.sh",
);
const timeoutPath = spawnSync("sh", ["-c", "command -v timeout"], {
  encoding: "utf8",
}).stdout.trim();

const FAKE_BUSCTL = `#!/bin/sh
case "$FAKE_BUSCTL" in
  sleep) sleep 1; echo "b true" ;;
  true) echo "b true" ;;
  false) echo "b false" ;;
  timeout) echo "Failed to get property Locked on interface org.freedesktop.Secret.Collection: Connection timed out" >&2; exit 1 ;;
  noreply) echo "Call failed: org.freedesktop.DBus.Error.NoReply" >&2; exit 1 ;;
  service) echo "Failed to get property Locked: The name org.freedesktop.secrets was not provided by any .service files" >&2; exit 1 ;;
  object) echo "Failed to get property Locked: org.freedesktop.DBus.Error.UnknownObject" >&2; exit 1 ;;
esac
`;

let dir;
let withBusctl;
let withoutBusctl;
before(() => {
  dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "keyring-health-")),
  );
  withBusctl = path.join(dir, "with");
  withoutBusctl = path.join(dir, "without");
  for (const bin of [withBusctl, withoutBusctl]) {
    fs.mkdirSync(bin);
    fs.symlinkSync(timeoutPath, path.join(bin, "timeout"));
    for (const tool of ["sleep", "sh"]) {
      const real = spawnSync("sh", ["-c", `command -v ${tool}`], {
        encoding: "utf8",
      }).stdout.trim();
      fs.symlinkSync(real, path.join(bin, tool));
    }
  }
  fs.writeFileSync(path.join(withBusctl, "busctl"), FAKE_BUSCTL, {
    mode: 0o755,
  });
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(
  mode,
  { bin = withBusctl, limit = "0.2", bus = "unix:path=/nonexistent" } = {},
) {
  const probe = `. "${script}"; echo "leak=[\${_kr_limit-}\${_kr_out-}\${_kr_rc-}\${_kr_warn-}]"`;
  const started = Date.now();
  const result = spawnSync("/bin/sh", ["-c", probe], {
    env: {
      PATH: bin,
      HOME: dir,
      FAKE_BUSCTL: mode,
      KEYRING_HEALTH_TIMEOUT: limit,
      ...(bus ? { DBUS_SESSION_BUS_ADDRESS: bus } : {}),
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "leak=[]");
  return { stderr: result.stderr, ms: Date.now() - started };
}

const warnings = (stderr) =>
  stderr.split("\n").filter((l) => l.startsWith("warning:"));

describe(
  "keyring_health.sh",
  { skip: !timeoutPath && "timeout is not installed" },
  () => {
    it("warns once within the limit when the keyring does not answer", () => {
      const { stderr, ms } = run("sleep");
      assert.equal(warnings(stderr).length, 1);
      assert.ok(ms >= 150 && ms < 500, `took ${ms} ms`);
    });

    it("warns on a D-Bus timeout or no-reply error", () => {
      assert.equal(warnings(run("timeout").stderr).length, 1);
      assert.equal(warnings(run("noreply").stderr).length, 1);
    });

    for (const mode of ["true", "false", "service", "object"]) {
      it(`stays silent for ${mode}`, () => {
        assert.equal(run(mode).stderr, "");
      });
    }

    it("stays silent without busctl or without a session bus", () => {
      assert.equal(run("sleep", { bin: withoutBusctl }).stderr, "");
      assert.equal(run("sleep", { bus: "" }).stderr, "");
    });
  },
);
