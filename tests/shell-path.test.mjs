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
