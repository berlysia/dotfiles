import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { spawnSync } from "node:child_process";
import {
  syncFrom1Password,
  bootstrapFrom1Password,
  checkConnections,
  fingerprint,
} from "../home/dot_local/bin/executable_tailnet-ssh.mts";
import { createTailnetFixture } from "./lib/tailnet-ssh-fixture.mjs";

const fx = createTailnetFixture();
after(() => fx.cleanup());
const {
  key,
  installTestKey,
  settings,
  fixture,
  scenario,
  authorize,
  identity,
  authorized,
} = fx;

test("an incorrect approval or changed inventory cannot apply an old plan", (t) => {
  const model = scenario(t, { rotation: true });
  const apply = authorize(model);
  assert.throws(
    () => syncFrom1Password(model.home, model.run, "0".repeat(64)),
    /Plan changed/,
  );
  model.inventory.machines[1].publicKey = key(8);
  installTestKey(model.homes[1], 8);
  model.inventory.machines[1].keyFingerprint = fingerprint(key(8));
  assert.throws(apply, /Plan changed/);
  assert.equal(model.uploads.length, 0);
  assert.deepEqual(model.homes.map(identity), model.initialKeys);
});

test("SSH configuration or known_hosts changes invalidate approval before any writes", (t) => {
  const model = scenario(t);
  const apply = authorize(model);
  writeFileSync(join(model.homes[1], ".ssh/config"), "# concurrent edit\n", {
    flag: "a",
  });
  assert.throws(apply, /Plan changed/);
  const applyAgain = authorize(model);
  writeFileSync(join(model.home, ".ssh/known_hosts"), "# changed trust\n");
  assert.throws(applyAgain, /Plan changed/);
  assert.equal(model.uploads.length, 0);
});

test("the remote installer rejects a change between preflight and installation", (t) => {
  const model = scenario(t, { rotation: true });
  const apply = authorize(model);
  model.beforeUpload = (target) => {
    writeFileSync(join(model.homes[target], ".ssh/config"), "# race\n", {
      flag: "a",
    });
  };
  assert.throws(apply, /configuration changed since the approved plan/);
  assert.deepEqual(model.homes.map(identity), model.initialKeys);
  assert.equal(authorized(model.home).includes(key(4)), false);
});

test("unregistered managed keys are removed, never retained or propagated during staging", (t) => {
  const model = scenario(t, { rotation: true });
  const path = join(model.homes[1], ".ssh/authorized_keys");
  writeFileSync(
    path,
    authorized(model.homes[1]).replace(
      "# END chezmoi tailnet-ssh",
      `${key(9)}\n# END chezmoi tailnet-ssh`,
    ),
  );
  const apply = authorize(model);
  model.unavailable.add(key(4));
  assert.throws(apply, /no offered key can authenticate/);
  for (const home of model.homes) {
    assert.ok(!authorized(home).includes(key(9)));
    assert.ok(authorized(home).includes(key(1)));
  }
  for (const { payload } of model.uploads)
    assert.ok(!payload.settings.authorizedKeys.includes(key(9)));
});

test("malformed markers on any receiver abort before local or remote updates", (t) => {
  const model = scenario(t, { rotation: true });
  writeFileSync(
    join(model.homes[1], ".ssh/authorized_keys"),
    `# BEGIN chezmoi tailnet-ssh\n${key(1)}\n`,
  );
  assert.throws(() => syncFrom1Password(model.home, model.run), /Malformed/);
  assert.equal(model.uploads.length, 0);
  assert.equal(identity(model.home), key(1));
});

test("bootstrap only emits keys registered and pinned in 1Password", (t) => {
  const model = scenario(t, { rotation: true });
  const input = bootstrapFrom1Password("receiver1", model.run);
  assert.equal(input.clientPublicKey, key(5));
  assert.deepEqual(
    new Set(input.authorizedKeys),
    new Set([key(4), key(1), key(5), key(2)]),
  );
  assert.throws(
    () => bootstrapFrom1Password("unknown", model.run),
    /not registered/,
  );
  assert.equal(model.uploads.length, 0);
});

test("outgoing access checks use only the selected local private key", (t) => {
  const model = scenario(t);
  const privateDir = join(model.home, ".config/tailnet-ssh");
  mkdirSync(privateDir, { recursive: true });
  const hosts = model.inventory.machines.map(({ name, hostname, user }) => ({
    name,
    hostname,
    user,
  }));
  writeFileSync(
    join(privateDir, "settings.json"),
    JSON.stringify({ ...settings(), hosts }),
  );
  checkConnections(model.home, model.run);
  assert.equal(model.probes.length, 2);
  model.unavailable.add(key(1));
  assert.throws(
    () => checkConnections(model.home, model.run),
    /no offered key can authenticate/,
  );
});

test("WSL agent starts without requiring pwsh.exe on PATH", (t) => {
  const home = fixture(t);
  const agent = join(home, "agent");
  writeFileSync(
    agent,
    '#!/bin/sh\n[ "$#" -eq 0 ] || exit 1\nprintf "%s\\n" "export SSH_AUTH_SOCK=default-agent-socket"\n',
    { mode: 0o700 },
  );
  const helper = new URL(
    "../home/dot_shell_common/wsl_ssh_agent.sh",
    import.meta.url,
  ).pathname;
  const result = spawnSync(
    "/bin/sh",
    [
      "-c",
      '. "$1"; initialize_wsl_ssh_agent "$2" && printf "%s" "$SSH_AUTH_SOCK"',
      "wsl-agent-test",
      helper,
      agent,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "default-agent-socket");
});

test("failed WSL agent startup reports the error and does not evaluate its output", (t) => {
  const home = fixture(t);
  const agent = join(home, "agent");
  writeFileSync(
    agent,
    '#!/bin/sh\nprintf "%s\\n" "export SSH_AUTH_SOCK=wrong-agent"\nexit 1\n',
    { mode: 0o700 },
  );
  const helper = new URL(
    "../home/dot_shell_common/wsl_ssh_agent.sh",
    import.meta.url,
  ).pathname;
  const result = spawnSync(
    "/bin/sh",
    [
      "-c",
      '. "$1"; original_agent=$SSH_AUTH_SOCK; initialize_wsl_ssh_agent "$2"; status=$?; [ "$SSH_AUTH_SOCK" = "$original_agent" ] || exit 99; exit "$status"',
      "wsl-agent-test",
      helper,
      agent,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /could not start/);
});
test("WSL forwarded agent probe accepts an empty agent and avoids probing the bridge", () => {
  const script = new URL(
    "../home/dot_shell_common/wsl_ssh_agent.sh",
    import.meta.url,
  ).pathname;
  const command = `. "$1"; wsl_forwarded_agent_available`;
  const forwarded = spawnSync("sh", ["-c", command, "sh", script], {
    encoding: "utf8",
    env: {
      ...process.env,
      SSH_CONNECTION: "remote",
      SSH_AUTH_SOCK: "/missing",
      SHELL_SSH_AGENT_BRIDGE: "",
    },
  });
  assert.notEqual(forwarded.status, 0);
  const bridge = spawnSync("sh", ["-c", command, "sh", script], {
    encoding: "utf8",
    env: {
      ...process.env,
      SSH_CONNECTION: "remote",
      SSH_AUTH_SOCK: "/bridge",
      SHELL_SSH_AGENT_BRIDGE: "/bridge",
    },
  });
  assert.notEqual(bridge.status, 0);
});
