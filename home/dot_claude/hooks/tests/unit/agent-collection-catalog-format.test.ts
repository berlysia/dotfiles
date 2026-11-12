import { deepStrictEqual, strictEqual } from "node:assert";
import { describe, it } from "node:test";
import {
  catalogTombstoneFor,
  parseCatalogEntry,
  parseCatalogSnapshot,
  parseCatalogState,
  resolveCatalogAlias,
  serializeCatalogEntry,
  serializeCatalogState,
  type CatalogEntry,
} from "../../lib/agent-collection/catalog-format.ts";
import { parseLearningsFile } from "../../lib/agent-learnings/core/learnings-file.ts";
import {
  ALIAS_SHARED_ID,
  CANONICAL_SHARED_ID,
  mergedIdReceipt,
  stoppedChainScenario,
  tombstoneAliasScenario,
} from "../support/agent-collection-fixtures.ts";

function trickyEntry(): CatalogEntry {
  return {
    sharedId: CANONICAL_SHARED_ID,
    revision: 3,
    sourceRepo: "github.com/berlysia/dotfiles",
    title: "見出し; 区切り --> と <!-- を含む",
    body: [
      "bunfig.toml の [test] preload に書く。",
      "",
      "<!-- agent-collection entry: 1; meta: ZmFrZQ -->",
      "本文中の metadata 風テキストも本文のまま。",
      "日本語の本文。",
      "",
      "",
    ].join("\n"),
    updated: "2026-10-15T01:02:03Z",
    src: "abcdef12@1-2",
    why: "理由; 区切り; --> も含む",
    on: "cmd:bun test,path:src/,path:*spec.ts,session",
  };
}

function parseEntry(text: string) {
  const parsed = parseCatalogEntry(text);
  if (!parsed.ok) throw new Error(`unexpected: ${parsed.reason}`);
  return parsed.entry;
}

function entryError(text: string): string {
  const parsed = parseCatalogEntry(text);
  if (parsed.ok) throw new Error("expected entry error");
  return parsed.reason;
}

function encodeMeta(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

describe("agent-collection catalog format", () => {
  it("本文・metadata を無加工で往復する（; --> 日本語 改行 末尾改行）", () => {
    const entry = trickyEntry();
    const text = serializeCatalogEntry(entry);
    const parsed = parseEntry(text);
    deepStrictEqual(parsed, entry);
    strictEqual(serializeCatalogEntry(parsed), text);
    strictEqual(parsed.why, entry.why);
    strictEqual(parsed.title, entry.title);
    strictEqual(parsed.body.endsWith("\n\n"), true);
  });

  it("metadata は base64url の JSON で、値の区切りに依存しない", () => {
    const entry = trickyEntry();
    const header = serializeCatalogEntry(entry).split("\n")[0] ?? "";
    strictEqual(
      /^<!-- agent-collection entry: 1; meta: [A-Za-z0-9_-]+ -->$/.test(header),
      true,
    );
    const encoded = header.split("meta: ")[1]?.replace(" -->", "") ?? "";
    const decoded = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    );
    strictEqual(decoded.why, entry.why);
    strictEqual(decoded.on, entry.on);
  });

  it("壊れた metadata は黙って直さず拒否する", () => {
    const goodId = CANONICAL_SHARED_ID;
    const extraKey = encodeMeta({
      id: goodId,
      revision: 1,
      sourceRepo: "github.com/berlysia/dotfiles",
      updated: null,
      src: null,
      why: null,
      on: null,
      extra: "x",
    });
    strictEqual(
      entryError(
        `<!-- agent-collection entry: 1; meta: ${extraKey} -->\n\n# x\n\nbody`,
      ),
      "bad-metadata",
    );
    const notJson = Buffer.from("not json", "utf8").toString("base64url");
    strictEqual(
      entryError(
        `<!-- agent-collection entry: 1; meta: ${notJson} -->\n\n# x\n\nbody`,
      ),
      "bad-metadata",
    );
    const wrongType = encodeMeta({
      id: goodId,
      revision: "3",
      sourceRepo: "github.com/berlysia/dotfiles",
      updated: null,
      src: null,
      why: null,
      on: null,
    });
    strictEqual(
      entryError(
        `<!-- agent-collection entry: 1; meta: ${wrongType} -->\n\n# x\n\nbody`,
      ),
      "bad-metadata",
    );
  });

  it("未知 version・ID・revision・sourceRepo・構造の不正を拒否する", () => {
    const base = serializeCatalogEntry(trickyEntry());
    strictEqual(
      entryError(base.replace("entry: 1;", "entry: 2;")),
      "unknown-version",
    );
    strictEqual(
      entryError(
        base.replace(
          base.split("\n")[0] ?? "",
          `<!-- agent-collection entry: 1; meta: ${encodeMeta({
            id: "L-nope",
            revision: 1,
            sourceRepo: "github.com/berlysia/dotfiles",
            updated: null,
            src: null,
            why: null,
            on: null,
          })} -->`,
        ),
      ),
      "bad-id",
    );
    strictEqual(
      entryError(
        base.replace(
          base.split("\n")[0] ?? "",
          `<!-- agent-collection entry: 1; meta: ${encodeMeta({
            id: CANONICAL_SHARED_ID,
            revision: 0,
            sourceRepo: "github.com/berlysia/dotfiles",
            updated: null,
            src: null,
            why: null,
            on: null,
          })} -->`,
        ),
      ),
      "bad-revision",
    );
    strictEqual(
      entryError(
        base.replace(
          base.split("\n")[0] ?? "",
          `<!-- agent-collection entry: 1; meta: ${encodeMeta({
            id: CANONICAL_SHARED_ID,
            revision: 1,
            sourceRepo: "git@github.com:berlysia/dotfiles.git",
            updated: null,
            src: null,
            why: null,
            on: null,
          })} -->`,
        ),
      ),
      "bad-source-repo",
    );
    strictEqual(entryError("not a catalog entry"), "not-entry");
    strictEqual(
      entryError(`${base.split("\n")[0] ?? ""}\n# title\n\nbody`),
      "bad-structure",
    );
    const headerOnly =
      serializeCatalogEntry(trickyEntry()).split("\n\n# ")[0] ?? "";
    strictEqual(entryError(`${headerOnly}\n\n# title\n\n`), "empty-body");
  });

  it("rejects titles the serializer cannot round-trip and invalid UTF-8 metadata", () => {
    const entry = trickyEntry();
    const text = serializeCatalogEntry(entry);
    for (const title of ["   ", "title\rhidden"]) {
      strictEqual(
        parseCatalogEntry(text.replace(`# ${entry.title}\n`, `# ${title}\n`))
          .ok,
        false,
      );
    }
    const header = text.split("\n")[0] ?? "";
    const encoded = header.split("meta: ")[1]?.replace(" -->", "") ?? "";
    const bytes = Buffer.from(encoded, "base64url");
    const offset = bytes.indexOf(Buffer.from(entry.why ?? ""));
    if (offset < 0) throw new Error("fixture metadata missing");
    bytes[offset] = 0xff;
    strictEqual(
      parseCatalogEntry(text.replace(encoded, bytes.toString("base64url"))).ok,
      false,
    );
  });

  it("ローカル format 2 の parser は共有 entry を解釈しない", () => {
    const local = parseLearningsFile(serializeCatalogEntry(trickyEntry()));
    if (!local.ok) throw new Error(`unexpected: ${local.reason}`);
    strictEqual(local.value.format, 0);
    strictEqual(local.value.readOnly, true);
    strictEqual(local.value.entries.length, 0);
  });

  it("state を往復でき、alias 経由で tombstone に行き着く", () => {
    const state = tombstoneAliasScenario();
    const parsed = parseCatalogState(serializeCatalogState(state));
    if (!parsed.ok) throw new Error(`unexpected: ${parsed.reason}`);
    deepStrictEqual(parsed.state, state);
    strictEqual(
      resolveCatalogAlias(parsed.state.aliases, ALIAS_SHARED_ID),
      CANONICAL_SHARED_ID,
    );
    const tombstone = catalogTombstoneFor(parsed.state, ALIAS_SHARED_ID);
    if (tombstone === null) throw new Error("expected tombstone");
    strictEqual(tombstone.revision, 3);
    strictEqual(catalogTombstoneFor(parsed.state, "L-111111111111"), null);
  });

  it("state の alias 循環・重複 event・未知 version を拒否する", () => {
    const state = tombstoneAliasScenario();
    const cycle = parseCatalogState({
      ...state,
      aliases: [
        { aliasId: CANONICAL_SHARED_ID, canonicalId: ALIAS_SHARED_ID },
        { aliasId: ALIAS_SHARED_ID, canonicalId: CANONICAL_SHARED_ID },
      ],
    });
    if (cycle.ok) throw new Error("expected alias-cycle");
    strictEqual(cycle.reason, "alias-cycle");

    const duplicated = parseCatalogState({
      ...state,
      processedEvents: [
        { eventId: state.processedEvents[0]?.eventId, hash: "a".repeat(64) },
        { eventId: state.processedEvents[0]?.eventId, hash: "b".repeat(64) },
      ],
    });
    if (duplicated.ok) throw new Error("expected duplicate-event");
    strictEqual(duplicated.reason, "duplicate-event");

    const version = parseCatalogState({ ...state, version: 2 });
    if (version.ok) throw new Error("expected unknown-version");
    strictEqual(version.reason, "unknown-version");
  });

  it("検証済み aggregate を作り、壊れた receipt やパスを拒否する", () => {
    const markdown = serializeCatalogEntry(trickyEntry());
    const input = {
      destinationId: "acme",
      ref: "agent-learnings/catalog",
      tip: "a".repeat(40),
      entryDocuments: [
        { path: `learnings/entries/${CANONICAL_SHARED_ID}.md`, markdown },
      ],
      stateJson: serializeCatalogState(tombstoneAliasScenario()),
      receiptJsons: [
        ...stoppedChainScenario().map((receipt) => JSON.stringify(receipt)),
        JSON.stringify(mergedIdReceipt()),
      ],
    };
    const parsed = parseCatalogSnapshot(input);
    if (!parsed.ok) throw new Error(`unexpected: ${parsed.reason}`);
    strictEqual(parsed.value.entries.length, 1);
    strictEqual(parsed.value.receipts.length, 4);
    strictEqual(parsed.value.state.version, 1);

    const wrongPath = parseCatalogSnapshot({
      ...input,
      entryDocuments: [
        { path: `learnings/entries/${ALIAS_SHARED_ID}.md`, markdown },
      ],
    });
    if (wrongPath.ok) throw new Error("expected entry-path");
    strictEqual(wrongPath.reason, "entry-path");

    const duplicate = parseCatalogSnapshot({
      ...input,
      entryDocuments: [...input.entryDocuments, ...input.entryDocuments],
    });
    if (duplicate.ok) throw new Error("expected duplicate-entry");
    strictEqual(duplicate.reason, "duplicate-entry");

    const badReceipt = parseCatalogSnapshot({
      ...input,
      receiptJsons: [
        { outcome: "rejected", eventId: "nope", reason: "merged-id" },
      ],
    });
    if (badReceipt.ok) throw new Error("expected receipt");
    strictEqual(badReceipt.reason, "receipt");

    const badTip = parseCatalogSnapshot({ ...input, tip: "zz" });
    if (badTip.ok) throw new Error("expected invalid-tip");
    strictEqual(badTip.reason, "invalid-tip");
  });
});
