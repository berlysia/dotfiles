import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

test(
  "WSL library path is appended once only on WSL",
  { skip: !existsSync("/usr/lib/wsl/lib") },
  () => {
    for (const [wsl, path, expected] of [
      ["Ubuntu", "/bin", "/bin:/usr/lib/wsl/lib"],
      ["Ubuntu", "/usr/lib/wsl/lib:/bin", "/usr/lib/wsl/lib:/bin"],
      ["", "/bin", "/bin"],
    ]) {
      const result = spawnSync(
        "bash",
        [
          "--noprofile",
          "--norc",
          "-c",
          '. home/dot_shell_common/path.sh; printf "%s" "$PATH"',
        ],
        {
          env: { HOME: "/nonexistent", WSL_DISTRO_NAME: wsl, PATH: path },
          encoding: "utf8",
        },
      );
      assert.equal(result.stdout, expected);
    }
  },
);

test("add_to_path and promote_to_path ignore empty arguments and avoid empty segments", () => {
  const res = spawnSync(
    "bash",
    [
      "--noprofile",
      "--norc",
      "-eu",
      "-c",
      '. home/dot_shell_common/path.sh; PATH="/usr/bin"; add_to_path ""; promote_to_path ""; add_to_path; promote_to_path; printf "%s|" "$PATH"; PATH=""; add_to_path "/a"; printf "%s" "$PATH"',
    ],
    {
      env: { HOME: "/tmp/home-path-test", PATH: "/usr/bin" },
      encoding: "utf8",
    },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, "");
  assert.equal(res.stdout, "/usr/bin|/a");
});

test("promote_to_path moves target to front without duplicates in bash and zsh", () => {
  const shells = [["bash", ["--noprofile", "--norc", "-eu", "-c"]]];
  if (spawnSync("sh", ["-c", "command -v zsh"]).status === 0) {
    shells.push(["zsh", ["-f", "-eu", "-c"]]);
  }
  for (const [sh, args] of shells) {
    const res = spawnSync(
      sh,
      [
        ...args,
        '. home/dot_shell_common/path.sh; PATH="/usr/bin:/opt/x:/bin:/opt/x"; promote_to_path "/opt/x"; printf "%s" "$PATH"',
      ],
      {
        env: { HOME: "/tmp/home-path-test", PATH: "/usr/bin" },
        encoding: "utf8",
      },
    );
    assert.equal(res.status, 0, `${sh}: ${res.stderr}`);
    assert.equal(res.stdout, "/opt/x:/usr/bin:/bin", sh);
  }
});

test("apply_common_paths succeeds under set -u without PNPM_HOME", () => {
  const home = "/tmp/home-apply-common";
  const res = spawnSync(
    "bash",
    [
      "--noprofile",
      "--norc",
      "-eu",
      "-c",
      '. home/dot_shell_common/path.sh; apply_common_paths; printf "%s" "$PATH"',
    ],
    {
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, "");
  const parts = res.stdout.split(":");
  assert.ok(
    !parts.includes(""),
    `unexpected empty PATH segment: ${res.stdout}`,
  );
  assert.ok(
    parts.includes(`${home}/.local/bin`),
    `missing ~/.local/bin in ${res.stdout}`,
  );
});
