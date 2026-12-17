import { after, test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const cli = join(root, "home/dot_local/bin/executable_rc-sync");
const domainTemplate = join(root, "home/dot_config/rc/launchd-domain.tmpl");
const uid = process.getuid();
const claude = (name) => `com.berlysia.claude-rc.${name}`;
const CODEX = "com.berlysia.codex-rc";
const AGY = "com.google.antigravity-cli-daemon";
// What launchctl shows for a job this process runs in: the CLI is started as its child.
const OWN = `\tstate = running\n\tpid = ${process.pid}\n`;

// Jobs are files named <domain kind>.<label> whose content is what `launchctl print` shows.
// FAIL is a regular expression matched against the arguments; a match exits FAIL_RC.
const LAUNCHCTL = `
echo "$*" >> "$LOG"
if [[ -n "\${FAIL:-}" && "$*" =~ $FAIL ]]; then exit "\${FAIL_RC:-1}"; fi
job() { local t="$1"; echo "$JOBS/\${t%%/*}.\${t##*/}"; }
case "$1" in
  print) f="$(job "$2")"; [[ -f "$f" ]] || exit 113; cat "$f" ;;
  bootstrap) l="\${3##*/}"; printf '\\tstate = running\\n' > "$JOBS/\${2%%/*}.\${l%.plist}" ;;
  bootout) [[ -n "\${STUCK:-}" ]] || rm -f "$(job "$2")" ;;
esac`;

// Written once for all tests: macOS scans every new executable on its first run.
const bin = realpathSync(mkdtempSync(join(tmpdir(), "rc-launchd-bin-")));
after(() => rmSync(bin, { recursive: true, force: true }));
for (const [name, body] of Object.entries({
  launchctl: LAUNCHCTL,
  systemctl: `echo "systemctl $*" >> "$LOG"`,
  sleep: "exit 0",
  codex: `echo "codex $*" >> "$LOG"
if [[ "$*" == "app-server daemon version" ]]; then echo '{"status":"running"}'; exit 0; fi
exit "\${CODEX_RC:-0}"`,
  agy: `echo "agy $*" >> "$LOG"; exit "\${AGY_RC:-0}"`,
}))
  writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });

function fixture(t, { homeName = "home", domain = "user" } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rc-launchd-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, homeName);
  const [config, jobs] = ["rc", "jobs"].map((d) => join(base, d));
  const agents = join(home, "Library/LaunchAgents");
  const log = join(base, "calls");
  for (const d of [config, jobs, agents]) mkdirSync(d, { recursive: true });
  if (domain !== null) writeFileSync(join(config, "launchd-domain"), domain);
  const env = {
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin`,
    USER: "tester",
    RC_CONFIG_DIR: config,
    RC_SYNC_BACKEND: "launchd",
    LOG: log,
    JOBS: jobs,
  };
  const plist = (label) => join(agents, `${label}.plist`);
  return {
    base,
    home,
    env,
    plist,
    run: (args = [], extra = {}) =>
      spawnSync(cli, args, { env: { ...env, ...extra }, encoding: "utf8" }),
    calls: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
    clear: () => rmSync(log, { force: true }),
    projects: (...names) =>
      writeFileSync(
        join(config, "claude-projects"),
        names.map((n) => `${n} /${n}\n`).join(""),
      ),
    mark: (name) => writeFileSync(join(config, name), ""),
    unmark: (name) => rmSync(join(config, name)),
    job: (label, text = "\tstate = running\n", kind = "user") =>
      writeFileSync(join(jobs, `${kind}.${label}`), text),
    writePlist: (label, text = "old") => writeFileSync(plist(label), text),
  };
}

const mutations = (calls) =>
  calls
    .split("\n")
    .filter((l) => /^(bootstrap|bootout|kickstart|agy|codex remote)/.test(l));
const unescape = (s) =>
  s
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
const programArguments = (xml) =>
  [
    ...xml
      .match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)[1]
      .matchAll(/<string>([\s\S]*?)<\/string>/g),
  ].map((m) => unescape(m[1]));
const value = (xml, key) =>
  unescape(
    xml.match(
      new RegExp(`<key>${key}</key>\\s*<string>([\\s\\S]*?)</string>`),
    )?.[1] ?? "",
  );

test("launchd sync creates and loads configured jobs", (t) => {
  const f = fixture(t);
  f.projects("a", "b");
  f.mark("codex");
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    mutations(f.calls()).sort(),
    [claude("a"), claude("b"), CODEX]
      .map((l) => `bootstrap user/${uid} ${f.plist(l)}`)
      .sort(),
  );
  assert.doesNotMatch(r.stderr, /linger/);
  const codex = readFileSync(f.plist(CODEX), "utf8");
  assert.match(codex, /<key>AbandonProcessGroup<\/key>\s*<true\/>/);
  assert.doesNotMatch(codex, /KeepAlive/);
  assert.match(codex, /<key>RunAtLoad<\/key>\s*<true\/>/);
  f.clear();
  assert.equal(f.run().status, 0);
  assert.deepEqual(mutations(f.calls()), []);
});

test("launchd sync reloads a job whose plist changed", (t) => {
  const f = fixture(t);
  f.projects("a");
  assert.equal(f.run().status, 0);
  const generated = readFileSync(f.plist(claude("a")), "utf8");

  f.writePlist(claude("a"));
  f.job(claude("a"), OWN);
  f.clear();
  const self = f.run();
  assert.equal(self.status, 1);
  assert.match(self.stderr, /claude-rc\.a/);
  assert.deepEqual(mutations(f.calls()), []);
  assert.equal(readFileSync(f.plist(claude("a")), "utf8"), "old");

  f.projects();
  const removed = f.run();
  assert.equal(removed.status, 1);
  assert.match(removed.stderr, /claude-rc\.a/);
  assert.deepEqual(mutations(f.calls()), []);
  assert.ok(existsSync(f.plist(claude("a"))));
  f.projects("a");
  f.job(claude("a"));

  f.clear();
  assert.equal(f.run().status, 0);
  assert.deepEqual(mutations(f.calls()), [
    `bootout user/${uid}/${claude("a")}`,
    `bootstrap user/${uid} ${f.plist(claude("a"))}`,
  ]);
  assert.equal(readFileSync(f.plist(claude("a")), "utf8"), generated);
});

test("launchd sync removes jobs that are no longer configured", (t) => {
  const f = fixture(t);
  f.projects("a", "c");
  f.mark("codex");
  assert.equal(f.run().status, 0);
  f.projects("a");
  f.unmark("codex");
  f.clear();
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  const calls = mutations(f.calls());
  assert.equal(calls.length, 3);
  assert.ok(calls.includes(`bootout user/${uid}/${claude("c")}`));
  assert.ok(
    calls.indexOf("codex remote-control stop") <
      calls.indexOf(`bootout user/${uid}/${CODEX}`),
  );
  assert.ok(calls.includes("codex remote-control stop"));
  assert.equal(existsSync(f.plist(claude("c"))), false);
  assert.equal(existsSync(f.plist(CODEX)), false);
  assert.ok(existsSync(f.plist(claude("a"))));
});

test("launchd status reports job state", (t) => {
  const f = fixture(t);
  f.projects("a", "b", "c", "d", "e");
  // Nested blocks of the real output repeat "state"; only the job's own line counts.
  f.job(
    claude("a"),
    "x = {\n\tstate = running\n\tlast exit code = (never exited)\n\t\tstate = active\n}\n",
  );
  f.job(
    claude("b"),
    "\tstate = not running\n\tlast exit code = 0\n\t\tstate = active\n",
  );
  f.job(claude("c"), "\tstate = spawn scheduled\n\tlast exit code = 1\n");
  const r = f.run(["status"], { FAIL: "claude-rc.e$", FAIL_RC: "9" });
  assert.equal(r.status, 0, r.stderr);
  const line = (n) => r.stdout.split("\n").find((l) => l.startsWith(`${n} `));
  assert.match(line("a"), /^a +active$/);
  assert.match(line("b"), /^b +config error/);
  assert.match(line("c"), /^c +inactive \(exit 1\)/);
  assert.match(line("d"), /^d +not loaded/);
  assert.match(line("e"), /^e +unknown/);
  for (const n of ["b", "c", "d"])
    assert.ok(line(n).includes(`${f.home}/Library/Logs/claude-rc.${n}.log`), n);
  assert.match(r.stdout, /^codex +not managed/m);
  assert.match(r.stdout, /^agy +not managed/m);

  f.mark("codex");
  f.job(CODEX, "\tstate = not running\n\tlast exit code = 0\n");
  mkdirSync(join(f.home, ".codex/app-server-daemon"), { recursive: true });
  writeFileSync(
    join(f.home, ".codex/app-server-daemon/settings.json"),
    '{"remoteControlEnabled":true}',
  );
  assert.match(
    f.run(["status"]).stdout,
    /^codex +unit=active daemon=running remoteControlEnabled=true$/m,
  );
});

test("launchd agy status", (t) => {
  const f = fixture(t);
  f.mark("agy");
  const agyLine = () => f.run(["status"]).stdout.match(/^agy +(.*)$/m)[1];
  assert.equal(agyLine(), "unit=not loaded enabled=disabled (rc-sync)");
  f.writePlist(AGY);
  assert.equal(agyLine(), "unit=not loaded enabled=enabled (rc-sync)");
  f.job(AGY, undefined, "gui");
  assert.equal(agyLine(), "unit=active enabled=enabled");
});

test("launchd restart puts its own job last", (t) => {
  const f = fixture(t);
  f.projects("a", "b");
  f.job(claude("a"), OWN);
  f.job(claude("b"), "\tstate = running\n\tpid = 1\n");
  const r = f.run(["restart"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    mutations(f.calls()),
    ["b", "a"].map((n) => `kickstart -k user/${uid}/${claude(n)}`),
  );

  const g = fixture(t);
  g.projects("a", "b");
  g.job(claude("b"), "\tstate = not running\n\tlast exit code = 0\n");
  const missing = g.run(["restart"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /claude-rc\.a/);
  assert.deepEqual(mutations(g.calls()), [
    `kickstart user/${uid}/${claude("b")}`,
  ]);
});

test("launchd restart stops the codex daemon first", (t) => {
  const f = fixture(t);
  f.mark("codex");
  f.job(CODEX, "\tstate = not running\n\tlast exit code = 0\n");
  const r = f.run(["restart", "codex"], { CODEX_RC: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(mutations(f.calls()), [
    "codex remote-control stop",
    `kickstart user/${uid}/${CODEX}`,
  ]);

  f.clear();
  // The daemon is recognized by its install path in the command line of an ancestor.
  const daemon = join(f.base, "app-server-daemon/run");
  mkdirSync(join(daemon, ".."));
  writeFileSync(daemon, '"$@"; exit $?\n');
  const self = spawnSync("/bin/bash", [daemon, cli, "restart", "codex"], {
    env: f.env,
    encoding: "utf8",
  });
  assert.equal(self.status, 1);
  assert.match(self.stderr, /another terminal/);
  assert.deepEqual(mutations(f.calls()), []);
});

test("launchd agy registers once and never restarts", (t) => {
  const f = fixture(t);
  f.mark("agy");
  assert.equal(f.run().status, 0);
  assert.deepEqual(mutations(f.calls()), ["agy remote-control start"]);

  f.writePlist(AGY);
  for (const kind of ["user", "gui"]) {
    const g = fixture(t);
    g.mark("agy");
    g.writePlist(AGY);
    g.job(AGY, undefined, kind);
    assert.equal(g.run().status, 0);
    assert.deepEqual(mutations(g.calls()), [], kind);
  }

  f.clear();
  assert.equal(f.run().status, 0);
  assert.deepEqual(mutations(f.calls()), [
    `bootstrap user/${uid} ${f.plist(AGY)}`,
  ]);

  f.unmark("agy");
  f.clear();
  const failed = f.run([], { AGY_RC: "1" });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /agy/);
  assert.deepEqual(mutations(f.calls()), ["agy remote-control stop"]);
});

test("launchd job stops on configuration errors only", (t) => {
  const f = fixture(t);
  f.projects("a");
  assert.equal(f.run().status, 0);
  const xml = readFileSync(f.plist(claude("a")), "utf8");
  assert.match(
    xml,
    /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/,
  );
  assert.match(xml, /<key>ThrottleInterval<\/key>\s*<integer>60<\/integer>/);
  mkdirSync(join(f.home, ".local/bin"), { recursive: true });
  const launcher = join(f.home, ".local/bin/claude-rc-launch");
  const [cmd, ...args] = programArguments(xml);
  writeFileSync(
    launcher,
    '#!/bin/bash\n[[ "$*" == a ]] || exit 64\nexit "$LAUNCH_RC"\n',
    {
      mode: 0o755,
    },
  );
  for (const [code, expected] of [
    [64, 0],
    [0, 1],
    [1, 1],
  ]) {
    const env = { ...f.env, LAUNCH_RC: String(code) };
    const r = spawnSync(cmd, args, { env, encoding: "utf8" });
    assert.equal(r.status, expected, `launcher exit ${code}: ${r.stderr}`);
  }
});

test("launchd sync reports jobs that failed to load or stop", (t) => {
  const load = fixture(t);
  load.projects("a", "b");
  const r = load.run([], { FAIL: "^bootstrap.*claude-rc.a", FAIL_RC: "5" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /claude-rc\.a/);
  assert.ok(
    load.calls().includes(`bootstrap user/${uid} ${load.plist(claude("b"))}`),
  );

  for (const extra of [{ FAIL: "^bootout.*claude-rc.c" }, { STUCK: "1" }]) {
    const f = fixture(t);
    f.projects("b");
    f.writePlist(claude("c"));
    f.job(claude("c"));
    const stop = f.run([], extra);
    assert.equal(stop.status, 1);
    assert.match(stop.stderr, /claude-rc\.c/);
    assert.ok(existsSync(f.plist(claude("c"))));
    assert.ok(
      f.calls().includes(`bootstrap user/${uid} ${f.plist(claude("b"))}`),
    );
  }

  const codex = fixture(t);
  codex.writePlist(CODEX);
  codex.job(CODEX);
  const stop = codex.run([], { CODEX_RC: "1" });
  assert.equal(stop.status, 1);
  assert.match(stop.stderr, /codex/);
  assert.ok(existsSync(codex.plist(CODEX)));
  assert.doesNotMatch(codex.calls(), /bootout/);

  const unknown = fixture(t);
  unknown.projects("a");
  const u = unknown.run([], { FAIL: "^print" });
  assert.equal(u.status, 1);
  assert.match(u.stderr, /claude-rc\.a/);
  assert.deepEqual(mutations(unknown.calls()), []);
});

test("launchd refuses a missing or invalid domain", (t) => {
  for (const domain of [null, "", "system\n"]) {
    const f = fixture(t, { domain });
    f.projects("a");
    const r = f.run();
    assert.equal(r.status, 1, String(domain));
    assert.match(r.stderr, /launchd-domain/);
    assert.equal(f.calls(), "");
  }
  const f = fixture(t);
  f.projects("a");
  assert.equal(f.run([], { RC_SYNC_BACKEND: "other" }).status, 1);
  assert.equal(f.calls(), "");
});

test("launchd plist keeps names and paths as data", (t) => {
  const f = fixture(t, { homeName: "a&b<c" });
  f.projects("a");
  assert.equal(f.run().status, 0);
  const xml = readFileSync(f.plist(claude("a")), "utf8");
  assert.doesNotMatch(xml, /&(?!(amp|lt|gt|quot|apos);)/, "bare & in the XML");
  assert.equal(value(xml, "HOME"), f.home);
  assert.equal(
    value(xml, "StandardErrorPath"),
    `${f.home}/Library/Logs/claude-rc.a.log`,
  );
  const args = programArguments(xml);
  assert.deepEqual(args.slice(0, 2), ["/bin/bash", "-c"]);
  assert.equal(args.at(-1), "a");
  assert.ok(!args[2].includes(f.home));
  assert.equal(value(xml, "LimitLoadToSessionType"), "Background");

  const gui = fixture(t, { domain: "gui\n" });
  gui.projects("a");
  assert.equal(gui.run().status, 0);
  assert.doesNotMatch(
    readFileSync(gui.plist(claude("a")), "utf8"),
    /LimitLoadToSessionType/,
  );
  assert.match(gui.calls(), new RegExp(`^bootstrap gui/${uid} `, "m"));

  const link = fixture(t);
  link.projects("a");
  const target = join(link.base, "target");
  writeFileSync(target, "keep");
  symlinkSync(target, link.plist(claude("a")));
  const r = link.run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /claude-rc\.a/);
  assert.equal(readFileSync(target, "utf8"), "keep");
});

test("launchd help has no side effects", (t) => {
  for (const args of [
    ["--help"],
    ["status", "--help"],
    ["restart", "--help"],
  ]) {
    const f = fixture(t);
    const r = f.run(args);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /launchd/);
    assert.equal(f.calls(), "");
  }
});

test(
  "launchd domain template",
  {
    skip:
      spawnSync("chezmoi", ["--version"]).status !== 0 &&
      "chezmoi is not installed",
  },
  (t) => {
    const f = fixture(t);
    const template = readFileSync(domainTemplate, "utf8");
    for (const [os, isPrivate, expected] of [
      ["darwin", true, "user\n"],
      ["darwin", false, "gui\n"],
      ["linux", true, ""], // chezmoi deploys no file for an empty render
    ]) {
      const data = JSON.stringify({
        chezmoi: { os },
        is_private_machine: isPrivate,
        mac_role: "server",
      });
      const r = spawnSync(
        "chezmoi",
        ["execute-template", "--source", root, "--override-data", data],
        {
          input: template,
          env: { HOME: f.home, PATH: process.env.PATH },
          encoding: "utf8",
        },
      );
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, expected);
    }
  },
);
