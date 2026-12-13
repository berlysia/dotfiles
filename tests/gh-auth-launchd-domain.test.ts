// The launchd domain of the gh credential agents on macOS: "user" on private
// Macs, "gui" elsewhere. chezmoi renders the one value; everything here reads it.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { callMain, launchdJob } from "./gh-auth-direct.mjs";
import { main as unlockMine } from "../home/dot_local/share/gh-auth/ghtkn-unlock.ts";
import { main as unlockOrg } from "../home/dot_local/share/gh-auth/unlock-org.ts";
import {
  agentName,
  agentRecovery,
  readLaunchdDomain,
  restartAgent,
  type CommandResult,
} from "../home/dot_local/share/gh-auth/lib/platform.ts";
import { readRuntimeCap } from "../home/dot_local/share/gh-auth/lib/runtime-cap.ts";
import {
  OnePassword,
  opNotice,
  resolveOpCommand,
} from "../home/dot_local/share/gh-auth/lib/onepassword.ts";

const LABEL = "com.berlysia.gh-auth.org-agent";
const GUI = `gui/501/${LABEL}`;
const USER = `user/501/${LABEL}`;
const PLIST = `/home/test/Library/LaunchAgents/${LABEL}.plist`;

function tempHome(t: TestContext, domain?: string): string {
  const home = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-auth-domain-")),
  );
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".config/gh-auth"), { recursive: true });
  if (domain !== undefined)
    fs.writeFileSync(path.join(home, ".config/gh-auth/launchd-domain"), domain);
  return home;
}

// Answers each launchctl call from a per-command queue; the last answer
// repeats. The clock moves only when the code sleeps.
function launchd(answers: Record<string, (number | "timeout")[]>) {
  const calls: string[] = [];
  let clock = 0;
  const options = {
    platform: "darwin" as const,
    domain: "user" as const,
    env: { HOME: "/home/test" },
    uid: 501,
    now: () => clock,
    sleep: (ms: number) => {
      clock += ms;
    },
    run: (file: string, args: string[]): CommandResult => {
      assert.equal(file, "launchctl");
      const call = args.join(" ");
      calls.push(call);
      const queue = answers[call];
      assert.ok(queue, `unexpected call: launchctl ${call}`);
      const answer = queue.length > 1 ? queue.shift() : queue[0];
      return answer === "timeout"
        ? { status: null, stdout: "", timedOut: true }
        : { status: answer ?? null, stdout: "" };
    },
  };
  return { calls, options, elapsed: () => clock };
}

test("the domain file holds exactly gui or user; anything else is an error", (t) => {
  assert.equal(readLaunchdDomain({ HOME: tempHome(t, "gui\n") }), "gui");
  assert.equal(readLaunchdDomain({ HOME: tempHome(t, "user\n") }), "user");
  for (const bad of [undefined, "", "\n", "true\n", "User\n", "user gui\n"])
    assert.throws(
      () => readLaunchdDomain({ HOME: tempHome(t, bad) }),
      /launchd-domain.*chezmoi apply/,
      String(bad),
    );
  assert.throws(() => readLaunchdDomain({}), /HOME is not set/);
});

test("gui domain restarts with the one kickstart it always used", () => {
  const f = launchd({ [`kickstart -k ${GUI}`]: [0] });
  assert.deepEqual(restartAgent("org", { ...f.options, domain: "gui" }), {
    ok: true,
  });
  assert.deepEqual(f.calls, [`kickstart -k ${GUI}`]);
  const failed = launchd({ [`kickstart -k ${GUI}`]: [113] });
  assert.deepEqual(restartAgent("org", { ...failed.options, domain: "gui" }), {
    ok: false,
    reason: "could not restart gh-org-agent.service",
  });
});

test("user domain: an unregistered agent is bootstrapped and not kicked", () => {
  for (const gui of [113, 125]) {
    const f = launchd({
      [`print ${GUI}`]: [gui],
      [`print ${USER}`]: [113],
      [`bootstrap user/501 ${PLIST}`]: [0],
    });
    assert.deepEqual(restartAgent("org", f.options), { ok: true });
    assert.deepEqual(f.calls, [
      `print ${GUI}`,
      `print ${USER}`,
      `bootstrap user/501 ${PLIST}`,
    ]);
  }
});

test("user domain: a registered agent is only kicked", () => {
  const f = launchd({
    [`print ${GUI}`]: [113],
    [`print ${USER}`]: [0],
    [`kickstart -k ${USER}`]: [0],
  });
  assert.deepEqual(restartAgent("org", f.options), { ok: true });
  assert.deepEqual(f.calls, [
    `print ${GUI}`,
    `print ${USER}`,
    `kickstart -k ${USER}`,
  ]);
});

test("user domain: an old gui job is gone before the user job starts", () => {
  const f = launchd({
    [`print ${GUI}`]: [0, 0, 0, 113],
    [`bootout ${GUI}`]: [0],
    [`print ${USER}`]: [113],
    [`bootstrap user/501 ${PLIST}`]: [0],
  });
  assert.deepEqual(restartAgent("org", f.options), { ok: true });
  assert.deepEqual(f.calls, [
    `print ${GUI}`,
    `bootout ${GUI}`,
    `print ${GUI}`,
    `print ${GUI}`,
    `print ${GUI}`,
    `print ${USER}`,
    `bootstrap user/501 ${PLIST}`,
  ]);
});

test("user domain: a gui job that stays loaded blocks the user job", () => {
  const f = launchd({ [`print ${GUI}`]: [0], [`bootout ${GUI}`]: [0] });
  const result = restartAgent("org", f.options);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /gui\/501.*still loaded/);
  assert.ok(f.elapsed() >= 35_000 && f.elapsed() < 40_000);
  assert.equal(
    f.calls.some((call) => call.includes("user/501")),
    false,
  );
});

test("user domain: an unclear launchctl answer stops the restart", () => {
  for (const answer of [1, "timeout"] as const) {
    const gui = launchd({ [`print ${GUI}`]: [answer] });
    assert.equal(restartAgent("org", gui.options).ok, false);
    assert.deepEqual(gui.calls, [`print ${GUI}`]);
    const user = launchd({
      [`print ${GUI}`]: [113],
      [`print ${USER}`]: [answer],
    });
    assert.equal(restartAgent("org", user.options).ok, false);
    assert.equal(user.calls.length, 2);
  }
});

test("user domain: losing the bootstrap race to chezmoi apply still restarts", () => {
  const f = launchd({
    [`print ${GUI}`]: [113],
    [`print ${USER}`]: [113, 0],
    [`bootstrap user/501 ${PLIST}`]: [5],
    [`kickstart -k ${USER}`]: [0],
  });
  assert.deepEqual(restartAgent("org", f.options), { ok: true });
  assert.equal(f.calls.at(-1), `kickstart -k ${USER}`);
});

test("user domain: failures name the launchd label and exit code", () => {
  const bootstrap = launchd({
    [`print ${GUI}`]: [125],
    [`print ${USER}`]: [113],
    [`bootstrap user/501 ${PLIST}`]: [5],
  });
  const kick = launchd({
    [`print ${GUI}`]: [125],
    [`print ${USER}`]: [0],
    [`kickstart -k ${USER}`]: [3],
  });
  for (const [f, verb, code] of [
    [bootstrap, "bootstrap", 5],
    [kick, "restart", 3],
  ] as const) {
    const result = restartAgent("org", f.options);
    assert.equal(result.ok, false);
    if (result.ok) continue;
    assert.ok(result.reason.includes(`could not ${verb} ${LABEL}`));
    assert.ok(result.reason.includes(`launchctl exit ${code}`));
    assert.doesNotMatch(result.reason, /\.service/);
  }
});

test("the cap check prints the job in the domain it runs in", () => {
  for (const domain of ["gui", "user"] as const) {
    const target = `${domain}/501/${LABEL}`;
    const f = launchd({ [`print ${target}`]: [113] });
    const result = readRuntimeCap("org", 450, { ...f.options, domain });
    assert.equal(result.ok, false);
    if (result.ok) continue;
    assert.ok(result.reason.includes(`launchctl print ${target}`));
    assert.equal(
      result.reason.includes("gh-org-agent.service"),
      domain === "gui",
    );
  }
});

test("a bad domain file stops restart and cap check without launchctl", (t) => {
  const f = launchd({});
  const options = {
    ...f.options,
    domain: undefined,
    env: { HOME: tempHome(t, "typo\n") },
  };
  for (const result of [
    restartAgent("org", options),
    readRuntimeCap("org", 450, options),
  ]) {
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /launchd-domain/);
  }
  assert.deepEqual(f.calls, []);
});

test("names and recovery steps follow the domain; Linux never reads it", (t) => {
  const recovery = (platform: NodeJS.Platform, domain?: string) =>
    agentRecovery("org", "start", "keys gh unlock org", platform, {
      HOME: tempHome(t, domain),
    });
  assert.equal(
    recovery("darwin", "gui\n"),
    `launchctl kickstart -k gui/$(id -u)/${LABEL}, then keys gh unlock org`,
  );
  assert.equal(recovery("darwin", "user\n"), "keys gh unlock org");
  assert.equal(recovery("darwin"), "chezmoi apply, then keys gh unlock org");
  for (const domain of [undefined, "user\n", "typo\n"])
    assert.equal(
      recovery("linux", domain),
      "systemctl --user start gh-org-agent, then keys gh unlock org",
    );
  assert.equal(agentName("org", { platform: "darwin", domain: "user" }), LABEL);
  assert.equal(
    agentName("org", { platform: "darwin", domain: "gui" }),
    "gh-org-agent.service",
  );
  assert.equal(
    agentName("org", { platform: "linux", domain: "user" }),
    "gh-org-agent.service",
  );
});

test("terminal sign-in chooses op without probing op.exe or Herdr", () => {
  const never = () => {
    throw new Error("must not be probed");
  };
  const herdr = { HERDR_ENV: "1", PATH: "/nonexistent" };
  const choice = resolveOpCommand(
    herdr,
    never,
    never,
    "GH_AUTH_OP",
    "terminal",
  );
  assert.deepEqual(choice, { ok: true, value: "op" });
  assert.equal(
    opNotice("op", "darwin"),
    "gh-auth: using op: 1Password master password in this terminal",
  );
  const asked = resolveOpCommand(
    { GH_AUTH_OP: "op" },
    never,
    () => true,
    "GH_AUTH_OP",
    "terminal",
  );
  assert.equal(asked.ok && asked.value, "op");
  for (const wanted of ["op.exe", "1password"]) {
    const bad = resolveOpCommand(
      { GH_AUTH_OP: wanted },
      never,
      never,
      "GH_AUTH_OP",
      "terminal",
    );
    assert.deepEqual(bad, {
      ok: false,
      reason: 'GH_AUTH_OP must be "op" on this machine',
    });
  }
});

type OpCall = { args: string[]; biometric: string | undefined };

async function withFakeOp(
  t: TestContext,
  terminalSignIn: boolean | undefined,
  accounts: string,
  account: string | undefined,
  body: (op: OnePassword) => void,
  signIn = true,
): Promise<OpCall[]> {
  const calls: OpCall[] = [];
  const home = tempHome(t);
  if (account)
    fs.writeFileSync(
      path.join(home, ".config/gh-auth/orgs.json"),
      JSON.stringify({ onePasswordAccount: account }),
    );
  await callMain(
    async () =>
      body(
        new OnePassword(
          "op",
          terminalSignIn === undefined ? {} : { terminalSignIn },
        ),
      ),
    {
      env: { HOME: home },
      run(
        file: string,
        args: string[],
        options: { env?: Record<string, string> },
      ) {
        assert.equal(file, "op");
        const env = options.env ?? {};
        calls.push({ args, biometric: env.OP_BIOMETRIC_UNLOCK_ENABLED });
        if (args[0] === "account") return { status: 0, stdout: accounts };
        if (args[0] === "whoami")
          return { status: env.OP_SESSION_x === "s" ? 0 : 1 };
        if (args[0] === "signin")
          return signIn
            ? { status: 0, stdout: 'export OP_SESSION_x="s"' }
            : { status: 1 };
        return { status: 0, stdout: "{}" };
      },
    },
  );
  return calls;
}

test("terminal sign-in turns the app integration off for every op call only", async (t) => {
  const one = '[{"url":"my.1password.com"}]';
  for (const [terminalSignIn, expected] of [
    [true, "false"],
    [false, undefined],
    [undefined, undefined],
  ] as const) {
    const calls = await withFakeOp(t, terminalSignIn, one, undefined, (op) => {
      assert.equal(op.ensureSignedIn().ok, true);
      assert.equal(op.getItem("v", "i").ok, true);
      assert.equal(process.env.OP_BIOMETRIC_UNLOCK_ENABLED, undefined);
    });
    assert.deepEqual(
      calls.map((call) => call.args[0]),
      ["account", "whoami", "signin", "item"],
    );
    for (const call of calls) assert.equal(call.biometric, expected);
  }
});

test("no account: terminal sign-in says how to add one, configured or not", async (t) => {
  for (const account of [undefined, "my.1password.com"]) {
    await withFakeOp(
      t,
      true,
      "[]",
      account,
      (op) => {
        const result = op.ensureSignedIn();
        assert.equal(result.ok, false);
        if (result.ok) return;
        assert.match(
          result.reason,
          /OP_BIOMETRIC_UNLOCK_ENABLED=false op account add/,
        );
        assert.doesNotMatch(result.reason, /op\.exe|onePasswordAccount/);
      },
      false,
    );
  }
  await withFakeOp(t, undefined, "[]", undefined, (op) => {
    const result = op.ensureSignedIn();
    assert.ok(!result.ok && /could not select/.test(result.reason));
  });
});

for (const [name, main] of [
  ["mine", unlockMine],
  ["org", unlockOrg],
] as const) {
  test(`unlock ${name} on macOS stops before any secret when the domain is bad`, async (t) => {
    for (const domain of [undefined, "typo\n"]) {
      const home = tempHome(t, domain);
      fs.writeFileSync(
        path.join(home, ".config/gh-auth/config.json"),
        JSON.stringify({
          agentLifetimeMinutes: 450,
          onePassword: { vault: "v", orgOauthItem: "o", defaultPatItem: "p" },
          promptOnShellStart: false,
        }),
      );
      const result = await callMain(() => main("darwin"), {
        env: { HOME: home, XDG_STATE_HOME: home },
        run(file: string, args: string[]) {
          if (file === "sh" && args[1] === "ulimit -Sc && ulimit -Hc")
            return { status: 0, stdout: "0\n0\n" };
          throw new Error(`unexpected command: ${file} ${args.join(" ")}`);
        },
      });
      assert.equal(result.status, 2, result.out);
      assert.match(result.out, /launchd-domain.*chezmoi apply/);
    }
  });
}

test("unlock mine after a reboot without a GUI login registers the job, then unlocks", async (t) => {
  const home = tempHome(t, "user\n");
  fs.writeFileSync(
    path.join(home, ".config/gh-auth/config.json"),
    JSON.stringify({
      agentLifetimeMinutes: 450,
      onePassword: { vault: "", orgOauthItem: "", defaultPatItem: "" },
      promptOnShellStart: false,
    }),
  );
  const events: string[] = [];
  let registered = false;
  let unlocked = false;
  const uid = process.getuid?.();
  const target = `user/${uid}/com.berlysia.gh-auth.ghtkn-agent`;
  const result = await callMain(() => unlockMine("darwin"), {
    env: { HOME: home },
    run(file: string, args: string[]) {
      const call = `${file} ${args.join(" ")}`;
      if (file === "sh") return { status: 0, stdout: "0\n0\n" };
      if (call === "ghtkn info")
        return {
          status: 0,
          stdout: JSON.stringify({
            agent: { running: registered, locked: !unlocked },
          }),
        };
      if (call === "launchctl managername")
        return { status: 0, stdout: "Background\n" };
      events.push(call);
      if (call.startsWith(`launchctl print gui/${uid}/`))
        return { status: 125 };
      if (call === `launchctl print ${target}`)
        return registered
          ? { status: 0, stdout: launchdJob(home, "ghtkn", "none") }
          : { status: 113 };
      if (call.startsWith(`launchctl bootstrap user/${uid} `)) {
        registered = true;
        return { status: 0 };
      }
      if (call === "ghtkn agent unlock --enable-refresh") {
        unlocked = true;
        return { status: 0 };
      }
      throw new Error(`unexpected command: ${call}`);
    },
  });
  assert.equal(result.status, 0, result.out);
  assert.deepEqual(
    events.map((event) => event.split(" ").slice(0, 2).join(" ")),
    [
      "launchctl print",
      "launchctl print",
      "launchctl bootstrap",
      "launchctl print",
      "ghtkn agent",
    ],
  );
});

// integration: what op is told about the 1Password app (undefined: left as set).
for (const [name, domain, session, bootstrap, job, status, integration] of [
  ["gui: unverified job", "gui\n", "Aqua", 0, "supervisor", 3, undefined],
  [
    "user, SSH: unverified job",
    "user\n",
    "Background",
    0,
    "supervisor",
    3,
    "false",
  ],
  [
    "user, SSH: bootstrap fails",
    "user\n",
    "Background",
    5,
    "none",
    13,
    "false",
  ],
  [
    "user, at the Mac: unverified job",
    "user\n",
    "Aqua",
    0,
    "supervisor",
    3,
    undefined,
  ],
] as const) {
  test(`unlock org on macOS hands nothing over, ${name}`, async (t) => {
    const home = tempHome(t, domain);
    fs.writeFileSync(
      path.join(home, ".config/gh-auth/config.json"),
      JSON.stringify({
        agentLifetimeMinutes: 450,
        onePassword: { vault: "v", orgOauthItem: "o", defaultPatItem: "" },
        promptOnShellStart: false,
      }),
    );
    const far = "2099-01-01T00:00:00Z";
    const item = {
      fields: [
        { id: "access_token", value: "fake-access" },
        { id: "refresh_token", value: "fake-refresh" },
        { id: "access_expires_at", value: far },
        { id: "refresh_expires_at", value: far },
      ],
    };
    let registered = domain === "gui\n";
    const biometric = new Set<string | undefined>();
    const result = await callMain(() => unlockOrg("darwin"), {
      // XDG_RUNTIME_DIR: the agent client follows the OS the test runs on.
      env: {
        HOME: home,
        XDG_STATE_HOME: home,
        XDG_RUNTIME_DIR: home,
        GH_AUTH_OP: "op",
      },
      run(
        file: string,
        args: string[],
        options: { env?: Record<string, string> },
      ) {
        if (file === "sh") return { status: 0, stdout: "0\n0\n" };
        if (file === "op") {
          if (args[0] === "--version") return { status: 0 };
          biometric.add(options.env?.OP_BIOMETRIC_UNLOCK_ENABLED);
          return {
            status: 0,
            stdout:
              args[0] === "account"
                ? '[{"url":"my.1password.com"}]'
                : JSON.stringify(item),
          };
        }
        if (file === "ioreg")
          return {
            status: 0,
            stdout: '"IOConsoleLocked" = No\n"HIDIdleTime" = 1000000000\n',
          };
        assert.equal(file, "launchctl");
        if (args[0] === "managername")
          return { status: 0, stdout: `${session}\n` };
        if (args[0] === "kickstart") return { status: 0 };
        if (args[0] === "bootstrap") {
          registered = bootstrap === 0;
          return { status: bootstrap };
        }
        assert.equal(args[0], "print");
        if (domain === "user\n" && args[1]?.startsWith("gui/"))
          return { status: 125 };
        return registered
          ? { status: 0, stdout: launchdJob(home, "org", job) }
          : { status: 113 };
      },
    });
    assert.equal(result.status, status, result.out);
    assert.deepEqual([...biometric], [integration]);
    assert.doesNotMatch(result.out, /fake-access|fake-refresh|op\.exe/);
  });
}
