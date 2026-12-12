/** Bounded observations anchored to Linux directory descriptors and native records. */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { resolveCodexSession } from "./workflow-codex.ts";
import type { EventProof, Snapshot } from "./workflow-observation.ts";

const MAX_FILE = 4 * 1024 * 1024;
const MAX_LOG = 8 * 1024 * 1024;
const MAX_NATIVE = 32 * 1024 * 1024;
const MAX_LINE = 2 * 1024 * 1024;
type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Obj)
    : null;
const sha = (value: Buffer | string): string =>
  createHash("sha256").update(value).digest("hex");
function ensure(value: unknown): asserts value {
  if (!value) throw new Error("unsafe or incomplete observation evidence");
}
function uid(): bigint {
  ensure(typeof process.getuid === "function");
  return BigInt(process.getuid());
}
function parts(target: string): string[] {
  ensure(
    target.length > 0 &&
      !isAbsolute(target) &&
      !Array.from(target).some(
        (char) =>
          char === "\\" ||
          char.charCodeAt(0) < 32 ||
          char.charCodeAt(0) === 127,
      ),
  );
  const result = target.split("/");
  ensure(result.every((part) => part !== "" && part !== "." && part !== ".."));
  return result;
}
const identity = (stat: BigIntStats): string => `${stat.dev}:${stat.ino}`;
const sameNode = (a: BigIntStats, b: BigIntStats): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.uid === b.uid;
const sameFile = (a: BigIntStats, b: BigIntStats): boolean =>
  sameNode(a, b) && a.nlink === b.nlink;
const stable = (a: BigIntStats, b: BigIntStats): boolean =>
  sameFile(a, b) &&
  a.size === b.size &&
  a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs;
const fdPath = (fd: number, leaf: string): string =>
  `/proc/self/fd/${fd}/${leaf}`;

/** Keep every ancestor open; recheck both the inode and its directory entry. */
class Boundary {
  private entries: { fd: number; path: string; stat: BigIntStats }[] = [];
  rootFd: number;
  constructor(root: string) {
    ensure(
      process.platform === "linux" &&
        typeof process.getuid === "function" &&
        constants.O_NOFOLLOW !== undefined &&
        constants.O_DIRECTORY !== undefined &&
        isAbsolute(root) &&
        resolve(root) === root &&
        realpathSync(root) === root,
    );
    try {
      let fd = this.directory("/");
      for (const part of root.split("/").filter(Boolean))
        fd = this.directory(fdPath(fd, part));
      this.rootFd = fd;
      ensure(fstatSync(fd, { bigint: true }).uid === BigInt(process.getuid()));
      this.verify();
    } catch (error) {
      this.close();
      throw error;
    }
  }
  private directory(path: string, owned = false): number {
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    const stat = fstatSync(fd, { bigint: true });
    this.entries.push({ fd, path, stat });
    ensure(
      stat.isDirectory() && stat.nlink > 0n && (!owned || stat.uid === uid()),
    );
    return fd;
  }
  parent(target: string): string {
    const names = parts(target);
    const leaf = names.pop();
    ensure(leaf);
    let fd = this.rootFd;
    for (const part of names) fd = this.directory(fdPath(fd, part), true);
    this.verify();
    return fdPath(fd, leaf);
  }
  verify(): void {
    for (const entry of this.entries) {
      const named = lstatSync(entry.path, { bigint: true });
      const opened = fstatSync(entry.fd, { bigint: true });
      // Sibling directories change the link count of shared ancestors like /tmp.
      // Require a live directory at the same name and descriptor throughout.
      ensure(
        !named.isSymbolicLink() &&
          named.isDirectory() &&
          named.nlink > 0n &&
          opened.nlink > 0n &&
          sameNode(entry.stat, opened) &&
          sameNode(entry.stat, named),
      );
    }
  }
  close(): void {
    for (const entry of this.entries.reverse()) closeSync(entry.fd);
    this.entries = [];
  }
}

function readBounded(
  root: string,
  target: string,
  limit: number,
  ownerOnly: boolean,
): { bytes: Buffer; stat: BigIntStats } | null {
  const boundary = new Boundary(root);
  let fd: number | undefined;
  try {
    let path: string;
    try {
      path = boundary.parent(target);
      fd = openSync(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      boundary.verify();
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const stat = fstatSync(fd, { bigint: true });
    ensure(
      stat.isFile() &&
        stat.nlink === 1n &&
        stat.uid === uid() &&
        stat.size <= BigInt(limit) &&
        (!ownerOnly || (stat.mode & 0o077n) === 0n),
    );
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      ensure(count > 0);
      offset += count;
    }
    ensure(
      stable(stat, fstatSync(fd, { bigint: true })) &&
        stable(stat, lstatSync(path, { bigint: true })),
    );
    boundary.verify();
    return { bytes, stat };
  } finally {
    if (fd !== undefined) closeSync(fd);
    boundary.close();
  }
}

export function snapshotFile(root: string, target: string): Snapshot {
  try {
    const file = readBounded(root, target, MAX_FILE, false);
    return file === null
      ? null
      : {
          hash: sha(file.bytes),
          mode: Number(file.stat.mode & 0o7777n),
          identity: identity(file.stat),
        };
  } catch {
    // Absence is distinct from unsafe, changing, unsupported or unreadable input.
    return "unavailable";
  }
}

/** Log files can be 0644; saved observation records must request ownerOnly. */
export function readLocal(
  root: string,
  target: string,
  ownerOnly = false,
): string | null {
  const file = readBounded(root, target, MAX_LOG, ownerOnly);
  return file === null
    ? null
    : new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
}

export function createLocal(root: string, target: string, text: string): void {
  ensure(Buffer.byteLength(text) <= MAX_LOG);
  const boundary = new Boundary(root);
  let fd: number | undefined;
  try {
    const path = boundary.parent(target);
    fd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    const before = fstatSync(fd, { bigint: true });
    ensure(
      before.isFile() &&
        before.nlink === 1n &&
        before.uid === uid() &&
        (before.mode & 0o077n) === 0n,
    );
    const bytes = Buffer.from(text);
    let offset = 0;
    while (offset < bytes.length) {
      const count = writeSync(fd, bytes, offset, bytes.length - offset);
      ensure(count > 0);
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    ensure(
      sameFile(before, after) &&
        after.size === BigInt(bytes.length) &&
        stable(after, lstatSync(path, { bigint: true })),
    );
    boundary.verify();
  } finally {
    if (fd !== undefined) closeSync(fd);
    boundary.close();
  }
}

export interface ObservationContext {
  root: string;
  sessionId: string;
  harness: "claude" | "codex" | "antigravity";
  rolloutPath?: string;
  id: string;
  recordHash: string;
  operation: string;
  targets: string[];
  started: string;
}
interface Call {
  id: string;
  name: string;
  args: Obj;
  start: number;
  at: string;
  end?: number;
  result?: Obj | undefined;
  output?: string | undefined;
  error?: boolean;
}
function parseJson(value: unknown): Obj | null {
  if (typeof value !== "string") return null;
  try {
    return obj(JSON.parse(value));
  } catch {
    return null;
  }
}
function textBlocks(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return null;
  const strings: string[] = [];
  for (const part of value) {
    const block = obj(part);
    if (block?.type !== "text" || typeof block.text !== "string") return null;
    strings.push(block.text);
  }
  return strings.join("\n");
}
function claudeCalls(ctx: ObservationContext, rows: Obj[]): Call[] {
  const calls = new Map<string, Call>();
  const uuids = new Map<string, string>();
  for (const [index, row] of rows.entries()) {
    if (row.type !== "assistant" && row.type !== "user") continue;
    ensure(
      row.sessionId === ctx.sessionId &&
        row.cwd === ctx.root &&
        row.isSidechain === false &&
        typeof row.uuid === "string" &&
        typeof row.timestamp === "string" &&
        Number.isFinite(Date.parse(row.timestamp)),
    );
    const message = obj(row.message);
    ensure(message?.role === row.type);
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      const block = obj(part);
      ensure(block);
      if (block.type === "tool_use") {
        ensure(
          row.type === "assistant" &&
            typeof block.id === "string" &&
            block.id.length > 0 &&
            !calls.has(block.id) &&
            typeof block.name === "string" &&
            obj(block.input) &&
            (block.caller === undefined ||
              obj(block.caller)?.type === "direct"),
        );
        const args = obj(block.input);
        ensure(args);
        calls.set(block.id, {
          id: block.id,
          name: block.name,
          args,
          start: index,
          at: row.timestamp,
        });
        uuids.set(block.id, row.uuid);
      } else if (block.type === "tool_result") {
        ensure(row.type === "user" && typeof block.tool_use_id === "string");
        const call = calls.get(block.tool_use_id);
        ensure(
          call &&
            call.end === undefined &&
            row.sourceToolAssistantUUID === uuids.get(call.id) &&
            Date.parse(row.timestamp) >= Date.parse(call.at) &&
            (block.is_error === undefined ||
              typeof block.is_error === "boolean"),
        );
        call.end = index;
        call.error = block.is_error === true;
        call.output = textBlocks(block.content) ?? undefined;
        call.result = obj(row.toolUseResult) ?? undefined;
      }
    }
  }
  return [...calls.values()];
}

function codexCalls(ctx: ObservationContext, rows: Obj[]): Call[] {
  const meta = obj(rows[0]?.payload);
  ensure(
    rows[0]?.type === "session_meta" &&
      meta?.id === ctx.sessionId &&
      meta.cwd === ctx.root &&
      typeof meta.source === "string" &&
      meta.source !== "exec" &&
      meta.originator !== "codex_exec" &&
      meta.thread_source !== "subagent" &&
      (meta.session_id === undefined || meta.session_id === ctx.sessionId),
  );
  const calls = new Map<string, Call>();
  for (const [index, row] of rows.entries()) {
    ensure(
      typeof row.type === "string" &&
        typeof row.timestamp === "string" &&
        Number.isFinite(Date.parse(row.timestamp)),
    );
    if (index > 0) ensure(row.type !== "session_meta");
    const p = obj(row.payload);
    if (row.type !== "response_item" || p === null) continue;
    if (p.type === "function_call" || p.type === "custom_tool_call") {
      ensure(
        typeof p.call_id === "string" &&
          p.call_id.length > 0 &&
          !calls.has(p.call_id) &&
          typeof p.name === "string",
      );
      let name = p.name;
      let args =
        p.type === "function_call"
          ? parseJson(p.arguments)
          : { input: p.input };
      // Transparent wrappers only. General JavaScript cannot establish a shell response.
      if (name === "exec" && typeof p.input === "string") {
        const match =
          /^\s*text\(await tools\.exec_command\((\{[\s\S]*\})\)\);?\s*$/.exec(
            p.input,
          );
        if (match) {
          args = parseJson(match[1]);
          name = "exec_command";
        }
      }
      calls.set(p.call_id, {
        id: p.call_id,
        name,
        args: args ?? {},
        start: index,
        at: row.timestamp,
      });
    } else if (
      p.type === "function_call_output" ||
      p.type === "custom_tool_call_output"
    ) {
      ensure(typeof p.call_id === "string");
      const call = calls.get(p.call_id);
      ensure(
        call &&
          call.end === undefined &&
          Date.parse(row.timestamp) >= Date.parse(call.at),
      );
      call.end = index;
      call.output = textBlocks(p.output) ?? undefined;
      call.result = parseJson(call.output) ?? undefined;
      // exec wrappers may print the structured result as one text block.
      if (
        call.result === undefined &&
        Array.isArray(p.output) &&
        p.output.length === 1
      )
        call.result = parseJson(obj(p.output[0])?.text) ?? undefined;
    }
  }
  return [...calls.values()];
}

function command(call: Call, root: string): string[] | null {
  let raw: unknown;
  if (call.name === "Bash") raw = call.args.command;
  else if (call.name === "exec_command") {
    if (call.args.workdir !== undefined && call.args.workdir !== root)
      return null;
    raw = call.args.cmd;
  } else return null;
  if (typeof raw !== "string" || !/^[A-Za-z0-9_./:@+~= -]+$/.test(raw))
    return null;
  const words = raw.trim().split(/ +/);
  if (
    ![
      "workflow-cli",
      join(userInfo().homedir, ".local/bin/workflow-cli"),
    ].includes(words[0] ?? "")
  )
    return null;
  return words.slice(1);
}
function stdout(call: Call): string | null {
  if (call.error || call.end === undefined) return null;
  if (call.name === "Bash")
    return call.result?.interrupted === false &&
      typeof call.result.stdout === "string" &&
      call.result.backgroundTaskId === undefined
      ? call.result.stdout
      : null;
  if (call.name === "exec_command")
    return call.result?.exit_code === 0 &&
      typeof call.result.output === "string" &&
      call.result.session_id === undefined
      ? call.result.output
      : null;
  return null;
}
function sameTargets(a: string[], b: string[]): boolean {
  return (
    new Set(a).size === a.length &&
    a.length === b.length &&
    a.every((path) => b.includes(path))
  );
}
function startCommand(args: string[], ctx: ObservationContext): boolean {
  if (args[0] !== "observe-start" || args[1] !== ctx.operation) return false;
  const base = args.indexOf("--base", 2);
  if (
    base < 3 ||
    !args[base + 1] ||
    !sameTargets(args.slice(2, base), ctx.targets)
  )
    return false;
  // Extra options must be explicit handoff arguments, never additional commands.
  return (
    base + 2 === args.length ||
    (args[base + 2] === "--handoff" && args.length > base + 3)
  );
}
function targetPath(root: string, value: unknown): string | null {
  if (typeof value !== "string") return null;
  const path = isAbsolute(value) ? relative(root, value) : value;
  try {
    parts(path);
    return path;
  } catch {
    return null;
  }
}
function patchHashes(
  input: unknown,
  targets: string[],
): Record<string, string | null> | null {
  if (typeof input !== "string") return null;
  const lines = input.split("\n");
  if (lines.shift() !== "*** Begin Patch") return null;
  if (lines.at(-1) === "") lines.pop();
  if (lines.pop() !== "*** End Patch") return null;
  const hashes: Record<string, string | null> = {};
  while (lines.length > 0) {
    const header = lines.shift() ?? "";
    const match = /^\*\*\* (Add|Delete) File: (.+)$/.exec(header);
    if (!match?.[2] || Object.hasOwn(hashes, match[2])) return null;
    const path = match[2];
    if (!targets.includes(path)) return null;
    if (match[1] === "Delete") hashes[path] = null;
    else {
      const content: string[] = [];
      while (lines[0]?.startsWith("+"))
        content.push((lines.shift() ?? "").slice(1));
      hashes[path] = sha(`${content.join("\n")}\n`);
    }
  }
  return sameTargets(Object.keys(hashes), targets) ? hashes : null;
}

function patchTargets(input: unknown): string[] | null {
  if (typeof input !== "string") return null;
  const lines = input.trimEnd().split("\n");
  if (lines[0] !== "*** Begin Patch" || lines.at(-1) !== "*** End Patch")
    return null;
  const paths: string[] = [];
  for (const line of lines) {
    const match = /^\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+)$/.exec(
      line,
    );
    if (match?.[1]) {
      parts(match[1]);
      paths.push(match[1]);
    }
  }
  return paths.length > 0 && new Set(paths).size === paths.length
    ? paths
    : null;
}

/** Pure parsing seam: supplied bytes are simulations; only observationEvent reads native storage. */
export function verifyObservationTranscript(
  ctx: ObservationContext,
  bytes: Buffer,
): EventProof | null {
  try {
    ensure(
      /^[a-f0-9]{64}$/.test(ctx.id) &&
        /^[a-f0-9]{64}$/.test(ctx.recordHash) &&
        Number.isFinite(Date.parse(ctx.started)) &&
        ctx.targets.length > 0 &&
        new Set(ctx.targets).size === ctx.targets.length &&
        bytes.length > 0 &&
        bytes.length <= MAX_NATIVE &&
        bytes.at(-1) === 10,
    );
    ctx.targets.forEach(parts);
    const lines = new TextDecoder("utf-8", { fatal: true })
      .decode(bytes)
      .trimEnd()
      .split("\n");
    const rows = lines.map((line) => {
      ensure(Buffer.byteLength(line) <= MAX_LINE);
      const row = obj(JSON.parse(line));
      ensure(row);
      return row;
    });
    if (ctx.harness === "antigravity") return null;
    const calls =
      ctx.harness === "claude" ? claudeCalls(ctx, rows) : codexCalls(ctx, rows);
    const starts = calls.filter((call) => {
      const args = command(call, ctx.root);
      const output = parseJson(stdout(call));
      return (
        args &&
        startCommand(args, ctx) &&
        output?.id === ctx.id &&
        output.recordHash === ctx.recordHash
      );
    });
    const ends = calls.filter((call) => {
      const args = command(call, ctx.root);
      return (
        args?.length === 2 && args[0] === "observe-end" && args[1] === ctx.id
      );
    });
    ensure(starts.length === 1 && ends.length === 1);
    const start = starts[0];
    const end = ends[0];
    ensure(start && end && start.end !== undefined && start.end < end.start);
    const startEnd = start.end;
    const interior = calls.filter(
      (call) => call.start > startEnd && call.start < end.start,
    );
    ensure(interior.length === 1);
    const event = interior[0];
    ensure(
      event &&
        event.end !== undefined &&
        event.end < end.start &&
        Date.parse(event.at) >= Date.parse(ctx.started),
    );
    ensure(
      !calls.some(
        (call) =>
          call.start <= startEnd &&
          call !== start &&
          (call.end === undefined || call.end >= startEnd),
      ),
    );
    let hashes: Record<string, string | null> | null = null;
    if (
      ctx.harness === "claude" &&
      ctx.operation === "Write" &&
      event.name === "Write"
    ) {
      const path = targetPath(ctx.root, event.args.file_path);
      ensure(
        path &&
          sameTargets([path], ctx.targets) &&
          typeof event.args.content === "string",
      );
      if (!event.error) {
        const result = event.result;
        ensure(result);
        ensure(
          result.filePath === event.args.file_path &&
            result.content === event.args.content &&
            result.userModified === false,
        );
        hashes = { [path]: sha(event.args.content) };
      }
    } else if (
      ctx.harness === "codex" &&
      ctx.operation === "patch" &&
      event.name === "apply_patch"
    ) {
      const requested = patchTargets(event.args.input);
      ensure(requested && sameTargets(requested, ctx.targets));
      hashes = patchHashes(event.args.input, ctx.targets);
      const output = event.output ?? "";
      if (!output.startsWith("Success. Updated the following files:\n")) {
        ensure(
          /^(?:Error|error|Failed|Patch failed|patch rejected|Permission denied)/.test(
            output,
          ),
        );
        event.error = true;
      } else {
        ensure(hashes);
        const expected = Object.entries(hashes)
          .map(([path, hash]) => `${hash === null ? "D" : "A"} ${path}`)
          .sort();
        ensure(
          sameTargets(output.trimEnd().split("\n").slice(1).sort(), expected),
        );
      }
    } else return null;
    // An OS error, a path containing "blocked", or a patch context failure
    // is not evidence of a harness refusal.
    const denied =
      event.error === true &&
      /^(?:tool (?:use|call) (?:was )?denied by (?:user|policy)|patch rejected by user|pretooluse:[^\n]* hook blocked)/i.test(
        event.output ?? "",
      );
    if (event.error === true)
      return {
        id: event.id,
        source: "simulated",
        response: denied ? "denied" : "failed",
        hashes: {},
      };
    ensure(hashes);
    for (const [path, hash] of Object.entries(hashes)) {
      const actual = snapshotFile(ctx.root, path);
      ensure(
        hash === null
          ? actual === null
          : actual !== null && actual !== "unavailable" && actual.hash === hash,
      );
    }
    return { id: event.id, source: "simulated", response: "success", hashes };
  } catch {
    // Malformed, ambiguous, incomplete and unsupported records prove no attribution.
    return null;
  }
}

export function observationEvent(ctx: ObservationContext): EventProof | null {
  try {
    const workspace = new Boundary(ctx.root);
    workspace.close();
    let root: string;
    let target: string;
    if (ctx.harness === "codex") {
      const session = resolveCodexSession({
        threadId: ctx.sessionId,
        codexHome: join(userInfo().homedir, ".codex"),
      });
      ensure(
        session.root === ctx.root &&
          (ctx.rolloutPath === undefined ||
            ctx.rolloutPath === session.rolloutPath),
      );
      root = session.codexHome;
      target = relative(root, session.rolloutPath);
    } else if (ctx.harness === "claude") {
      ensure(
        /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
          ctx.sessionId,
        ),
      );
      root = join(userInfo().homedir, ".claude", "projects");
      const boundary = new Boundary(root);
      const paths: string[] = [];
      try {
        const entries = readdirSync(`/proc/self/fd/${boundary.rootFd}`, {
          withFileTypes: true,
        });
        ensure(entries.length <= 20_000);
        for (const entry of entries) {
          ensure(!entry.isSymbolicLink());
          if (!entry.isDirectory()) continue;
          const path = `${entry.name}/${ctx.sessionId}.jsonl`;
          const file = readBounded(root, path, MAX_NATIVE, false);
          if (file !== null) {
            paths.push(path);
            ensure(paths.length === 1);
          }
        }
        boundary.verify();
      } finally {
        boundary.close();
      }
      ensure(paths.length === 1 && paths[0]);
      target = paths[0];
    } else {
      // No verified native completion source is available for Antigravity yet.
      return null;
    }
    const before = readBounded(root, target, MAX_NATIVE, false);
    ensure(before);
    const event = verifyObservationTranscript(ctx, before.bytes);
    if (event === null) return null;
    const after = readBounded(root, target, MAX_NATIVE, false);
    ensure(
      after &&
        stable(before.stat, after.stat) &&
        before.bytes.equals(after.bytes),
    );
    return { ...event, source: "native" };
  } catch {
    // A writable receipt or caller-supplied path is never native evidence.
    return null;
  }
}
