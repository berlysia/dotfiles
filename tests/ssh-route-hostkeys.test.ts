// The pinned GitHub host keys keys ssh passes to ssh-add -h, and the rule that
// decides whether a file is acceptable before 1Password is asked for anything.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  parseHostKeys,
  readHostKeys,
} from "../home/dot_local/share/ssh-route/lib/hostkeys.ts";

const pinned = path.join(
  import.meta.dirname,
  "../home/dot_local/share/ssh-route/github_known_hosts",
);

// Published by GitHub (docs.github.com, "GitHub's SSH key fingerprints").
const FINGERPRINTS = [
  "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU", // ED25519
  "SHA256:p2QAMXNIC1TJYWeIOttrVc98/R1BUFWu3/LiyKgUfQM", // ECDSA
  "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s", // RSA
];

const hasKeygen = fs.existsSync("/usr/bin/ssh-keygen");

test(
  "ssh-route-hostkeys: the pinned file holds only github.com keys of three types",
  {
    skip: !hasKeygen && "needs /usr/bin/ssh-keygen",
  },
  () => {
    const result = readHostKeys(pinned);
    assert.ok(result.ok, result.ok ? "" : result.reason);
    assert.deepEqual(result.value.map((key) => key.type).sort(), [
      "ecdsa-sha2-nistp256",
      "ssh-ed25519",
      "ssh-rsa",
    ]);
    const listing = spawnSync("/usr/bin/ssh-keygen", ["-lf", pinned], {
      encoding: "utf8",
    });
    assert.equal(listing.status, 0, listing.stderr);
    const found = listing.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ")[1])
      .sort();
    assert.deepEqual(found, [...FINGERPRINTS].sort());
    assert.ok(
      listing.stdout
        .split("\n")
        .filter(Boolean)
        .every((line) => line.includes("github.com")),
    );
  },
);

const [ED, ECDSA, RSA] = fs
  .readFileSync(pinned, "utf8")
  .trimEnd()
  .split("\n") as [string, string, string];

test("ssh-route-hostkeys: parser accepts the three lines, with or without the final newline", () => {
  for (const text of [`${ED}\n${ECDSA}\n${RSA}\n`, `${ED}\n${ECDSA}\n${RSA}`]) {
    const result = parseHostKeys(text);
    assert.ok(result.ok, result.ok ? "" : result.reason);
    assert.equal(result.value.length, 3);
  }
});

const cases: [string, string][] = [
  ["a blank line", `${ED}\n\n${ECDSA}\n${RSA}\n`],
  ["a second final newline", `${ED}\n${ECDSA}\n${RSA}\n\n`],
  ["a comment", `# comment\n${ED}\n${ECDSA}\n${RSA}\n`],
  [
    "a cert-authority line",
    `@cert-authority github.com ssh-ed25519 AAAA\n${ED}\n${ECDSA}\n${RSA}\n`,
  ],
  [
    "two host names",
    `github.com,gitlab.example ssh-ed25519 AAAA\n${ECDSA}\n${RSA}\n`,
  ],
  ["a wildcard host", `*.github.com ssh-ed25519 AAAA\n${ECDSA}\n${RSA}\n`],
  ["a hashed host", `|1|salt|hash ssh-ed25519 AAAA\n${ECDSA}\n${RSA}\n`],
  ["a fourth column", `${ED} comment\n${ECDSA}\n${RSA}\n`],
  ["CRLF line ends", `${ED}\r\n${ECDSA}\r\n${RSA}\r\n`],
  ["two types only", `${ED}\n${ECDSA}\n`],
  ["the same type twice", `${ED}\n${ED}\n${ECDSA}\n${RSA}\n`],
  ["ssh-dss", `github.com ssh-dss AAAA\n${ED}\n${ECDSA}\n${RSA}\n`],
  ["an empty file", ""],
];

test("ssh-route-hostkeys: parser rejects every other shape", () => {
  for (const [name, text] of cases) {
    const result = parseHostKeys(text);
    assert.equal(result.ok, false, name);
  }
});

test("ssh-route-hostkeys: a rejection names the line, a missing file names its path", () => {
  const bad = parseHostKeys(`${ED}\n# comment\n${ECDSA}\n${RSA}\n`);
  assert.ok(!bad.ok);
  assert.match(bad.reason, /line 2/);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hk-")));
  try {
    const missing = path.join(dir, "absent");
    const result = readHostKeys(missing);
    assert.ok(!result.ok);
    assert.ok(result.reason.includes(missing), result.reason);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
