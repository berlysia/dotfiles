// Copies of the ssh-route sources whose "ssh-route-seam" lines are rewritten,
// so that the macOS branches run on a Linux CI host and the Linux branches run
// on a Mac. The production code reads neither the OS nor the OpenSSH location
// from the environment; this is the only way a test changes them.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

export const SEAM_MARK = "ssh-route-seam";

const repo = path.join(import.meta.dirname, "../..");
export const shareSrc = path.join(repo, "home/dot_local/share");

// Every seam line of the original sources, verbatim, keyed by the path under
// home/dot_local/share/ssh-route. The table in plan-1 "共通の決定" is the
// contract; a file with a different number of marked lines is an error.
// `rewrite` receives { os: "linux" | "darwin", opensshDir }.
const SEAMS = {
  "lib/route.sh": [
    {
      original: "route_host_os=$(uname -s) # ssh-route-seam",
      rewrite: ({ os }) =>
        `route_host_os=${os === "darwin" ? "Darwin" : "Linux"} # ssh-route-seam`,
    },
    {
      original: "route_openssh_dir=/usr/bin # ssh-route-seam",
      rewrite: ({ opensshDir }) =>
        `route_openssh_dir=${opensshDir} # ssh-route-seam`,
    },
  ],
  // Outside ssh-route: keyed by the path under home/.
  "dot_shell_common/updates/worker.sh": [
    {
      original: "_ssh_route_os=$(uname -s) # ssh-route-seam",
      rewrite: ({ os }) =>
        `_ssh_route_os=${os === "darwin" ? "Darwin" : "Linux"} # ssh-route-seam`,
    },
  ],
  "dot_shell_common/ssh_route_status.sh": [
    {
      original: "_ssh_route_os=$(uname -s) # ssh-route-seam",
      rewrite: ({ os }) =>
        `_ssh_route_os=${os === "darwin" ? "Darwin" : "Linux"} # ssh-route-seam`,
    },
  ],
  "dot_shell_common/prompt/auth_status.sh": [
    {
      original: "_PROMPT_AUTH_OS=$(uname -s) # ssh-route-seam",
      rewrite: ({ os }) =>
        `_PROMPT_AUTH_OS=${os === "darwin" ? "Darwin" : "Linux"} # ssh-route-seam`,
    },
  ],
  "lib/host.ts": [
    {
      original:
        "export const HOST_PLATFORM: NodeJS.Platform = process.platform; // ssh-route-seam",
      rewrite: ({ os }) =>
        `export const HOST_PLATFORM: NodeJS.Platform = "${os}"; // ssh-route-seam`,
    },
    {
      original: 'export const OPENSSH_DIR = "/usr/bin"; // ssh-route-seam',
      rewrite: ({ opensshDir }) =>
        `export const OPENSSH_DIR = "${opensshDir}"; // ssh-route-seam`,
    },
  ],
};

export const SEAM_FILES = Object.keys(SEAMS);

export function seamLinesOf(text) {
  // A seam line ends with the mark; comments that name the helper do not.
  return text
    .split("\n")
    .filter(
      (line) =>
        line.endsWith(` # ${SEAM_MARK}`) || line.endsWith(` // ${SEAM_MARK}`),
    );
}

// The text of `rel` (under ssh-route/) with its seam lines rewritten. Throws
// when the marked lines are not exactly the ones in the table.
export function rewriteSeams(rel, text, { os, opensshDir = "/usr/bin" }) {
  const table = SEAMS[rel];
  assert.ok(table, `no seam table for ${rel}`);
  const marked = seamLinesOf(text);
  if (marked.length !== table.length) {
    throw new Error(
      `${rel}: expected ${table.length} seam lines, found ${marked.length}`,
    );
  }
  let out = text;
  for (const seam of table) {
    if (marked.filter((line) => line === seam.original).length !== 1) {
      throw new Error(`${rel}: seam line missing or changed: ${seam.original}`);
    }
    out = out.replace(seam.original, () => seam.rewrite({ os, opensshDir }));
  }
  return out;
}

function copyTree(from, to, os, opensshDir, base = "") {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const rel = base === "" ? entry.name : `${base}/${entry.name}`;
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) {
      copyTree(src, dst, os, opensshDir, rel);
    } else if (SEAMS[rel]) {
      fs.writeFileSync(
        dst,
        rewriteSeams(rel, fs.readFileSync(src, "utf8"), { os, opensshDir }),
        { mode: fs.statSync(src).mode & 0o777 },
      );
    } else {
      fs.copyFileSync(src, dst);
    }
  }
}

// Copies the ssh-route sources to <dest>/ssh-route with the seams set for
// `os`, and links gh-auth beside it (sshk.ts imports ../gh-auth). Returns the
// ssh-route directory. `dest` is a directory the caller made and removes.
export function seamShare(
  dest,
  { os = "linux", opensshDir = "/usr/bin" } = {},
) {
  const dir = path.join(dest, "ssh-route");
  copyTree(path.join(shareSrc, "ssh-route"), dir, os, opensshDir);
  const gh = path.join(dest, "gh-auth");
  if (!fs.existsSync(gh)) fs.symlinkSync(path.join(shareSrc, "gh-auth"), gh);
  return dir;
}

// A process-wide Linux copy for tests that only need the files readable
// (route.sh, sshk.ts's exports). Lives under the OS temp directory and is
// removed when the process exits.
let shared;
export function linuxShare() {
  if (shared === undefined) {
    const root = fs.realpathSync(
      fs.mkdtempSync(
        path.join(
          fs.realpathSync(process.env.TMPDIR ?? "/tmp"),
          "ssh-route-seam-",
        ),
      ),
    );
    process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));
    shared = seamShare(root, { os: "linux" });
  }
  return shared;
}

const homeSrc = path.join(repo, "home");

// One file outside ssh-route/ (keyed by its path under home/) copied with its
// seam lines rewritten; keeps the file mode. `dest` is the new file's path.
export function seamFile(
  rel,
  dest,
  { os = "linux", opensshDir = "/usr/bin" } = {},
) {
  const src = path.join(homeSrc, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(
    dest,
    rewriteSeams(rel, fs.readFileSync(src, "utf8"), { os, opensshDir }),
    {
      mode: fs.statSync(src).mode & 0o777,
    },
  );
  return dest;
}

// A copy of home/dot_shell_common at <dest> with the seam lines of the files
// in it set for `os`. Returns <dest>. `dest` is a directory the caller removes.
export function seamCommon(dest, { os = "linux" } = {}) {
  const from = path.join(homeSrc, "dot_shell_common");
  fs.cpSync(from, dest, { recursive: true });
  for (const rel of Object.keys(SEAMS)) {
    const prefix = "dot_shell_common/";
    if (!rel.startsWith(prefix)) continue;
    seamFile(rel, path.join(dest, rel.slice(prefix.length)), { os });
  }
  return dest;
}
