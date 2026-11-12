import { deepStrictEqual, strictEqual } from "node:assert";
import { describe, it } from "node:test";
import {
  formatEntryReference,
  isEntryReference,
  isEntryReferenceText,
  parseEntryReference,
  resolveEntryReference,
  sameEntryReference,
} from "../../lib/agent-collection/entry-reference.ts";
import type { CatalogState } from "../../lib/agent-collection/types.ts";
import {
  ALIAS_SHARED_ID,
  CANONICAL_SHARED_ID,
  MACHINE_ID,
  REPO_KEY,
  makeUuid,
} from "../support/agent-collection-fixtures.ts";

const uuid = makeUuid(201);

const state = (over: Partial<CatalogState> = {}): CatalogState => ({
  version: 1,
  origins: [
    {
      machineId: MACHINE_ID,
      repoKey: REPO_KEY,
      localId: "L-000000000001",
      sharedId: CANONICAL_SHARED_ID,
    },
  ],
  aliases: [],
  tombstones: [],
  processedEvents: [],
  ...over,
});

describe("entry reference text", () => {
  it("formats and parses the destination-qualified form", () => {
    const reference = { destinationId: "acme", id: CANONICAL_SHARED_ID };
    strictEqual(formatEntryReference(reference), `acme:${CANONICAL_SHARED_ID}`);
    deepStrictEqual(
      parseEntryReference(formatEntryReference(reference)),
      reference,
    );
    strictEqual(isEntryReference(reference), true);
    strictEqual(isEntryReferenceText(`acme:${CANONICAL_SHARED_ID}`), true);
  });

  it("rejects a bare id, a bad destination and extra separators", () => {
    strictEqual(parseEntryReference(CANONICAL_SHARED_ID), null);
    strictEqual(parseEntryReference(`Acme:${CANONICAL_SHARED_ID}`), null);
    strictEqual(parseEntryReference(`acme:acme:${CANONICAL_SHARED_ID}`), null);
    strictEqual(isEntryReference({ destinationId: "acme", id: "L-x" }), false);
  });

  it("keeps destination identity separate", () => {
    strictEqual(
      sameEntryReference(
        { destinationId: "acme", id: CANONICAL_SHARED_ID },
        { destinationId: "personal", id: CANONICAL_SHARED_ID },
      ),
      false,
    );
  });
});

describe("resolveEntryReference", () => {
  it("resolves an alias to the canonical id and keeps the destination", () => {
    const resolved = resolveEntryReference({
      reference: { destinationId: "acme", id: ALIAS_SHARED_ID },
      state: state({
        aliases: [
          { aliasId: ALIAS_SHARED_ID, canonicalId: CANONICAL_SHARED_ID },
        ],
      }),
      revisions: [{ sharedId: CANONICAL_SHARED_ID, revision: 3 }],
    });
    if (!resolved.ok) throw new Error("expected ok");
    strictEqual(resolved.reference.destinationId, "acme");
    strictEqual(resolved.reference.id, CANONICAL_SHARED_ID);
    strictEqual(resolved.aliased, true);
    strictEqual(resolved.revision, 3);
  });

  it("reports a tombstone after alias resolution", () => {
    const resolved = resolveEntryReference({
      reference: { destinationId: "acme", id: ALIAS_SHARED_ID },
      state: state({
        aliases: [
          { aliasId: ALIAS_SHARED_ID, canonicalId: CANONICAL_SHARED_ID },
        ],
        tombstones: [
          {
            sharedId: CANONICAL_SHARED_ID,
            revision: 2,
            eventId: uuid,
          },
        ],
      }),
    });
    if (!resolved.ok) throw new Error("expected ok");
    strictEqual(resolved.tombstone, true);
    strictEqual(resolved.reference.id, CANONICAL_SHARED_ID);
  });

  it("rejects alias cycles and unknown ids", () => {
    const cycle = resolveEntryReference({
      reference: { destinationId: "acme", id: ALIAS_SHARED_ID },
      state: state({
        aliases: [
          { aliasId: ALIAS_SHARED_ID, canonicalId: CANONICAL_SHARED_ID },
          { aliasId: CANONICAL_SHARED_ID, canonicalId: ALIAS_SHARED_ID },
        ],
      }),
    });
    strictEqual(cycle.ok, false);
    if (!cycle.ok) strictEqual(cycle.reason, "alias-cycle");

    const unknown = resolveEntryReference({
      reference: { destinationId: "acme", id: "L-000000000fff" },
      state: state(),
    });
    strictEqual(unknown.ok, false);
    if (!unknown.ok) strictEqual(unknown.reason, "unknown-id");
  });

  it("keeps the bare reference when the state is unavailable", () => {
    const resolved = resolveEntryReference({
      reference: { destinationId: "acme", id: CANONICAL_SHARED_ID },
      state: null,
    });
    if (!resolved.ok) throw new Error("expected ok");
    strictEqual(resolved.reference.id, CANONICAL_SHARED_ID);
    strictEqual(resolved.tombstone, false);
  });
});
