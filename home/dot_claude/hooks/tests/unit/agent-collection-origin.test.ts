import { strictEqual } from "node:assert";
import { describe, it } from "node:test";
import {
  parseCanonicalOwner,
  parseCanonicalRepo,
  parseOriginUrl,
  readSourceOrigin,
} from "../../lib/agent-collection/origin.ts";
import {
  gitError,
  noOriginGit,
  originGit,
} from "../support/agent-collection-fixtures.ts";

function canonical(value: string): string {
  const parsed = parseOriginUrl(value);
  if (!parsed.ok) throw new Error(`expected valid origin: ${value}`);
  return parsed.value.canonical;
}

function rejected(value: string): void {
  strictEqual(parseOriginUrl(value).ok, false, value);
}

describe("agent-collection origin", () => {
  it("HTTPS / SSH / scp を同じ正規形にする", () => {
    strictEqual(
      canonical("https://github.com/berlysia/foo.git"),
      "github.com/berlysia/foo",
    );
    strictEqual(
      canonical("https://github.com/berlysia/foo"),
      "github.com/berlysia/foo",
    );
    strictEqual(
      canonical("git@github.com:Berlysia/Foo.git"),
      "github.com/berlysia/foo",
    );
    strictEqual(
      canonical("ssh://git@github.com/berlysia/foo"),
      "github.com/berlysia/foo",
    );
    strictEqual(
      canonical("git@github.com:owner/repo"),
      "github.com/owner/repo",
    );
    strictEqual(
      canonical("https://GitHub.com/Berlysia/foo.git/"),
      "github.com/berlysia/foo",
    );
  });

  it("HTTPS の userinfo は例外なく拒否する（credential そのもの）", () => {
    rejected("https://token@github.com/berlysia/foo");
    rejected("https://user:token@github.com/berlysia/foo");
    rejected("https://x-access-token:ghp_example@github.com/berlysia/foo.git");
    // ssh / scp の user は credential ではないので許す。
    strictEqual(
      canonical("ssh://git@github.com/berlysia/foo"),
      "github.com/berlysia/foo",
    );
    strictEqual(
      canonical("git@github.com:berlysia/foo"),
      "github.com/berlysia/foo",
    );
    rejected("ssh://user:pass@github.com/berlysia/foo");
  });

  it("file URL・query・fragment・追加階層・port・曖昧 host を拒否する", () => {
    rejected("file:///tmp/repo");
    rejected("https://github.com/berlysia/foo?ref=main");
    rejected("https://github.com/berlysia/foo#readme");
    rejected("https://github.com/berlysia/foo/sub");
    rejected("ssh://git@github.com:22/berlysia/foo");
    rejected("gh:berlysia/foo");
    rejected("http://github.com/berlysia/foo");
    rejected("https://github.com/berlysia");
    rejected("berlysia/foo");
    rejected("");
  });

  it("設定の正規形は scheme も .git も受けない", () => {
    strictEqual(parseCanonicalRepo("github.com/acme/feedback").ok, true);
    strictEqual(
      parseCanonicalRepo("git@github.com:acme/feedback.git").ok,
      false,
    );
    strictEqual(parseCanonicalRepo("github.com/acme/feedback.git").ok, false);
    strictEqual(parseCanonicalRepo("gh/acme/feedback").ok, false);

    const owner = parseCanonicalOwner("GitHub.com/Acme");
    if (!owner.ok) throw new Error("expected owner");
    strictEqual(owner.canonical, "github.com/acme");
    strictEqual(parseCanonicalOwner("github.com/acme/product").ok, false);
    strictEqual(parseCanonicalOwner("gh/acme").ok, false);
  });

  it("複数の origin が同じ repo なら受け入れる", () => {
    const result = readSourceOrigin({
      runGit: originGit([
        "https://github.com/berlysia/foo.git",
        "git@github.com:berlysia/foo.git",
      ]),
      cwd: "/repo",
    });
    if (!result.ok) throw new Error(`unexpected: ${result.reason}`);
    strictEqual(result.value.canonical, "github.com/berlysia/foo");
  });

  it("異なる origin 2 件は ambiguous", () => {
    const result = readSourceOrigin({
      runGit: originGit([
        "https://github.com/berlysia/foo.git",
        "https://github.com/berlysia/bar.git",
      ]),
      cwd: "/repo",
    });
    if (result.ok) throw new Error("expected ambiguous-origin");
    strictEqual(result.reason, "ambiguous-origin");
  });

  it("origin が無い repo は no-origin（upstream だけでも同じ）", () => {
    const missing = readSourceOrigin({ runGit: noOriginGit, cwd: "/repo" });
    if (missing.ok) throw new Error("expected no-origin");
    strictEqual(missing.reason, "no-origin");

    const upstreamOnly = readSourceOrigin({
      runGit: originGit([]),
      cwd: "/repo",
    });
    if (upstreamOnly.ok) throw new Error("expected no-origin");
    strictEqual(upstreamOnly.reason, "no-origin");
  });

  it("git 自体の失敗は git-error として返す", () => {
    const result = readSourceOrigin({ runGit: gitError(128), cwd: "/repo" });
    if (result.ok) throw new Error("expected git-error");
    strictEqual(result.reason, "git-error");
  });
});
