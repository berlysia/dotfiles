import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { describe, it } from "node:test";
import {
  classifyAuthFailure,
  classifyGhtknFailure,
  legacyEnvironment,
  resolveAuthToken,
  verifyDestination,
  type AuthDeps,
  type AuthGhtknCall,
  type AuthGhtknOutcome,
  type AuthGhOutcome,
} from "../../lib/agent-collection/auth.ts";
import {
  builtinCollectionConfig,
  parseCollectionConfig,
} from "../../lib/agent-collection/config.ts";
import { ghEnvironment } from "../../lib/dotfiles-feedback/gh.ts";
import type {
  Channel,
  CollectionConfig,
  DestinationRef,
} from "../../lib/agent-collection/types.ts";
import {
  destinationRefFor,
  fakeRunGh,
  fakeRunGhtkn,
  ghFail,
  ghOk,
  ghtknFail,
  ghtknMissing,
  ghtknOk,
  ghtknTimeout,
  personalGhtknConfig,
  personalTokenConfig,
  repoViewJson,
  sampleConfig,
} from "../support/agent-collection-fixtures.ts";

const TOKEN = "top-secret-token-value";
const HOME = "/home/tester";

function configOf(document: unknown): CollectionConfig {
  const parsed = parseCollectionConfig(document);
  if (!parsed.ok) throw new Error(`config invalid: ${parsed.reason}`);
  return parsed.config;
}

function depsFor(
  parentEnv: Record<string, string | undefined>,
  handler: (call: {
    argv: readonly string[];
    env: Record<string, string>;
  }) => AuthGhOutcome,
): { deps: AuthDeps; calls: unknown[] } {
  const fake = fakeRunGh(handler);
  return {
    calls: fake.calls,
    deps: { home: HOME, parentEnv, runGh: fake.runGh },
  };
}

function ghtknDepsFor(
  parentEnv: Record<string, string | undefined>,
  handler: (call: AuthGhtknCall) => AuthGhtknOutcome,
  ghHandler: (call: {
    argv: readonly string[];
    env: Record<string, string>;
  }) => AuthGhOutcome,
): {
  deps: AuthDeps;
  ghCalls: unknown[];
  ghtknCalls: unknown[];
} {
  const gh = fakeRunGh(ghHandler);
  const ghtkn = fakeRunGhtkn(handler);
  return {
    ghCalls: gh.calls,
    ghtknCalls: ghtkn.calls,
    deps: {
      home: HOME,
      parentEnv,
      runGh: gh.runGh,
      runGhtkn: ghtkn.runGhtkn,
    },
  };
}

function tokenHandler(login: string, view: AuthGhOutcome) {
  return (call: { argv: readonly string[] }) =>
    call.argv.includes("api") ? ghOk(`${login}\n`) : view;
}

function envOf(call: unknown): Record<string, string> {
  const typed = call as { env: Record<string, string> } | undefined;
  if (typed === undefined) throw new Error("gh was not called");
  return typed.env;
}

describe("agent-collection auth", () => {
  it("legacy 環境は ghEnvironment と同じ許可リストに一致する", () => {
    const parentEnv: Record<string, string> = {
      PATH: "/bin",
      LANG: "ja_JP.UTF-8",
      LC_ALL: "C",
      XDG_CONFIG_HOME: "/home/tester/.config",
      XDG_RUNTIME_DIR: "/run/user/1",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus",
      HTTPS_PROXY: "http://proxy",
      NO_PROXY: "localhost",
      TMPDIR: "/tmp",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      GITHUB_TOKEN: "inherited-must-not-leak",
      GH_TOKEN: "inherited-must-not-leak",
      GH_HOST: "github.example.com",
    };
    deepStrictEqual(
      legacyEnvironment({ home: HOME, parentEnv }),
      ghEnvironment(HOME, parentEnv),
    );
    strictEqual(
      legacyEnvironment({ home: HOME, parentEnv })["GITHUB_TOKEN"],
      undefined,
    );
    strictEqual(
      legacyEnvironment({ home: HOME, parentEnv })["GH_TOKEN"],
      undefined,
    );
  });

  it("組み込み personal feedback は feedback でのみ legacy 経路を使う", async () => {
    const config = builtinCollectionConfig();
    const destination = destinationRefFor(config, "personal", "feedback");
    const { deps, calls } = depsFor(
      { GITHUB_TOKEN: "should-not-be-inherited" },
      () =>
        ghOk(repoViewJson({ owner: "berlysia", viewerPermission: "ADMIN" })),
    );
    const result = await verifyDestination(deps, {
      channel: "feedback",
      destination,
      config,
    });
    strictEqual(result.ok, true);
    if (!result.ok) throw new Error("expected ok");
    strictEqual(result.permission, "ADMIN");
    strictEqual(result.login, "berlysia");
    strictEqual(envOf(calls[0])["GH_TOKEN"], undefined);
    strictEqual(envOf(calls[0])["GITHUB_TOKEN"], undefined);

    // 同じ repo/ref でも learnings では legacy を選ばない。
    const learnings = await verifyDestination(deps, {
      channel: "learnings",
      destination,
      config,
    });
    if (learnings.ok) throw new Error("expected failure");
    strictEqual(learnings.reason, "unsupported-profile");
  });

  it("legacy は ADMIN を要求し、personal 以外には使えない", async () => {
    const config = builtinCollectionConfig();
    const destination = destinationRefFor(config, "personal", "feedback");
    const weak = depsFor({}, () =>
      ghOk(repoViewJson({ owner: "berlysia", viewerPermission: "WRITE" })),
    );
    const weakResult = await verifyDestination(weak.deps, {
      channel: "feedback",
      destination,
      config,
    });
    if (weakResult.ok) throw new Error("expected failure");
    strictEqual(weakResult.reason, "insufficient-permission");

    const otherConfig = sampleConfig();
    const otherDestination: DestinationRef = {
      id: "acme",
      repo: "github.com/different-org/knowledge",
      authProfile: "legacy-personal-feedback",
      policyHash: "0".repeat(64),
    };
    const call = depsFor({}, () => ghOk(""));
    const otherResult = await verifyDestination(call.deps, {
      channel: "feedback",
      destination: otherDestination,
      config: otherConfig,
    });
    if (otherResult.ok) throw new Error("expected failure");
    strictEqual(otherResult.reason, "unsupported-profile");
    strictEqual(call.calls.length, 0);
  });

  it("明示 personal は token-env で feedback も learnings も検証する", async () => {
    const config = personalTokenConfig();
    for (const channel of ["feedback", "learnings"] as Channel[]) {
      const destination = destinationRefFor(config, "personal", channel);
      const { deps, calls } = depsFor(
        { PERSONAL_GH_TOKEN: TOKEN, GITHUB_TOKEN: "inherited-must-not-leak" },
        tokenHandler(
          "berlysia",
          ghOk(repoViewJson({ owner: "berlysia", viewerPermission: "WRITE" })),
        ),
      );
      const result = await verifyDestination(deps, {
        channel,
        destination,
        config,
      });
      strictEqual(result.ok, true, channel);
      const env = envOf(calls[0]);
      strictEqual(env["GH_TOKEN"], TOKEN);
      strictEqual(env["GH_HOST"], "github.com");
      strictEqual(env["GITHUB_TOKEN"], undefined);
      strictEqual(env["GH_ENTERPRISE_TOKEN"], undefined);
    }
  });

  it("token 不在は停止し、legacy 経路へ fallback しない", async () => {
    const config = personalTokenConfig();
    for (const channel of ["feedback", "learnings"] as Channel[]) {
      const { deps, calls } = depsFor({ GITHUB_TOKEN: "inherited" }, () =>
        ghOk(""),
      );
      const result = await verifyDestination(deps, {
        channel,
        destination: destinationRefFor(config, "personal", channel),
        config,
      });
      if (result.ok) throw new Error("expected failure");
      strictEqual(result.reason, "missing-credentials");
      strictEqual(calls.length, 0);
    }
  });

  it("profile 不在・host 不一致・READ・本人性・private・owner を拒否する", async () => {
    const config = sampleConfig();
    const destination = destinationRefFor(config, "acme", "learnings");

    const missingProfile = depsFor({ ACME_GH_TOKEN: TOKEN }, () => ghOk(""));
    const missing = await verifyDestination(missingProfile.deps, {
      channel: "learnings",
      destination: { ...destination, authProfile: "other-profile" },
      config,
    });
    if (missing.ok) throw new Error("expected failure");
    strictEqual(missing.reason, "missing-profile");
    strictEqual(missingProfile.calls.length, 0);

    const corpConfig = configOf({
      version: 1,
      authProfiles: {
        corp: {
          kind: "token-env",
          host: "github.example.com",
          expectedLogin: "octocat",
          tokenEnv: "CORP_TOKEN",
        },
      },
      destinations: [
        {
          id: "corp",
          feedbackRepo: "github.com/corp/feedback",
          learningsRepo: null,
          authProfile: "corp",
        },
      ],
    });
    const hostMismatch = depsFor({ CORP_TOKEN: TOKEN }, () => ghOk(""));
    const hostResult = await verifyDestination(hostMismatch.deps, {
      channel: "feedback",
      destination: destinationRefFor(corpConfig, "corp", "feedback"),
      config: corpConfig,
    });
    if (hostResult.ok) throw new Error("expected failure");
    strictEqual(hostResult.reason, "host-mismatch");
    strictEqual(hostMismatch.calls.length, 0);

    const read = depsFor(
      { ACME_GH_TOKEN: TOKEN },
      tokenHandler(
        "octocat",
        ghOk(
          repoViewJson({ owner: "different-org", viewerPermission: "READ" }),
        ),
      ),
    );
    const readResult = await verifyDestination(read.deps, {
      channel: "learnings",
      destination,
      config,
    });
    if (readResult.ok) throw new Error("expected failure");
    strictEqual(readResult.reason, "insufficient-permission");

    const identity = depsFor(
      { ACME_GH_TOKEN: TOKEN },
      tokenHandler("someone", ghOk(repoViewJson())),
    );
    const identityResult = await verifyDestination(identity.deps, {
      channel: "learnings",
      destination,
      config,
    });
    if (identityResult.ok) throw new Error("expected failure");
    strictEqual(identityResult.reason, "identity-mismatch");

    const notPrivate = depsFor(
      { ACME_GH_TOKEN: TOKEN },
      tokenHandler("octocat", ghOk(repoViewJson({ isPrivate: false }))),
    );
    const notPrivateResult = await verifyDestination(notPrivate.deps, {
      channel: "learnings",
      destination,
      config,
    });
    if (notPrivateResult.ok) throw new Error("expected failure");
    strictEqual(notPrivateResult.reason, "not-private");

    const ownerMismatch = depsFor(
      { ACME_GH_TOKEN: TOKEN },
      tokenHandler("octocat", ghOk(repoViewJson({ owner: "other" }))),
    );
    const ownerResult = await verifyDestination(ownerMismatch.deps, {
      channel: "learnings",
      destination,
      config,
    });
    if (ownerResult.ok) throw new Error("expected failure");
    strictEqual(ownerResult.reason, "owner-mismatch");
  });

  it("Enterprise は GH_ENTERPRISE_TOKEN と host を明示する", async () => {
    const config = configOf({
      version: 1,
      authProfiles: {
        corp: {
          kind: "token-env",
          host: "github.example.com",
          expectedLogin: "octocat",
          tokenEnv: "CORP_TOKEN",
        },
      },
      destinations: [
        {
          id: "corp",
          feedbackRepo: "github.example.com/corp/feedback",
          learningsRepo: null,
          authProfile: "corp",
        },
      ],
    });
    const { deps, calls } = depsFor(
      { CORP_TOKEN: TOKEN, GH_TOKEN: "inherited-must-not-leak" },
      tokenHandler(
        "octocat",
        ghOk(repoViewJson({ owner: "corp", viewerPermission: "MAINTAIN" })),
      ),
    );
    const result = await verifyDestination(deps, {
      channel: "feedback",
      destination: destinationRefFor(config, "corp", "feedback"),
      config,
    });
    strictEqual(result.ok, true);
    const env = envOf(calls[0]);
    strictEqual(env["GH_ENTERPRISE_TOKEN"], TOKEN);
    strictEqual(env["GH_TOKEN"], undefined);
    strictEqual(env["GH_HOST"], "github.example.com");
  });

  it("失敗の戻り値に token を含めない", async () => {
    const { deps } = depsFor({ ACME_GH_TOKEN: TOKEN }, () =>
      ghFail(1, "HTTP 403: Resource not accessible by integration"),
    );
    const result = await verifyDestination(deps, {
      channel: "learnings",
      destination: destinationRefFor(sampleConfig(), "acme", "learnings"),
      config: sampleConfig(),
    });
    if (result.ok) throw new Error("expected failure");
    strictEqual(result.reason, "insufficient-permission");
    strictEqual(Object.keys(result).sort().join(","), "ok,reason");
    strictEqual(JSON.stringify(result).includes(TOKEN), false);
  });

  it("ghtkn の token で宛先を検証し、GH_TOKEN には ghtkn の値だけを渡す", async () => {
    const config = personalGhtknConfig();
    const destination = destinationRefFor(config, "personal", "learnings");
    const run = ghtknDepsFor(
      {
        PATH: "/bin",
        LANG: "ja_JP.UTF-8",
        XDG_CONFIG_HOME: "/home/tester/.config",
        GH_TOKEN: "public",
        GITHUB_TOKEN: "public",
      },
      () => ghtknOk("ghu_x\n"),
      tokenHandler(
        "berlysia",
        ghOk(repoViewJson({ owner: "berlysia", viewerPermission: "ADMIN" })),
      ),
    );
    const result = await verifyDestination(run.deps, {
      channel: "learnings",
      destination,
      config,
    });
    strictEqual(result.ok, true);
    if (!result.ok) throw new Error("expected ok");
    strictEqual(result.login, "berlysia");
    strictEqual(result.permission, "ADMIN");

    // runner には deps の home と親環境だけを渡す（env の絞り込みは ghtkn.ts が持つ）。
    strictEqual(run.ghtknCalls.length, 1);
    const ghtknCall = run.ghtknCalls[0] as AuthGhtknCall;
    strictEqual(ghtknCall.home, HOME);
    strictEqual(ghtknCall.parentEnv["XDG_CONFIG_HOME"], "/home/tester/.config");

    // gh へは ghtkn の値だけを GH_TOKEN として渡す（親の GH_TOKEN ではない）。
    strictEqual(run.ghCalls.length, 2);
    for (const call of run.ghCalls) {
      strictEqual(envOf(call)["GH_TOKEN"], "ghu_x");
      strictEqual(envOf(call)["GH_HOST"], "github.com");
      strictEqual(envOf(call)["GITHUB_TOKEN"], undefined);
    }
  });

  it("ghtkn の失敗は stderr の分類で固定の理由になり gh を起動しない", async () => {
    const config = personalGhtknConfig();
    const destination = destinationRefFor(config, "personal", "learnings");
    const cases: readonly (readonly [AuthGhtknOutcome, string])[] = [
      [ghtknFail(1, "ghtkn: the agent is locked"), "credentials-locked"],
      [ghtknFail(1, "ghtkn: agent is not running"), "credentials-agent-down"],
      [
        ghtknFail(1, "ghtkn: no valid GitHub App User access token"),
        "credentials-unavailable",
      ],
      [ghtknTimeout(), "credentials-unavailable"],
      [ghtknOk("   \n"), "credentials-unavailable"],
      [ghtknOk("ghu_x\nghu_y\n"), "credentials-unavailable"],
      [ghtknMissing(), "gh-missing"],
    ];
    for (const [outcome, reason] of cases) {
      const run = ghtknDepsFor(
        {},
        () => outcome,
        () => ghOk(""),
      );
      const result = await verifyDestination(run.deps, {
        channel: "learnings",
        destination,
        config,
      });
      if (result.ok) throw new Error(`expected failure: ${reason}`);
      strictEqual(result.reason, reason);
      strictEqual(run.ghtknCalls.length, 1, reason);
      strictEqual(run.ghCalls.length, 0, reason);
    }
  });

  it("ghtkn の失敗は同じ deps なら 1 回だけ起動して覚える", async () => {
    const config = personalGhtknConfig();
    const destination = destinationRefFor(config, "personal", "learnings");
    const run = ghtknDepsFor(
      {},
      () => ghtknFail(1, "agent is locked"),
      () => ghOk(""),
    );
    for (const channel of ["feedback", "learnings"] as Channel[]) {
      const result = await verifyDestination(run.deps, {
        channel,
        destination: destinationRefFor(config, "personal", channel),
        config,
      });
      if (result.ok) throw new Error("expected failure");
      strictEqual(result.reason, "credentials-locked");
    }
    strictEqual(run.ghtknCalls.length, 1);
    strictEqual(run.ghCalls.length, 0);
  });

  it("deps が違えば ghtkn を instance ごとに 1 回ずつ起動する", async () => {
    const config = personalGhtknConfig();
    const destination = destinationRefFor(config, "personal", "learnings");
    const handler = tokenHandler(
      "berlysia",
      ghOk(repoViewJson({ owner: "berlysia", viewerPermission: "ADMIN" })),
    );
    const first = ghtknDepsFor({}, () => ghtknOk("ghu_x\n"), handler);
    const second = ghtknDepsFor({}, () => ghtknOk("ghu_x\n"), handler);
    for (const run of [first, second]) {
      const result = await verifyDestination(run.deps, {
        channel: "learnings",
        destination,
        config,
      });
      strictEqual(result.ok, true);
    }
    strictEqual(first.ghtknCalls.length, 1);
    strictEqual(second.ghtknCalls.length, 1);
  });

  it("ghtkn profile でも host 不一致は gh も ghtkn も起動しない", async () => {
    const config = personalGhtknConfig();
    const destination = {
      ...destinationRefFor(config, "personal", "learnings"),
      repo: "ghe.example.com/berlysia/learnings",
    };
    const run = ghtknDepsFor(
      {},
      () => ghtknOk("ghu_x\n"),
      () => ghOk(""),
    );
    const result = await verifyDestination(run.deps, {
      channel: "learnings",
      destination,
      config,
    });
    if (result.ok) throw new Error("expected failure");
    strictEqual(result.reason, "host-mismatch");
    strictEqual(run.ghtknCalls.length, 0);
    strictEqual(run.ghCalls.length, 0);
  });

  it("ghtkn の失敗の戻り値にも例外にも token を含めない", async () => {
    const config = personalGhtknConfig();
    const destination = destinationRefFor(config, "personal", "learnings");

    // token は取れても本人性が合わない場合。
    const identity = ghtknDepsFor(
      {},
      () => ghtknOk(TOKEN),
      tokenHandler("someone", ghOk(repoViewJson())),
    );
    const identityResult = await verifyDestination(identity.deps, {
      channel: "learnings",
      destination,
      config,
    });
    if (identityResult.ok) throw new Error("expected failure");
    strictEqual(identityResult.reason, "identity-mismatch");
    strictEqual(JSON.stringify(identityResult).includes(TOKEN), false);

    // stderr に token らしき値が混ざっても、返すのは理由コードだけ。
    const leaked = ghtknDepsFor(
      {},
      () => ghtknFail(1, `no valid GitHub App User access token: ${TOKEN}`),
      () => ghOk(""),
    );
    const leakedResult = await verifyDestination(leaked.deps, {
      channel: "learnings",
      destination,
      config,
    });
    if (leakedResult.ok) throw new Error("expected failure");
    strictEqual(leakedResult.reason, "credentials-unavailable");
    strictEqual(Object.keys(leakedResult).sort().join(","), "ok,reason");
    strictEqual(JSON.stringify(leakedResult).includes(TOKEN), false);
  });

  it("解決器は token-env と ghtkn を同じ形で返し、legacy は扱わない", () => {
    const config = personalGhtknConfig();
    const ghtknProfile = config.authProfiles["personal"];
    if (ghtknProfile === undefined) throw new Error("missing profile");
    const run = ghtknDepsFor(
      { GH_TOKEN: "public" },
      () => ghtknOk("ghu_x\n"),
      () => ghOk(""),
    );
    deepStrictEqual(resolveAuthToken(run.deps, ghtknProfile), {
      ok: true,
      token: "ghu_x",
    });
    // 同じ deps の 2 回目は起動しない（成功も覚える）。
    deepStrictEqual(resolveAuthToken(run.deps, ghtknProfile), {
      ok: true,
      token: "ghu_x",
    });
    strictEqual(run.ghtknCalls.length, 1);

    deepStrictEqual(
      resolveAuthToken(run.deps, {
        kind: "token-env",
        host: "github.com",
        expectedLogin: "berlysia",
        tokenEnv: "PERSONAL_GH_TOKEN",
      }),
      { ok: false, reason: "missing-credentials" },
    );
    deepStrictEqual(
      resolveAuthToken(run.deps, { kind: "legacy-personal-feedback" }),
      { ok: false, reason: "unsupported-profile" },
    );
  });

  it("runner 未注入の ghtkn profile は送信しない", async () => {
    const config = personalGhtknConfig();
    const destination = destinationRefFor(config, "personal", "learnings");
    const { deps, calls } = depsFor({ GH_TOKEN: "public" }, () => ghOk(""));
    const result = await verifyDestination(deps, {
      channel: "learnings",
      destination,
      config,
    });
    if (result.ok) throw new Error("expected failure");
    // 起動を持たない層なので、実装の無い ghtkn は使わない（token-env へも fallback しない）。
    strictEqual(result.reason, "unsupported-profile");
    strictEqual(calls.length, 0);
  });

  it("ENOENT 以外の起動失敗も理由コードへ寄せる", () => {
    strictEqual(
      classifyGhtknFailure({ ...ghtknMissing(), spawnError: "EACCES" }),
      "credentials-unavailable",
    );
    strictEqual(classifyGhtknFailure(ghtknMissing()), "gh-missing");
  });

  it("gh の失敗を固定の理由へ寄せる", () => {
    strictEqual(
      classifyAuthFailure({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: "ENOENT",
      }),
      "gh-missing",
    );
    strictEqual(
      classifyAuthFailure({ code: 4, stdout: "", stderr: "", timedOut: false }),
      "authentication",
    );
    strictEqual(
      classifyAuthFailure({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: true,
      }),
      "network",
    );
    strictEqual(
      classifyAuthFailure({
        code: 1,
        stdout: "",
        stderr: "HTTP 404: Resource not accessible by personal access token",
        timedOut: false,
      }),
      "insufficient-permission",
    );
    strictEqual(
      classifyAuthFailure({
        code: 1,
        stdout: "",
        stderr: "unexpected",
        timedOut: false,
      }),
      "malformed",
    );
    ok(true);
  });
});
