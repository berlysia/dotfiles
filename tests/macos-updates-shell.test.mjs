// Sources macos_updates.sh through human.sh, the way an interactive shell does.
// plutil is a fake that prints the plist it is given, except in the macOS-only test.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const shellCommon = path.join(import.meta.dirname, "../home/dot_shell_common");
const SSH = "192.0.2.1 50000 192.0.2.2 22";

const update = (name, version) => `	<dict>
		<key>Display Name</key>
		<string>${name}</string>
		<key>Display Version</key>
		<string>${version}</string>
		<key>MobileSoftwareUpdate</key>
		<true/>
		<key>Product Key</key>
		<string>142-16640</string>
	</dict>
`;
const plist = (body) => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
${body}
</plist>
`;
const list = (...updates) =>
  plist(
    updates.length > 0 ? `<array>\n${updates.join("")}</array>` : "<array/>",
  );

let dir;
let common;
let withPlutil;
let withoutPlutil;
before(() => {
  dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "macos-updates-")),
  );
  // human.sh skips the files that are missing, so only this check runs.
  common = path.join(dir, "common");
  fs.mkdirSync(common);
  for (const name of ["human.sh", "macos_updates.sh"])
    fs.copyFileSync(path.join(shellCommon, name), path.join(common, name));
  withPlutil = path.join(dir, "with");
  withoutPlutil = path.join(dir, "without");
  for (const bin of [withPlutil, withoutPlutil]) {
    fs.mkdirSync(bin);
    for (const tool of ["awk", "uname", "cat"]) {
      const real = spawnSync("sh", ["-c", `command -v ${tool}`], {
        encoding: "utf8",
      }).stdout.trim();
      fs.writeFileSync(
        path.join(bin, tool),
        `#!/bin/sh\nexec "${real}" "$@"\n`,
        { mode: 0o755 },
      );
    }
  }
  fs.writeFileSync(
    path.join(withPlutil, "plutil"),
    `#!/bin/sh
[ "$1 $2 $3 $4 $5" = "-extract RecommendedUpdates xml1 -o -" ] || exit 64
[ -z "\${FAKE_PLUTIL_FAIL-}" ] || { echo "Could not extract value" >&2; exit 1; }
exec cat "$6"
`,
    { mode: 0o755 },
  );
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(content, { bin = withPlutil, env = {}, PATH = bin } = {}) {
  const file = path.join(dir, "updates.plist");
  fs.rmSync(file, { force: true });
  if (content !== null) fs.writeFileSync(file, content);
  const result = spawnSync("/bin/sh", ["-c", `. "${common}/human.sh"`], {
    env: {
      PATH,
      HOME: dir,
      SHELL_COMMON: common,
      SSH_CONNECTION: SSH,
      MACOS_UPDATES_PLIST: file,
      ...env,
    },
    encoding: "utf8",
  });
  assert.equal(result.stdout, "");
  return result.stderr;
}

const SAFARI = list(update("Safari", "27.2"));

describe("macos_updates.sh over SSH", () => {
  it("prints one line per update, adding a version the name lacks", () => {
    assert.equal(
      run(
        list(
          update("Safari", "27.2"),
          update("macOS Tahoe 26.7.3", "26.7.3"),
          update("macOS 27.2.1", "27.2.1"),
        ),
      ),
      "Update available: Safari 27.2\n" +
        "Update available: macOS Tahoe 26.7.3\n" +
        "Update available: macOS 27.2.1\n",
    );
  });

  it("decodes XML entities in a name", () => {
    assert.equal(
      run(list(update("A &amp; B &lt;&amp;lt;&gt;", "1.0"))),
      "Update available: A & B <&lt;> 1.0\n",
    );
  });

  for (const [name, content, options] of [
    ["an empty list", list()],
    ["a missing key", SAFARI, { env: { FAKE_PLUTIL_FAIL: "1" } }],
    ["a missing plist", null],
    ["a host without plutil", SAFARI, { bin: "without" }],
    ["a shell outside SSH", SAFARI, { env: { SSH_CONNECTION: "" } }],
  ]) {
    it(`prints nothing for ${name}`, () => {
      const bin = options?.bin === "without" ? withoutPlutil : withPlutil;
      assert.equal(run(content, { ...options, bin }), "");
    });
  }

  it(
    "reads the key with the real plutil",
    { skip: process.platform !== "darwin" && "needs macOS" },
    () => {
      const body = SAFARI.replace(
        "<array>",
        "<dict><key>RecommendedUpdates</key><array>",
      ).replace("</array>", "</array></dict>");
      const PATH = "/usr/bin:/bin";
      assert.equal(run(body, { PATH }), "Update available: Safari 27.2\n");
      assert.equal(run(plist("<dict/>"), { PATH }), "");
    },
  );
});
