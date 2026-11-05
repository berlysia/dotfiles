import { spawnSync } from "node:child_process";
import type { OAuthTokens } from "./oauth.ts";

// Opens 1Password with the Windows op.exe (approved by Windows Hello through
// the desktop app) or, over SSH or without op.exe, the Linux op signed in in
// the terminal. Values travel only on stdin/stdout, never in argv.

export type OpCommand = "op" | "op.exe";

export type OpResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string };

export function chooseOpCommand(
  env: NodeJS.ProcessEnv,
  opExeRuns: () => boolean,
): OpCommand {
  if ((env.SSH_CONNECTION ?? "") !== "") return "op";
  return opExeRuns() ? "op.exe" : "op";
}

// GH_AUTH_OP picks the tool explicitly ("op" or "op.exe"), ahead of the
// automatic choice. A tool that was asked for but cannot run is an error: we
// never fall back to the other one silently.
export function resolveOpCommand(
  env: NodeJS.ProcessEnv,
  opExeRuns: () => boolean,
  opRuns: () => boolean = linuxOpRuns,
): OpResult<OpCommand> {
  const wanted = env.GH_AUTH_OP ?? "";
  if (wanted === "")
    return { ok: true, value: chooseOpCommand(env, opExeRuns) };
  if (wanted === "op.exe") {
    return opExeRuns()
      ? { ok: true, value: "op.exe" }
      : { ok: false, reason: "GH_AUTH_OP=op.exe but op.exe cannot run here" };
  }
  if (wanted === "op") {
    return opRuns()
      ? { ok: true, value: "op" }
      : { ok: false, reason: "GH_AUTH_OP=op but the Linux op cannot run here" };
  }
  return { ok: false, reason: 'GH_AUTH_OP must be "op" or "op.exe"' };
}

// Said before 1Password is opened, so a silent wait for Windows Hello (or a
// password prompt) is not mistaken for a hang.
export function opNotice(command: OpCommand): string {
  return command === "op.exe"
    ? "gh-auth: waiting for 1Password approval on Windows (Windows Hello); set GH_AUTH_OP=op to use the Linux op instead"
    : "gh-auth: using the Linux op (1Password master password in this terminal)";
}

export function linuxOpRuns(): boolean {
  const r = spawnSync("op", ["--version"], {
    stdio: "ignore",
    timeout: 15_000,
  });
  return r.status === 0;
}

export function opExeRuns(): boolean {
  const r = spawnSync("op.exe", ["--version"], {
    stdio: "ignore",
    timeout: 15_000,
  });
  return r.status === 0;
}

export const OAUTH_FIELDS = {
  accessToken: "access_token",
  refreshToken: "refresh_token",
  accessExpiresAt: "access_expires_at",
  refreshExpiresAt: "refresh_expires_at",
} as const;

type ItemField = {
  id?: string;
  label?: string;
  value?: unknown;
  type?: string;
};
type ItemJson = { id?: string; fields?: ItemField[] } & Record<string, unknown>;

export class OnePassword {
  readonly command: OpCommand;
  private readonly sessionEnv: Record<string, string> = {};

  constructor(command: OpCommand) {
    this.command = command;
  }

  private run(args: string[], input?: string): OpResult<string> {
    const r = spawnSync(this.command, args, {
      input,
      encoding: "utf8",
      env: { ...process.env, ...this.sessionEnv },
      stdio: [input === undefined ? "inherit" : "pipe", "pipe", "pipe"],
      timeout: 120_000,
      maxBuffer: 1 << 20,
    });
    if (r.status === 0) return { ok: true, value: r.stdout };
    // op's stderr names the failure (not signed in, no such item) and never
    // echoes field values; keep only its first line.
    const first =
      (r.stderr ?? "").split("\n").find((l) => l.trim() !== "") ?? "";
    return {
      ok: false,
      reason: `${this.command} ${args[0]} ${args[1] ?? ""} failed (exit ${r.status ?? "signal"}): ${first.slice(0, 200)}`,
    };
  }

  // The Linux op needs `op signin` in the terminal; its session token is kept
  // in this process's environment for the later calls and nowhere else.
  ensureSignedIn(): OpResult<void> {
    if (this.command === "op.exe") return { ok: true, value: undefined };
    if (
      spawnSync("op", ["whoami"], {
        stdio: "ignore",
        env: { ...process.env, ...this.sessionEnv },
      }).status === 0
    ) {
      return { ok: true, value: undefined };
    }
    const r = spawnSync("op", ["signin"], {
      encoding: "utf8",
      stdio: ["inherit", "pipe", "inherit"],
      timeout: 300_000,
    });
    if (r.status !== 0) return { ok: false, reason: "op signin failed" };
    const m = /export (OP_SESSION_[A-Za-z0-9_]+)="([^"]+)"/.exec(r.stdout);
    const [, name, session] = m ?? [];
    if (!name || !session) {
      return { ok: false, reason: "op signin printed no session" };
    }
    this.sessionEnv[name] = session;
    return { ok: true, value: undefined };
  }

  getItem(vault: string, item: string): OpResult<ItemJson> {
    const r = this.run([
      "item",
      "get",
      item,
      "--vault",
      vault,
      "--format",
      "json",
    ]);
    if (!r.ok) return r;
    try {
      return { ok: true, value: JSON.parse(r.value) as ItemJson };
    } catch {
      return { ok: false, reason: "op item get returned malformed JSON" };
    }
  }

  readOAuth(vault: string, item: string): OpResult<OAuthTokens> {
    const got = this.getItem(vault, item);
    if (!got.ok) return got;
    return oauthFromItem(got.value);
  }

  // The ghtkn passphrase item is a Password item: the value is its "password"
  // field. The value never goes into a reason string.
  readPassphrase(vault: string, item: string): OpResult<string> {
    const got = this.getItem(vault, item);
    if (!got.ok) return got;
    const field = (got.value.fields ?? []).find(
      (f) => f.id === "password" || f.label === "password",
    );
    if (typeof field?.value !== "string") {
      return { ok: false, reason: "the passphrase item has no password field" };
    }
    return normalizePassphrase(field.value);
  }

  // The PAT item is made by hand: the token in "credential" and its expiry
  // (ISO date) in a field labelled "expires_at".
  readPat(
    vault: string,
    item: string,
  ): OpResult<{ token: string; expiresAt: string }> {
    const got = this.getItem(vault, item);
    if (!got.ok) return got;
    const fields = got.value.fields ?? [];
    const find = (name: string) =>
      fields.find((f) => f.id === name || f.label === name)?.value;
    const token = find("credential");
    const expiresAt = find("expires_at");
    if (typeof token !== "string" || token === "") {
      return { ok: false, reason: "the PAT item has no credential field" };
    }
    if (typeof expiresAt !== "string" || Number.isNaN(Date.parse(expiresAt))) {
      return { ok: false, reason: "the PAT item has no expires_at date" };
    }
    return {
      ok: true,
      value: { token, expiresAt: new Date(expiresAt).toISOString() },
    };
  }

  createOAuth(
    vault: string,
    title: string,
    tokens: OAuthTokens,
  ): OpResult<string> {
    const template = {
      title,
      category: "API_CREDENTIAL",
      fields: Object.entries(OAUTH_FIELDS).map(([key, label]) => ({
        id: label,
        label,
        type: key.endsWith("Token") ? "CONCEALED" : "STRING",
        value: tokens[key as keyof OAuthTokens],
      })),
    };
    const r = this.run(
      ["item", "create", "--vault", vault, "--format", "json"],
      JSON.stringify(template),
    );
    if (!r.ok) return r;
    try {
      const id = (JSON.parse(r.value) as ItemJson).id;
      return typeof id === "string"
        ? { ok: true, value: id }
        : { ok: false, reason: "op item create returned no id" };
    } catch {
      return { ok: false, reason: "op item create returned malformed JSON" };
    }
  }

  updateOAuth(
    vault: string,
    item: string,
    tokens: OAuthTokens,
  ): OpResult<void> {
    const got = this.getItem(vault, item);
    if (!got.ok) return got;
    const json = got.value;
    const fields = json.fields ?? [];
    for (const [key, label] of Object.entries(OAUTH_FIELDS)) {
      const value = tokens[key as keyof OAuthTokens];
      const field = fields.find((f) => f.id === label || f.label === label);
      if (field) field.value = value;
      else
        fields.push({
          id: label,
          label,
          type: key.endsWith("Token") ? "CONCEALED" : "STRING",
          value,
        });
    }
    json.fields = fields;
    const r = this.run(
      ["item", "edit", item, "--vault", vault, "--format", "json"],
      JSON.stringify(json),
    );
    return r.ok ? { ok: true, value: undefined } : r;
  }
}

// The passphrase is typed into a terminal line, so it must be one line of
// printable text well under the terminal's line limit (about 4 KiB).
export const MAX_PASSPHRASE_BYTES = 1024;

export function normalizePassphrase(raw: string): OpResult<string> {
  // op.exe through WSL interop may end values with CRLF; strip one line end only.
  const value = raw.replace(/\r?\n$/, "");
  if (value === "") return { ok: false, reason: "the passphrase is empty" };
  const hasControl = [...value].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
  if (hasControl) {
    return {
      ok: false,
      reason: "the passphrase contains a line break or control character",
    };
  }
  if (Buffer.byteLength(value, "utf8") > MAX_PASSPHRASE_BYTES) {
    return {
      ok: false,
      reason: `the passphrase is longer than ${MAX_PASSPHRASE_BYTES} bytes`,
    };
  }
  return { ok: true, value };
}

export function oauthFromItem(item: ItemJson): OpResult<OAuthTokens> {
  const out: Partial<OAuthTokens> = {};
  for (const [key, label] of Object.entries(OAUTH_FIELDS)) {
    const field = (item.fields ?? []).find(
      (f) => f.id === label || f.label === label,
    );
    if (typeof field?.value !== "string" || field.value === "") {
      return { ok: false, reason: `the OAuth item has no ${label}` };
    }
    out[key as keyof OAuthTokens] = field.value;
  }
  return { ok: true, value: out as OAuthTokens };
}

export function sameTokens(a: OAuthTokens, b: OAuthTokens): boolean {
  return (Object.keys(OAUTH_FIELDS) as (keyof OAuthTokens)[]).every(
    (k) => a[k] === b[k],
  );
}
