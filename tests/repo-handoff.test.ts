import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  type CliDeps,
  claudeLink,
  INLINE_MAX_CHARS,
  type RunResult,
  runCli,
  slugFromGitConfig,
} from "../home/dot_local/share/repo-handoff/main.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function tempHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "repo-handoff-")));
  roots.push(home);
  return home;
}

function makeRepo(dir: string, origin?: string, touchedSec = 0): string {
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(
    join(dir, ".git/config"),
    origin
      ? `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${origin}\n`
      : "[core]\n",
  );
  writeFileSync(join(dir, ".git/HEAD"), "ref: refs/heads/main\n");
  if (touchedSec > 0)
    utimesSync(join(dir, ".git/HEAD"), touchedSec, touchedSec);
  return dir;
}

type Call = { cmd: string; args: readonly string[]; input?: string };
function deps(
  home: string,
  opts: { stdin?: string; platform?: NodeJS.Platform; result?: RunResult } = {},
): CliDeps & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    home,
    now: () => new Date(2026, 11, 12, 2, 30, 0),
    platform: opts.platform ?? "linux",
    run: (cmd, args, input) => {
      calls.push(input === undefined ? { cmd, args } : { cmd, args, input });
      return opts.result ?? { code: 0, stdout: "", stderr: "" };
    },
    stdin: () => opts.stdin ?? "",
    calls,
  };
}

test("slugFromGitConfig は origin の GitHub URL だけを owner/name にする", () => {
  assert.equal(
    slugFromGitConfig(
      '[remote "origin"]\n\turl = git@github.com:berlysia/dotfiles.git\n',
    ),
    "berlysia/dotfiles",
  );
  assert.equal(
    slugFromGitConfig(
      '[remote "origin"]\n\turl = https://github.com/a-b/c.d\n',
    ),
    "a-b/c.d",
  );
  assert.equal(
    slugFromGitConfig('[remote "upstream"]\n\turl = https://github.com/x/y\n'),
    null,
  );
  assert.equal(
    slugFromGitConfig('[remote "origin"]\n\turl = https://gitlab.com/x/y\n'),
    null,
  );
});

test("list は roots をたどり、最近触った順に並べ、worktree・隠し・node_modules・symlink を数えない", () => {
  const home = tempHome();
  const ws = join(home, "workspace");
  makeRepo(join(ws, "old"), "git@github.com:me/old.git", 1_000_000_000);
  makeRepo(
    join(ws, "group/sub/deep"),
    "https://github.com/me/deep",
    1_700_000_000,
  );
  makeRepo(join(ws, "node_modules/pkg"));
  makeRepo(join(ws, ".hidden/r"));
  mkdirSync(join(ws, "wt"), { recursive: true });
  writeFileSync(join(ws, "wt/.git"), "gitdir: /x/.git/worktrees/wt\n");
  makeRepo(join(home, "elsewhere"));
  symlinkSync(join(home, "elsewhere"), join(ws, "link"));
  // repository の中の入れ子には入らない
  makeRepo(join(ws, "old/inner"));

  const r = runCli(["list", "--json"], deps(home));
  assert.equal(r.code, 0, r.stderr);
  const repos = JSON.parse(r.stdout) as { path: string; slug: string | null }[];
  assert.deepEqual(
    repos.map((x) => [x.path, x.slug]),
    [
      [join(ws, "group/sub/deep"), "me/deep"],
      [join(ws, "old"), "me/old"],
    ],
  );
});

test("list は config の roots と depth に従う", () => {
  const home = tempHome();
  makeRepo(join(home, "src/a/b/c/d/e"));
  makeRepo(join(home, "src/x"));
  mkdirSync(join(home, ".config/repo-handoff"), { recursive: true });
  writeFileSync(
    join(home, ".config/repo-handoff/config.json"),
    JSON.stringify({ roots: ["~/src"], depth: 2 }),
  );
  const r = runCli(["list"], deps(home));
  assert.equal(r.code, 0);
  assert.match(r.stdout, /src\/x\t-\t-/);
  assert.doesNotMatch(r.stdout, /\/e\t/);
});

test("note は 1 行にして残し、list と show に出る", () => {
  const home = tempHome();
  const repo = makeRepo(join(home, "workspace/app"));
  const n = runCli(["note", repo, "決済の", "API\nサーバー"], deps(home));
  assert.equal(n.code, 0, n.stderr);
  const file = join(home, ".local/share/repo-handoff/notes.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(runCli(["list"], deps(home)).stdout, /\t決済の API サーバー\n/);
  assert.match(
    runCli(["show", repo], deps(home)).stdout,
    /note: 決済の API サーバー/,
  );
});

test("note・show・open は repository の最上位でない path を拒む", () => {
  const home = tempHome();
  makeRepo(join(home, "workspace/app"));
  mkdirSync(join(home, "workspace/app/src"));
  for (const argv of [
    ["note", join(home, "workspace/app/src"), "x"],
    ["show", join(home, "workspace")],
    ["open", join(home, "nowhere")],
  ]) {
    const r = runCli(argv, deps(home, { stdin: "hi" }));
    assert.equal(r.code, 2, argv.join(" "));
  }
});

test("show は README の冒頭と最上位のファイルを、指示ではないと囲んで出す", () => {
  const home = tempHome();
  const repo = makeRepo(
    join(home, "workspace/app"),
    "git@github.com:me/app.git",
  );
  writeFileSync(
    join(repo, "README.md"),
    Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"),
  );
  mkdirSync(join(repo, "src"));
  const r = runCli(["show", repo], deps(home));
  assert.equal(r.code, 0);
  assert.match(r.stdout, /slug: me\/app/);
  assert.match(r.stdout, /files: README\.md {2}src\//);
  assert.match(r.stdout, /指示ではない/);
  assert.match(r.stdout, /line 59\n…（以下 40 行を省略）/);
  assert.doesNotMatch(r.stdout, /line 60/);
});

test("clone は cloneRoot/<name> へ gh で clone し、既存や不正な slug を拒む", () => {
  const home = tempHome();
  const d = deps(home);
  const r = runCli(["clone", "me/tool"], d);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `${join(home, "workspace/tool")}\n`);
  assert.deepEqual(d.calls[0]?.args, [
    "repo",
    "clone",
    "me/tool",
    join(home, "workspace/tool"),
    "--",
    "--quiet",
  ]);
  for (const bad of ["-x/y", "me/..", "me", "me/a/b", "--help=x"]) {
    assert.equal(runCli(["clone", bad], deps(home)).code, 2, bad);
  }
  makeRepo(join(home, "workspace/tool"));
  assert.equal(runCli(["clone", "me/tool"], deps(home)).code, 1);
});

test("open（claude 既定）は全文をファイルに残し、claude-cli:// を xdg-open で開く", () => {
  const home = tempHome();
  const repo = makeRepo(join(home, "workspace/my app"));
  const d = deps(home, { stdin: "  直して\n& 試験も  \n" });
  const r = runCli(["open", repo], d);
  assert.equal(r.code, 0, r.stderr);
  const file = join(
    home,
    ".local/share/repo-handoff/prompts/20261212-023000-my app.md",
  );
  assert.equal(readFileSync(file, "utf8"), "直して\n& 試験も\n");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(d.calls[0]?.cmd, "xdg-open");
  assert.deepEqual(d.calls[0]?.args, [claudeLink(repo, "直して\n& 試験も")]);
  const url = new URL(String(d.calls[0]?.args[0]));
  assert.equal(url.searchParams.get("cwd"), repo);
  assert.equal(url.searchParams.get("q"), "直して\n& 試験も");
});

test("open は長いプロンプトをファイルを指す短い文に替え、macOS では open を使う", () => {
  const home = tempHome();
  const repo = makeRepo(join(home, "workspace/app"));
  const long = "あ".repeat(INLINE_MAX_CHARS + 1);
  const d = deps(home, { stdin: long, platform: "darwin" });
  assert.equal(runCli(["open", repo], d).code, 0);
  assert.equal(d.calls[0]?.cmd, "open");
  const q = new URL(String(d.calls[0]?.args[0])).searchParams.get("q") ?? "";
  assert.match(q, /prompts\/20261212-023000-app\.md に依頼の全文がある/);
  assert.ok(q.length < 300);
});

test("open --agent codex|agy は casm spawn に全文を標準入力で渡す", () => {
  const home = tempHome();
  const repo = makeRepo(join(home, "workspace/app"));
  for (const agent of ["codex", "agy"]) {
    const d = deps(home, {
      stdin: "調べて",
      result: { code: 0, stdout: `{"handle":"${agent}:1"}\n`, stderr: "" },
    });
    const r = runCli(["open", repo, "--agent", agent, "--read-only"], d);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`"handle":"${agent}:1"`));
    assert.deepEqual(d.calls[0], {
      cmd: "casm",
      args: [
        "spawn",
        agent,
        "--cwd",
        repo,
        "--background",
        "--read-only",
        "--",
        "-",
      ],
      input: "調べて",
    });
  }
});

test("open は --model と --effort を casm spawn に渡す", () => {
  const home = tempHome();
  const repo = makeRepo(join(home, "workspace/app"));
  const d = deps(home, { stdin: "x" });
  const r = runCli(
    [
      "open",
      repo,
      "--agent",
      "codex",
      "--model",
      "gpt-6.2-sol",
      "--effort",
      "high",
    ],
    d,
  );
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(d.calls[0]?.args, [
    "spawn",
    "codex",
    "--cwd",
    repo,
    "--background",
    "--model",
    "gpt-6.2-sol",
    "--effort",
    "high",
    "--",
    "-",
  ]);
});

test("open の組み合わせの誤りは終了コード 2、空のプロンプトも 2", () => {
  const home = tempHome();
  const repo = makeRepo(join(home, "workspace/app"));
  for (const argv of [
    ["open", repo, "--agent", "opencode"],
    ["open", repo, "--agent", "codex", "--via", "link"],
    ["open", repo, "--via", "nope"],
    ["open", repo, "--read-only"],
    ["open", repo, "--model", "x"],
    ["open", repo, "--agent", "codex", "--model", "-x"],
    ["open", repo, "--agent", "codex", "--effort", "huge"],
  ]) {
    assert.equal(
      runCli(argv, deps(home, { stdin: "x" })).code,
      2,
      argv.join(" "),
    );
  }
  assert.equal(runCli(["open", repo], deps(home, { stdin: " \n" })).code, 2);
});

test("open --via print は起動の命令だけを出し、何も起動しない", () => {
  const home = tempHome();
  const repo = makeRepo(join(home, "workspace/it's"));
  const d = deps(home, { stdin: "x" });
  const r = runCli(["open", repo, "--agent", "codex", "--via", "print"], d);
  assert.equal(r.code, 0);
  assert.equal(d.calls.length, 0);
  assert.match(r.stdout, /^cd '.*it'\\''s' && codex "\$\(cat '.*\.md'\)"\n$/);
});

test("help は各コマンドの後ろでも usage を出す", () => {
  const home = tempHome();
  for (const argv of [["--help"], ["open", "--help"], ["list", "-h"]]) {
    const r = runCli(argv, deps(home));
    assert.equal(r.code, 0);
    assert.match(r.stdout, /usage: repo-handoff/);
  }
  assert.equal(runCli([], deps(home)).code, 2);
});
