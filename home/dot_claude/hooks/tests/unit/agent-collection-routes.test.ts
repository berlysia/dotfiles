import { match, strictEqual } from "node:assert";
import { describe, it } from "node:test";
import {
  builtinCollectionConfig,
  parseCollectionConfig,
  type LoadCollectionConfigResult,
} from "../../lib/agent-collection/config.ts";
import {
  readSourceOrigin,
  type SourceOrigin,
} from "../../lib/agent-collection/origin.ts";
import {
  resolveDestination,
  type NoSyncState,
} from "../../lib/agent-collection/routes.ts";
import type {
  Channel,
  CollectionConfig,
  RouteDecision,
} from "../../lib/agent-collection/types.ts";
import {
  originGit,
  personalLearningsConfig,
  personalTokenConfig,
  sampleConfig,
} from "../support/agent-collection-fixtures.ts";

const ACME_PROFILE = {
  acme: {
    kind: "token-env",
    host: "github.com",
    expectedLogin: "octocat",
    tokenEnv: "ACME_GH_TOKEN",
  },
};

function loadOk(config: CollectionConfig): LoadCollectionConfigResult {
  return { ok: true, config, source: "file" };
}

function originOf(url: string): SourceOrigin {
  const result = readSourceOrigin({ runGit: originGit([url]), cwd: "/repo" });
  if (!result.ok) throw new Error(`origin failed: ${result.reason}`);
  return result;
}

function route(
  config: CollectionConfig,
  channel: Channel,
  url: string,
  noSync: NoSyncState = "absent",
): RouteDecision {
  return resolveDestination({
    channel,
    origin: originOf(url),
    config: loadOk(config),
    noSync,
  });
}

function routed(decision: RouteDecision) {
  if (decision.kind !== "routed")
    throw new Error(`expected routed, got ${JSON.stringify(decision)}`);
  return decision;
}

function localOnlyReason(decision: RouteDecision): string {
  if (decision.kind !== "local-only")
    throw new Error(`expected local-only, got ${JSON.stringify(decision)}`);
  return decision.reason;
}

describe("agent-collection routes", () => {
  it("sourceRepo の完全一致は別 org の保存先へ流せる", () => {
    const config = sampleConfig();
    const learnings = routed(
      route(config, "learnings", "https://github.com/company/product.git"),
    );
    strictEqual(learnings.destination.id, "acme");
    strictEqual(
      learnings.destination.repo,
      "github.com/different-org/knowledge",
    );
    strictEqual(learnings.sourceRepo, "github.com/company/product");
    match(learnings.destination.policyHash, /^[0-9a-f]{64}$/);

    const feedback = routed(
      route(config, "feedback", "git@github.com:company/product.git"),
    );
    strictEqual(
      feedback.destination.repo,
      "github.com/different-org/knowledge-feedback",
    );
  });

  it("sourceOwner の一致は同じ保存先へ寄せる（owner の部分一致は不可）", () => {
    const config = sampleConfig();
    const byOwner = routed(
      route(config, "feedback", "https://github.com/company/site.git"),
    );
    strictEqual(byOwner.destination.id, "acme");
    strictEqual(byOwner.sourceRepo, "github.com/company/site");

    strictEqual(
      localOnlyReason(
        route(config, "feedback", "https://github.com/company2/site.git"),
      ),
      "unmatched",
    );
  });

  it("保存先の owner を設定しただけでは source を許可しない", () => {
    // 保存先が github.com/company/knowledge でも、route が無ければ
    // github.com/company/product は共有対象にならない。
    const parsed = parseCollectionConfig({
      version: 1,
      learningsEnabled: true,
      authProfiles: ACME_PROFILE,
      destinations: [
        {
          id: "company",
          feedbackRepo: null,
          learningsRepo: "github.com/company/knowledge",
          authProfile: "acme",
        },
      ],
    });
    if (!parsed.ok) throw new Error(`unexpected: ${parsed.reason}`);
    strictEqual(
      localOnlyReason(
        route(
          parsed.config,
          "learnings",
          "https://github.com/company/product.git",
        ),
      ),
      "unmatched",
    );
  });

  it("berlysia の既定は個人宛。明示 route はそれを上書きする", () => {
    const builtin = builtinCollectionConfig();
    const personalFeedback = routed(
      route(builtin, "feedback", "https://github.com/berlysia/foo.git"),
    );
    strictEqual(personalFeedback.destination.id, "personal");
    strictEqual(
      personalFeedback.destination.repo,
      "github.com/berlysia/dotfiles-feedback",
    );
    strictEqual(
      personalFeedback.destination.authProfile,
      "legacy-personal-feedback",
    );
    // 組み込み personal は feedback だけ。学びは明示設定が要る。
    strictEqual(
      localOnlyReason(
        route(builtin, "learnings", "https://github.com/berlysia/foo.git"),
      ),
      "disabled",
    );

    const overridden = parseCollectionConfig({
      version: 1,
      learningsEnabled: true,
      authProfiles: ACME_PROFILE,
      destinations: [
        {
          id: "acme",
          feedbackRepo: "github.com/acme/feedback",
          learningsRepo: "github.com/acme/learnings",
          authProfile: "acme",
        },
      ],
      routes: [
        { sourceRepo: "github.com/berlysia/specific", destination: "acme" },
      ],
    });
    if (!overridden.ok) throw new Error(`unexpected: ${overridden.reason}`);
    const specific = routed(
      route(
        overridden.config,
        "feedback",
        "https://github.com/berlysia/specific.git",
      ),
    );
    strictEqual(specific.destination.id, "acme");
    const other = routed(
      route(
        overridden.config,
        "feedback",
        "https://github.com/berlysia/other.git",
      ),
    );
    strictEqual(other.destination.id, "personal");
  });

  it("明示 personal は learnings も personal のまま扱える", () => {
    const sameRepo = personalTokenConfig();
    const learnings = routed(
      route(sameRepo, "learnings", "https://github.com/berlysia/foo.git"),
    );
    strictEqual(learnings.destination.id, "personal");
    strictEqual(
      learnings.destination.repo,
      "github.com/berlysia/dotfiles-feedback",
    );
    strictEqual(learnings.destination.authProfile, "personal");

    const differentRepo = personalLearningsConfig();
    strictEqual(
      routed(
        route(
          differentRepo,
          "learnings",
          "https://github.com/berlysia/foo.git",
        ),
      ).destination.repo,
      "github.com/berlysia/learnings",
    );
  });

  it("channel の repo を持たない宛先は unmatched", () => {
    const parsed = parseCollectionConfig({
      version: 1,
      learningsEnabled: true,
      authProfiles: ACME_PROFILE,
      destinations: [
        {
          id: "company-feedback",
          feedbackRepo: "github.com/company/feedback",
          learningsRepo: null,
          authProfile: "acme",
        },
      ],
      routes: [
        {
          sourceRepo: "github.com/company/product",
          destination: "company-feedback",
        },
      ],
    });
    if (!parsed.ok) throw new Error(`unexpected: ${parsed.reason}`);
    strictEqual(
      localOnlyReason(
        route(
          parsed.config,
          "learnings",
          "https://github.com/company/product.git",
        ),
      ),
      "unmatched",
    );
    strictEqual(
      routed(
        route(
          parsed.config,
          "feedback",
          "https://github.com/company/product.git",
        ),
      ).destination.repo,
      "github.com/company/feedback",
    );
  });

  it("no-sync は完全一致より優先して local-only にする", () => {
    const config = sampleConfig();
    strictEqual(
      localOnlyReason(
        route(
          config,
          "feedback",
          "https://github.com/company/product.git",
          "enabled",
        ),
      ),
      "no-sync",
    );
    strictEqual(
      localOnlyReason(
        route(
          config,
          "feedback",
          "https://github.com/berlysia/foo.git",
          "enabled",
        ),
      ),
      "no-sync",
    );
  });

  it("no-sync の解析失敗・設定不正・曖昧/不正な origin を区別する", () => {
    const noSyncBroken = resolveDestination({
      channel: "feedback",
      origin: originOf("https://github.com/company/product.git"),
      config: loadOk(sampleConfig()),
      noSync: "invalid",
    });
    if (noSyncBroken.kind !== "blocked") throw new Error("expected blocked");
    strictEqual(noSyncBroken.reason, "invalid-config");

    const configBroken = resolveDestination({
      channel: "feedback",
      origin: originOf("https://github.com/company/product.git"),
      config: { ok: false, reason: "invalid-json" },
      noSync: "absent",
    });
    if (configBroken.kind !== "blocked") throw new Error("expected blocked");
    strictEqual(configBroken.reason, "invalid-config");

    const ambiguous = resolveDestination({
      channel: "feedback",
      origin: { ok: false, reason: "ambiguous-origin" },
      config: loadOk(sampleConfig()),
      noSync: "absent",
    });
    if (ambiguous.kind !== "blocked") throw new Error("expected blocked");
    strictEqual(ambiguous.reason, "ambiguous-origin");

    const invalid = resolveDestination({
      channel: "feedback",
      origin: { ok: false, reason: "invalid-origin" },
      config: loadOk(sampleConfig()),
      noSync: "absent",
    });
    if (invalid.kind !== "blocked") throw new Error("expected blocked");
    strictEqual(invalid.reason, "unknown-origin");

    const noOrigin = resolveDestination({
      channel: "feedback",
      origin: { ok: false, reason: "no-origin" },
      config: loadOk(sampleConfig()),
      noSync: "absent",
    });
    strictEqual(localOnlyReason(noOrigin), "unmatched");
  });

  it("learningsEnabled 未設定では個人分類を保っても学びは disabled", () => {
    const config = personalTokenConfig();
    const disabled = parseCollectionConfig({
      ...{
        version: 1,
        authProfiles: ACME_PROFILE,
        destinations: [
          {
            id: "acme",
            feedbackRepo: "github.com/acme/feedback",
            learningsRepo: "github.com/acme/learnings",
            authProfile: "acme",
          },
        ],
      },
    });
    if (!disabled.ok) throw new Error(`unexpected: ${disabled.reason}`);
    strictEqual(disabled.config.learningsEnabled, false);
    strictEqual(
      localOnlyReason(
        route(disabled.config, "learnings", "https://github.com/acme/x.git"),
      ),
      "disabled",
    );
    strictEqual(
      localOnlyReason(
        route(config, "learnings", "https://github.com/other/x.git"),
      ),
      "unmatched",
    );
  });
});
