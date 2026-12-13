import assert from "node:assert/strict";
import test from "node:test";
import {
  opNotice,
  resolveOpCommand,
} from "../home/dot_local/share/gh-auth/lib/onepassword.ts";
import {
  chooseSignIn,
  detectSignIn,
  type MacProbe,
} from "../home/dot_local/share/gh-auth/lib/sign-in.ts";

const UID = 501;
const APP = "1 0 0 /sbin/launchd\n20 1 501 /Applications/Herdr.app/Herdr\n";
const LOCAL = "21 20 501 /Users/u/.local/bin/herdr-core\n";
const SSH =
  "30 1 0 /usr/libexec/sshd-session\n31 30 501 /usr/libexec/sshd-session\n32 31 501 herdr-core\n";
const SERVER =
  "33 32 501 herdr-core\n34 33 501 /Users/u/Herdr Core.app/Contents/MacOS/herdr-core\n";
const ARGS = [
  "21 /Users/u/.local/bin/herdr-core connect",
  "32 herdr-core connect",
  "33 herdr-core serve",
  "34 /Users/u/Herdr Core.app/Contents/MacOS/herdr-core hold --socket /Users/u/herdr-core/s",
  "35 /Users/u/.local/bin/herdr-core serve",
  "40 hc attach t1",
  "41 /Users/u/.local/bin/herdr-core connect",
].join("\n");

type Answers = {
  managername: string | null;
  comm: string | null;
  args: string | null;
  idle: string | null;
  root: string | null;
};
const atScreen: Answers = {
  managername: "Aqua\n",
  comm: APP + LOCAL,
  args: ARGS,
  idle: '  | |   "HIDIdleTime" = 2000000000\n',
  root: '    "IOConsoleLocked" = No\n',
};
const probe =
  (over: Partial<Answers>): MacProbe =>
  (file, args) => {
    const answers = { ...atScreen, ...over };
    if (file === "launchctl") return answers.managername;
    if (file === "ps")
      return args.join(" ").includes("comm=") ? answers.comm : answers.args;
    return args.includes("IOHIDSystem") ? answers.idle : answers.root;
  };

const idle = (seconds: number) => `"HIDIdleTime" = ${seconds * 1e9}\n`;
const PANE = { HC_TERMINAL_ID: "t1" };
const OVER_SSH = { SSH_CONNECTION: "192.0.2.1 1 192.0.2.2 22" };
const BOTH = APP + LOCAL + SSH + SERVER;
const cases: [
  string,
  Record<string, string>,
  Partial<Answers>,
  "app" | "terminal",
][] = [
  ["a terminal on this Mac", {}, {}, "app"],
  ["a plain SSH login", OVER_SSH, {}, "terminal"],
  ["a background session", {}, { managername: "Background\n" }, "terminal"],
  ["a locked screen", {}, { root: '"IOConsoleLocked" = Yes\n' }, "terminal"],
  ["input 59 s ago", {}, { idle: idle(59) }, "app"],
  ["input 60 s ago", {}, { idle: idle(60) }, "terminal"],
  ["Herdr, local client", PANE, { managername: "Background\n" }, "app"],
  [
    "Herdr, SSH client only",
    PANE,
    { comm: APP + SSH + SERVER, managername: "Aqua\n" },
    "terminal",
  ],
  ["Herdr, both clients, Mac in use", PANE, { comm: BOTH }, "app"],
  [
    "Herdr, both clients, Mac idle",
    PANE,
    { comm: BOTH, idle: idle(493) },
    "terminal",
  ],
  [
    "Herdr, a client nested in a pane",
    PANE,
    { comm: `${APP}${SSH}${SERVER}40 34 501 hc\n` },
    "terminal",
  ],
  [
    "Herdr, only a server started here",
    PANE,
    { comm: `${APP}35 20 501 /Users/u/.local/bin/herdr-core\n` },
    "terminal",
  ],
  [
    "Herdr, another user's client",
    PANE,
    { comm: `${APP}41 20 502 /Users/u/.local/bin/herdr-core\n` },
    "terminal",
  ],
  ["unreadable idle time", {}, { idle: null }, "terminal"],
  ["idle time in an unknown form", {}, { idle: "none\n" }, "terminal"],
  ["unknown lock state", {}, { root: "" }, "terminal"],
  ["unreadable process list", PANE, { comm: null }, "terminal"],
  ["unreadable session type", {}, { managername: null }, "terminal"],
];
for (const [name, env, over, expected] of cases) {
  test(`sign-in on a server Mac: ${name} -> ${expected}`, () => {
    assert.equal(detectSignIn(env, probe(over), UID), expected);
  });
}

test("other systems keep their own choice", () => {
  assert.equal(chooseSignIn("linux", {}), "default");
});

test("app sign-in uses op and says where to approve", () => {
  const never = () => {
    throw new Error("must not be probed");
  };
  const choice = resolveOpCommand({}, never, never, "GH_AUTH_OP", "app");
  assert.equal(choice.ok && choice.value, "op");
  const notice = opNotice("op", "darwin", undefined, undefined, "app");
  assert.match(notice, /1Password app on this Mac/);
  assert.doesNotMatch(notice, /op\.exe/);
});
