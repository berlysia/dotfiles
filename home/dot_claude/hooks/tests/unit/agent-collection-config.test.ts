import { match, strictEqual } from "node:assert";
import {
  resolveWriteRoute,
  resolveRouteForRepoKey,
} from "../../lib/agent-collection/journal.ts";
import { describe, it } from "node:test";
import {
  collectionNoSyncPath,
  loadNoSyncState,
  loadCollectionConfig,
  parseCollectionConfig,
} from "../../lib/agent-collection/config.ts";
import {
  collectionConfigPath,
  destinationPaths,
  learningsInboxBranch,
} from "../../lib/agent-collection/paths.ts";
import {
  MACHINE_ID,
  OTHER_MACHINE_ID,
  memoryConfigIo,
  personalGhtknConfigDocument,
  personalTokenConfigDocument,
  sampleConfigDocument,
} from "../support/agent-collection-fixtures.ts";

const HOME = "/home/tester";
const CONFIG_PATH = collectionConfigPath(HOME);

function loadWith(document: unknown) {
  return loadCollectionConfig({
    home: HOME,
    io: memoryConfigIo({ [CONFIG_PATH]: JSON.stringify(document) }),
  });
}

function parseOk(document: unknown) {
  const parsed = parseCollectionConfig(document);
  if (!parsed.ok) throw new Error(`unexpected config error: ${parsed.reason}`);
  return parsed.config;
}

function parseError(document: unknown): string {
  const parsed = parseCollectionConfig(document);
  if (parsed.ok) throw new Error("expected config error");
  return parsed.reason;
}

function loadRaw(text: string) {
  const loaded = loadCollectionConfig({
    home: HOME,
    io: memoryConfigIo({ [CONFIG_PATH]: text }),
  });
  if (!loaded.ok) throw new Error(`unexpected config error: ${loaded.reason}`);
  return loaded.config;
}

function destinationOf(config: ReturnType<typeof parseOk>, id: string) {
  const destination = config.destinations.find((entry) => entry.id === id);
  if (destination === undefined) throw new Error(`missing destination: ${id}`);
  return destination;
}

const ACME_PROFILE = {
  acme: {
    kind: "token-env",
    host: "github.com",
    expectedLogin: "octocat",
    tokenEnv: "ACME_GH_TOKEN",
  },
};

function destinationDocument(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "acme",
    feedbackRepo: "github.com/acme/feedback",
    learningsRepo: "github.com/acme/learnings",
    authProfile: "acme",
    ...overrides,
  };
}

describe("agent-collection config", () => {
  it("設定が無ければ組み込み personal feedback だけを返す", () => {
    const loaded = loadCollectionConfig({ home: HOME, io: memoryConfigIo({}) });
    if (!loaded.ok) throw new Error(`unexpected: ${loaded.reason}`);
    strictEqual(loaded.source, "builtin");
    strictEqual(loaded.config.learningsEnabled, false);
    strictEqual(loaded.config.personalSource, "builtin");
    strictEqual(loaded.config.destinations.length, 1);
    strictEqual(loaded.config.routes.length, 0);
    const personal = destinationOf(loaded.config, "personal");
    strictEqual(personal.feedbackRepo, "github.com/berlysia/dotfiles-feedback");
    strictEqual(personal.learningsRepo, null);
    strictEqual(personal.authProfile, "legacy-personal-feedback");
    match(personal.policyHash, /^[0-9a-f]{64}$/);
  });

  it("ファイル設定は組み込み personal に追加される", () => {
    const loaded = loadWith(sampleConfigDocument());
    if (!loaded.ok) throw new Error(`unexpected: ${loaded.reason}`);
    strictEqual(loaded.source, "file");
    strictEqual(loaded.config.personalSource, "builtin");
    strictEqual(loaded.config.learningsEnabled, true);
    strictEqual(loaded.config.destinations.length, 2);
    strictEqual(
      destinationOf(loaded.config, "acme").learningsRepo,
      "github.com/different-org/knowledge",
    );
    strictEqual(loaded.config.routes.length, 2);
  });

  it("明示 personal は組み込み既定を置き換え、learnings も持てる", () => {
    const sameRepo = parseOk(personalTokenConfigDocument());
    strictEqual(sameRepo.personalSource, "explicit");
    strictEqual(sameRepo.destinations.length, 1);
    const personal = destinationOf(sameRepo, "personal");
    strictEqual(personal.authProfile, "personal");
    strictEqual(
      personal.learningsRepo,
      "github.com/berlysia/dotfiles-feedback",
    );

    const differentRepo = parseOk(
      personalTokenConfigDocument({
        learningsRepo: "github.com/berlysia/learnings",
      }),
    );
    strictEqual(
      destinationOf(differentRepo, "personal").learningsRepo,
      "github.com/berlysia/learnings",
    );
  });

  it("ghtkn profile を受理し、明示 personal の認証として扱う", () => {
    const config = parseOk(personalGhtknConfigDocument());
    strictEqual(config.personalSource, "explicit");
    const profile = config.authProfiles["personal"];
    if (profile === undefined) throw new Error("missing profile: personal");
    strictEqual(profile.kind, "ghtkn");
    if (profile.kind !== "ghtkn") throw new Error("expected ghtkn");
    strictEqual(profile.host, "github.com");
    strictEqual(profile.expectedLogin, "berlysia");
    strictEqual(destinationOf(config, "personal").authProfile, "personal");
  });

  it("ghtkn は github.com 以外と余分な key を拒否する", () => {
    const withProfile = (profile: unknown) => ({
      version: 1,
      authProfiles: { personal: profile },
      destinations: [
        {
          id: "personal",
          feedbackRepo: "github.com/berlysia/dotfiles-feedback",
          learningsRepo: null,
          authProfile: "personal",
        },
      ],
    });
    strictEqual(
      parseError(
        withProfile({
          kind: "ghtkn",
          host: "ghe.example.com",
          expectedLogin: "berlysia",
        }),
      ),
      "invalid-auth-profile",
    );
    strictEqual(
      parseError(
        withProfile({
          kind: "ghtkn",
          host: "github.com",
          expectedLogin: "berlysia",
          tokenEnv: "PERSONAL_GH_TOKEN",
        }),
      ),
      "invalid-auth-profile",
    );
    strictEqual(
      parseError(withProfile({ kind: "ghtkn", host: "github.com" })),
      "invalid-auth-profile",
    );
  });

  it("kind だけが違う profile は別の policy hash になる", () => {
    const ghtkn = parseOk(personalGhtknConfigDocument());
    const tokenEnv = parseOk(personalTokenConfigDocument());
    strictEqual(
      destinationOf(ghtkn, "personal").policyHash ===
        destinationOf(tokenEnv, "personal").policyHash,
      false,
    );
    // 同じ kind で整形だけが違う設定は同じ hash のまま。
    strictEqual(
      destinationOf(parseOk(personalGhtknConfigDocument()), "personal")
        .policyHash,
      destinationOf(ghtkn, "personal").policyHash,
    );
  });

  it("明示 personal は legacy 認証を使えない", () => {
    strictEqual(
      parseError({
        version: 1,
        destinations: [
          {
            id: "personal",
            feedbackRepo: "github.com/berlysia/dotfiles-feedback",
            learningsRepo: "github.com/berlysia/learnings",
            authProfile: "legacy-personal-feedback",
          },
        ],
      }),
      "invalid-auth-profile",
    );
  });

  it("rejects inherited and legacy profiles for explicit destinations", () => {
    for (const authProfile of [
      "constructor",
      "toString",
      "legacy-personal-feedback",
    ]) {
      const parsed = parseCollectionConfig({
        version: 1,
        destinations: [destinationDocument({ authProfile })],
      });
      strictEqual(parsed.ok, false, authProfile);
    }
  });

  it("personal の二重定義は拒否する", () => {
    strictEqual(
      parseError({
        ...personalTokenConfigDocument(),
        destinations: [
          personalTokenConfigDocument()["destinations"],
          personalTokenConfigDocument()["destinations"],
        ].flat(),
      }),
      "duplicate-destination-id",
    );
  });

  it("保存先 repo の再利用は許す（source の重複ではない）", () => {
    const config = parseOk({
      version: 1,
      authProfiles: ACME_PROFILE,
      destinations: [
        destinationDocument({ id: "acme-a" }),
        destinationDocument({ id: "acme-b" }),
      ],
    });
    strictEqual(config.destinations.length, 3);
    strictEqual(config.routes.length, 0);
  });

  it("routes の宛先不在・同順位重複・不正な指定を拒否する", () => {
    const base = {
      version: 1,
      authProfiles: ACME_PROFILE,
      destinations: [destinationDocument()],
    };
    strictEqual(
      parseError({
        ...base,
        routes: [
          { sourceRepo: "github.com/company/product", destination: "nope" },
        ],
      }),
      "missing-route-destination",
    );
    strictEqual(
      parseError({
        ...base,
        routes: [
          { sourceRepo: "github.com/company/product", destination: "acme" },
          { sourceRepo: "github.com/company/product", destination: "acme" },
        ],
      }),
      "duplicate-route",
    );
    strictEqual(
      parseError({
        ...base,
        routes: [
          { sourceOwner: "github.com/company", destination: "acme" },
          { sourceOwner: "github.com/company", destination: "acme" },
        ],
      }),
      "duplicate-route",
    );
    strictEqual(
      parseError({
        ...base,
        routes: [
          {
            sourceRepo: "github.com/company/product",
            sourceOwner: "github.com/company",
            destination: "acme",
          },
        ],
      }),
      "invalid-route",
    );
    strictEqual(
      parseError({ ...base, routes: [{ destination: "acme" }] }),
      "invalid-route",
    );
    strictEqual(
      parseError({
        ...base,
        routes: [
          {
            sourceRepo: "git@github.com:company/product.git",
            destination: "acme",
          },
        ],
      }),
      "invalid-route",
    );
  });

  it("policy hash は route policy の変化で変わり、整形と順序では変わらない", () => {
    const original = parseOk(sampleConfigDocument());
    const reversed = parseOk({
      ...sampleConfigDocument(),
      routes: [
        { sourceOwner: "github.com/company", destination: "acme" },
        { sourceRepo: "github.com/company/product", destination: "acme" },
      ],
    });
    strictEqual(
      destinationOf(original, "acme").policyHash,
      destinationOf(reversed, "acme").policyHash,
    );

    const changed = parseOk({
      ...sampleConfigDocument(),
      routes: [
        { sourceRepo: "github.com/company/product", destination: "acme" },
      ],
    });
    strictEqual(
      destinationOf(changed, "acme").policyHash ===
        destinationOf(original, "acme").policyHash,
      false,
    );

    const compact = loadRaw(
      '{"version":1,"learningsEnabled":true,"authProfiles":{"acme":{"kind":"token-env","host":"github.com","expectedLogin":"octocat","tokenEnv":"ACME_GH_TOKEN"}},"destinations":[{"id":"acme","feedbackRepo":"github.com/different-org/knowledge-feedback","learningsRepo":"github.com/different-org/knowledge","authProfile":"acme"}],"routes":[{"sourceOwner":"github.com/company","destination":"acme"},{"sourceRepo":"github.com/company/product","destination":"acme"}]}',
    );
    strictEqual(
      destinationOf(compact, "acme").policyHash,
      destinationOf(original, "acme").policyHash,
    );

    const learningsOff = parseOk({
      ...sampleConfigDocument(),
      learningsEnabled: false,
    });
    strictEqual(
      destinationOf(learningsOff, "acme").policyHash ===
        destinationOf(original, "acme").policyHash,
      false,
    );
  });

  it("未知 version・重複 ID・不正 repo・未知 profile・secret を拒否する", () => {
    strictEqual(parseError({ version: 2 }), "unsupported-version");
    strictEqual(
      parseError({
        version: 1,
        authProfiles: ACME_PROFILE,
        destinations: [destinationDocument(), destinationDocument()],
      }),
      "duplicate-destination-id",
    );
    for (const repo of [
      "github.com/acme",
      "git@github.com:acme/x.git",
      "https://github.com/acme/x",
      "github.com/acme/x/extra",
    ]) {
      strictEqual(
        parseError({
          version: 1,
          authProfiles: ACME_PROFILE,
          destinations: [destinationDocument({ feedbackRepo: repo })],
        }),
        "invalid-repo",
        repo,
      );
    }
    strictEqual(
      parseError({
        version: 1,
        destinations: [destinationDocument()],
      }),
      "missing-auth-profile",
    );
    strictEqual(
      parseError({
        version: 1,
        authProfiles: ACME_PROFILE,
        destinations: [destinationDocument({ token: "ghp_example" })],
      }),
      "secret-in-config",
    );
    strictEqual(
      parseError({
        version: 1,
        authProfiles: {
          "legacy-personal-feedback": {
            kind: "token-env",
            host: "github.com",
            expectedLogin: "octocat",
            tokenEnv: "ACME_GH_TOKEN",
          },
        },
      }),
      "invalid-auth-profile",
    );
    strictEqual(parseError({ version: 1, unknown: true }), "invalid-shape");
    strictEqual(
      parseError({ version: 1, learningsEnabled: "yes" }),
      "invalid-learnings-enabled",
    );
  });

  it("symlink・壊れた JSON では停止する", () => {
    const symlink = loadCollectionConfig({
      home: HOME,
      io: memoryConfigIo({}, [CONFIG_PATH]),
    });
    if (symlink.ok) throw new Error("expected config-symlink");
    strictEqual(symlink.reason, "config-symlink");

    const broken = loadCollectionConfig({
      home: HOME,
      io: memoryConfigIo({ [CONFIG_PATH]: "{ not json" }),
    });
    if (broken.ok) throw new Error("expected invalid-json");
    strictEqual(broken.reason, "invalid-json");
  });

  it("宛先別のファイル配置と端末別 inbox branch を返す", () => {
    const one = destinationPaths(HOME, "acme");
    if (!one.ok) throw new Error("expected paths");
    strictEqual(one.paths.root, `${HOME}/.local/share/agent-collection/acme`);
    strictEqual(one.paths.pending, `${one.paths.root}/pending`);
    strictEqual(one.paths.catalogBranch, "agent-learnings/catalog");
    strictEqual(destinationPaths(HOME, "Bad Id").ok, false);

    const machineA = learningsInboxBranch(MACHINE_ID);
    const machineB = learningsInboxBranch(OTHER_MACHINE_ID);
    if (!machineA.ok || !machineB.ok) throw new Error("expected branches");
    strictEqual(machineA.branch, `agent-learnings/inbox/${MACHINE_ID}`);
    strictEqual(machineA.branch === machineB.branch, false);
    // branch は destination ではなく端末で決まる。
    strictEqual(machineA.branch.includes("acme"), false);
    strictEqual(learningsInboxBranch("hostname.local").ok, false);
  });
});

describe("local no-sync policy", () => {
  const repo = "github.com/berlysia/private-project";
  const path = collectionNoSyncPath(HOME);
  const state = (text: string, repoKey: string | null = repo) =>
    loadNoSyncState({
      home: HOME,
      repoKey,
      io: memoryConfigIo({ [path]: text }),
    });
  it("is opt-out only for exact canonical source repositories", () => {
    strictEqual(path, "/home/tester/.config/agent-collection/no-sync.json");
    strictEqual(
      state(JSON.stringify({ version: 1, repos: [repo] })),
      "enabled",
    );
    strictEqual(
      state(JSON.stringify({ version: 1, repos: [repo] }), `${repo}-other`),
      "absent",
    );
    strictEqual(
      state(JSON.stringify({ version: 1, repos: [repo] }), null),
      "absent",
    );
    strictEqual(
      loadNoSyncState({ home: HOME, repoKey: repo, io: memoryConfigIo({}) }),
      "absent",
    );
  });
  it("fails closed for malformed, unknown, duplicate and noncanonical policies", () => {
    for (const text of [
      "{broken",
      "null",
      JSON.stringify({ version: 2, repos: [] }),
      JSON.stringify({ version: 1, repos: [], extra: true }),
      JSON.stringify({ version: 1, repos: [repo, repo] }),
      JSON.stringify({ version: 1, repos: ["https://github.com/berlysia/x"] }),
      JSON.stringify({ version: 1, repos: ["local/project-1234"] }),
      JSON.stringify({ version: 1, repos: [null] }),
      " ".repeat(65537),
    ])
      strictEqual(state(text), "invalid");
  });
  it("rejects symlinks and unreadable local policies", () => {
    for (const target of [
      path,
      "/home/tester/.config",
      "/home/tester/.config/agent-collection",
    ]) {
      const io = memoryConfigIo({
        [path]: JSON.stringify({ version: 1, repos: [repo] }),
      });
      strictEqual(
        loadNoSyncState({
          home: HOME,
          repoKey: repo,
          io: {
            ...io,
            fileKind: (p) => (p === target ? "symlink" : io.fileKind(p)),
          },
        }),
        "invalid",
      );
    }
    strictEqual(
      loadNoSyncState({
        home: HOME,
        repoKey: repo,
        io: {
          fileKind: () => "file",
          readText: () => ({ ok: false, reason: "unreadable" }),
        },
      }),
      "invalid",
    );
  });
});

it("rechecks the local no-sync policy in both persisted-source and cwd routing", () => {
  const repoKey = "github.com/berlysia/private-project";
  const path = collectionNoSyncPath(HOME);
  const files: Record<string, string> = {
    [CONFIG_PATH]: JSON.stringify(personalTokenConfigDocument()),
  };
  const io = memoryConfigIo(files);
  for (const channel of ["feedback", "learnings"] as const) {
    const route = () =>
      resolveRouteForRepoKey({ home: HOME, repoKey, channel, io });
    const cwdRoute = () =>
      resolveWriteRoute({
        home: HOME,
        channel,
        io,
        cwd: "/repo",
        runGit: () => ({
          ok: true,
          stdout: "git@github.com:berlysia/private-project.git",
        }),
      });
    strictEqual(route().kind, "routed");
    strictEqual(cwdRoute().kind, "routed");
    files[path] = JSON.stringify({ version: 1, repos: [repoKey] });
    for (const result of [route(), cwdRoute()]) {
      strictEqual(result.kind, "local-only");
      if (result.kind === "local-only") strictEqual(result.reason, "no-sync");
    }
    files[path] = "{broken";
    for (const result of [route(), cwdRoute()]) {
      strictEqual(result.kind, "blocked");
      if (result.kind === "blocked")
        strictEqual(result.reason, "invalid-config");
    }
    delete files[path];
    strictEqual(route().kind, "routed");
  }
});
