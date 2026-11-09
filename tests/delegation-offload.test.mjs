import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import childProcess, { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { withHome } from "./lib/delegation-offload-home.mjs";
import * as offloadModule from "../home/dot_local/share/delegation/offload.ts";
import {
  listPending,
  openStore,
} from "../home/dot_local/share/delegation/store.ts";
import {
  buildChildEnv,
  buildLogLine,
  buildOpencodeArgv,
  buildVerifiedRecord,
  checkLaunchDir,
  collectAuthInputs,
  collectOffloadInputs,
  editDeny,
  editDenyExtra,
  hashPlanFile,
  loadBrief,
  loadExposureRules,
  offloadDirPath,
  offloadRecordPath,
  parseExposureRules,
  parseOffloadArgs,
  parseVerifiedRecord,
  readDeny,
  recordBaseDiff,
  removeRow,
  requiredTargetsOf,
  upsertRow,
  usableRows,
  sameFileIdentity,
  secretFilePatterns,
  verifyAuthProviders,
  verifyOffload,
} from "../home/dot_local/share/delegation/offload.ts";

// Values before the lists moved into exposure-rules.json (behavior must not change).
const READ_DENY_BEFORE = [
  ".git",
  "**/.git",
  ".git/**",
  "**/.git/**",
  ".tmp/**",
  "**/.tmp/**",
  "node_modules/**",
  "**/node_modules/**",
  ".env",
  "**/.env",
  ".env.*",
  "**/.env.*",
  "*.env",
  "**/*.env",
  ".envrc",
  "**/.envrc",
  ".dev.vars",
  "**/.dev.vars",
  "*.pem",
  "**/*.pem",
  "*.key",
  "**/*.key",
  "*.p12",
  "**/*.p12",
  "*.pfx",
  "**/*.pfx",
  "*.jks",
  "**/*.jks",
  "*.keystore",
  "**/*.keystore",
  "id_rsa*",
  "**/id_rsa*",
  "id_ed25519*",
  "**/id_ed25519*",
  ".npmrc",
  "**/.npmrc",
  ".pypirc",
  "**/.pypirc",
  ".netrc",
  "**/.netrc",
  ".git-credentials",
  "**/.git-credentials",
  "credentials*",
  "**/credentials*",
  "service-account*.json",
  "**/service-account*.json",
  "*.tfvars",
  "**/*.tfvars",
  "*.tfstate",
  "**/*.tfstate",
  "secrets/**",
  "**/secrets/**",
  ".ssh/**",
  "**/.ssh/**",
  ".aws/**",
  "**/.aws/**",
  ".kube/**",
  "**/.kube/**",
  ".gnupg/**",
  "**/.gnupg/**",
  ".docker/config.json",
  "**/.docker/config.json",
  ".mcp.json",
  "**/.mcp.json",
  ".claude/**",
  "**/.claude/**",
  ".codex/**",
  "**/.codex/**",
];
const EDIT_DENY_EXTRA_BEFORE = [
  "opencode.json",
  "opencode.jsonc",
  ".opencode/**",
  "AGENTS.md",
  "CLAUDE.md",
  "**/AGENTS.md",
  "**/CLAUDE.md",
  "mise.toml",
  ".mise.toml",
  ".husky/**",
  ".github/**",
  ".vscode/**",
  ".devcontainer/**",
  "lefthook.yml",
  ".lefthook.yml",
  ".pre-commit-config.yaml",
  ".gitmodules",
  ".gitattributes",
  ".pnpmfile.cjs",
  "bunfig.toml",
  ".yarnrc*",
  "pnpm-workspace.yaml",
  "mise.local.toml",
  ".mise.local.toml",
  ".mise/**",
  ".tool-versions",
  ".githooks/**",
  "package.json",
  "**/package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "vitest.config.*",
  "vite.config.*",
  "jest.config.*",
  "playwright.config.*",
  "Makefile",
  "justfile",
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "conftest.py",
  "**/conftest.py",
  "tox.ini",
  "pytest.ini",
  "noxfile.py",
  "Cargo.toml",
  "build.rs",
  ".cargo/**",
  "Gemfile",
  "Rakefile",
  "composer.json",
  "Dockerfile",
  "docker-compose*.yml",
  ".mocharc*",
  ".eslintrc*",
  "eslint.config.*",
  "tsdown.config.*",
  "rollup.config.*",
  "webpack.config.*",
];
const SECRET_FILE_PATTERNS_BEFORE = [
  ".env",
  "**/.env",
  ".env.*",
  "**/.env.*",
  "*.env",
  "**/*.env",
  ".envrc",
  "**/.envrc",
  ".dev.vars",
  "**/.dev.vars",
  "*.pem",
  "**/*.pem",
  "*.key",
  "**/*.key",
  "*.p12",
  "**/*.p12",
  "*.pfx",
  "**/*.pfx",
  "*.jks",
  "**/*.jks",
  "*.keystore",
  "**/*.keystore",
  "id_rsa*",
  "**/id_rsa*",
  "id_ed25519*",
  "**/id_ed25519*",
  ".npmrc",
  "**/.npmrc",
  ".pypirc",
  "**/.pypirc",
  ".netrc",
  "**/.netrc",
  ".git-credentials",
  "**/.git-credentials",
  "credentials*",
  "**/credentials*",
  "service-account*.json",
  "**/service-account*.json",
  "*.tfvars",
  "**/*.tfvars",
  "*.tfstate",
  "**/*.tfstate",
  "secrets/**",
  "**/secrets/**",
  ".ssh/**",
  "**/.ssh/**",
  ".aws/**",
  "**/.aws/**",
  ".kube/**",
  "**/.kube/**",
  ".gnupg/**",
  "**/.gnupg/**",
  ".docker/config.json",
  "**/.docker/config.json",
  ".mcp.json",
  "**/.mcp.json",
];
const READ_DENY = readDeny();
const EDIT_DENY = editDeny();
const SECRET_FILE_PATTERNS = secretFilePatterns();
const RULES_JSON_PATH = join(
  import.meta.dirname,
  "../home/dot_local/share/delegation/exposure-rules.json",
);
const RULES_FILE = JSON.parse(readFileSync(RULES_JSON_PATH, "utf8"));

const OFFLOAD_SRC = join(
  import.meta.dirname,
  "../home/dot_local/share/delegation/offload.ts",
);
const FIXTURE_KEY = "fixture-fixture-fixture";

function makeDb(path, rows, { wal = false, columns } = {}) {
  const db = new DatabaseSync(path);
  if (wal) {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA wal_autocheckpoint = 0");
  }
  if (rows !== null) {
    db.exec(
      `CREATE TABLE credential (${columns ?? "integration_id TEXT, active INTEGER, value TEXT"})`,
    );
    for (const [id, active] of rows) {
      db.prepare(
        "INSERT INTO credential (integration_id, active, value) VALUES (?, ?, ?)",
      ).run(id, active, FIXTURE_KEY);
    }
  }
  chmodSync(path, 0o600);
  return db;
}

// ---- pure comparison ------------------------------------------------------

const F = (path, mode = 0o600, extra = {}) => ({
  path,
  symlink: false,
  ownedBySelf: true,
  mode,
  ...extra,
});
const AUTH = "/h/.local/share/opencode/auth.json";
const DB = "/h/.local/share/opencode/opencode.db";

function inputs(over = {}) {
  return {
    authFile: { kind: "missing" },
    authDb: { kind: "missing" },
    authFiles: [],
    authDir: { mode: 0o700, ownedBySelf: true, symlink: false },
    ...over,
  };
}
const okFile = (providers) => ({ kind: "ok", providers });
const okDb = (ids) => ({ kind: "ok", ids });
const joined = (r) => [r.reason, ...r.recovery].join("\n");

test("sameFileIdentity: dev and ino must both match", () => {
  assert.equal(sameFileIdentity({ dev: 1, ino: 2 }, { dev: 1, ino: 2 }), true);
  assert.equal(sameFileIdentity({ dev: 1, ino: 2 }, { dev: 1, ino: 3 }), false);
  assert.equal(sameFileIdentity({ dev: 1, ino: 2 }, { dev: 2, ino: 2 }), false);
});

test("verifyAuthProviders: returns the stored names, refuses names outside the allowed set", () => {
  const ok = (names) =>
    verifyAuthProviders(
      inputs({ authFile: okFile(names), authFiles: [F(AUTH)] }),
    );
  const removed = ok(["zai-coding-plan"]);
  assert.equal(removed.ok, false);
  assert.match(joined(removed), /opencode auth logout zai-coding-plan/);
  // Both current providers are allowed; usableRows decides which models work.
  assert.deepEqual(ok(["sarashina", "opencode-go"]), {
    ok: true,
    providers: ["opencode-go", "sarashina"],
  });
  const outside = ok(["zai-coding-plan", "anthropic"]);
  assert.equal(outside.ok, false);
  assert.match(joined(outside), /opencode-containment\.mjs/);
  const forged = ok(["anthropic"]);
  assert.equal(forged.ok, false);
  assert.match(joined(forged), /recovery: opencode auth logout anthropic/);
});

test("verifyAuthProviders: file modes, symlinks and owners", () => {
  const withFile = (f, extra = {}) =>
    verifyAuthProviders(
      inputs({ authFile: okFile([]), authFiles: [f], ...extra }),
    );
  for (const mode of [0o644, 0o640, 0o606]) {
    const r = withFile(F(AUTH, mode));
    assert.equal(r.ok, false, mode.toString(8));
    assert.match(joined(r), new RegExp(`chmod 600 ${AUTH}`));
    assert.match(joined(r), /発行し直す/);
  }
  for (const mode of [0o600, 0o400]) {
    assert.equal(withFile(F(AUTH, mode)).ok, true, mode.toString(8));
  }
  const db = verifyAuthProviders(
    inputs({ authFiles: [F(AUTH), F(DB, 0o644)] }),
  );
  assert.equal(db.ok, false);
  assert.match(joined(db), new RegExp(`chmod 600 ${DB}`));
  for (const [suffix, mode] of [
    ["-wal", 0o644],
    ["-shm", 0o666],
    ["-journal", 0o644],
  ]) {
    const r = verifyAuthProviders(
      inputs({ authFiles: [F(DB), F(DB + suffix, mode)] }),
    );
    assert.equal(r.ok, false, suffix);
    assert.match(joined(r), new RegExp(`chmod 600 ${DB + suffix}`));
  }
  assert.equal(
    verifyAuthProviders(inputs({ authFiles: [F(AUTH), F(DB)] })).ok,
    true,
  );
  assert.equal(withFile(F(AUTH, 0o600, { symlink: true })).ok, false);
  assert.equal(withFile(F(DB, 0o600, { symlink: true })).ok, false);
  assert.equal(withFile(F(AUTH, 0o600, { ownedBySelf: false })).ok, false);
  assert.equal(withFile(F(DB, 0o600, { ownedBySelf: false })).ok, false);
});

test("verifyAuthProviders: the credential directory", () => {
  const dirCase = (authDir, over = {}) =>
    verifyAuthProviders(inputs({ authDir, ...over }));
  const d = (mode, extra = {}) => ({
    mode,
    ownedBySelf: true,
    symlink: false,
    ...extra,
  });
  for (const mode of [0o775, 0o757]) {
    const r = dirCase(d(mode));
    assert.equal(r.ok, false, mode.toString(8));
    assert.match(joined(r), /chmod go-w /);
  }
  for (const mode of [0o755, 0o700]) assert.equal(dirCase(d(mode)).ok, true);
  assert.equal(dirCase(d(null, { symlink: true })).ok, false);
  assert.equal(dirCase(d(0o777)).ok, false);
  assert.equal(dirCase(d(0o700, { ownedBySelf: false })).ok, false);
  assert.equal(
    dirCase({ mode: null, ownedBySelf: null, symlink: false }).ok,
    true,
  );
  // No credential files at all: nothing stored, so no row is usable.
  assert.deepEqual(verifyAuthProviders(inputs()), { ok: true, providers: [] });
  assert.equal(
    verifyAuthProviders(inputs({ authFile: { kind: "unreadable" } })).ok,
    false,
  );
});

test("verifyAuthProviders: opencode-go alongside Sarashina passes the allowed step", () => {
  const names = ["opencode-go", "sarashina"];
  const r = verifyAuthProviders(
    inputs({ authFile: okFile(names), authFiles: [F(AUTH)] }),
  );
  assert.equal(r.ok, true, JSON.stringify(r));
});

test("verifyAuthProviders: the table names are unioned with auth.json", () => {
  assert.equal(
    verifyAuthProviders(
      inputs({
        authFile: okFile(["opencode-go"]),
        authDb: okDb(["sarashina"]),
      }),
    ).ok,
    true,
  );
  assert.equal(
    verifyAuthProviders(inputs({ authDb: okDb(["sarashina", "opencode-go"]) }))
      .ok,
    true,
  );
  assert.deepEqual(
    verifyAuthProviders(inputs({ authDb: okDb(["sarashina"]) })).providers,
    ["sarashina"],
  );
  const outside = verifyAuthProviders(inputs({ authDb: okDb(["anthropic"]) }));
  assert.equal(outside.ok, false);
  assert.match(joined(outside), /opencode auth logout anthropic/);
  const notProvider = verifyAuthProviders(
    inputs({ authDb: okDb(["mcp-github"]) }),
  );
  assert.equal(notProvider.ok, false);
  assert.match(joined(notProvider), /mcp-github/);
  assert.equal(
    verifyAuthProviders(inputs({ authDb: { kind: "missing" } })).ok,
    true,
  );
  const unopenable = verifyAuthProviders(
    inputs({ authDb: { kind: "unopenable" } }),
  );
  const noTable = verifyAuthProviders(inputs({ authDb: { kind: "no-table" } }));
  assert.equal(unopenable.ok, false);
  assert.equal(noTable.ok, false);
  assert.match(unopenable.reason, /開けない/);
  assert.match(noTable.reason, /テーブルが無い/);
  assert.notEqual(unopenable.reason, noTable.reason);
  assert.equal(verifyAuthProviders(inputs({ authDb: okDb([]) })).ok, true);
});

test("verifyAuthProviders: names shown in recovery lines are sanitized", () => {
  const hostile = verifyAuthProviders(
    inputs({ authDb: okDb(["bad\u001b[31m\nname;$(id)"]) }),
  );
  assert.equal(hostile.ok, false);
  const text = joined(hostile);
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    assert.ok(code === 10 || code >= 32, `control char ${code}`);
  }
  assert.doesNotMatch(text, /;|\$\(/);
  assert.match(text, /\(表示できない名前\)/);
  assert.doesNotMatch(text, /auth logout/);
  const fromFile = verifyAuthProviders(
    inputs({ authFile: okFile(["a$(id)"]) }),
  );
  assert.match(joined(fromFile), /\(表示できない名前\)/);
  assert.doesNotMatch(joined(fromFile), /\$\(/);
  const plain = verifyAuthProviders(inputs({ authDb: okDb(["mcp-github"]) }));
  assert.match(joined(plain), /auth logout mcp-github/);
  const long = verifyAuthProviders(inputs({ authDb: okDb(["a".repeat(65)]) }));
  assert.match(joined(long), /\(表示できない名前\)/);
  assert.doesNotMatch(joined(long), /a{65}/);
});

// ---- collection -----------------------------------------------------------

test("collectAuthInputs: rows of the credential table, any active flag", () => {
  withHome(({ dir }) => {
    makeDb(
      join(dir, "opencode.db"),
      [
        ["sarashina", 1],
        ["opencode-go", 0],
      ],
      {},
    ).close();
    const got = collectAuthInputs(process.env);
    assert.deepEqual(got.authDb, {
      kind: "ok",
      ids: ["opencode-go", "sarashina"],
    });
    assert.equal(got.authFile.kind, "missing");
    assert.equal(JSON.stringify(got).includes(FIXTURE_KEY), false);
  });
});

test("collectAuthInputs: db states", () => {
  withHome(({ dir }) => {
    const db = join(dir, "opencode.db");
    assert.equal(collectAuthInputs(process.env).authDb.kind, "missing");
    makeDb(db, []).close();
    assert.deepEqual(collectAuthInputs(process.env).authDb, {
      kind: "ok",
      ids: [],
    });
    rmSync(db);
    makeDb(db, null).close();
    assert.equal(collectAuthInputs(process.env).authDb.kind, "no-table");
    rmSync(db);
    writeFileSync(db, "this is not a sqlite database at all, just bytes", {
      mode: 0o600,
    });
    assert.equal(collectAuthInputs(process.env).authDb.kind, "unopenable");
    rmSync(db);
    makeDb(db, [], { columns: "other TEXT" }).close();
    assert.equal(collectAuthInputs(process.env).authDb.kind, "unopenable");
  });
});

test("collectAuthInputs: sees rows still in the write-ahead log", () => {
  withHome(({ dir }) => {
    const writer = makeDb(join(dir, "opencode.db"), [["sarashina", 1]], {
      wal: true,
    });
    try {
      const got = collectAuthInputs(process.env);
      assert.deepEqual(got.authDb, { kind: "ok", ids: ["sarashina"] });
    } finally {
      writer.close();
    }
  });
});

test("collectAuthInputs: a locked database gives up quickly without throwing", () => {
  withHome(({ dir }) => {
    const writer = makeDb(join(dir, "opencode.db"), [["sarashina", 1]]);
    writer.exec("BEGIN EXCLUSIVE");
    try {
      const t0 = Date.now();
      const got = collectAuthInputs(process.env);
      assert.equal(got.authDb.kind, "unopenable");
      assert.ok(Date.now() - t0 < 1000);
    } finally {
      writer.close();
    }
  });
});

test("collectAuthInputs: modes and symlinks are reported", () => {
  withHome(({ dir, root }) => {
    const db = join(dir, "opencode.db");
    makeDb(db, []).close();
    chmodSync(db, 0o644);
    const loose = collectAuthInputs(process.env).authFiles.find(
      (f) => f.path === db,
    );
    assert.equal(loose.mode, 0o644);
    assert.equal(loose.symlink, false);
    assert.equal(loose.ownedBySelf, true);
    rmSync(db);
    const target = join(root, "real.db");
    makeDb(target, []).close();
    symlinkSync(target, db);
    const got = collectAuthInputs(process.env);
    assert.equal(got.authFiles.find((f) => f.path === db).symlink, true);
    assert.equal(got.authDb.kind, "unopenable");
  });
});

test("collectAuthInputs: auth.json keys only, secrets stay out", () => {
  withHome(({ dir }) => {
    const auth = join(dir, "auth.json");
    writeFileSync(
      auth,
      JSON.stringify({ "zai-coding-plan": { key: FIXTURE_KEY } }),
      {
        mode: 0o600,
      },
    );
    const got = collectAuthInputs(process.env);
    assert.deepEqual(got.authFile, {
      kind: "ok",
      providers: ["zai-coding-plan"],
    });
    assert.equal(JSON.stringify(got).includes(FIXTURE_KEY), false);
    writeFileSync(auth, `{"${FIXTURE_KEY}":`, { mode: 0o600 });
    let out = "";
    const origOut = process.stdout.write;
    const origErr = process.stderr.write;
    process.stdout.write = (s) => ((out += String(s)), true);
    process.stderr.write = (s) => ((out += String(s)), true);
    let broken;
    try {
      broken = collectAuthInputs(process.env);
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    }
    assert.deepEqual(broken.authFile, { kind: "unreadable" });
    assert.equal(JSON.stringify(broken).includes(FIXTURE_KEY), false);
    assert.equal(out.includes(FIXTURE_KEY), false);
    const verdict = verifyAuthProviders(broken);
    assert.equal(verdict.reason, "auth.json unreadable");
    assert.equal(joined(verdict).includes(FIXTURE_KEY), false);
  });
});

test("collectAuthInputs: directory states", () => {
  withHome(({ dir, root }) => {
    assert.deepEqual(collectAuthInputs(process.env).authDir, {
      mode: 0o700,
      ownedBySelf: true,
      symlink: false,
    });
    chmodSync(dir, 0o775);
    assert.equal(collectAuthInputs(process.env).authDir.mode, 0o775);
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true });
    assert.deepEqual(collectAuthInputs(process.env).authDir, {
      mode: null,
      ownedBySelf: null,
      symlink: false,
    });
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), dir);
    assert.equal(collectAuthInputs(process.env).authDir.symlink, true);
  });
});

test("collectAuthInputs ignores XDG and credential env vars", () => {
  const before = { ...process.env };
  withHome(({ dir, root }) => {
    process.env.XDG_DATA_HOME = join(root, "other");
    process.env.ZAI_API_KEY = FIXTURE_KEY;
    process.env.SARASHINA_API_KEY = FIXTURE_KEY;
    makeDb(join(dir, "opencode.db"), [["sarashina", 1]]).close();
    const got = collectAuthInputs(process.env);
    assert.deepEqual(got.authDb, { kind: "ok", ids: ["sarashina"] });
  });
  assert.deepEqual({ ...process.env }, before);
});

// ---- arguments --------------------------------------------------------------

const GO_KIMI = "opencode-go/kimi-k2.7-code";
const CURRENT_MODEL = GO_KIMI;
const LEGACY_GLM = "zai-coding-plan/glm-5.3";
const SARASHINA_MODEL = "sarashina/sarashina3.2-mini-thinking";
const FREE_GLM = "opencode/glm-5.3-flash-free";
const GO_MODELS = [
  "opencode-go/kimi-k2.7-code",
  "opencode-go/glm-5.3-flash",
  "opencode-go/deepseek-v4.1-flash",
];

function argvOf(over = {}) {
  const base = {
    "--exposure": "external-ok",
    "--model": CURRENT_MODEL,
    "--brief-file": "/tmp/brief.md",
    "--dir": "/tmp/work",
    ...over,
  };
  const out = [];
  for (const [k, v] of Object.entries(base)) {
    if (v !== null) out.push(k, v);
  }
  return out;
}
const parseArgs = (argv, env = {}) =>
  parseOffloadArgs(argv, { cwd: "/tmp/cwd", env });

test("parseOffloadArgs: exposure", () => {
  assert.equal(parseArgs(argvOf()).ok, true);
  assert.equal(
    parseArgs(
      argvOf({ "--exposure": "private-ok", "--model": SARASHINA_MODEL }),
    ).ok,
    false,
  );
  for (const v of [null, "closed", "public", "Private-ok"]) {
    assert.equal(parseArgs(argvOf({ "--exposure": v })).ok, false, String(v));
  }
});

const SENDING_MODELS = [
  "sarashina/sarashina3.2-mini-thinking",
  "opencode-go/kimi-k2.7-code",
  "opencode-go/glm-5.3-flash",
  "opencode/deepseek-v4.1-flash-free",
  "opencode/glm-5.3-flash-free",
];

test("parseOffloadArgs: the accepted model set per exposure is a literal", () => {
  const accepted = (exposure) =>
    SENDING_MODELS.filter(
      (m) => parseArgs(argvOf({ "--exposure": exposure, "--model": m })).ok,
    ).sort();
  assert.deepEqual(accepted("closed"), []);
  assert.deepEqual(accepted("private-ok"), [
    "opencode-go/glm-5.3-flash",
    "opencode-go/kimi-k2.7-code",
  ]);
  assert.deepEqual(accepted("external-ok"), [
    "opencode-go/glm-5.3-flash",
    "opencode-go/kimi-k2.7-code",
    "opencode/deepseek-v4.1-flash-free",
    "opencode/glm-5.3-flash-free",
    "sarashina/sarashina3.2-mini-thinking",
  ]);
});

test("parseOffloadArgs: private-ok refuses every non-Go model with the reason", () => {
  for (const m of [
    SARASHINA_MODEL,
    FREE_GLM,
    "opencode/deepseek-v4.1-flash-free",
  ]) {
    const r = parseArgs(argvOf({ "--exposure": "private-ok", "--model": m }));
    assert.equal(r.ok, false, m);
    assert.match(r.reason, /自分の非公開を渡せる/);
    assert.equal(r.model, m);
    assert.equal(r.exposure, "private-ok");
  }
  for (const m of GO_MODELS) {
    const r = parseArgs(argvOf({ "--exposure": "private-ok", "--model": m }));
    assert.equal(r.ok, true, m);
    assert.equal(r.exposure, "private-ok");
  }
  const noModel = parseArgs(
    argvOf({ "--exposure": "private-ok", "--model": null }),
  );
  assert.equal(noModel.ok, false);
  assert.match(noModel.reason, /--model が要る/);
});

test("parseOffloadArgs: refusal messages for a missing and a closed exposure", () => {
  assert.match(
    parseArgs(argvOf({ "--exposure": null })).reason,
    /--exposure private-ok か external-ok が要る/,
  );
  assert.match(
    parseArgs(argvOf({ "--exposure": "closed" })).reason,
    /--exposure closed では送れない/,
  );
});

test("parseOffloadArgs: exposure in the result follows the null rules", () => {
  assert.equal(parseArgs(argvOf()).exposure, "external-ok");
  assert.equal(
    parseArgs(argvOf({ "--exposure": "closed" })).exposure,
    "closed",
  );
  assert.equal(parseArgs(argvOf({ "--exposure": null })).exposure, null);
  assert.equal(
    parseArgs(argvOf({ "--exposure": "Private-ok" })).exposure,
    null,
  );
  assert.equal(
    parseArgs([...argvOf({ "--exposure": "private-ok" }), "--bogus"]).exposure,
    null,
  );
  assert.equal(
    parseArgs([...argvOf({ "--exposure": "closed" }), "--bogus"]).exposure,
    null,
  );
  assert.equal(
    parseArgs([
      ...argvOf({ "--exposure": "private-ok" }),
      "--exposure",
      "external-ok",
    ]).exposure,
    null,
  );
  assert.equal(
    parseArgs(["--exposure", "private-ok", "--model"]).exposure,
    null,
  );
});

test("parseOffloadArgs: only sendsOut models, exactly once", () => {
  for (const m of [CURRENT_MODEL, SARASHINA_MODEL, FREE_GLM, ...GO_MODELS]) {
    assert.equal(parseArgs(argvOf({ "--model": m })).ok, true, m);
  }
  assert.equal(
    parseArgs(argvOf({ "--model": "opencode-go/grok-4.7" })).ok,
    false,
  );
  assert.equal(parseArgs(argvOf({ "--model": LEGACY_GLM })).ok, false);
  const closed = parseArgs(
    argvOf({ "--exposure": "closed", "--model": SARASHINA_MODEL }),
  );
  assert.equal(closed.ok, false);
  assert.equal(closed.model, SARASHINA_MODEL);
  for (const m of ["sonnet", "gpt-6.1-terra", "x"]) {
    assert.equal(parseArgs(argvOf({ "--model": m })).ok, false, m);
  }
  assert.equal(
    parseArgs([...argvOf({ "--model": "a" }), "--model", "a"]).ok,
    false,
  );
  assert.equal(parseArgs([...argvOf(), "--model", CURRENT_MODEL]).ok, false);
  assert.equal(parseArgs(argvOf({ "--model": null })).model, null);
});

test("parseOffloadArgs: absolute paths and the dir length", () => {
  assert.equal(parseArgs(argvOf({ "--brief-file": "b.md" })).ok, false);
  assert.equal(parseArgs(argvOf({ "--dir": "work" })).ok, false);
  assert.equal(parseArgs(argvOf({ "--dir": null })).args.dir, "/tmp/cwd");
  assert.equal(parseArgs(argvOf({ "--dir": `/${"a".repeat(1023)}` })).ok, true);
  assert.equal(
    parseArgs(argvOf({ "--dir": `/${"a".repeat(1024)}` })).ok,
    false,
  );
  assert.equal(parseArgs(argvOf({ "--plan": "p.md" })).ok, false);
  assert.equal(parseArgs(argvOf({ "--plan": "/p.md" })).args.plan, "/p.md");
  assert.equal(parseArgs([...argvOf(), "--write"]).args.write, true);
  assert.equal(parseArgs([...argvOf(), "--bogus"]).ok, false);
});

test("parseOffloadArgs: proxy variables", () => {
  for (const env of [
    { https_proxy: "http://u:p@h:1" },
    { http_proxy: "socks5://h:1" },
    { HTTPS_PROXY: "http://u:p@h:1" },
    { HTTP_PROXY: "socks5://h:1" },
  ]) {
    assert.equal(parseArgs(argvOf(), env).ok, false, JSON.stringify(env));
  }
  assert.equal(parseArgs(argvOf(), { https_proxy: "http://h:3128" }).ok, true);
  const childEnv = buildChildEnv({
    https_proxy: "http://h:3128",
    PATH: "/bin",
  });
  assert.equal(childEnv.https_proxy, "http://h:3128");
});

// ---- brief and plan ------------------------------------------------------------

function loadText(text) {
  return withHome(({ root }) => {
    const p = join(root, "brief.md");
    writeFileSync(p, text, { mode: 0o600 });
    return loadBrief(p);
  });
}
const loadBytes = (bytes) =>
  withHome(({ root }) => {
    const p = join(root, "brief.md");
    writeFileSync(p, bytes, { mode: 0o600 });
    return loadBrief(p);
  });

test("loadBrief: size, NUL and leading dash", () => {
  assert.equal(loadBytes(Buffer.alloc(0)).ok, false);
  assert.equal(loadBytes(Buffer.alloc(100 * 1024, 0x61)).ok, true);
  assert.equal(loadBytes(Buffer.alloc(100 * 1024 + 1, 0x61)).ok, false);
  assert.equal(loadBytes(Buffer.from("ab\0cd")).ok, false);
  assert.equal(loadText("--attach=x\nrest").ok, false);
  assert.equal(loadText("fine\n--attach=x").ok, true);
});

test("loadBrief: secret shapes are refused without echoing them", () => {
  const cases = [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    ["x ghp_", "a".repeat(36)].join(""),
    ["see sk-ant-", "b".repeat(30)].join(""),
    ["AKIA", "A".repeat(16)].join(""),
  ];
  for (const text of cases) {
    const r = loadText(text);
    assert.equal(r.ok, false, text);
    assert.equal(r.reason.includes("ghp_"), false);
    assert.equal(r.reason.includes("a".repeat(10)), false);
    assert.equal(r.reason.includes("BEGIN"), false);
    assert.equal(r.excerpt, undefined);
  }
  const both = loadText(`${["ghp_", "a".repeat(36)].join("")} and @/etc/hosts`);
  assert.equal(both.ok, false);
  assert.match(both.reason, /秘密/);
  assert.equal(both.excerpt, undefined);
});

// Fake secrets are joined from pieces at run time so the repository's own
// secret scanners do not see a whole one in this file.
const j = (...parts) => parts.join("");
const SHAPE_NAME = {
  userinfo: /URL の userinfo の形/,
  jwt: /JWT の形/,
  google: /Google の API キーの形/,
  sk: /sk- の鍵の形/,
};

test("loadBrief: URL userinfo with user and password is refused, naming the shape", () => {
  for (const text of [
    j("https://user:", "token123", "@github.com/x"),
    j("https://user:", "token123", "\uff20github.com/x"),
    j("git clone https://me:", "p%40ss", "@example.com/r.git"),
    j("ssh://deploy:", "hunter2", "@host.example/x"),
  ]) {
    const r = loadText(text);
    assert.equal(r.ok, false, text);
    assert.match(r.reason, SHAPE_NAME.userinfo, text);
    assert.equal(r.reason.includes("token123"), false);
    assert.equal(r.excerpt, undefined);
  }
});

test("loadBrief: URL userinfo that is a lone token of 20+ characters is refused", () => {
  const token = "abcdefghijklmnopqrstuvwx";
  assert.equal(token.length, 24);
  for (const text of [
    j("https://", token, "@github.com/x"),
    j("https://", token, "\uff20github.com/x"),
    j("https://", "A1_-".repeat(5), "@github.com/x"),
  ]) {
    const r = loadText(text);
    assert.equal(r.ok, false, text);
    assert.match(r.reason, SHAPE_NAME.userinfo, text);
  }
});

test("loadBrief: short user names, ports and a query @ are not userinfo secrets", () => {
  for (const text of [
    "ssh://git@github.com/berlysia/x.git",
    "https://example.com/?mail=a@b",
    "https://example.com:8080?mail=a@b",
    "https://example.com:8080/path",
    "https://github.com/x",
    j("https://", "abcdefghijklmnopqrs", "@github.com/x"),
  ]) {
    const r = loadText(text);
    assert.equal(r.ok, true, `${text}: ${r.reason}`);
  }
});

test("loadBrief: a JWT of three segments is refused", () => {
  const jwt = j(
    "eyJ",
    "h".repeat(10),
    ".",
    "p".repeat(10),
    ".",
    "s".repeat(10),
  );
  const r = loadText(`Authorization: Bearer ${jwt}`);
  assert.equal(r.ok, false);
  assert.match(r.reason, SHAPE_NAME.jwt);
  assert.equal(r.reason.includes("eyJ"), false);
  for (const text of [
    j("eyJ", "h".repeat(10), ".", "p".repeat(10)),
    "eyJ",
    j("eyJ", "h".repeat(10), ".", ".", "s".repeat(10)),
  ]) {
    assert.equal(loadText(text).ok, true, text);
  }
});

test("loadBrief: a Google API key with - or _ in its 35 characters is refused", () => {
  for (const body of [
    "a".repeat(35),
    j("a".repeat(10), "-", "b".repeat(24)),
    j("_", "c".repeat(34)),
  ]) {
    assert.equal(body.length, 35);
    const r = loadText(j("key=", "AIza", body));
    assert.equal(r.ok, false, body);
    assert.match(r.reason, SHAPE_NAME.google);
  }
  assert.equal(loadText(j("AIza", "a".repeat(34))).ok, true);
});

test("loadBrief: an sk- key of 20+ characters is refused, including sk-proj-", () => {
  for (const text of [
    j("sk-proj-", "A1b2".repeat(10)),
    j("OPENAI_API_KEY=sk-", "d".repeat(20)),
    j("(sk-", "e".repeat(48), ")"),
    j("sk-", "c".repeat(30)),
  ]) {
    const r = loadText(text);
    assert.equal(r.ok, false, text);
    assert.match(r.reason, SHAPE_NAME.sk, text);
  }
});

test("loadBrief: words that merely contain sk- and short sk- text pass", () => {
  for (const text of [
    "risk-assessment",
    "task-runner",
    "https://github.com/x",
    "disk-usage-report-for-the-whole-machine",
    j("sk-", "c".repeat(19)),
    "ask-me-anything-about-the-plan",
  ]) {
    assert.equal(loadText(text).ok, true, text);
  }
});

test("secret shapes: no tracked docs/decisions document matches any shape", () => {
  const loaded = loadExposureRules();
  assert.equal(loaded.ok, true);
  const dir = new URL("../docs/decisions/", import.meta.url);
  const files = readdirSync(dir).filter((n) => n.endsWith(".md"));
  assert.ok(files.length > 0);
  const hits = [];
  for (const name of files) {
    const text = readFileSync(new URL(name, dir), "utf8");
    for (const shape of loaded.rules.secretShapes) {
      // names only: the matched text is never put into the message
      if (shape.pattern.test(text)) hits.push(`${name}: ${shape.name}`);
    }
  }
  assert.deepEqual(hits, []);
});

test("checkBriefBytes: adversarial 100KB inputs finish within one second each", () => {
  const size = 100 * 1024;
  const fill = (unit) =>
    unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  const inputs = {
    colons: ":".repeat(size),
    "sk- repeated": fill("sk-"),
    "sk-sk- with a leading letter": fill("xsk-"),
    "eyJ repeated": fill("eyJ"),
    "eyJ with dots": fill("eyJa."),
    "scheme repeated": fill("://a:"),
    "scheme with long user": fill(j("://", "a".repeat(300), ":")),
    "scheme with long token": fill(j("://", "a".repeat(300))),
    "AIza repeated": fill("AIza"),
    "one long segment": j("eyJ", "a".repeat(size - 3)),
  };
  for (const [label, text] of Object.entries(inputs)) {
    const bytes = Buffer.from(text);
    assert.equal(bytes.length <= size, true, label);
    const start = performance.now();
    offloadModule.checkBriefBytes(bytes);
    const ms = performance.now() - start;
    assert.ok(ms < 1000, `${label}: ${ms.toFixed(0)} ms`);
  }
});

test("loadBrief: attachment-looking @ is refused with an excerpt", () => {
  const refused = [
    "見て @/etc/hosts",
    "@~/.ssh/id_ed25519",
    "(@/etc/passwd)",
    ":@/etc/hosts",
    '"@/x"',
    "[@~/.ssh/id_ed25519]",
    "@../../.ssh/id_rsa",
    "@.env",
    "@src/a.ts",
    "`@types/node`",
    "x@/etc/hosts",
    ".@/x",
    "-@~/x",
    "_@../x",
    "見て@/etc/hosts",
    "見て@src/a.ts",
  ];
  for (const text of refused) {
    const input = text.startsWith("-") ? `ok ${text}` : text;
    const r = loadText(input);
    assert.equal(r.ok, false, text);
    assert.match(r.reason, /添付に見える @/);
    assert.ok(r.excerpt?.includes("@"), text);
  }
  const controls = loadText("a\u001b[31m\n@/x");
  assert.equal(controls.ok, false);
  assert.equal(controls.excerpt.includes("\u001b"), false);
  assert.equal(controls.excerpt.includes("\n"), false);
  assert.match(controls.excerpt, /\\u001b/);
  const c1 = loadText("a\u009b@/x");
  assert.doesNotMatch(c1.excerpt, /\u009b/);
  assert.match(c1.excerpt, /\\u009b/);
});

test("loadBrief: ordinary text passes", () => {
  for (const text of [
    "password=x is only a word",
    "a@b.example",
    "user.name@host.example",
    "メールは @ で区切る",
  ]) {
    assert.equal(loadText(text).ok, true, text);
  }
});

test("loadBrief and hashPlanFile: only regular files read from one fd", () => {
  withHome(({ root }) => {
    const real = join(root, "real.md");
    writeFileSync(real, "hello", { mode: 0o600 });
    const link = join(root, "link.md");
    symlinkSync(real, link);
    assert.equal(loadBrief(link).ok, false);
    assert.equal(hashPlanFile(link).ok, false);
    const fifo = join(root, "fifo");
    execFileSync("mkfifo", [fifo]);
    assert.equal(hashPlanFile(fifo).ok, false);
    assert.equal(loadBrief(fifo).ok, false);
    assert.equal(hashPlanFile("/dev/zero").ok, false);
    const plan = hashPlanFile(real);
    assert.equal(plan.ok, true);
    assert.match(plan.sha256, /^[0-9a-f]{64}$/);
    const big = join(root, "big.md");
    writeFileSync(big, Buffer.alloc(1024 * 1024 + 1));
    assert.equal(hashPlanFile(big).ok, false);
  });
});

// ---- record and verification ------------------------------------------------

const HEX = (c) => c.repeat(64);
function goodRecord(over = {}) {
  return {
    v: 2,
    realpath: "/opt/opencode/bin/opencode",
    executableSha256: HEX("a"),
    targets: [{ path: "/opt/opencode/real", sha256: HEX("b") }],
    version: "2.2.0",
    configSha256: HEX("c"),
    rows: [{ model: CURRENT_MODEL, verifiedAt: "2026-10-29T00:00:00.000Z" }],
    ...over,
  };
}
const TOOL_PATH = "/h/.config/opencode/plugins/safe_grep.ts";
const parseRec = (o) => parseVerifiedRecord(Buffer.from(JSON.stringify(o)));

function inputsFor(record, over = {}) {
  return {
    realpath: record.realpath,
    executableSha256: record.executableSha256,
    targetSha256: Object.fromEntries(
      record.targets.map((t) => [t.path, t.sha256]),
    ),
    configSha256: record.configSha256,
    foundConfigPaths: [],
    pluginFilePath: TOOL_PATH,
    pluginsDir: { kind: "absent" },
    requiredTargets: [],
    record: parseRec(record),
    ...inputs({
      authFile: okFile(["opencode-go"]),
      authFiles: [F(AUTH)],
    }),
    ...over,
  };
}

test("parseVerifiedRecord: malformed records are broken, v mismatch is its own state", () => {
  assert.equal(parseRec(goodRecord()).kind, "ok");
  assert.equal(parseRec({ ...goodRecord(), note: "extra" }).kind, "ok");
  assert.deepEqual(parseRec(goodRecord({ v: 1 })), { kind: "version", v: 1 });
  assert.deepEqual(parseRec(goodRecord({ v: 3 })), { kind: "version", v: 3 });
  const without = (key) => {
    const r = goodRecord();
    delete r[key];
    return r;
  };
  const bad = [
    without("rows"),
    goodRecord({ rows: [] }),
    goodRecord({ rows: "a" }),
    goodRecord({ rows: [{ model: CURRENT_MODEL }] }),
    goodRecord({ rows: [{ model: "", verifiedAt: "2026-10-29T00:00:00Z" }] }),
    goodRecord({ rows: [{ model: CURRENT_MODEL, verifiedAt: "x" }] }),
    goodRecord({
      rows: [
        { model: CURRENT_MODEL, verifiedAt: "2026-10-29T00:00:00Z" },
        { model: CURRENT_MODEL, verifiedAt: "2026-10-29T00:00:00Z" },
      ],
    }),
    goodRecord({ executableSha256: 12 }),
    goodRecord({ executableSha256: "a".repeat(63) }),
    goodRecord({ executableSha256: HEX("A") }),
    goodRecord({ realpath: "relative/opencode" }),
    goodRecord({ targets: [{ path: "/x" }] }),
    goodRecord({ targets: [{ path: "x", sha256: HEX("b") }] }),
    goodRecord({ version: "" }),
    goodRecord({ version: "  " }),
    goodRecord({ v: "1" }),
    [1, 2],
  ];
  for (const r of bad) {
    assert.equal(parseRec(r).kind, "broken", JSON.stringify(r));
  }
  assert.equal(parseVerifiedRecord(Buffer.from("{not json")).kind, "broken");
});

test("verifyOffload: each mismatch is refused, a full match passes", () => {
  const rec0 = goodRecord();
  const ok = verifyOffload(inputsFor(rec0));
  assert.deepEqual(ok, { ok: true, models: [CURRENT_MODEL] });

  const missing = verifyOffload(
    inputsFor(rec0, { record: { kind: "missing" } }),
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.check, "verify");
  assert.match(missing.recovery.join("\n"), /opencode-containment\.mjs/);

  const v1 = verifyOffload(
    inputsFor(rec0, { record: parseRec(goodRecord({ v: 1 })) }),
  );
  assert.equal(v1.ok, false);
  assert.match(v1.reason, /形式の版が違う記録（v=1）/);

  for (const state of [
    { realpath: "/elsewhere/opencode" },
    { executableSha256: HEX("d") },
    { targetSha256: { "/opt/opencode/real": HEX("d") } },
    { targetSha256: {} },
    { configSha256: HEX("d") },
    { configSha256: null },
  ]) {
    const r = verifyOffload(inputsFor(rec0, state));
    assert.equal(r.ok, false, JSON.stringify(state));
    assert.equal(r.check, "verify");
  }
  for (const found of [
    ["/h/.config/opencode/plugin"],
    ["/h/.config/opencode/opencode.json"],
    ["/h/.opencode/plugin"],
  ]) {
    assert.equal(
      verifyOffload(inputsFor(rec0, { foundConfigPaths: found })).ok,
      false,
      found[0],
    );
  }
});

const SANDBOX_PATH = "/h/.config/opencode/plugins/sandbox_run.ts";
const toolEntry = (over = {}) => ({
  name: "safe_grep.ts",
  regular: true,
  sha256: HEX("e"),
  ...over,
});
const sandboxEntry = (over = {}) => ({
  name: "sandbox_run.ts",
  regular: true,
  sha256: HEX("f"),
  ...over,
});
const twoPlugins = () => [toolEntry(), sandboxEntry()];
const withTool = (over = {}) =>
  goodRecord({
    targets: [
      { path: "/opt/opencode/real", sha256: HEX("b") },
      { path: TOOL_PATH, sha256: HEX("e") },
      { path: SANDBOX_PATH, sha256: HEX("f") },
    ],
    ...over,
  });
const toolInputs = (record, entries, over = {}) =>
  inputsFor(record, {
    pluginsDir: { kind: "listing", entries },
    ...over,
  });

test("verifyOffload: plugins/ is allowed only as exactly the recorded safe_grep.ts and sandbox_run.ts", () => {
  const rec = withTool();
  assert.deepEqual(verifyOffload(toolInputs(rec, twoPlugins())), {
    ok: true,
    models: [CURRENT_MODEL],
  });
  const refused = (r, pattern, label) => {
    assert.equal(r.ok, false, label);
    assert.match(r.reason, pattern, label);
  };
  const hashLess = /ハッシュが記録に無い/;
  refused(
    verifyOffload(
      toolInputs(rec, [toolEntry({ sha256: HEX("a") }), sandboxEntry()]),
    ),
    /検索ツールのファイルが記録と違う|ハッシュが記録に無い/,
    "different hash",
  );
  refused(
    verifyOffload(
      toolInputs(rec, [toolEntry(), sandboxEntry({ sha256: HEX("a") })]),
    ),
    /sandbox_run\.ts が記録と違う|ハッシュが記録に無い/,
    "different hash of sandbox_run",
  );
  // A hash that matches the record but sits in an unlisted shape.
  const tooMany = [
    ...twoPlugins(),
    toolEntry({ name: "other.ts", sha256: null }),
  ];
  refused(
    verifyOffload(toolInputs(rec, tooMany)),
    /ちょうど 2 つでない/,
    "three files",
  );
  refused(
    verifyOffload(toolInputs(rec, [toolEntry()])),
    /ちょうど 2 つでない/,
    "only safe_grep (one-sided layout)",
  );
  refused(
    verifyOffload(toolInputs(rec, [sandboxEntry()])),
    /ちょうど 2 つでない/,
    "only sandbox_run",
  );
  refused(
    verifyOffload(
      toolInputs(rec, [toolEntry(), sandboxEntry({ name: ".hidden" })]),
    ),
    /safe_grep\.ts と sandbox_run\.ts だけ/,
    "hidden file",
  );
  refused(
    verifyOffload(
      toolInputs(rec, [toolEntry(), sandboxEntry({ name: "other.ts" })]),
    ),
    /safe_grep\.ts と sandbox_run\.ts だけ/,
    "other name",
  );
  refused(
    verifyOffload(
      toolInputs(rec, [toolEntry(), sandboxEntry({ regular: false })]),
    ),
    /safe_grep\.ts と sandbox_run\.ts だけ/,
    "symlink or directory",
  );
  refused(
    verifyOffload(toolInputs(rec, [])),
    /ちょうど 2 つでない（空）/,
    "empty dir",
  );
  refused(
    verifyOffload(
      inputsFor(rec, { pluginsDir: { kind: "unusable", reason: "x" } }),
    ),
    /記録に無い opencode の設定がある/,
    "unusable",
  );
  // The record does not carry the tools' hashes.
  refused(
    verifyOffload(toolInputs(goodRecord(), twoPlugins())),
    hashLess,
    "no target",
  );
  refused(
    verifyOffload(
      toolInputs(
        goodRecord({
          targets: [
            { path: "/elsewhere/safe_grep.ts", sha256: HEX("e") },
            { path: "/elsewhere/sandbox_run.ts", sha256: HEX("f") },
          ],
        }),
        twoPlugins(),
      ),
    ),
    hashLess,
    "target for another path",
  );
});

test("verifyOffload: a recorded tool target with a changed or missing file names the tool, not the launcher", () => {
  const rec = withTool();
  const changed = verifyOffload(
    toolInputs(rec, twoPlugins(), {
      targetSha256: {
        "/opt/opencode/real": HEX("b"),
        [TOOL_PATH]: HEX("f"),
        [SANDBOX_PATH]: HEX("f"),
      },
    }),
  );
  assert.equal(changed.ok, false);
  assert.match(changed.reason, /検索ツールのファイルが記録と違う/);
  assert.doesNotMatch(changed.reason, /launcher/);
  const gone = verifyOffload(
    inputsFor(rec, {
      targetSha256: { "/opt/opencode/real": HEX("b"), [TOOL_PATH]: null },
    }),
  );
  assert.equal(gone.ok, false);
  assert.match(gone.reason, /検索ツールのファイルが記録と違う/);
  const launcher = verifyOffload(
    toolInputs(rec, twoPlugins(), {
      targetSha256: {
        "/opt/opencode/real": HEX("d"),
        [TOOL_PATH]: HEX("e"),
        [SANDBOX_PATH]: HEX("f"),
      },
    }),
  );
  assert.match(launcher.reason, /launcher の実体が記録と違う/);
});

const DELEGATION = "/h/.local/share/delegation";
const REQUIRED = [
  { path: TOOL_PATH, label: "safe_grep.ts" },
  { path: SANDBOX_PATH, label: "sandbox_run.ts" },
  { path: `${DELEGATION}/offload-run.ts`, label: "offload-run.ts" },
  { path: `${DELEGATION}/offload-run-core.ts`, label: "offload-run-core.ts" },
  { path: `${DELEGATION}/exposure-rules.ts`, label: "exposure-rules.ts" },
  { path: `${DELEGATION}/exposure-rules.json`, label: "exposure-rules.json" },
  { path: "/usr/lib/bwrap-real/bwrap", label: "bwrap" },
];
const sevenTargets = () =>
  REQUIRED.map((t, i) => ({
    path: t.path,
    sha256: HEX("0123456789abcdef"[i]),
  }));
const sevenRecord = (targets = sevenTargets()) => goodRecord({ targets });
const sevenInputs = (record, over = {}) =>
  inputsFor(record, {
    requiredTargets: REQUIRED,
    pluginsDir: {
      kind: "listing",
      entries: [
        { name: "safe_grep.ts", regular: true, sha256: HEX("0") },
        { name: "sandbox_run.ts", regular: true, sha256: HEX("1") },
      ],
    },
    ...over,
  });

test("verifyOffload: all seven targets recorded and matching passes", () => {
  assert.deepEqual(verifyOffload(sevenInputs(sevenRecord())), {
    ok: true,
    models: [CURRENT_MODEL],
  });
});

test("verifyOffload: changing any one of the seven refuses and names that file", () => {
  for (const t of REQUIRED) {
    const rec = sevenRecord();
    const r = verifyOffload(
      sevenInputs(rec, {
        targetSha256: {
          ...Object.fromEntries(rec.targets.map((x) => [x.path, x.sha256])),
          [t.path]: HEX("d"),
        },
      }),
    );
    assert.equal(r.ok, false, t.label);
    assert.equal(r.check, "verify", t.label);
    assert.ok(r.reason.includes(t.label), `${t.label}: ${r.reason}`);
    assert.ok(r.reason.includes(t.path), `${t.label}: ${r.reason}`);
  }
});

test("verifyOffload: an old record lacking any of the seven is refused as stale", () => {
  for (const t of REQUIRED) {
    const rec = sevenRecord(sevenTargets().filter((x) => x.path !== t.path));
    const r = verifyOffload(sevenInputs(rec));
    assert.equal(r.ok, false, t.label);
    assert.match(r.reason, /閉じ込めの確認が古い/, t.label);
    assert.ok(r.reason.includes(t.label), `${t.label}: ${r.reason}`);
  }
  // The pre-plan-2 record: safe_grep.ts alone.
  const old = sevenRecord([{ path: TOOL_PATH, sha256: HEX("0") }]);
  assert.equal(verifyOffload(sevenInputs(old)).ok, false);
});

test("verifyOffload: an unresolvable bwrap is refused", () => {
  const required = REQUIRED.map((t) =>
    t.label === "bwrap" ? { path: null, label: "bwrap" } : t,
  );
  const r = verifyOffload(
    sevenInputs(sevenRecord(), { requiredTargets: required }),
  );
  assert.equal(r.ok, false);
  assert.match(r.reason, /bwrap/);
});

test("requiredTargetsOf: seven targets, bwrap resolved like offload-run's findOnPath", () => {
  withHome(({ root }) => {
    const realDir = join(root, "real");
    const binDir = join(root, "bin");
    mkdirSync(realDir);
    mkdirSync(binDir);
    writeFileSync(join(realDir, "bwrap-real"), "#!/bin/sh\n", { mode: 0o755 });
    symlinkSync(join(realDir, "bwrap-real"), join(binDir, "bwrap"));
    const t = requiredTargetsOf({ HOME: root, PATH: `relative:${binDir}` });
    assert.deepEqual(
      t.map((x) => x.path),
      [
        join(root, ".config/opencode/plugins/safe_grep.ts"),
        join(root, ".config/opencode/plugins/sandbox_run.ts"),
        join(root, ".local/share/delegation/offload-run.ts"),
        join(root, ".local/share/delegation/offload-run-core.ts"),
        join(root, ".local/share/delegation/exposure-rules.ts"),
        join(root, ".local/share/delegation/exposure-rules.json"),
        realpathSync(join(realDir, "bwrap-real")),
      ],
    );
    const none = requiredTargetsOf({ HOME: root, PATH: "/nonexistent" });
    assert.equal(none.length, 7);
    assert.equal(none[6].path, null);
  });
});

test("verifyOffload: no plugins/ passes whether the record has targets or not", () => {
  for (const rec of [goodRecord({ targets: [] }), goodRecord(), withTool()]) {
    const inputs = inputsFor(rec, {
      targetSha256: Object.fromEntries(
        rec.targets.map((t) => [t.path, t.sha256]),
      ),
    });
    assert.equal(verifyOffload(inputs).ok, true);
  }
});

test("verifyOffload: a missing opencode is resolve, whatever the record says", () => {
  for (const record of [
    { kind: "missing" },
    { kind: "broken", reason: "x" },
    parseRec(goodRecord()),
  ]) {
    const r = verifyOffload(
      inputsFor(goodRecord(), { realpath: null, record }),
    );
    assert.equal(r.ok, false);
    assert.equal(r.check, "resolve");
  }
});

test("verifyOffload: the credential comparison is part of it", () => {
  const r = verifyOffload(
    inputsFor(goodRecord(), { authDb: { kind: "ok", ids: ["anthropic"] } }),
  );
  assert.equal(r.ok, false);
  assert.match(r.recovery.join("\n"), /auth logout anthropic/);
});

test("verifyOffload: rows are judged per model against the stored providers", () => {
  const row = (model) => ({ model, verifiedAt: "2026-10-29T00:00:00.000Z" });
  const two = goodRecord({ rows: [row(LEGACY_GLM), row(GO_KIMI)] });
  const withAuth = (providers) =>
    inputsFor(two, {
      authFile: okFile(providers),
      authFiles: [F(AUTH)],
    });
  // The old GLM row remains readable but is no longer an accepted model.
  assert.deepEqual(verifyOffload(withAuth(["opencode-go"])), {
    ok: true,
    models: [GO_KIMI],
  });
  const removed = verifyOffload(withAuth(["zai-coding-plan"]));
  assert.equal(removed.ok, false);
  assert.match(
    removed.recovery.join("\n"),
    /opencode auth logout zai-coding-plan/,
  );
  assert.deepEqual(verifyOffload(withAuth(["opencode-go", "sarashina"])), {
    ok: true,
    models: [GO_KIMI],
  });
  // no row has its provider stored: nothing usable
  const none = verifyOffload(withAuth(["sarashina"]));
  assert.equal(none.ok, false);
  assert.equal(none.check, "verify");
  // the base differs: every row is void
  const moved = verifyOffload({
    ...withAuth(["opencode-go"]),
    configSha256: HEX("d"),
  });
  assert.equal(moved.ok, false);
  // a free-tier model needs no stored credential
  assert.deepEqual(usableRows([row(FREE_GLM)], []), [row(FREE_GLM)]);
});

test("row operations: upsert and remove keep the other rows", () => {
  const base = parseRec(goodRecord()).record;
  const t1 = new Date("2026-11-01T00:00:00.000Z");
  const added = upsertRow(base, GO_KIMI, t1);
  assert.deepEqual(
    added.rows.map((r) => r.model),
    [GO_KIMI],
  );
  const refreshed = upsertRow(added, SARASHINA_MODEL, t1);
  assert.deepEqual(
    refreshed.rows.map((r) => [r.model, r.verifiedAt]),
    [
      [GO_KIMI, t1.toISOString()],
      [SARASHINA_MODEL, t1.toISOString()],
    ],
  );
  assert.deepEqual(
    removeRow(refreshed, GO_KIMI).rows.map((r) => r.model),
    [SARASHINA_MODEL],
  );
  assert.equal(removeRow(base, GO_KIMI), null);
  assert.deepEqual(recordBaseDiff(base, { ...base, version: "9" }), [
    "version",
  ]);
  assert.deepEqual(
    recordBaseDiff(base, { ...base, targets: [], configSha256: HEX("d") }),
    ["configSha256", "targets"],
  );
  assert.deepEqual(recordBaseDiff(base, { ...base }), []);
});

test("buildVerifiedRecord output passes verifyOffload and parses back", () => {
  const rec0 = goodRecord();
  const base = inputsFor(rec0, {
    authFile: { kind: "ok", providers: ["opencode-go"] },
    authDb: { kind: "ok", ids: ["sarashina", "opencode-go"] },
  });
  const built = buildVerifiedRecord({
    inputs: base,
    version: " 2.2.0\n",
    models: [CURRENT_MODEL],
    targets: rec0.targets,
    now: new Date("2026-10-29T00:00:00Z"),
  });
  assert.equal(built.v, 2);
  assert.deepEqual(
    built.rows.map((r) => r.model),
    [CURRENT_MODEL],
  );
  assert.equal(built.version, "2.2.0");
  const reparsed = parseRec(built);
  assert.equal(reparsed.kind, "ok");
  assert.deepEqual(verifyOffload({ ...base, record: reparsed }), {
    ok: true,
    models: [CURRENT_MODEL],
  });
  assert.throws(() =>
    buildVerifiedRecord({
      inputs: { ...base, realpath: null },
      version: "1",
      models: [CURRENT_MODEL],
      targets: [],
      now: new Date(),
    }),
  );
});

test("collectOffloadInputs and verifyOffload against a fake opencode", () => {
  withHome(({ root }) => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    const exe = join(bin, "opencode");
    writeFileSync(exe, "#!/bin/sh\necho 2.2.0\n", { mode: 0o755 });
    const cfgDir = join(root, ".config", "opencode");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "opencode.jsonc"), "{}\n");
    const env = { HOME: root, PATH: bin };
    const targets = seedEntranceFiles(env, bin);
    const first = collectOffloadInputs(env);
    assert.equal(first.realpath, exe);
    assert.equal(first.record.kind, "missing");
    assert.equal(verifyOffload(first).ok, false);

    const record = buildVerifiedRecord({
      inputs: first,
      version: "2.2.0",
      models: [CURRENT_MODEL],
      targets,
      now: new Date(),
    });
    mkdirSync(offloadDirPath(env), { recursive: true, mode: 0o700 });
    writeFileSync(offloadRecordPath(env), JSON.stringify(record));
    const authDir = join(root, ".local", "share", "opencode");
    writeFileSync(
      join(authDir, "auth.json"),
      JSON.stringify({ "opencode-go": { key: "fixture" } }),
      { mode: 0o600 },
    );
    assert.deepEqual(verifyOffload(collectOffloadInputs(env)), {
      ok: true,
      models: [CURRENT_MODEL],
    });

    // Files opencode itself writes next to the config do not count.
    writeFileSync(join(cfgDir, "service.json"), "{}");
    mkdirSync(join(cfgDir, "node_modules", "x"), { recursive: true });
    assert.equal(verifyOffload(collectOffloadInputs(env)).ok, true);

    mkdirSync(join(cfgDir, "plugin"));
    assert.equal(verifyOffload(collectOffloadInputs(env)).ok, false);
    rmSync(join(cfgDir, "plugin"), { recursive: true });
    writeFileSync(join(cfgDir, "opencode.jsonc"), "{ }\n");
    assert.equal(verifyOffload(collectOffloadInputs(env)).ok, false);
  });
});

test("collectOffloadInputs reads plugins/ once into one snapshot", () => {
  withHome(({ root }) => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFakeBin(join(bin, "opencode"), "#!/bin/sh\necho 2.2.0\n");
    const cfg = join(root, ".config", "opencode");
    const plugins = join(cfg, "plugins");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "opencode.jsonc"), "{}\n");
    const env = { HOME: root, PATH: bin };
    const state = () => collectOffloadInputs(env).pluginsDir;
    const sha = (text) => createHash("sha256").update(text).digest("hex");

    assert.deepEqual(state(), { kind: "absent" });
    assert.deepEqual(collectOffloadInputs(env).foundConfigPaths, []);

    mkdirSync(plugins);
    assert.deepEqual(state(), { kind: "listing", entries: [] });
    writeFileSync(join(plugins, "safe_grep.ts"), "tool\n");
    writeFileSync(join(plugins, "sandbox_run.ts"), "sandbox\n");
    assert.deepEqual(state(), {
      kind: "listing",
      entries: [
        { name: "safe_grep.ts", regular: true, sha256: sha("tool\n") },
        { name: "sandbox_run.ts", regular: true, sha256: sha("sandbox\n") },
      ],
    });
    assert.equal(
      collectOffloadInputs(env).pluginFilePath,
      join(plugins, "safe_grep.ts"),
    );
    // plugins/ does not count as an unrecorded config path by itself.
    assert.deepEqual(collectOffloadInputs(env).foundConfigPaths, []);

    writeFileSync(join(plugins, ".hidden"), "x");
    const three = state();
    assert.equal(three.entries.length, 3);
    assert.ok(three.entries.every((e) => e.sha256 === null));
    rmSync(join(plugins, ".hidden"));
    mkdirSync(join(plugins, "sub"));
    assert.equal(state().entries.find((e) => e.name === "sub").regular, false);
    rmSync(join(plugins, "sub"), { recursive: true });

    // A symlink is listed as not regular and is not hashed.
    rmSync(join(plugins, "safe_grep.ts"));
    writeFileSync(join(root, "real.ts"), "tool\n");
    symlinkSync(join(root, "real.ts"), join(plugins, "safe_grep.ts"));
    assert.deepEqual(state(), {
      kind: "listing",
      entries: [
        { name: "safe_grep.ts", regular: false, sha256: null },
        { name: "sandbox_run.ts", regular: true, sha256: sha("sandbox\n") },
      ],
    });

    // plugins itself as a symlink or a file is unusable; tools and singular `tool` are refused.
    rmSync(plugins, { recursive: true });
    symlinkSync(join(root, "real.ts"), plugins);
    assert.equal(state().kind, "unusable");
    rmSync(plugins);
    mkdirSync(join(cfg, "tools"));
    assert.deepEqual(collectOffloadInputs(env).foundConfigPaths, [
      join(cfg, "tools"),
    ]);
    rmSync(join(cfg, "tools"), { recursive: true });
    mkdirSync(join(cfg, "tool"));
    assert.deepEqual(collectOffloadInputs(env).foundConfigPaths, [
      join(cfg, "tool"),
    ]);
  });
});

test("verifyOffload end to end: the recorded plugins and entrance files pass, a changed or extra file does not", () => {
  withHome(({ root }) => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "opencode"), "#!/bin/sh\necho 2.2.0\n", {
      mode: 0o755,
    });
    writeFileSync(join(bin, "bwrap"), "#!/bin/sh\n", { mode: 0o755 });
    const cfg = join(root, ".config", "opencode");
    const plugins = join(cfg, "plugins");
    const toolFile = join(plugins, "safe_grep.ts");
    const sandboxFile = join(plugins, "sandbox_run.ts");
    const delegation = join(root, ".local", "share", "delegation");
    mkdirSync(plugins, { recursive: true });
    mkdirSync(delegation, { recursive: true });
    writeFileSync(join(cfg, "opencode.jsonc"), "{}\n");
    writeFileSync(toolFile, "tool v1\n");
    writeFileSync(sandboxFile, "sandbox v1\n");
    for (const f of [
      "offload-run.ts",
      "offload-run-core.ts",
      "exposure-rules.ts",
      "exposure-rules.json",
    ]) {
      writeFileSync(join(delegation, f), `${f} v1\n`);
    }
    const env = { HOME: root, PATH: bin };
    const required = () => requiredTargetsOf(env);
    const shaOf = (path) =>
      createHash("sha256").update(readFileSync(path)).digest("hex");
    const recordTargets = (paths) =>
      paths.map((path) => ({ path, sha256: shaOf(path) }));
    const writeRecord = (paths) => {
      const record = buildVerifiedRecord({
        inputs: collectOffloadInputs(env),
        version: "2.2.0",
        models: [CURRENT_MODEL],
        targets: recordTargets(paths),
        now: new Date(),
      });
      mkdirSync(offloadDirPath(env), { recursive: true, mode: 0o700 });
      writeFileSync(offloadRecordPath(env), JSON.stringify(record));
    };
    writeRecord(required().map((t) => t.path));
    writeFileSync(
      join(root, ".local", "share", "opencode", "auth.json"),
      JSON.stringify({ "opencode-go": { key: "fixture" } }),
      { mode: 0o600 },
    );
    const verdict = () => verifyOffload(collectOffloadInputs(env));
    assert.equal(verdict().ok, true, verdict().reason);
    writeFileSync(join(plugins, "extra.ts"), "x");
    assert.equal(verdict().ok, false);
    rmSync(join(plugins, "extra.ts"));
    writeFileSync(toolFile, "tool v2\n");
    assert.match(verdict().reason, /検索ツールのファイルが記録と違う/);
    writeFileSync(toolFile, "tool v1\n");
    assert.equal(verdict().ok, true);
    writeFileSync(sandboxFile, "sandbox v2\n");
    assert.match(verdict().reason, /sandbox_run\.ts が記録と違う/);
    writeFileSync(sandboxFile, "sandbox v1\n");
    writeFileSync(join(delegation, "offload-run-core.ts"), "core v2\n");
    assert.match(verdict().reason, /offload-run-core\.ts が記録と違う/);
    writeFileSync(
      join(delegation, "offload-run-core.ts"),
      "offload-run-core.ts v1\n",
    );
    assert.equal(verdict().ok, true);
    rmSync(toolFile);
    assert.equal(verdict().ok, false);
    writeFileSync(toolFile, "tool v1\n");
    // A record from before plan-2 (safe_grep.ts alone) is stale.
    writeRecord([toolFile]);
    assert.match(verdict().reason, /閉じ込めの確認が古い/);
  });
});

test("deny lists: matching and the jsonc mirror stays in sync later", () => {
  assert.ok(READ_DENY.includes("**/.env"));
  assert.ok(EDIT_DENY.includes("package.json"));
  for (const p of READ_DENY) assert.ok(EDIT_DENY.includes(p), p);
});

test("SECRET_FILE_PATTERNS: every entry is a READ_DENY entry", () => {
  assert.ok(SECRET_FILE_PATTERNS.length > 0);
  for (const p of SECRET_FILE_PATTERNS) assert.ok(READ_DENY.includes(p), p);
  for (const p of [".git", ".tmp/**", "node_modules/**", ".claude/**"]) {
    assert.ok(!SECRET_FILE_PATTERNS.includes(p), p);
  }
});

test("exposure rules: the lists loaded from the JSON equal the pre-move constants", () => {
  assert.deepEqual([...readDeny()], READ_DENY_BEFORE);
  assert.deepEqual([...editDenyExtra()], EDIT_DENY_EXTRA_BEFORE);
  assert.deepEqual(
    [...editDeny()],
    [...READ_DENY_BEFORE, ...EDIT_DENY_EXTRA_BEFORE],
  );
  assert.deepEqual([...secretFilePatterns()], SECRET_FILE_PATTERNS_BEFORE);
});

test("exposure rules: the JSON has the agreed shape and the three original secret shapes", () => {
  assert.equal(RULES_FILE.v, 1);
  for (const key of ["readDeny", "editDenyExtra", "secretFilePatterns"]) {
    assert.ok(Array.isArray(RULES_FILE[key]), key);
  }
  const names = RULES_FILE.secretShapes.map((x) => x.name);
  for (const name of ["秘密鍵の形", "AWS のアクセスキーの形", "トークンの形"]) {
    assert.ok(names.includes(name), name);
  }
  for (const shape of RULES_FILE.secretShapes) {
    assert.equal(typeof shape.pattern, "string");
    assert.equal(typeof shape.flags, "string");
    assert.doesNotThrow(() => new RegExp(shape.pattern, shape.flags));
  }
});

test("exposure rules: loaded once and the same object comes back", () => {
  const a = loadExposureRules();
  assert.equal(a.ok, true);
  assert.equal(loadExposureRules(), a);
});

test("parseExposureRules: every malformed shape is a reason, never empty rules", () => {
  const good = structuredClone(RULES_FILE);
  assert.equal(parseExposureRules(good).ok, true);
  const bad = (mutate, label) => {
    const copy = structuredClone(good);
    mutate(copy);
    const r = parseExposureRules(copy);
    assert.equal(r.ok, false, label);
    assert.ok(r.reason.length > 0, label);
  };
  bad((r) => (r.v = 2), "v: 2");
  bad((r) => delete r.v, "no v");
  for (const key of [
    "readDeny",
    "editDenyExtra",
    "secretFilePatterns",
    "secretShapes",
  ]) {
    bad((r) => delete r[key], `no ${key}`);
  }
  bad((r) => (r.readDeny = []), "empty readDeny");
  bad((r) => (r.secretFilePatterns = []), "empty secretFilePatterns");
  bad((r) => (r.secretShapes = []), "empty secretShapes");
  bad((r) => (r.readDeny = [1]), "non-string entry");
  bad((r) => (r.readDeny = [""]), "empty-string entry");
  bad(
    (r) => (r.secretShapes = [{ name: "x", pattern: "(", flags: "" }]),
    "uncompilable",
  );
  bad(
    (r) => (r.secretShapes = [{ name: "x", pattern: "a", flags: "g" }]),
    "stateful flag",
  );
  bad(
    (r) => (r.secretShapes = [{ name: "", pattern: "a", flags: "" }]),
    "nameless shape",
  );
  bad((r) => (r.secretShapes = [{ name: "x", pattern: "a" }]), "no flags");
  for (const v of [null, [], "x", 3]) {
    assert.equal(parseExposureRules(v).ok, false, String(v));
  }
  // editDenyExtra may be empty: only the three named lists must not be.
  const noExtra = structuredClone(good);
  noExtra.editDenyExtra = [];
  assert.equal(parseExposureRules(noExtra).ok, true);
});

test("buildLogLine: rules and owner results round-trip as known results", () => {
  for (const result of ["rules", "owner"]) {
    const line = buildLogLine({
      at: "2026-11-03T00:00:00.000Z",
      result,
      model: "opencode-go/gpt-6-luna",
      agent: "worktree-read",
      dir: "/x",
      briefSha256: null,
      planSha256: null,
      exposure: "private-ok",
    });
    assert.equal(line.endsWith("\n"), true);
    const parsed = JSON.parse(line);
    assert.equal(parsed.result, result);
    assert.equal(parsed.v, 1);
  }
});

test("deny lists: patterns match like opencode's Wildcard.match", () => {
  // `**/` needs a `/`, so the root is covered only by the bare form
  assert.equal(offloadModule.globToRegExp("**/.env").test(".env"), false);
  assert.equal(offloadModule.globToRegExp("*.pem").test("a/b/x.pem"), true);
  for (const rel of [
    ".env",
    "sub/.env",
    ".envrc",
    "x.pem",
    "a/x.pem",
    "credentials.json",
    ".npmrc",
    "secrets/k",
    ".ssh/id_rsa",
  ]) {
    assert.equal(offloadModule.matchesDeny(rel, "read"), true, rel);
  }
  for (const rel of ["README.md", "sub/notes.md", ".prettierrc"]) {
    assert.equal(offloadModule.matchesDeny(rel, "read"), false, rel);
  }
  for (const p of READ_DENY.filter((x) => x.startsWith("**/"))) {
    assert.ok(READ_DENY.includes(p.slice(3)), `no root form for ${p}`);
  }
});

// ---- ~/.opencode allowlist and package.json dependency checks ---------------------

/** A fake opencode install; returns the env and the ~/.opencode path. */
function withLegacyDir(fn) {
  return withHome(({ root }) => {
    const bin = join(root, "pathbin");
    mkdirSync(bin);
    writeFakeBin(join(bin, "opencode"), "#!/bin/sh\necho 2.2.0\n");
    const legacy = join(root, ".opencode");
    mkdirSync(join(legacy, "bin"), { recursive: true });
    writeFileSync(join(legacy, "bin", "opencode"), "x");
    mkdirSync(join(legacy, "node_modules"));
    writeFileSync(
      join(legacy, "package.json"),
      JSON.stringify({ dependencies: { "@opencode-ai/plugin": "2.2.0" } }),
    );
    writeFileSync(join(legacy, ".gitignore"), "node_modules\n");
    const env = { HOME: root, PATH: bin };
    const found = () => collectOffloadInputs(env).foundConfigPaths;
    return fn({ root, legacy, env, found });
  });
}

const OFFLOAD_WORLD_ENV_KEYS = new Set([
  "HOME",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "ZAI_API_KEY",
  "ZAI_CODING_API_KEY",
  "SARASHINA_API_KEY",
]);

function isOffloadWorldEnv(key) {
  return OFFLOAD_WORLD_ENV_KEYS.has(key) || key.startsWith("OPENCODE_");
}

async function withGitTopLevelStub(repo, fn, getOrigin = () => null) {
  const original = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) => {
    // The owner check reads the origin with `git -C <root> remote get-url origin`.
    if (
      command === "git" &&
      args?.[0] === "-C" &&
      args?.[1] === repo &&
      args?.[2] === "remote" &&
      args?.[3] === "get-url"
    ) {
      const origin = getOrigin();
      return {
        error: undefined,
        status: origin === null ? 2 : 0,
        signal: null,
        output: [],
        pid: 0,
        stdout: origin === null ? "" : `${origin}\n`,
        stderr: "",
      };
    }
    if (
      command === "git" &&
      args?.[0] === "rev-parse" &&
      args?.[1] === "--show-toplevel" &&
      options?.cwd === repo
    ) {
      return {
        error: undefined,
        status: 0,
        signal: null,
        output: [],
        pid: 0,
        stdout: repo,
        stderr: "",
      };
    }
    return Reflect.apply(original, childProcess, [command, args, options]);
  };
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
  }
}

/**
 * Write the seven files the entrance requires in the record (both plugins, the
 * four offload-run files, a bwrap on PATH) and return them as record targets.
 * `binDir` must be on `env.PATH`, before any real bwrap.
 */
function seedEntranceFiles(env, binDir) {
  mkdirSync(binDir, { recursive: true });
  const bwrap = join(binDir, "bwrap");
  writeFileSync(bwrap, "#!/bin/sh\n", { mode: 0o755 });
  chmodSync(bwrap, 0o755);
  const plugins = join(env.HOME, ".config", "opencode", "plugins");
  const delegation = join(env.HOME, ".local", "share", "delegation");
  mkdirSync(plugins, { recursive: true });
  mkdirSync(delegation, { recursive: true });
  for (const t of requiredTargetsOf(env)) {
    if (t.label !== "bwrap") writeFileSync(t.path, `${t.label} fixture\n`);
  }
  return requiredTargetsOf(env).map((t) => ({
    path: t.path,
    sha256: createHash("sha256").update(readFileSync(t.path)).digest("hex"),
  }));
}

async function withOffloadWorld(fn) {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "delegation-offload-world-")),
  );
  const saved = {};
  for (const key of Object.keys(process.env)) {
    if (isOffloadWorldEnv(key)) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  }

  const w = {
    root,
    bin: join(root, "bin"),
    repo: join(root, "work", "repo"),
    legacy: join(root, ".opencode"),
    authDir: join(root, ".local", "share", "opencode"),
    configDir: join(root, ".config", "opencode"),
    brief: join(root, "brief.md"),
    marker: join(root, "start-marker"),
    executable: join(root, "bin", "opencode"),
    env: {
      HOME: root,
      XDG_DATA_HOME: join(root, ".local", "share"),
      XDG_CONFIG_HOME: join(root, ".config"),
      PATH: `${join(root, "bin")}:/usr/bin:/bin`,
    },
  };
  Object.assign(process.env, {
    HOME: w.env.HOME,
    XDG_DATA_HOME: w.env.XDG_DATA_HOME,
    XDG_CONFIG_HOME: w.env.XDG_CONFIG_HOME,
  });

  const fakeSource = (versionHook = "", revision = 0) => `#!${process.execPath}
const fs = require("node:fs");
const revision = ${revision};
if (process.argv[2] === "--version") {
${versionHook}
  process.stdout.write("2.2.0\\n");
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(w.marker)}, String(revision));
process.exit(0);
`;
  w.fakeSource = fakeSource;
  w.writeFake = ({ versionHook = "", revision = 0 } = {}) => {
    const source = fakeSource(versionHook, revision);
    writeFileSync(w.executable, source, { mode: 0o755 });
    chmodSync(w.executable, 0o755);
    return source;
  };
  w.writeRecord = (models = [CURRENT_MODEL]) => {
    const inputs = collectOffloadInputs(w.env);
    assert.equal(inputs.realpath, w.executable);
    const record = buildVerifiedRecord({
      inputs,
      version: "2.2.0",
      models,
      targets: seedEntranceFiles(w.env, w.bin),
      now: new Date("2026-10-30T00:00:00.000Z"),
    });
    offloadModule.writeVerifiedRecord(w.env, record);
    // Rows are usable only while their provider is stored.
    const stored = Object.fromEntries(
      models
        .map((m) => m.split("/")[0])
        .map((provider) => [provider, { key: "fixture" }]),
    );
    writeFileSync(join(w.authDir, "auth.json"), JSON.stringify(stored), {
      mode: 0o600,
    });
    return record;
  };
  w.run = async ({
    exposure = "external-ok",
    model = CURRENT_MODEL,
    variant,
    brief = w.brief,
    dir = w.repo,
    owner = {},
    harness,
    session,
  } = {}) => {
    let stderr = "";
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => {
      stderr += Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk);
      return true;
    };
    try {
      const code = await offloadModule.runOffload(
        [
          "--exposure",
          exposure,
          "--model",
          model,
          ...(variant === undefined ? [] : ["--variant", variant]),
          "--brief-file",
          brief,
          "--dir",
          dir,
          ...(harness === undefined ? [] : ["--harness", harness]),
          ...(session === undefined ? [] : ["--session", session]),
        ],
        { env: w.env, cwd: w.root, owner: { gh: w.gh, ...owner } },
      );
      return { code, stderr };
    } finally {
      process.stderr.write = originalWrite;
    }
  };
  // Fake gh for the private-ok owner check: `api user` prints the login, and
  // `repo view` prints the JSON in `view` (null: exit 1). Calls are appended
  // to w.ghLog, one line per call, with the working directory.
  w.gh = join(root, "bin", "fake-gh");
  w.ghLog = join(root, "gh-calls.log");
  w.writeGh = ({ login = "berlysia", view = undefined, extra = "" } = {}) => {
    const body =
      view === undefined
        ? JSON.stringify({
            owner: { id: "x", login: "berlysia" },
            isInOrganization: false,
          })
        : view;
    writeFileSync(`${w.gh}.login`, `${login}\n`);
    writeFileSync(`${w.gh}.view`, `${body ?? ""}\n`);
    writeFileSync(`${w.gh}.status`, body === null ? "1" : "0");
    const action = extra ? 'pwd -P >> "$(dirname "$0")/../gh-pwd.log"' : "";
    writeFakeBin(
      w.gh,
      `#!/bin/sh
echo "$1 $2 $(pwd)" >> "$(dirname "$0")/../gh-calls.log"
${action}
if [ "$1" = api ]; then cat "$0.login"; exit 0; fi
[ "$(cat "$0.status")" = 0 ] || exit 1
cat "$0.view"
`,
    );
  };
  w.ghCalls = () =>
    existsSync(w.ghLog)
      ? readFileSync(w.ghLog, "utf8").split("\n").filter(Boolean)
      : [];
  w.origin = "git@github.com:berlysia/dotfiles.git";
  w.logResults = () => {
    const path = join(offloadDirPath(w.env), "offload.log");
    return existsSync(path)
      ? readFileSync(path, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  };

  try {
    mkdirSync(w.bin, { recursive: true });
    mkdirSync(w.repo, { recursive: true });
    mkdirSync(join(w.legacy, "bin"), { recursive: true });
    mkdirSync(join(w.legacy, "node_modules"));
    mkdirSync(w.authDir, { recursive: true, mode: 0o700 });
    chmodSync(w.authDir, 0o700);
    mkdirSync(w.configDir, { recursive: true });
    writeFileSync(
      join(w.legacy, "package.json"),
      JSON.stringify({ dependencies: { "@opencode-ai/plugin": "2.2.0" } }),
    );
    writeFileSync(join(w.legacy, ".gitignore"), "node_modules\n");
    writeFileSync(join(w.configDir, "opencode.jsonc"), "{}\n");
    writeFileSync(w.brief, "Reply with OK.\n", { mode: 0o600 });
    w.writeFake();
    w.writeGh();
    return await withGitTopLevelStub(
      w.repo,
      () => fn(w),
      () => w.origin,
    );
  } finally {
    for (const key of Object.keys(process.env)) {
      if (isOffloadWorldEnv(key)) delete process.env[key];
    }
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  }
}

test("checkLaunchDir: home worktree allows the installer contents in ~/.opencode", async () => {
  await withOffloadWorld((w) => {
    const result = checkLaunchDir({
      dir: w.repo,
      write: false,
      home: w.root,
    });
    assert.equal(result.ok, true, result.ok ? "" : result.reason);
  });
});

test("checkLaunchDir: refuses ~/opencode.jsonc while skipping ~/.opencode", async () => {
  await withOffloadWorld((w) => {
    const path = join(w.root, "opencode.jsonc");
    writeFileSync(path, "{}\n");
    const result = checkLaunchDir({
      dir: w.repo,
      write: false,
      home: w.root,
    });
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes(path), result.reason);
  });
});

test("checkLaunchDir: refuses ~/opencode.json while skipping ~/.opencode", async () => {
  await withOffloadWorld((w) => {
    const path = join(w.root, "opencode.json");
    writeFileSync(path, "{}\n");
    const result = checkLaunchDir({
      dir: w.repo,
      write: false,
      home: w.root,
    });
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes(path), result.reason);
  });
});

test("checkLaunchDir: refuses .opencode between home and the worktree", async () => {
  await withOffloadWorld((w) => {
    const path = join(w.root, "work", ".opencode");
    mkdirSync(path);
    const result = checkLaunchDir({
      dir: w.repo,
      write: false,
      home: w.root,
    });
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes(path), result.reason);
  });
});

test("checkLaunchDir: refuses .opencode inside the worktree", async () => {
  await withOffloadWorld((w) => {
    const path = join(w.repo, ".opencode");
    mkdirSync(path);
    const result = checkLaunchDir({
      dir: w.repo,
      write: false,
      home: w.root,
    });
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes(path), result.reason);
  });
});

// The symlink rule of the entrance (--write): refuse only a link whose target
// is edit-denied while its own name is not. The deny lists are the real
// exposure-rules.json, loaded by checkLaunchDir itself.
function linkEntrance(w, links, write) {
  const made = [];
  try {
    for (const [name, target] of links) {
      mkdirSync(dirname(join(w.repo, name)), { recursive: true });
      symlinkSync(target, join(w.repo, name));
      made.push(join(w.repo, name));
    }
    return checkLaunchDir({ dir: w.repo, write, home: w.root });
  } finally {
    for (const path of made) rmSync(path, { force: true });
  }
}

test("checkLaunchDir --write: links that cannot reach a protected file by an unprotected name pass", async () => {
  await withOffloadWorld((w) => {
    writeFileSync(join(w.repo, "CLAUDE.md"), "x");
    mkdirSync(join(w.repo, ".skills"));
    writeFileSync(join(w.repo, ".skills", "s.md"), "x");
    mkdirSync(join(w.repo, "src"));
    writeFileSync(join(w.repo, "src", "a.txt"), "x");
    for (const link of [
      ["AGENTS.md", "CLAUDE.md"], // both names edit-denied
      [".codex/skills", "../.skills"], // only the link is denied
      [".github/workflows/l.txt", "../../src/a.txt"], // only the link is denied
    ]) {
      for (const write of [true, false]) {
        const r = linkEntrance(w, [link], write);
        assert.equal(
          r.ok,
          true,
          `${link[0]} write=${write}: ${r.ok ? "" : r.reason}`,
        );
      }
    }
  });
});

test("checkLaunchDir --write: an unprotected name for a protected target is refused, and only with --write", async () => {
  await withOffloadWorld((w) => {
    writeFileSync(join(w.repo, "CLAUDE.md"), "x");
    const refused = linkEntrance(w, [["notes.md", "CLAUDE.md"]], true);
    assert.equal(refused.ok, false);
    assert.ok(
      refused.reason.includes(
        "保護された実体を保護されない名前で書ける symlink",
      ),
      refused.reason,
    );
    assert.ok(refused.reason.includes("notes.md"), refused.reason);
    const readOnly = linkEntrance(w, [["notes.md", "CLAUDE.md"]], false);
    assert.equal(readOnly.ok, true, readOnly.ok ? "" : readOnly.reason);
  });
});

test("checkLaunchDir --write: outside, broken and read-denied links are still refused", async () => {
  await withOffloadWorld((w) => {
    const outside = join(w.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(w.repo, ".env"), "x");
    const cases = [
      ["out", outside, "作業ツリーの外を指す symlink"],
      ["gone", "missing-target", "壊れた symlink か循環"],
      ["secret", ".env", "読み取り不可のパスを指す symlink"],
    ];
    for (const [name, target, reason] of cases) {
      for (const write of [true, false]) {
        const r = linkEntrance(w, [[name, target]], write);
        assert.equal(r.ok, false, `${name} write=${write}`);
        assert.ok(r.reason.includes(reason), `${name}: ${r.reason}`);
      }
    }
  });
});

test("~/.opencode/plugin: launch-dir check skips it but collection reports its path", async () => {
  await withOffloadWorld((w) => {
    const path = join(w.legacy, "plugin");
    mkdirSync(path);
    const launch = checkLaunchDir({
      dir: w.repo,
      write: false,
      home: w.root,
    });
    assert.equal(launch.ok, true, launch.ok ? "" : launch.reason);
    assert.ok(collectOffloadInputs(w.env).foundConfigPaths.includes(path));
  });
});

test("runOffload: existing ~/.opencode/plugin is refused by verification", async () => {
  await withOffloadWorld(async (w) => {
    const plugin = join(w.legacy, "plugin");
    mkdirSync(plugin);
    w.writeRecord();
    const result = await w.run();
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（verify）/);
    assert.ok(result.stderr.includes(plugin), result.stderr);
    assert.equal(w.logResults().at(-1).result, "verify");
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: an otherwise identical installer setup launches", async () => {
  await withOffloadWorld(async (w) => {
    w.writeRecord();
    const result = await w.run();
    assert.equal(result.code, 0, result.stderr);
    assert.equal(existsSync(w.marker), true);
    assert.equal(w.logResults().at(-1).result, "spawned");
  });
});

test("runOffload: Codex owns one completed pending and emits its adoption ID", async () => {
  await withOffloadWorld(async (w) => {
    w.writeRecord();
    w.env.CODEX_THREAD_ID = "codex-session";
    const result = await w.run();
    assert.equal(result.code, 0, result.stderr);
    const pending = listPending(openStore(w.env));
    assert.equal(pending.length, 1);
    assert.equal(pending[0].sessionId, "codex-session");
    assert.equal(pending[0].harness, "opencode");
    assert.equal(pending[0].endReason, "answer");
    assert.ok(pending[0].closedAt);
    assert.match(result.stderr, new RegExp(pending[0].id));
  });
});

test("runOffload: Codex pending records the explicit variant as effort", async () => {
  await withOffloadWorld(async (w) => {
    w.writeRecord(["opencode-go/deepseek-v4.1-flash"]);
    w.env.CODEX_THREAD_ID = "codex-session";
    const result = await w.run({
      model: "opencode-go/deepseek-v4.1-flash",
      variant: "high",
    });
    assert.equal(result.code, 0, result.stderr);
    const pending = listPending(openStore(w.env));
    assert.equal(pending.length, 1);
    assert.equal(pending[0].model, "opencode-go/deepseek-v4.1-flash");
    assert.equal(pending[0].effort, "high");
  });
});

test("runOffload: explicit harness overrides Codex detection without a duplicate pending", async () => {
  await withOffloadWorld(async (w) => {
    w.writeRecord();
    w.env.CODEX_THREAD_ID = "codex-session";
    const result = await w.run({ harness: "claude" });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(listPending(openStore(w.env)).length, 0);
  });
});

test("runOffload: explicit session wins and nonzero exit records error", async () => {
  await withOffloadWorld(async (w) => {
    w.env.CODEX_THREAD_ID = "codex-session";
    writeFileSync(
      w.executable,
      w.fakeSource().replace(/process.exit\(0\);\n$/, "process.exit(3);\n"),
    );
    w.writeRecord();
    const result = await w.run({ session: "explicit-session" });
    assert.equal(result.code, 3, result.stderr);
    const pending = listPending(openStore(w.env));
    assert.equal(pending.length, 1);
    assert.equal(pending[0].sessionId, "explicit-session");
    assert.equal(pending[0].endReason, "error");
  });
});

test("runOffload: Codex timeout closes the pending as aborted", async () => {
  await withOffloadWorld(async (w) => {
    w.env.CODEX_THREAD_ID = "codex-session";
    w.env.DELEGATION_OFFLOAD_TIMEOUT_MS = "30";
    writeFileSync(
      w.executable,
      w
        .fakeSource()
        .replace(/process.exit\(0\);\n$/, "setInterval(() => {}, 1000);\n"),
    );
    w.writeRecord();
    const result = await w.run();
    assert.equal(result.code, 124, result.stderr);
    const pending = listPending(openStore(w.env));
    assert.equal(pending.length, 1);
    assert.equal(pending[0].endReason, "aborted");
    assert.ok(pending[0].closedAt);
  });
});

test("runOffload: private-ok launches a Go model and logs the exposure", async () => {
  for (const [exposure, model] of [
    ["private-ok", "opencode-go/kimi-k2.7-code"],
    ["external-ok", "opencode-go/kimi-k2.7-code"],
  ]) {
    await withOffloadWorld(async (w) => {
      w.writeRecord([model]);
      const result = await w.run({ exposure, model });
      assert.equal(result.code, 0, result.stderr);
      const last = w.logResults().at(-1);
      assert.equal(last.result, "spawned");
      assert.equal(last.exposure, exposure);
      assert.equal(last.v, 1);
    });
  }
});

test("runOffload: private-ok with a non-Go model is refused with exposure and model in the log", async () => {
  await withOffloadWorld(async (w) => {
    w.writeRecord([SARASHINA_MODEL]);
    const result = await w.run({
      exposure: "private-ok",
      model: SARASHINA_MODEL,
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（args）/);
    assert.match(result.stderr, /自分の非公開を渡せる/);
    const last = w.logResults().at(-1);
    assert.equal(last.result, "args");
    assert.equal(last.exposure, "private-ok");
    assert.equal(last.model, SARASHINA_MODEL);
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: the removed GLM model is refused before opencode starts", async () => {
  await withOffloadWorld(async (w) => {
    w.writeRecord([LEGACY_GLM]);
    const result = await w.run({ model: LEGACY_GLM });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（args）/);
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: private-ok without a verified record is refused", async () => {
  await withOffloadWorld(async (w) => {
    const result = await w.run({
      exposure: "private-ok",
      model: "opencode-go/kimi-k2.7-code",
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（verify）/);
    assert.equal(w.logResults().at(-1).exposure, "private-ok");
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: private-ok refusals after parsing keep the exposure in the log (secret brief, foreign auth)", async () => {
  await withOffloadWorld(async (w) => {
    const model = "opencode-go/kimi-k2.7-code";
    w.writeRecord([model]);
    writeFileSync(w.brief, `token ghp_${"a".repeat(24)}\n`, { mode: 0o600 });
    const result = await w.run({ exposure: "private-ok", model });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（brief）/);
    assert.match(result.stderr, /秘密/);
    assert.equal(w.logResults().at(-1).exposure, "private-ok");
    assert.equal(existsSync(w.marker), false);
  });
  await withOffloadWorld(async (w) => {
    const model = "opencode-go/kimi-k2.7-code";
    w.writeRecord([model]);
    makeDb(join(w.authDir, "opencode.db"), [["google", 1]]).close();
    const result = await w.run({ exposure: "private-ok", model });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（verify）/);
    assert.match(result.stderr, /許可されない provider/);
    assert.equal(w.logResults().at(-1).exposure, "private-ok");
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: stored zai auth is refused and names the logout recovery", async () => {
  await withOffloadWorld(async (w) => {
    const model = "opencode-go/kimi-k2.7-code";
    makeDb(join(w.authDir, "opencode.db"), [
      ["opencode-go", 1],
      ["zai-coding-plan", 1],
    ]).close();
    w.writeRecord([model]);
    const result = await w.run({ exposure: "private-ok", model });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /opencode auth logout zai-coding-plan/);
    assert.equal(existsSync(w.marker), false);
  });
});

const REASON_LINE = /^reason=(not-own-repo|owner-unverifiable)$/m;

test("runOffload: private-ok with the owner's own repository launches and asks gh in the launch directory", async () => {
  await withOffloadWorld(async (w) => {
    const model = "opencode-go/kimi-k2.7-code";
    w.writeRecord([model]);
    const result = await w.run({ exposure: "private-ok", model });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(REASON_LINE.test(result.stderr), false);
    assert.deepEqual(
      w.ghCalls().map((c) => c.split(" ")[0]),
      ["api", "repo"],
    );
  });
});

test("runOffload: private-ok asks gh in the resolved git root even through a symlinked --dir", async () => {
  await withOffloadWorld(async (w) => {
    const model = "opencode-go/kimi-k2.7-code";
    w.writeRecord([model]);
    const alias = join(w.root, "alias");
    symlinkSync(w.repo, alias);
    w.writeGh({ extra: `pwd -P >> '${join(w.root, "gh-pwd.log")}'` });
    const result = await w.run({ exposure: "private-ok", model, dir: alias });
    assert.equal(result.code, 0, result.stderr);
    const pwds = readFileSync(join(w.root, "gh-pwd.log"), "utf8")
      .split("\n")
      .filter(Boolean);
    assert.deepEqual(pwds, [w.repo, w.repo]);
  });
});

test("runOffload: private-ok refuses another account's repository with one reason line", async () => {
  await withOffloadWorld(async (w) => {
    const model = "opencode-go/kimi-k2.7-code";
    w.writeRecord([model]);
    w.writeGh({
      view: '{"owner":{"login":"someone"},"isInOrganization":false}',
    });
    const result = await w.run({ exposure: "private-ok", model });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /拒否（owner）/);
    assert.equal(
      result.stderr.split("\n").filter((l) => l.startsWith("reason=")).length,
      1,
    );
    assert.match(result.stderr, /^reason=not-own-repo$/m);
    assert.equal(existsSync(w.marker), false);
    const last = w.logResults().at(-1);
    assert.equal(last.result, "owner");
    assert.equal(last.exposure, "private-ok");
  });
});

test("runOffload: private-ok refuses an organization, a failing gh and a missing origin as unverifiable", async () => {
  const cases = [
    (w) =>
      w.writeGh({
        view: '{"owner":{"login":"berlysia"},"isInOrganization":true}',
      }),
    (w) => w.writeGh({ view: null }),
    (w) => w.writeGh({ view: '{"owner":{"login":"berlysia"}}' }),
    (w) => {
      w.origin = null;
    },
  ];
  for (const setup of cases) {
    await withOffloadWorld(async (w) => {
      const model = "opencode-go/kimi-k2.7-code";
      w.writeRecord([model]);
      setup(w);
      const result = await w.run({ exposure: "private-ok", model });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /^reason=owner-unverifiable$/m);
      assert.equal(w.logResults().at(-1).result, "owner");
      assert.equal(existsSync(w.marker), false);
    });
  }
});

test("runOffload: external-ok does not run the owner check", async () => {
  await withOffloadWorld(async (w) => {
    const model = "opencode-go/kimi-k2.7-code";
    w.writeRecord([model]);
    w.writeGh({ view: null });
    const result = await w.run({ exposure: "external-ok", model });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(w.ghCalls(), []);
  });
});

test("runOffload: no other refusal prints a reason= line, even when a name carries one", async () => {
  await withOffloadWorld(async (w) => {
    w.writeRecord([CURRENT_MODEL]);
    // args refusal with a flag that contains a newline and the line shape
    const original = process.stderr.write;
    let stderr = "";
    process.stderr.write = (chunk) => {
      stderr += String(chunk);
      return true;
    };
    try {
      const code = await offloadModule.runOffload(
        ["--exposure", "private-ok", "--bogus\nreason=owner-unverifiable"],
        { env: w.env, cwd: w.root },
      );
      assert.equal(code, 1);
    } finally {
      process.stderr.write = original;
    }
    assert.match(stderr, /拒否（args）/);
    assert.equal(/^reason=/m.test(stderr), false);
  });
  await withOffloadWorld(async (w) => {
    // dir refusal whose file name carries a newline and the line shape
    w.writeRecord([CURRENT_MODEL]);
    writeFileSync(join(w.repo, "x\nreason=not-own-repo.pem"), "k");
    const result = await w.run({
      exposure: "external-ok",
      model: CURRENT_MODEL,
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /拒否（dir）/);
    assert.equal(/^reason=/m.test(result.stderr), false);
  });
});

test("runOffload: refusals of bad flags log a null exposure", async () => {
  await withOffloadWorld(async (w) => {
    const original = process.stderr.write;
    process.stderr.write = () => true;
    try {
      const code = await offloadModule.runOffload(
        ["--exposure", "closed", "--bogus"],
        { env: w.env, cwd: w.root },
      );
      assert.equal(code, 1);
    } finally {
      process.stderr.write = original;
    }
    assert.equal(w.logResults().at(-1).exposure, null);
  });
});

test("runOffload: a spawn error after the checks exits 1 without starting opencode", async () => {
  await withOffloadWorld(async (w) => {
    w.env.CODEX_THREAD_ID = "codex-session";
    w.writeRecord();
    const original = childProcess.spawn;
    childProcess.spawn = (command, args, options) => {
      if (command !== w.executable) {
        return Reflect.apply(original, childProcess, [command, args, options]);
      }
      const child = new EventEmitter();
      process.nextTick(() => {
        child.emit(
          "error",
          Object.assign(new Error("spawn failed"), { code: "EACCES" }),
        );
      });
      return child;
    };
    syncBuiltinESMExports();
    try {
      const result = await w.run();
      assert.equal(result.code, 1);
      const pending = listPending(openStore(w.env));
      assert.equal(pending.length, 1);
      assert.equal(pending[0].endReason, "error");
      assert.match(result.stderr, /opencode を起動できなかった（EACCES）/);
      assert.equal(existsSync(w.marker), false);
    } finally {
      childProcess.spawn = original;
      syncBuiltinESMExports();
    }
  });
});

test("runOffload: a plugin added during --version fails the launch re-check", async () => {
  await withOffloadWorld(async (w) => {
    const plugin = join(w.legacy, "plugin");
    w.writeFake({
      versionHook: `fs.mkdirSync(${JSON.stringify(plugin)}, { recursive: true });`,
    });
    w.writeRecord();
    const result = await w.run();
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（verify）/);
    assert.match(result.stderr, /起動直前の再照合/);
    assert.ok(result.stderr.includes(plugin), result.stderr);
    assert.equal(w.logResults().at(-1).result, "verify");
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: opencode.jsonc added during --version fails the dir check", async () => {
  await withOffloadWorld(async (w) => {
    const config = join(w.repo, "opencode.jsonc");
    w.writeFake({
      versionHook: `fs.writeFileSync(${JSON.stringify(config)}, ${JSON.stringify("{}\\n")});`,
    });
    w.writeRecord();
    const result = await w.run();
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（dir）/);
    assert.ok(result.stderr.includes(config), result.stderr);
    assert.equal(w.logResults().at(-1).result, "dir");
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: an outside symlink added during --version fails the dir check", async () => {
  await withOffloadWorld(async (w) => {
    const outside = join(w.root, "outside");
    const link = join(w.repo, "outside-link");
    mkdirSync(outside);
    w.writeFake({
      versionHook: `fs.symlinkSync(${JSON.stringify(outside)}, ${JSON.stringify(link)});`,
    });
    w.writeRecord();
    const result = await w.run();
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（dir）/);
    assert.equal(w.logResults().at(-1).result, "dir");
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: a record without the requested model during --version fails the re-check", async () => {
  await withOffloadWorld(async (w) => {
    const replacement = join(w.root, "record-after-version.json");
    const recordPath = offloadRecordPath(w.env);
    w.writeFake({
      versionHook: `fs.copyFileSync(${JSON.stringify(replacement)}, ${JSON.stringify(recordPath)});`,
    });
    w.writeRecord();
    const inputs = collectOffloadInputs(w.env);
    const replacementRecord = buildVerifiedRecord({
      inputs,
      version: "2.2.0",
      models: [SARASHINA_MODEL],
      targets: seedEntranceFiles(w.env, w.bin),
      now: new Date("2026-10-30T00:00:00.000Z"),
    });
    writeFileSync(replacement, JSON.stringify(replacementRecord), {
      mode: 0o600,
    });
    const result = await w.run();
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（verify）/);
    assert.match(result.stderr, /起動直前の再照合/);
    assert.equal(w.logResults().at(-1).result, "verify");
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: an executable replaced during --version fails the re-check", async () => {
  await withOffloadWorld(async (w) => {
    const replacement = join(w.root, "opencode-replacement");
    w.writeFake({
      versionHook: `fs.copyFileSync(${JSON.stringify(replacement)}, process.argv[1]);`,
    });
    w.writeRecord();
    writeFileSync(replacement, w.fakeSource("", 1), { mode: 0o755 });
    chmodSync(replacement, 0o755);
    const result = await w.run();
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（verify）/);
    assert.match(result.stderr, /起動直前の再照合/);
    assert.equal(w.logResults().at(-1).result, "verify");
    assert.equal(existsSync(w.marker), false);
  });
});

test("~/.opencode: installer lock files are allowed by launch check and collection", async () => {
  await withOffloadWorld((w) => {
    writeFileSync(join(w.legacy, "package-lock.json"), "{}\n");
    writeFileSync(join(w.legacy, "bun.lock"), "");
    const launch = checkLaunchDir({
      dir: w.repo,
      write: false,
      home: w.root,
    });
    assert.equal(launch.ok, true, launch.ok ? "" : launch.reason);
    assert.deepEqual(collectOffloadInputs(w.env).foundConfigPaths, []);
  });
});

test("~/.opencode: only what opencode keeps there passes", () => {
  withLegacyDir(({ legacy, found }) => {
    assert.deepEqual(found(), []);
    writeFileSync(join(legacy, "package-lock.json"), "{}");
    writeFileSync(join(legacy, "bun.lock"), "");
    assert.deepEqual(found(), []);
  });
});

test("~/.opencode: a symlinked bin is fine, a symlinked node_modules is not", () => {
  withLegacyDir(({ root, legacy, found }) => {
    rmSync(join(legacy, "bin"), { recursive: true });
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(legacy, "bin"));
    assert.deepEqual(found(), []);
    rmSync(join(legacy, "node_modules"), { recursive: true });
    symlinkSync(join(root, "elsewhere"), join(legacy, "node_modules"));
    const r = found();
    assert.equal(r.length, 1);
    assert.match(r[0], /node_modules/);
  });
});

test("~/.opencode: config files, config dirs and unknown names are refused with their path", () => {
  for (const name of [
    "opencode.jsonc",
    "opencode.json",
    "config.json",
    "config.jsonc",
    "plugin",
    "agent",
    "unknown-dir",
  ]) {
    withLegacyDir(({ legacy, found }) => {
      const p = join(legacy, name);
      if (name.includes(".")) writeFileSync(p, "{}");
      else mkdirSync(p);
      const r = found();
      assert.equal(r.length, 1, name);
      assert.ok(r[0].includes(p), name);
    });
  }
});

test("~/.opencode is not a plain directory: refused", () => {
  withLegacyDir(({ root, legacy, found }) => {
    rmSync(legacy, { recursive: true });
    writeFileSync(legacy, "");
    assert.equal(found().length, 1);
    rmSync(legacy);
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), legacy);
    assert.equal(found().length, 1);
  });
});

test("opencode.jsonc: allowed under ~/.config/opencode (by hash), refused under ~/.opencode", () => {
  withLegacyDir(({ root, legacy, found }) => {
    const cfg = join(root, ".config", "opencode");
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, "opencode.jsonc"), "{}\n");
    assert.deepEqual(found(), []);
    writeFileSync(join(legacy, "opencode.jsonc"), "{}\n");
    const r = found();
    assert.equal(r.length, 1);
    assert.ok(r[0].includes(join(legacy, "opencode.jsonc")));
  });
});

test("package.json: only the two opencode plugin packages are allowed, in all four fields", () => {
  for (const dir of ["legacy", "config"]) {
    withLegacyDir(({ root, legacy, found }) => {
      const base =
        dir === "legacy" ? legacy : join(root, ".config", "opencode");
      mkdirSync(base, { recursive: true });
      const pkg = join(base, "package.json");
      const put = (v) => writeFileSync(pkg, JSON.stringify(v));
      put({
        dependencies: {
          "@opencode-ai/plugin": "latest",
          "@opencode/plugin": "2.2.0",
        },
      });
      assert.deepEqual(found(), [], dir);
      put({
        dependencies: {
          "@opencode-ai/plugin": "1.0.0",
          "@opencode/plugin": "2.2.0",
          "left-pad": "1",
        },
      });
      assert.ok(
        found().some((x) => x.includes("left-pad")),
        dir,
      );
      for (const f of [
        "dependencies",
        "devDependencies",
        "optionalDependencies",
        "peerDependencies",
      ]) {
        put({
          [f]: {
            "@opencode-ai/plugin": "latest",
            "@opencode/plugin": "2.2.0",
          },
        });
        assert.deepEqual(found(), [], `${dir} ${f}`);
        put({ [f]: { "left-pad": "1.0.0" } });
        const r = found();
        assert.equal(r.length, 1, `${dir} ${f}`);
        assert.ok(r[0].includes("left-pad"), `${dir} ${f}`);
      }
    });
  }
});

test("package.json: forbidden fields, bad shapes, symlink, broken JSON, absence", () => {
  withLegacyDir(({ root, legacy, found }) => {
    const pkg = join(legacy, "package.json");
    for (const f of [
      "scripts",
      "overrides",
      "resolutions",
      "workspaces",
      "patchedDependencies",
      "trustedDependencies",
    ]) {
      writeFileSync(pkg, JSON.stringify({ [f]: {} }));
      const r = found();
      assert.equal(r.length, 1, f);
      assert.ok(r[0].includes(f), f);
    }
    writeFileSync(pkg, JSON.stringify({ dependencies: [] }));
    assert.equal(found().length, 1);
    writeFileSync(pkg, JSON.stringify({ dependencies: "x" }));
    assert.equal(found().length, 1);
    writeFileSync(pkg, "[]");
    assert.equal(found().length, 1);
    writeFileSync(pkg, "{ broken");
    assert.equal(found().length, 1);
    rmSync(pkg);
    assert.deepEqual(found(), []);
    writeFileSync(join(root, "real.json"), "{}");
    symlinkSync(join(root, "real.json"), pkg);
    assert.equal(found().length, 1);
  });
});

test("package.json: the @opencode-ai/plugin spec is an allowlist of shapes", () => {
  withLegacyDir(({ legacy, found }) => {
    const pkg = join(legacy, "package.json");
    const spec = (v) =>
      writeFileSync(
        pkg,
        JSON.stringify({ dependencies: { "@opencode-ai/plugin": v } }),
      );
    for (const ok of [
      "1.2.3",
      "^1.2.3",
      "~1.2",
      "1",
      "2.2.0-beta.1",
      "latest",
      ">=1.2.0 <2.0.0",
    ]) {
      spec(ok);
      assert.deepEqual(found(), [], ok);
    }
    for (const bad of [
      "file:/tmp/x",
      "link:../x",
      "github:a/b",
      "git+https://x/y.git",
      "https://x/y.tgz",
      "npm:left-pad@1",
      "workspace:*",
      "a/b",
      "",
      "*",
      ">=1.2.0 junk",
    ]) {
      spec(bad);
      assert.equal(found().length, 1, bad);
    }
    spec(1);
    assert.equal(found().length, 1);
  });
});

test("package.json: @opencode/plugin accepts only the exact 2.2.0 pin", () => {
  withLegacyDir(({ legacy, found }) => {
    const pkg = join(legacy, "package.json");
    const spec = (v) =>
      writeFileSync(
        pkg,
        JSON.stringify({ dependencies: { "@opencode/plugin": v } }),
      );
    spec("2.2.0");
    assert.deepEqual(found(), []);
    for (const bad of ["^2.2.0", "~2.2.0", "latest", "2.2.1", "2.2"]) {
      spec(bad);
      const problems = found();
      assert.equal(problems.length, 1, bad);
      assert.match(problems[0], /@opencode\/plugin/);
    }
  });
});

// ---- writing and deleting the record ------------------------------------------------

const {
  writeVerifiedRecord,
  deleteVerifiedRecord,
  upsertVerifiedRow,
  removeVerifiedRow,
} = offloadModule;

test("writeVerifiedRecord: reads back, unknown fields stay, mode 0600, no temp file", () => {
  withHome(({ root }) => {
    const env = { HOME: root };
    const record = goodRecord({ auxProviders: ["opencode"] });
    writeVerifiedRecord(env, record);
    const state = parseVerifiedRecord(readFileSync(offloadRecordPath(env)));
    assert.equal(state.kind, "ok");
    assert.deepEqual(
      state.record.rows.map((r) => r.model),
      [CURRENT_MODEL],
    );
    assert.deepEqual(readdirSync(offloadDirPath(env)), ["verified.json"]);
    assert.equal(statSync(offloadRecordPath(env)).mode & 0o777, 0o600);
    // an unknown field does not stop verifyOffload
    const base = inputsFor(record);
    assert.deepEqual(verifyOffload({ ...base, record: state }), {
      ok: true,
      models: [CURRENT_MODEL],
    });
    // overwriting replaces it
    writeVerifiedRecord(env, goodRecord({ version: "9.9.9" }));
    assert.equal(
      parseVerifiedRecord(readFileSync(offloadRecordPath(env))).record.version,
      "9.9.9",
    );
  });
});

test("upsertVerifiedRow and removeVerifiedRow: rows come and go, the base decides", () => {
  withHome(({ root }) => {
    const env = { HOME: root };
    const read = () =>
      parseVerifiedRecord(readFileSync(offloadRecordPath(env)));
    const models = () => read().record.rows.map((r) => r.model);
    const { rows: _rows, v: _v, ...base } = goodRecord();
    const now = new Date("2026-11-01T00:00:00.000Z");
    // no record yet: the first row creates it
    upsertVerifiedRow(env, base, CURRENT_MODEL, now);
    assert.deepEqual(models(), [CURRENT_MODEL]);
    // a second model is added, the first stays
    upsertVerifiedRow(env, base, GO_MODELS[1], now);
    assert.deepEqual(models(), [CURRENT_MODEL, GO_MODELS[1]]);
    assert.deepEqual(readdirSync(offloadDirPath(env)), ["verified.json"]);
    // removing one row leaves the other
    assert.equal(removeVerifiedRow(env, CURRENT_MODEL), true);
    assert.deepEqual(models(), [GO_MODELS[1]]);
    assert.equal(removeVerifiedRow(env, CURRENT_MODEL), false);
    // another base replaces the record: old rows are void under it
    upsertVerifiedRow(
      env,
      { ...base, configSha256: HEX("d") },
      CURRENT_MODEL,
      now,
    );
    assert.deepEqual(models(), [CURRENT_MODEL]);
    assert.equal(read().record.configSha256, HEX("d"));
    // the last row removed removes the file
    assert.equal(removeVerifiedRow(env, CURRENT_MODEL), true);
    assert.equal(existsSync(offloadRecordPath(env)), false);
    // a record that cannot be read is left alone
    writeFileSync(offloadRecordPath(env), "{not json", { mode: 0o600 });
    assert.equal(removeVerifiedRow(env, CURRENT_MODEL), false);
    assert.equal(readFileSync(offloadRecordPath(env), "utf8"), "{not json");
  });
});

test("writeVerifiedRecord: creates the missing data dirs from the top", () => {
  withHome(({ root }) => {
    rmSync(join(root, ".local"), { recursive: true });
    const env = { HOME: root };
    writeVerifiedRecord(env, goodRecord());
    assert.equal(
      parseVerifiedRecord(readFileSync(offloadRecordPath(env))).kind,
      "ok",
    );
  });
});

test("writeVerifiedRecord: a broken record throws and leaves nothing", () => {
  withHome(({ root }) => {
    const env = { HOME: root };
    assert.throws(() => writeVerifiedRecord(env, goodRecord({ rows: [] })));
    assert.throws(() => writeVerifiedRecord(env, "nope"));
    assert.throws(() => statSync(offloadDirPath(env)));
  });
});

test("writeVerifiedRecord: an unsafe record dir or data dir throws, no record", () => {
  withHome(({ root }) => {
    const env = { HOME: root };
    const dataDir = join(root, ".local", "share", "delegation-ledger");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), offloadDirPath(env));
    assert.throws(() => writeVerifiedRecord(env, goodRecord()));
    assert.deepEqual(readdirSync(join(root, "elsewhere")), []);
    rmSync(offloadDirPath(env));
    rmSync(dataDir, { recursive: true });
    symlinkSync(join(root, "elsewhere"), dataDir);
    assert.throws(() => writeVerifiedRecord(env, goodRecord()));
    assert.deepEqual(readdirSync(join(root, "elsewhere")), []);
  });
});

test(
  "writeVerifiedRecord: failing before the rename leaves no temp file",
  {
    skip: process.getuid?.() === 0,
  },
  () => {
    withHome(({ root }) => {
      const env = { HOME: root };
      writeVerifiedRecord(env, goodRecord());
      const dir = offloadDirPath(env);
      // A directory where the record goes makes the rename fail after the temp file is written.
      rmSync(offloadRecordPath(env));
      mkdirSync(offloadRecordPath(env));
      assert.throws(() => writeVerifiedRecord(env, goodRecord()));
      assert.deepEqual(readdirSync(dir), ["verified.json"]);
      // ensureOwnedDir repairs a read-only record dir, so that is not a failure path.
      rmSync(offloadRecordPath(env), { recursive: true });
      chmodSync(dir, 0o500);
      writeVerifiedRecord(env, goodRecord());
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      assert.deepEqual(readdirSync(dir), ["verified.json"]);
    });
  },
);

test(
  "deleteVerifiedRecord: removes it, absent is fine, other failures throw",
  {
    skip: process.getuid?.() === 0,
  },
  () => {
    withHome(({ root }) => {
      const env = { HOME: root };
      deleteVerifiedRecord(env);
      writeVerifiedRecord(env, goodRecord());
      deleteVerifiedRecord(env);
      assert.deepEqual(readdirSync(offloadDirPath(env)), []);
      writeVerifiedRecord(env, goodRecord());
      chmodSync(offloadDirPath(env), 0o500);
      try {
        assert.throws(() => deleteVerifiedRecord(env));
      } finally {
        chmodSync(offloadDirPath(env), 0o700);
      }
    });
  },
);

// ---- child env, argv and log ---------------------------------------------------

test("buildOpencodeArgv: agent by --write, brief is one last element", () => {
  const brief = "line\n--attach=x\n$(id) `id`";
  const read = buildOpencodeArgv({ model: CURRENT_MODEL, write: false, brief });
  assert.deepEqual(read, [
    "run",
    "--standalone",
    "--agent",
    "worktree-read",
    "-m",
    CURRENT_MODEL,
    "--auto",
    brief,
  ]);
  const edit = buildOpencodeArgv({ model: CURRENT_MODEL, write: true, brief });
  assert.equal(edit[3], "worktree-edit");
  assert.equal(edit.at(-1), brief);
});

test("buildOpencodeArgv: observe adds five words before the brief and nothing else", () => {
  const brief = "b";
  const plain = buildOpencodeArgv({
    model: CURRENT_MODEL,
    write: false,
    brief,
  });
  assert.deepEqual(
    buildOpencodeArgv({
      model: CURRENT_MODEL,
      write: false,
      brief,
      observe: false,
    }),
    plain,
  );
  const observed = buildOpencodeArgv({
    model: CURRENT_MODEL,
    write: false,
    brief,
    observe: true,
  });
  const extra = ["--format", "json", "--print-logs", "--log-level", "debug"];
  assert.deepEqual(observed, [...plain.slice(0, -1), ...extra, brief]);
  assert.equal(observed.at(-1), brief);
});

test("buildOpencodeArgv: variant goes right after the model, and only when given", () => {
  const brief = "b";
  const plain = buildOpencodeArgv({
    model: CURRENT_MODEL,
    write: false,
    brief,
  });
  assert.deepEqual(
    buildOpencodeArgv({
      model: CURRENT_MODEL,
      write: false,
      brief,
      variant: null,
    }),
    plain,
  );
  const withVariant = buildOpencodeArgv({
    model: CURRENT_MODEL,
    write: false,
    brief,
    variant: "high",
  });
  assert.deepEqual(withVariant, [
    "run",
    "--standalone",
    "--agent",
    "worktree-read",
    "-m",
    `${CURRENT_MODEL}#high`,
    "--auto",
    brief,
  ]);
  assert.ok(!withVariant.includes("--variant"));
});

test("parseOffloadArgs: --variant accepts the five efforts and nothing else", () => {
  assert.equal(parseArgs(argvOf()).args.variant, null);
  for (const v of ["low", "medium", "high", "xhigh", "max"]) {
    const r = parseArgs([...argvOf(), "--variant", v]);
    assert.equal(r.ok, true, v);
    assert.equal(r.args.variant, v);
  }
  for (const v of ["turbo", "default", "High", "high "]) {
    assert.equal(parseArgs([...argvOf(), "--variant", v]).ok, false, v);
  }
  assert.equal(
    parseArgs([...argvOf(), "--variant", "low", "--variant", "high"]).ok,
    false,
  );
  assert.equal(parseArgs([...argvOf(), "--variant"]).ok, false);
});

test("buildChildEnv: allowlist only", () => {
  const parent = {
    PATH: "/bin",
    HOME: "/h",
    LANG: "C",
    LC_ALL: "C",
    TERM: "xterm",
    TMPDIR: "/t",
    OPENCODE_CONFIG_CONTENT: "{}",
    OPENCODE_PERMISSION: "{}",
    XDG_CONFIG_HOME: "/x",
    XDG_DATA_HOME: "/xd",
    NODE_OPTIONS: "--x",
    GIT_DIR: "/g",
    ANTHROPIC_API_KEY: FIXTURE_KEY,
    ZAI_API_KEY: FIXTURE_KEY,
    ZAI_CODING_API_KEY: FIXTURE_KEY,
    SARASHINA_API_KEY: FIXTURE_KEY,
  };
  const out = buildChildEnv(parent);
  // The plugin no longer reads verified.json, so the data dir is not handed on.
  assert.equal("XDG_DATA_HOME" in out, false);
  assert.equal("OFFLOAD_SANDBOX_TARGETS" in out, false);
  for (const k of [
    "OPENCODE_CONFIG_CONTENT",
    "OPENCODE_PERMISSION",
    "XDG_CONFIG_HOME",
    "NODE_OPTIONS",
    "GIT_DIR",
    "ANTHROPIC_API_KEY",
    "ZAI_API_KEY",
    "ZAI_CODING_API_KEY",
    "SARASHINA_API_KEY",
  ]) {
    assert.equal(k in out, false, k);
  }
  assert.equal(out.OPENCODE_DISABLE_CLAUDE_CODE, "1");
  assert.equal(out.OPENCODE_DISABLE_MODELS_FETCH, "1");
  assert.equal(out.HOME, "/h");
  assert.equal(out.PATH, "/bin");
  assert.equal(out.LC_ALL, "C");
});

test("buildChildEnv: OFFLOAD_SANDBOX_TARGETS comes only from the caller's list", () => {
  const targets = [{ path: "/a", sha256: HEX("a") }];
  const out = buildChildEnv(
    { PATH: "/bin", OFFLOAD_SANDBOX_TARGETS: "[]" },
    targets,
  );
  assert.deepEqual(JSON.parse(out.OFFLOAD_SANDBOX_TARGETS), targets);
  assert.equal(
    "OFFLOAD_SANDBOX_TARGETS" in buildChildEnv({ PATH: "/bin" }),
    false,
  );
});

test("runOffload: the launched opencode gets the record's five targets in OFFLOAD_SANDBOX_TARGETS and no XDG_DATA_HOME", async () => {
  await withOffloadWorld(async (w) => {
    const dump = join(w.root, "child-env.json");
    writeFileSync(
      w.executable,
      `#!${process.execPath}
const fs = require("node:fs");
if (process.argv[2] === "--version") { process.stdout.write("2.2.0\\n"); process.exit(0); }
fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env));
process.exit(0);
`,
      { mode: 0o755 },
    );
    chmodSync(w.executable, 0o755);
    const record = w.writeRecord();
    const result = await w.run();
    assert.equal(result.code, 0, result.stderr);
    const childEnv = JSON.parse(readFileSync(dump, "utf8"));
    assert.equal("XDG_DATA_HOME" in childEnv, false);
    const labels = new Set(["safe_grep.ts", "sandbox_run.ts"]);
    const expected = requiredTargetsOf(w.env)
      .filter((t) => !labels.has(t.label))
      .map((t) => record.targets.find((r) => r.path === t.path));
    assert.equal(expected.length, 5);
    assert.ok(expected.every((t) => t !== undefined));
    assert.deepEqual(JSON.parse(childEnv.OFFLOAD_SANDBOX_TARGETS), expected);
  });
});

test("buildLogLine: shape, no brief text, bounded size", () => {
  const brief = "secret brief body";
  const line = buildLogLine({
    at: "2026-10-29T00:00:00.000Z",
    result: "spawned",
    model: CURRENT_MODEL,
    agent: "worktree-read",
    dir: "/tmp/w",
    briefSha256: HEX("e"),
    planSha256: null,
    exposure: "private-ok",
  });
  assert.ok(line.endsWith("\n"));
  const parsed = JSON.parse(line);
  assert.deepEqual(Object.keys(parsed), [
    "v",
    "at",
    "result",
    "model",
    "agent",
    "dir",
    "briefSha256",
    "planSha256",
    "exposure",
  ]);
  assert.equal(parsed.v, 1);
  assert.equal(parsed.exposure, "private-ok");
  assert.equal(parsed.briefSha256, HEX("e"));
  assert.equal(line.includes(brief), false);
  const unknown = JSON.parse(
    buildLogLine({
      at: "t",
      result: "args",
      model: null,
      agent: null,
      dir: null,
      briefSha256: null,
      planSha256: null,
      exposure: null,
    }),
  );
  assert.equal(unknown.exposure, null);
  assert.equal(unknown.model, null);
  assert.equal(unknown.briefSha256, null);
  const wide = buildLogLine({
    at: "t",
    result: "dir",
    model: CURRENT_MODEL,
    agent: "worktree-read",
    dir: `/${"\u0001".repeat(1023)}`,
    briefSha256: HEX("e"),
    planSha256: HEX("f"),
    exposure: "private-ok",
  });
  assert.ok(Buffer.byteLength(wide) <= 4096);
  const wideParsed = JSON.parse(wide);
  assert.equal(wideParsed.dir, null);
  assert.equal(wideParsed.exposure, "private-ok");
  assert.equal(wideParsed.v, 1);
  const atLine = buildLogLine({
    at: "t",
    result: "brief",
    model: CURRENT_MODEL,
    agent: null,
    dir: "/w",
    briefSha256: HEX("e"),
    planSha256: null,
    exposure: "external-ok",
  });
  assert.equal(atLine.includes("@"), false);
});

// ---- opencode.jsonc ---------------------------------------------------------------

const JSONC_PATH = join(
  import.meta.dirname,
  "../home/dot_config/opencode/opencode.jsonc",
);

/** Parse JSONC: drop // and block comments outside strings, then trailing commas. */
function parseJsonc(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 2;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const readJsonc = () => parseJsonc(readFileSync(JSONC_PATH, "utf8"));
const denyKeys = (rules) =>
  Object.entries(rules)
    .filter(([, v]) => v === "deny")
    .map(([k]) => k);

test("opencode.jsonc: global settings and the sarashina provider", () => {
  const cfg = readJsonc();
  assert.equal(cfg.share, "disabled");
  assert.equal(cfg.autoupdate, false);
  for (const key of [
    "mcp",
    "plugin",
    "enabled_providers",
    "small_model",
    "model",
  ]) {
    assert.equal(key in cfg, false, key);
  }
  const settings = cfg.providers.sarashina.settings;
  assert.equal("apiKey" in settings, false);
  assert.equal(typeof settings.baseURL, "string");
  const p = cfg.providers.sarashina;
  assert.equal(p.name, "Sarashina API");
  assert.equal(p.package, "@opencode/ai/providers/openai-compatible");
  assert.deepEqual(p.compatibility, {
    maxTokensField: "max_completion_tokens",
    streamUsage: false,
  });
  assert.deepEqual(Object.keys(p.models), ["sarashina3.2-mini-thinking"]);
  assert.equal(
    readFileSync(JSONC_PATH, "utf8").includes("SARASHINA_API_KEY"),
    false,
  );
});

test("opencode.jsonc: the two offload agents are allowlists", () => {
  const { agent } = readJsonc();
  assert.deepEqual(Object.keys(agent).sort(), [
    "worktree-edit",
    "worktree-read",
  ]);
  for (const [name, def] of Object.entries(agent)) {
    const perm = def.permission;
    assert.equal(Object.keys(perm)[0], "*", name);
    assert.equal(perm["*"], "deny", name);
    for (const tool of ["read", "glob", "list"]) {
      assert.notEqual(perm[tool], "deny", `${name} ${tool}`);
      assert.ok(perm[tool], `${name} ${tool}`);
    }
    for (const tool of [
      "grep",
      "bash",
      "webfetch",
      "websearch",
      "codesearch",
      "task",
      "skill",
      "opencode_*",
      "external_directory",
    ]) {
      assert.equal(perm[tool], "deny", `${name} ${tool}`);
    }
    assert.equal(Object.keys(perm.read)[0], "*");
    assert.equal(perm.read["*"], "allow");
    assert.equal(perm.safe_grep, "allow", name);
    assert.equal(perm.grep, "deny", name);
    assert.deepEqual(denyKeys(perm.read), RULES_FILE.readDeny, name);
  }
  const read = agent["worktree-read"].permission;
  for (const tool of ["edit", "write"]) {
    assert.ok(read[tool] === undefined || read[tool] === "deny", tool);
  }
  const edit = agent["worktree-edit"].permission;
  for (const tool of ["edit", "write"]) {
    assert.equal(edit[tool]["*"], "allow", tool);
    assert.deepEqual(
      denyKeys(edit[tool]),
      [...RULES_FILE.readDeny, ...RULES_FILE.editDenyExtra],
      tool,
    );
    for (const p of denyKeys(edit.read)) {
      assert.ok(denyKeys(edit[tool]).includes(p), `${tool} lacks ${p}`);
    }
  }
});

// ---- source checks --------------------------------------------------------

test("offload.ts source: imports, no hard-coded providers, SQL shape", () => {
  const src = readFileSync(OFFLOAD_SRC, "utf8");
  const targets = [...src.matchAll(/from "([^"]+)"/g)].map((m) => m[1]);
  for (const t of targets) {
    assert.ok(
      t.startsWith("node:") ||
        [
          "./constants.ts",
          "./destinations.ts",
          "./exposure-rules.ts",
          "./offload-run-core.ts",
          "./owner-check.ts",
          "./store.ts",
          "./schema.ts",
        ].includes(t),
      t,
    );
  }
  assert.equal(src.includes('"sarashina"'), false);
  assert.equal(src.includes('"zai-coding-plan"'), false);
  assert.ok(src.includes("SELECT DISTINCT integration_id FROM credential"));
  assert.equal(/SELECT\s+value/i.test(src), false);
  assert.equal(/,\s*value\b/.test(src), false);
  assert.equal(/immutable/i.test(src), false);
});

test("exposure-rules.ts is a leaf: it imports only node: modules", () => {
  const src = readFileSync(
    new URL(
      "../home/dot_local/share/delegation/exposure-rules.ts",
      import.meta.url,
    ),
    "utf8",
  );
  const targets = [...src.matchAll(/from "([^"]+)"/g)].map((m) => m[1]);
  assert.ok(targets.length > 0);
  for (const t of targets) assert.ok(t.startsWith("node:"), t);
});
