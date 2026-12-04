#!/usr/bin/env node --test

// Orgs declared in gh-auth's orgs.json under deliveryPolicyOrgs: which org
// repos merge and land may integrate, what ask offers elsewhere, and the
// Bash guard that keeps an agent from declaring an org itself.
// Org names are invented: the repo is public.

import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  CHECKS_QUERY,
  PR_QUERY,
  SHA_QUERY,
} from "../../cli/delivery-policy.ts";
import { DELIVERY_POLICY_QUERIES } from "../../../../dot_local/share/gh-auth/lib/delivery-policy-queries.ts";
import {
  buildDeliveryPolicyQuestion,
  decideLandOwner,
  decideMerge,
  judgeDeliveryPolicyBash,
  mergeAllowedFor,
  namesDeliveryPolicyPath,
  NO_DELIVERY_POLICY_ORGS,
  parseDeliveryPolicyOrgs,
  parseLedger,
  readDeliveryPolicyOrgs,
  type DeliveryPolicyOrgs,
  type MergeState,
  type RepoInfo,
} from "../../lib/delivery-policy.ts";

const FILE = "/h/.config/gh-auth/orgs.json";
const parse = (value: unknown) =>
  parseDeliveryPolicyOrgs(JSON.stringify(value), FILE);

describe("parseDeliveryPolicyOrgs / readDeliveryPolicyOrgs", () => {
  it("counts a declared org that is also in orgs", () => {
    assert.deepEqual(
      parse({ orgs: ["acme-corp"], deliveryPolicyOrgs: ["acme-corp"] }),
      { orgs: ["acme-corp"], notes: [] },
    );
  });

  it("does not count a declared org missing from orgs, and says so", () => {
    const r = parse({ orgs: [], deliveryPolicyOrgs: ["acme-corp"] });
    assert.deepEqual(r.orgs, []);
    assert.match(
      r.notes.join(),
      /acme-corp is in deliveryPolicyOrgs but not in orgs/,
    );
  });

  it("no key is no org, without a note", () => {
    assert.deepEqual(parse({ orgs: ["acme-corp"] }), NO_DELIVERY_POLICY_ORGS);
  });

  it("closes on every malformed shape, with the path in the note", () => {
    const cases: unknown[] = [
      { orgs: ["acme-corp"], deliveryPolicyOrgs: ["Acme-Corp"] },
      { orgs: ["acme-corp"], deliveryPolicyOrgs: "acme-corp" },
      { orgs: ["acme-corp"], deliveryPolicyOrgs: [""] },
      { orgs: null, deliveryPolicyOrgs: ["acme-corp"] },
      ["acme-corp"],
    ];
    for (const value of cases) {
      const r = parse(value);
      assert.deepEqual(r.orgs, [], JSON.stringify(value));
      assert.match(r.notes.join(), /orgs\.json/, JSON.stringify(value));
    }
    const r = parseDeliveryPolicyOrgs("not json", FILE);
    assert.deepEqual(r.orgs, []);
    assert.match(r.notes.join(), /not valid JSON/);
  });

  it("a wildcard matches no org", () => {
    const r = parse({ orgs: ["acme-corp"], deliveryPolicyOrgs: ["*"] });
    assert.deepEqual(r.orgs, []);
  });

  describe("from a home", () => {
    let home: string;
    beforeEach(() => {
      home = realpathSync(mkdtempSync(join(tmpdir(), "dp-orgs-")));
    });
    afterEach(() => rmSync(home, { recursive: true, force: true }));

    it("a missing file is no org, without a note", () => {
      assert.deepEqual(readDeliveryPolicyOrgs(home), NO_DELIVERY_POLICY_ORGS);
    });

    it("reads ~/.config/gh-auth/orgs.json", () => {
      mkdirSync(join(home, ".config", "gh-auth"), { recursive: true });
      writeFileSync(
        join(home, ".config", "gh-auth", "orgs.json"),
        '{"orgs":["acme-corp"],"deliveryPolicyOrgs":["acme-corp"],"onePasswordAccount":"x"}',
      );
      assert.deepEqual(readDeliveryPolicyOrgs(home).orgs, ["acme-corp"]);
    });
  });
});

const ORG_REPO: RepoInfo = {
  nameWithOwner: "acme-corp/app",
  ownerLogin: "acme-corp",
  isInOrganization: true,
  defaultBranch: "main",
  url: "https://github.com/acme-corp/app",
};
const DECLARED: DeliveryPolicyOrgs = { orgs: ["acme-corp"], notes: [] };

function orgState(overrides: Partial<MergeState> = {}): MergeState {
  return {
    ledger: parseLedger(
      `\n${JSON.stringify({ v: 1, repo: "acme-corp/app", scope: "merge", at: "2026-12-04T00:00:00.000Z" })}`,
    ),
    repo: ORG_REPO,
    viewer: "someone",
    deliveryPolicyOrgs: DECLARED,
    pr: {
      state: "OPEN",
      author: "someone",
      baseRepository: "acme-corp/app",
      baseRefName: "main",
      headRefName: "feat/x",
      isCrossRepository: false,
      changedFiles: 1,
      mergeStateStatus: "CLEAN",
    },
    files: [{ path: "docs/a.md" }],
    requiredContexts: [{ context: "ci" }],
    checkRuns: [
      { name: "ci", status: "COMPLETED", conclusion: "SUCCESS", appId: 15368 },
    ],
    statusContexts: [],
    ...overrides,
  } as MergeState;
}

describe("decideMerge and decideLandOwner for an organization repo", () => {
  it("a declared org merges when the rest holds", () => {
    assert.deepEqual(decideMerge(orgState()), { kind: "merge" });
    assert.deepEqual(decideLandOwner("someone", ORG_REPO, DECLARED), {
      kind: "ok",
    });
  });

  it("an org that is not declared is 30 with how to declare or re-record, merge and land alike", () => {
    const merge = decideMerge(
      orgState({ deliveryPolicyOrgs: NO_DELIVERY_POLICY_ORGS }),
    );
    const land = decideLandOwner("someone", ORG_REPO, NO_DELIVERY_POLICY_ORGS);
    for (const d of [merge, land]) {
      assert.ok(d.kind === "stop" && d.code === 30, JSON.stringify(d));
      assert.match(d.reason, /acme-corp is not in deliveryPolicyOrgs/);
      assert.match(d.reason, /delivery-policy ask/);
    }
    // the default, with no declaration passed at all, is closed too
    const absent = decideMerge(orgState({ deliveryPolicyOrgs: undefined }));
    assert.ok(absent.kind === "stop" && absent.code === 30);
  });

  it("the 30 reason carries the notes of the declaration", () => {
    const d = decideMerge(
      orgState({
        deliveryPolicyOrgs: {
          orgs: [],
          notes: ["x: acme-corp is in deliveryPolicyOrgs but not in orgs"],
        },
      }),
    );
    assert.ok(d.kind === "stop");
    assert.match(d.reason, /but not in orgs/);
  });

  it("another author is 30 naming both logins", () => {
    const base = orgState();
    const d = decideMerge(orgState({ pr: { ...base.pr, author: "bot" } }));
    assert.ok(d.kind === "stop" && d.code === 30);
    assert.match(d.reason, /PR author bot is not the viewer someone/);
  });

  it("a declaration does not open a person's repo for another viewer", () => {
    const personal: RepoInfo = {
      ...ORG_REPO,
      nameWithOwner: "acme-corp/app",
      isInOrganization: false,
    };
    const d = decideLandOwner("someone", personal, DECLARED);
    assert.ok(d.kind === "stop" && d.code === 30);
    assert.match(d.reason, /viewer is not the repo owner; record pr or below/);
  });

  it("a stale merge in the ledger of an undeclared org still stops before any merge", () => {
    const d = decideMerge(
      orgState({ deliveryPolicyOrgs: { orgs: ["other-corp"], notes: [] } }),
    );
    assert.ok(d.kind === "stop" && d.code === 30);
  });
});

describe("the ask question for an organization repo", () => {
  it("mergeAllowedFor: a person's repo or a declared org", () => {
    assert.equal(
      mergeAllowedFor(
        { ...ORG_REPO, isInOrganization: false },
        NO_DELIVERY_POLICY_ORGS,
      ),
      true,
    );
    assert.equal(mergeAllowedFor(ORG_REPO, DECLARED), true);
    assert.equal(mergeAllowedFor(ORG_REPO, NO_DELIVERY_POLICY_ORGS), false);
  });

  it("an undeclared org is offered local alone as the method, and told why", () => {
    const [reach, method] = buildDeliveryPolicyQuestion(
      "acme-corp/app",
      ORG_REPO.url,
      false,
    );
    assert.deepEqual(
      method?.options.map((o) => o.label),
      ["local"],
    );
    const merge = reach?.options.find((o) => o.label === "merge");
    assert.match(merge?.description ?? "", /merge と direct は使えない/);
  });

  it("an allowed repo gets the same question as before (the default)", () => {
    assert.deepEqual(
      buildDeliveryPolicyQuestion("acme-corp/app", ORG_REPO.url, true),
      buildDeliveryPolicyQuestion("acme-corp/app", ORG_REPO.url),
    );
  });
});

describe("Bash that names ~/.config/gh-auth/", () => {
  const home = "/home/u";
  it("is refused, read or write, with the path spelled either way", () => {
    for (const command of [
      "echo x >> ~/.config/gh-auth/orgs.json",
      "cat $HOME/.config/gh-auth/orgs.json",
      `jq . ${home}/.config/gh-auth/orgs.json`,
    ]) {
      assert.equal(namesDeliveryPolicyPath(command), true, command);
      assert.match(
        judgeDeliveryPolicyBash(command, home, false) ?? "",
        /edited only by the user/,
        command,
      );
    }
  });

  it("leaves the repo's source path and the wrapper's allowed forms alone", () => {
    assert.equal(
      namesDeliveryPolicyPath("cat home/dot_config/gh-auth/create_orgs.json"),
      false,
    );
    assert.equal(
      judgeDeliveryPolicyBash("~/.local/bin/delivery-policy show", home, false),
      null,
    );
  });
});

describe("the GraphQL texts gh-auth accepts with the read mark", () => {
  it("are exactly delivery-policy's three queries", () => {
    assert.deepEqual(
      [...DELIVERY_POLICY_QUERIES].sort(),
      [PR_QUERY, SHA_QUERY, CHECKS_QUERY].sort(),
    );
  });
});
