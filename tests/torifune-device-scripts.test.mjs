// The torifune enable and restart scripts, run against fake launchctl, systemctl and node.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  opts,
  ENABLE,
  RESTART,
  SETUP_SERVICE_ONLY,
  env,
  data,
  render,
  withHome,
  expectedId,
} from "./lib/torifune-device.mjs";

// ---- enable script against fake CLIs ---------------------------------------------

const UTILS = [
  "sh",
  "bash",
  "mktemp",
  "rm",
  "mkdir",
  "chmod",
  "sleep",
  "cat",
  "printf",
  "id",
  "dirname",
  "date",
  "grep",
  "sed",
  "tr",
  "head",
  "env",
  "uname",
  "test",
  "[",
];

// One set of fake executables for the whole file: macOS checks every newly written executable on
// its first exec (about 100 ms each), so per-test copies made each script run slow. The fakes read
// their behaviour from files in the script's HOME and log there.
const shared = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "tfdev-bin-")),
);
test.after(() => fs.rmSync(shared, { recursive: true, force: true }));
const sharedBin = path.join(shared, "bin");
fs.mkdirSync(sharedBin);
for (const util of UTILS) {
  for (const dir of ["/bin", "/usr/bin"]) {
    const target = path.join(dir, util);
    if (fs.existsSync(target) && !fs.existsSync(path.join(sharedBin, util)))
      fs.symlinkSync(target, path.join(sharedBin, util));
  }
}
for (const manager of ["launchctl", "systemctl"]) {
  fs.writeFileSync(
    path.join(sharedBin, manager),
    `#!/bin/sh
printf '%s %s\\n' ${manager} "$*" >> "$HOME/calls.log"
case "$*" in
  print\\ *|"--user is-enabled"*) [ -f "$HOME/registered" ] ;;
  *) exit 0 ;;
esac
`,
    { mode: 0o755 },
  );
}
// Stands in for node running torifune.ts: logs argv and stdin, answers per $HOME/fake-status and
// $HOME/fake-register. A failure is exit 1 with one JSON line on stderr, as device-command.ts does.
const sharedNode = path.join(shared, "node");
fs.writeFileSync(
  sharedNode,
  `#!/bin/sh
shift
input=""
case "$3" in register|update) input=$(cat) ;; esac
printf '%s|%s\\n' "$*" "$input" >> "$HOME/node.log"
case "$1 $2" in
  "device status") [ "$(cat "$HOME/fake-status")" = ok ] && echo '{"deviceId":"x"}' ;;
  "device adapter")
    if [ "$3" = register ]; then
      case "$(cat "$HOME/fake-register")" in
        conflict) echo '{"ok":false,"error":{"code":"conflict","message":"registrationId belongs to a different adapter"}}' >&2; exit 1 ;;
        disabled) echo '{"id":"x","enabled":false}' ;;
        *) echo '{"id":"x","enabled":true}' ;;
      esac
    else
      echo '{"id":"x"}'
    fi ;;
esac
`,
  { mode: 0o755 },
);

function writeBashEnv(root, body) {
  const file = path.join(root, "bash_env.sh");
  fs.writeFileSync(file, body);
  return file;
}

function runScript(
  file,
  root,
  d,
  {
    harnesses = ["claude", "codex", "agy"],
    status = "ok",
    register = "created",
    waitSeconds = "1",
    bashEnv = null,
  } = {},
) {
  const script = render(file, root, d);
  const local = path.join(root, ".local/bin");
  fs.mkdirSync(local, { recursive: true });
  // Only looked up with type -P, never run, so fresh files cost nothing here.
  for (const h of harnesses)
    fs.writeFileSync(path.join(local, h), "#!/bin/sh\necho 1.0.0\n", {
      mode: 0o755,
    });
  const node = path.join(
    root,
    ".local/share/mise/installs/node/global/bin/node",
  );
  fs.rmSync(node, { force: true });
  fs.symlinkSync(sharedNode, node);
  fs.writeFileSync(path.join(root, "fake-status"), status);
  fs.writeFileSync(path.join(root, "fake-register"), register);
  const scriptPath = path.join(root, "script.sh");
  fs.writeFileSync(scriptPath, script);
  const started = Date.now();
  const result = spawnSync(path.join(sharedBin, "bash"), [scriptPath], {
    encoding: "utf8",
    env: {
      ...env(root),
      PATH: `${local}:${sharedBin}`,
      TORIFUNE_ENABLE_WAIT_SECONDS: waitSeconds,
      TORIFUNE_ENABLE_WAIT_INTERVAL: "0.1",
      ...(bashEnv ? { BASH_ENV: writeBashEnv(root, bashEnv) } : {}),
    },
  });
  const read = (f) =>
    fs.existsSync(f)
      ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean)
      : [];
  return {
    ...result,
    ms: Date.now() - started,
    calls: read(path.join(root, "calls.log")),
    nodeCalls: read(path.join(root, "node.log")),
  };
}

test(
  "enable registers the three adapters with their registration IDs",
  opts,
  () =>
    withHome({}, (root) => {
      const r = runScript(ENABLE, root, data("darwin"));
      assert.equal(r.status, 0, r.stderr);
      const registers = r.nodeCalls.filter((c) =>
        c.startsWith("device adapter register"),
      );
      assert.equal(registers.length, 3, r.nodeCalls.join("\n"));
      for (const kind of ["claude", "codex", "agy"]) {
        const call = registers.find((c) => c.includes(`"kind":"${kind}"`));
        assert.ok(call, kind);
        const body = JSON.parse(call.split("|")[1]);
        assert.equal(body.registrationId, expectedId(kind));
        assert.equal(body.enabled, true);
        assert.ok(path.isAbsolute(body.executable));
      }
      assert.ok(
        !r.nodeCalls.some((c) => c.startsWith("device adapter update")),
      );
    }),
);

test(
  "enable registers adapters without touching a service that torifune setup owns",
  opts,
  () => {
    for (const osName of ["darwin", "linux"])
      withHome({ setup: SETUP_SERVICE_ONLY }, (root) => {
        const r = runScript(ENABLE, root, data(osName));
        assert.equal(r.status, 0, r.stderr);
        assert.deepEqual(r.calls, [], osName);
        assert.equal(
          r.nodeCalls.filter((c) => c.startsWith("device adapter register"))
            .length,
          3,
          osName,
        );
      });
  },
);

test("enable updates the executable on conflict and says so", opts, () =>
  withHome({}, (root) => {
    const r = runScript(ENABLE, root, data("darwin"), { register: "conflict" });
    assert.equal(r.status, 0, r.stderr);
    const update = r.nodeCalls.find((c) =>
      c.startsWith(`device adapter update ${expectedId("claude")}`),
    );
    assert.ok(update, r.nodeCalls.join("\n"));
    const body = JSON.parse(update.split("|")[1]);
    assert.deepEqual(Object.keys(body), ["executable"]);
    assert.match(r.stderr, /^\[torifune\] adapter claude: .* -> \S+$/m);
  }),
);

test(
  "enable registers the file on PATH when a shell function shadows the harness",
  opts,
  () =>
    withHome({}, (root) => {
      // A non-interactive bash still reads BASH_ENV, which may wrap the harness in a function.
      const r = runScript(ENABLE, root, data("darwin"), {
        bashEnv: 'claude() { command claude "$@"; }\n',
      });
      assert.equal(r.status, 0, r.stderr);
      const call = r.nodeCalls.find(
        (c) =>
          c.startsWith("device adapter register") &&
          c.includes('"kind":"claude"'),
      );
      assert.ok(call, r.nodeCalls.join("\n"));
      assert.equal(
        JSON.parse(call.split("|")[1]).executable,
        path.join(root, ".local/bin/claude"),
      );
    }),
);

test("enable skips a harness that exists only as a shell function", opts, () =>
  withHome({}, (root) => {
    const r = runScript(ENABLE, root, data("darwin"), {
      harnesses: ["codex", "agy"],
      bashEnv: "claude() { :; }\n",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(
      !r.nodeCalls.some((c) => c.includes('"kind":"claude"')),
      r.nodeCalls.join("\n"),
    );
    assert.match(
      r.stderr,
      /^\[torifune\] adapter claude: claude is not on PATH; skipped$/m,
    );
  }),
);

test("enable leaves a disabled adapter disabled", opts, () =>
  withHome({}, (root) => {
    const r = runScript(ENABLE, root, data("darwin"), { register: "disabled" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.nodeCalls.some((c) => c.startsWith("device adapter update")));
  }),
);

test("enable skips a harness that is not installed", opts, () =>
  withHome({}, (root) => {
    const r = runScript(ENABLE, root, data("darwin"), {
      harnesses: ["claude", "codex"],
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      r.nodeCalls.filter((c) => c.startsWith("device adapter register")).length,
      2,
    );
    assert.equal(
      r.stderr
        .split("\n")
        .filter((l) => l.startsWith("[torifune]") && l.includes("agy")).length,
      1,
    );
  }),
);

test("enable gives up on a silent daemon within the wait bound", opts, () =>
  withHome({}, (root) => {
    const r = runScript(ENABLE, root, data("darwin"), { status: "fail" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.ms >= 1000 && r.ms < 2500, `${r.ms} ms`);
    assert.ok(!r.nodeCalls.some((c) => c.startsWith("device adapter")));
    assert.match(r.stderr, /^\[torifune\] /m);
  }),
);

test("enable tightens an existing device home to 0700", opts, () =>
  withHome({ deviceHomeMode: 0o755 }, (root) => {
    const r = runScript(ENABLE, root, data("darwin"));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      fs.statSync(path.join(root, ".local/state/torifune/device")).mode & 0o777,
      0o700,
    );
  }),
);

// ---- restart script --------------------------------------------------------------

test("restart carries the rendered service hash", opts, () =>
  withHome({}, (root) => {
    const a = render(RESTART, root, data("darwin"));
    const b = render(RESTART, root, data("darwin", { mac_role: "server" }));
    assert.match(a, /[0-9a-f]{64}/);
    assert.notEqual(a.match(/[0-9a-f]{64}/)[0], b.match(/[0-9a-f]{64}/)[0]);
  }),
);

test(
  "restart reloads a registered service and leaves an unregistered one",
  opts,
  () => {
    for (const [osName, expected] of [
      ["darwin", ["launchctl bootout", "launchctl bootstrap"]],
      ["linux", ["systemctl --user daemon-reload", "systemctl --user restart"]],
    ]) {
      withHome({}, (root) => {
        fs.writeFileSync(path.join(root, "registered"), "");
        const r = runScript(RESTART, root, data(osName));
        assert.equal(r.status, 0, r.stderr);
        const acted = r.calls.filter((c) =>
          expected.some((e) => c.startsWith(e)),
        );
        assert.deepEqual(
          acted.map((c) => expected.find((e) => c.startsWith(e))),
          expected,
          `${osName}: ${r.calls.join("\n")}`,
        );
      });
      withHome({}, (root) => {
        const r = runScript(RESTART, root, data(osName));
        assert.equal(r.status, 0, r.stderr);
        assert.ok(
          !r.calls.some((c) => expected.some((e) => c.startsWith(e))),
          r.calls.join("\n"),
        );
      });
    }
  },
);
