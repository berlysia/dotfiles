// Taking ssh-route off a Mac that leaves the server role: the removal script of
// the chezmoi source, applied into a scratch destination with a fake launchctl
// (tests/lib/ssh-route-chezmoi-fixture.mjs). The real launchd and the real home
// are never reached.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import {
  applyFixture,
  DESKTOP,
  filesUnder,
  makeRoot,
  opts,
  renderTemplate,
  SERVER,
} from "./lib/ssh-route-chezmoi-fixture.mjs";

const REMOVE = ".chezmoiscripts/run_after_remove-ssh-route-launchd.sh.tmpl";
const PLIST = "Library/LaunchAgents/com.berlysia.ssh-route.agent.plist";
// Written by the fakes, not by the deploy.
const ARTIFACTS = new Set(["launchctl.log", "job", "systemctl.log"]);
const bootouts = (f) =>
  f.launchctlCalls().filter((c) => c.startsWith("bootout"));
const filesOf = (f) => filesUnder(f.dst).filter((file) => !ARTIFACTS.has(file));

describe("ssh-route-launchd removal", opts, () => {
  test("ssh-route-launchd: leaving the server role removes the job and the scripts", (t) => {
    const f = applyFixture("darwin", DESKTOP);
    t.after(f.cleanup);
    assert.equal(f.apply().status, 0);
    const before = new Set(filesOf(f));
    assert.equal(f.apply(SERVER).status, 0);
    assert.equal(f.apply(SERVER).status, 0);
    const keys = path.join(f.dst, ".config/ssh-route/keys");
    fs.writeFileSync(keys, "mine\n");
    // A file nobody listed, next to the deployed ones: it and its directory stay.
    const extra = path.join(f.dst, ".local/share/ssh-route/mine.txt");
    fs.writeFileSync(extra, "x");
    // What a server adds is read from the disk, so a file added to the deploy
    // later and left out of the removal list shows up here.
    const added = filesOf(f).filter((file) => !before.has(file));
    assert.ok(added.length > 10, added.join("\n"));
    // Setting the server up booted the job out once itself (its restart script).
    const served = bootouts(f).length;
    assert.equal(f.apply(DESKTOP).status, 0);
    assert.equal(bootouts(f).length, served + 1, f.launchctlCalls().join("\n"));
    assert.equal(fs.existsSync(path.join(f.dst, "job")), false);
    // The gitconfig is back to ssh before the script runs.
    assert.equal(f.sshCommand(), "ssh");
    assert.deepEqual(
      filesOf(f).filter((file) => !before.has(file)),
      [".config/ssh-route/keys", ".local/share/ssh-route/mine.txt"],
    );
    assert.equal(fs.readFileSync(extra, "utf8"), "x");
    assert.equal(fs.readFileSync(keys, "utf8"), "mine\n");
  });

  test("ssh-route-launchd: a Mac that was never a server never calls launchctl", (t) => {
    const f = applyFixture("darwin", DESKTOP);
    t.after(f.cleanup);
    assert.equal(f.apply().status, 0);
    assert.equal(f.apply().status, 0);
    assert.equal(f.launchctlCalls().length, 0);
  });
});

// The script on its own, in a home built by hand: cases that an apply cannot
// produce because it rewrites the gitconfig first.
const FAKE_LAUNCHCTL = `#!/bin/sh
printf 'real %s\\n' "$*" >> "$HOME/launchctl.log"
case "$1" in
  print) [ ! -e "$HOME/booted-out" ] ;;
  bootout) : > "$HOME/booted-out" ;;
esac
`;
function runRemoval(t, { gitconfig, home: homeOverride } = {}) {
  const rendered = renderTemplate(REMOVE, "darwin", "/Users/test", DESKTOP);
  const root = makeRoot("ssh-route-rm-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "h");
  const bin = path.join(root, "bin");
  fs.mkdirSync(path.join(home, "Library/LaunchAgents"), { recursive: true });
  fs.mkdirSync(path.join(home, ".local/bin"), { recursive: true });
  fs.mkdirSync(path.join(home, ".local/bin-decoy"), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "launchctl"), FAKE_LAUNCHCTL, {
    mode: 0o755,
  });
  fs.writeFileSync(path.join(bin, "sleep"), "#!/bin/sh\nexit 0\n", {
    mode: 0o755,
  });
  // script-path.sh appends $HOME/.local/bin to PATH; a launchctl there must lose.
  fs.writeFileSync(
    path.join(home, ".local/bin/launchctl"),
    '#!/bin/sh\necho decoy >> "$HOME/launchctl.log"\nexit 0\n',
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(home, PLIST), "x");
  fs.writeFileSync(path.join(home, ".local/bin/git-ssh-route"), "x");
  if (gitconfig) fs.writeFileSync(path.join(home, ".gitconfig"), gitconfig);
  const r = spawnSync("bash", ["-c", rendered], {
    encoding: "utf8",
    timeout: 10_000,
    cwd: root,
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: homeOverride ?? home },
  });
  const log = path.join(home, "launchctl.log");
  return {
    r,
    home,
    calls: fs.existsSync(log)
      ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
      : [],
  };
}

describe("ssh-route-launchd removal script", opts, () => {
  test("ssh-route-launchd: git still pointing at the dispatcher stops the removal", (t) => {
    const { r, home, calls } = runRemoval(t, {
      gitconfig:
        '[core]\n  sshCommand = "/Users/test/.local/bin/git-ssh-route"\n',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /WARNING: .*gitconfig/);
    assert.ok(fs.existsSync(path.join(home, PLIST)));
    assert.ok(fs.existsSync(path.join(home, ".local/bin/git-ssh-route")));
    assert.deepEqual(calls, []);
  });

  test("ssh-route-launchd: the fake launchctl wins over the directories script-path.sh appends", (t) => {
    const { r, home, calls } = runRemoval(t, {
      gitconfig: '[core]\n  sshCommand = "ssh"\n',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(calls.length > 0 && calls.every((c) => c.startsWith("real ")));
    assert.equal(fs.existsSync(path.join(home, PLIST)), false);
  });

  test("ssh-route-launchd: an empty HOME removes nothing and warns", (t) => {
    const { r, home } = runRemoval(t, { home: "" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /HOME is not set/);
    assert.ok(fs.existsSync(path.join(home, PLIST)));
  });
});
