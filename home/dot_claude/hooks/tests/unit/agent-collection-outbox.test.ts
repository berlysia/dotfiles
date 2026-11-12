import { realpathSync } from "node:fs";
// plan-2 T2: 宛先別 outbox の原子的保存・冪等・cursor・宛先 lock。
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createHash } from "node:crypto";
import {
  acquireDestinationLock,
  listPendingEventIds,
  movePendingToRejected,
  movePendingToSent,
  outboxPaths,
  readCursor,
  readDestinationLockOwner,
  readPendingEvent,
  readSentRecord,
  recoverDestinationLock,
  releaseDestinationLock,
  writeCursor,
  writeOutboxEvent,
  type OutboxPaths,
} from "../../lib/agent-collection/outbox.ts";
import { canonicalCollectionEvent } from "../../lib/agent-collection/events.ts";
import {
  defaultPutPayload,
  makePutEvent,
} from "../support/agent-collection-fixtures.ts";

const withHome = (fn: (home: string, paths: OutboxPaths) => void): void => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "agent-collection-outbox-")),
  );
  try {
    const paths = outboxPaths(root, "acme");
    ok(paths.ok);
    fn(root, paths.paths);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

describe("outboxPaths", () => {
  it("keys the storage by destination ID only and refuses an invalid ID", () => {
    const okPaths = outboxPaths("/home/x", "acme");
    ok(okPaths.ok);
    strictEqual(
      okPaths.paths.pending,
      "/home/x/.local/share/agent-collection/acme/pending",
    );
    deepStrictEqual(outboxPaths("/home/x", "Acme!"), {
      ok: false,
      reason: "invalid-destination-id",
    });
  });
});

describe("writeOutboxEvent", () => {
  it("writes pending/<eventId>.json atomically at 0600 with no temporary file left", () =>
    withHome((_home, paths) => {
      const event = makePutEvent();
      deepStrictEqual(writeOutboxEvent(paths, event), {
        ok: true,
        written: true,
      });
      const file = join(paths.pending, `${event.eventId}.json`);
      strictEqual(statSync(file).mode & 0o777, 0o600);
      deepStrictEqual(readdirSync(paths.pending), [`${event.eventId}.json`]);
      const read = readPendingEvent(paths, event.eventId);
      ok(read.ok);
      deepStrictEqual(read.event, event);
    }));

  it("reuses the same event ID with the same content and stops on a different one", () =>
    withHome((_home, paths) => {
      const event = makePutEvent();
      ok(writeOutboxEvent(paths, event).ok);
      deepStrictEqual(writeOutboxEvent(paths, event), {
        ok: true,
        written: false,
      });
      const changed = {
        ...makePutEvent(),
        eventId: event.eventId,
        payload: { ...makePutEvent().payload, body: "different" },
      };
      // makePutEvent() is a put; keep the union narrow for the type checker.
      if (changed.kind !== "put") return;
      deepStrictEqual(writeOutboxEvent(paths, changed), {
        ok: false,
        reason: "event-conflict",
      });
    }));

  it("rejects an invalid event without writing anything", () =>
    withHome((_home, paths) => {
      const invalid = { ...makePutEvent(), sequence: 0 };
      ok(!writeOutboxEvent(paths, invalid).ok);
      deepStrictEqual(listPendingEventIds(paths), { ok: true, ids: [] });
    }));
});

describe("sent / rejected", () => {
  it("records sent after the pending entry exists and removes pending", () =>
    withHome((_home, paths) => {
      const event = makePutEvent();
      ok(writeOutboxEvent(paths, event).ok);
      deepStrictEqual(
        movePendingToSent(paths, {
          eventId: event.eventId,
          sentCommit: "a".repeat(40),
          remoteTip: "b".repeat(40),
        }),
        { ok: true },
      );
      strictEqual(
        existsSync(join(paths.pending, `${event.eventId}.json`)),
        false,
      );
      const record = JSON.parse(
        readFileSync(join(paths.sent, `${event.eventId}.json`), "utf8"),
      ) as { eventId: string; sentCommit: string };
      strictEqual(record.eventId, event.eventId);
      strictEqual(record.sentCommit, "a".repeat(40));
    }));

  it("moves a rejected event with a fixed reason", () =>
    withHome((_home, paths) => {
      const event = makePutEvent();
      ok(writeOutboxEvent(paths, event).ok);
      deepStrictEqual(
        movePendingToRejected(paths, event.eventId, "policy-changed"),
        { ok: true },
      );
      strictEqual(
        existsSync(join(paths.pending, `${event.eventId}.json`)),
        false,
      );
      strictEqual(
        existsSync(join(paths.rejected, `${event.eventId}.json`)),
        true,
      );
    }));
});

describe("cursor", () => {
  it("round-trips the scan cursor per destination and machine", () =>
    withHome((_home, paths) => {
      const empty = readCursor(
        paths,
        "00000000-0000-4000-8000-000000000001",
        "github.com/a/b",
      );
      deepStrictEqual(empty, { ok: true, cursor: null });
      deepStrictEqual(
        writeCursor(paths, {
          machineId: "00000000-0000-4000-8000-000000000001",
          repoKey: "github.com/a/b",
          lastCommittedRevision: "c".repeat(40),
          lastTransactionId: "00000000-0000-4000-8000-000000000009",
        }),
        { ok: true },
      );
      const read = readCursor(
        paths,
        "00000000-0000-4000-8000-000000000001",
        "github.com/a/b",
      );
      ok(read.ok);
      strictEqual(read.cursor?.lastCommittedRevision, "c".repeat(40));
    }));

  it("refuses a damaged cursor instead of treating it as absent", () =>
    withHome((_home, paths) => {
      const read = readCursor(
        paths,
        "00000000-0000-4000-8000-000000000001",
        "github.com/a/b",
      );
      ok(read.ok);
      mkdirSync(join(paths.cursor, "00000000-0000-4000-8000-000000000001"), {
        recursive: true,
      });
      const name = createHash("sha256")
        .update("github.com/a/b", "utf8")
        .digest("hex");
      writeFileSync(
        join(
          paths.cursor,
          "00000000-0000-4000-8000-000000000001",
          `${name}.json`,
        ),
        "{}",
      );
      const damaged = readCursor(
        paths,
        "00000000-0000-4000-8000-000000000001",
        "github.com/a/b",
      );
      deepStrictEqual(damaged, { ok: false, reason: "cursor-unreadable" });
    }));
});

describe("destination lock", () => {
  const now = new Date("2026-11-11T00:00:00Z");

  it("is exclusive and released by the owner only", () =>
    withHome((_home, paths) => {
      const first = acquireDestinationLock(paths, {
        now,
        pid: process.pid,
        hostname: "host-a",
        nonce: "nonce-1",
      });
      ok(first.ok);
      strictEqual(readDestinationLockOwner(paths)?.nonce, "nonce-1");
      deepStrictEqual(
        acquireDestinationLock(paths, {
          now,
          pid: process.pid,
          hostname: "host-b",
          nonce: "nonce-2",
        }),
        { ok: false, reason: "held" },
      );
      deepStrictEqual(releaseDestinationLock(paths, "other"), {
        ok: false,
        reason: "not-owner",
      });
      deepStrictEqual(releaseDestinationLock(paths, "nonce-1"), { ok: true });
      deepStrictEqual(recoverDestinationLock(paths), "free");
    }));

  it("reclaims only a dead PID on the same host and never steals an unknown owner", () =>
    withHome((_home, paths) => {
      ok(
        acquireDestinationLock(paths, {
          now,
          pid: 999_999_999,
          hostname: "host-a",
          nonce: "dead",
        }).ok,
      );
      strictEqual(
        recoverDestinationLock(paths, { hostname: "host-b" }),
        "held",
      );
      strictEqual(
        recoverDestinationLock(paths, { hostname: "host-a" }),
        "recovered",
      );
      strictEqual(existsSync(paths.lock), false);

      mkdirSync(paths.lock, { recursive: true });
      deepStrictEqual(
        acquireDestinationLock(paths, {
          now,
          pid: 1,
          hostname: "host-a",
          nonce: "n",
        }),
        { ok: false, reason: "unknown-owner" },
      );
      strictEqual(existsSync(paths.lock), true);
    }));
});

// ---- 回帰: rejected の payload 保全と symlink の拒否 ----------------------------

describe("rejected keeps the payload", () => {
  it("stores the original event with the fixed reason", () =>
    withHome((_home, paths) => {
      const event = makePutEvent();
      ok(writeOutboxEvent(paths, event).ok);
      deepStrictEqual(
        movePendingToRejected(paths, event.eventId, "policy-changed"),
        { ok: true },
      );
      const rejected = JSON.parse(
        readFileSync(join(paths.rejected, `${event.eventId}.json`), "utf8"),
      ) as {
        eventId: string;
        reason: string;
        event?: { kind?: string; payload?: { body?: string } };
      };
      strictEqual(rejected.eventId, event.eventId);
      strictEqual(rejected.reason, "policy-changed");
      strictEqual(rejected.event?.kind, "put");
      strictEqual(rejected.event?.payload?.body, defaultPutPayload().body);
    }));

  it("refuses to move an unreadable pending event and never deletes the payload", () =>
    withHome((_home, paths) => {
      const event = makePutEvent();
      ok(writeOutboxEvent(paths, event).ok);
      writeFileSync(join(paths.pending, `${event.eventId}.json`), "{}");
      deepStrictEqual(
        movePendingToRejected(paths, event.eventId, "policy-changed"),
        { ok: false, reason: "missing" },
      );
      ok(existsSync(join(paths.pending, `${event.eventId}.json`)));
      strictEqual(
        existsSync(join(paths.rejected, `${event.eventId}.json`)),
        false,
      );
    }));

  it("refuses to overwrite another rejected record for the same event", () =>
    withHome((_home, paths) => {
      const event = makePutEvent();
      ok(writeOutboxEvent(paths, event).ok);
      mkdirSync(paths.rejected, { recursive: true });
      writeFileSync(
        join(paths.rejected, `${event.eventId}.json`),
        JSON.stringify({ eventId: event.eventId, reason: "other" }),
      );
      deepStrictEqual(
        movePendingToRejected(paths, event.eventId, "policy-changed"),
        { ok: false, reason: "conflict" },
      );
      ok(existsSync(join(paths.pending, `${event.eventId}.json`)));
    }));
});

describe("durable write containment", () => {
  it("refuses a symlinked parent directory instead of writing outside", () =>
    withHome((home, paths) => {
      const outside = join(home, "outside");
      mkdirSync(outside, { recursive: true });
      mkdirSync(join(paths.root), { recursive: true });
      symlinkSync(outside, paths.pending);
      const event = makePutEvent();
      deepStrictEqual(writeOutboxEvent(paths, event), {
        ok: false,
        reason: "event-write-failed",
      });
      deepStrictEqual(readdirSync(outside), []);
    }));

  it("refuses a symlinked leaf instead of replacing the link target", () =>
    withHome((home, paths) => {
      const outside = join(home, "outside.json");
      writeFileSync(outside, "keep");
      mkdirSync(paths.pending, { recursive: true });
      const event = makePutEvent();
      symlinkSync(outside, join(paths.pending, `${event.eventId}.json`));
      deepStrictEqual(writeOutboxEvent(paths, event), {
        ok: false,
        reason: "event-conflict",
      });
      strictEqual(readFileSync(outside, "utf8"), "keep");
    }));
});

describe("sent evidence validation", () => {
  it("accepts a matching sent record and rejects a mismatching one", () =>
    withHome((_home, paths) => {
      const event = makePutEvent();
      ok(writeOutboxEvent(paths, event).ok);
      ok(
        movePendingToSent(paths, {
          eventId: event.eventId,
          sentCommit: "a".repeat(40),
          remoteTip: "b".repeat(40),
        }).ok,
      );
      const good = readSentRecord(paths, event.eventId);
      ok(good.ok);
      strictEqual(good.record.sentCommit, "a".repeat(40));
      writeFileSync(
        join(paths.sent, `${event.eventId}.json`),
        JSON.stringify({
          eventId: "00000000-0000-4000-8000-0000000000ff",
          sentCommit: "a".repeat(40),
          remoteTip: "b".repeat(40),
        }),
      );
      deepStrictEqual(readSentRecord(paths, event.eventId), {
        ok: false,
        reason: "invalid",
      });
    }));
});

// ---- 回帰: 入れ子 symlink の拒否と sent/rejected の crash 復旧 -------------------

describe("nested symlink containment", () => {
  it("refuses a symlinked destination root for writes and reads", () => {
    const home = realpathSync(
      mkdtempSync(join(tmpdir(), "agent-collection-outbox-link-")),
    );
    try {
      const paths = outboxPaths(home, "acme");
      ok(paths.ok);
      const outside = join(home, "outside");
      mkdirSync(outside, { recursive: true });
      mkdirSync(join(home, ".local", "share", "agent-collection"), {
        recursive: true,
      });
      // 直接の親（pending）ではなく、root より上の 1 段を symlink に差し替える。
      symlinkSync(outside, paths.paths.root);
      const event = makePutEvent();
      deepStrictEqual(writeOutboxEvent(paths.paths, event), {
        ok: false,
        reason: "event-write-failed",
      });
      deepStrictEqual(
        readdirSync(outside),
        [],
        "no directories created outside the boundary",
      );
      const leaked = join(outside, "pending", `${event.eventId}.json`);
      strictEqual(existsSync(leaked), false);

      // 外に置いた sent 記録を outbox の記録として読まない。
      mkdirSync(join(outside, "sent"), { recursive: true });
      writeFileSync(
        join(outside, "sent", `${event.eventId}.json`),
        JSON.stringify({
          eventId: event.eventId,
          sentCommit: "a".repeat(40),
          remoteTip: "b".repeat(40),
        }),
      );
      symlinkSync(outside, join(paths.paths.root, "sent-link"));
      const linked = {
        ...paths.paths,
        sent: join(paths.paths.root, "sent-link"),
      };
      deepStrictEqual(readSentRecord(linked, event.eventId), {
        ok: false,
        reason: "invalid",
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("accepts a symlinked home boundary (resolved home, not filesystem root)", () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "agent-collection-outbox-home-")),
    );
    try {
      const realHome = join(root, "real-home");
      mkdirSync(realHome);
      const linkedHome = join(root, "home-link");
      symlinkSync(realHome, linkedHome);
      const paths = outboxPaths(linkedHome, "acme");
      ok(paths.ok);
      const event = makePutEvent();
      deepStrictEqual(writeOutboxEvent(paths.paths, event), {
        ok: true,
        written: true,
      });
      strictEqual(
        existsSync(
          join(
            realHome,
            ".local",
            "share",
            "agent-collection",
            "acme",
            "pending",
            `${event.eventId}.json`,
          ),
        ),
        true,
      );
      ok(readPendingEvent(paths.paths, event.eventId).ok);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("sent / rejected crash recovery", () => {
  it("completes a sent move whose pending unlink was lost, idempotently", () =>
    withHome((_home, paths) => {
      const event = makePutEvent();
      ok(writeOutboxEvent(paths, event).ok);
      mkdirSync(paths.sent, { recursive: true });
      writeFileSync(
        join(paths.sent, `${event.eventId}.json`),
        JSON.stringify({
          eventId: event.eventId,
          sentCommit: "a".repeat(40),
          remoteTip: "b".repeat(40),
        }),
      );
      deepStrictEqual(
        movePendingToSent(paths, {
          eventId: event.eventId,
          sentCommit: "a".repeat(40),
          remoteTip: "b".repeat(40),
        }),
        { ok: true },
      );
      strictEqual(
        existsSync(join(paths.pending, `${event.eventId}.json`)),
        false,
      );
      // 2 回目（既に pending が無い）も同じ結果。
      deepStrictEqual(
        movePendingToSent(paths, {
          eventId: event.eventId,
          sentCommit: "a".repeat(40),
          remoteTip: "b".repeat(40),
        }),
        { ok: true },
      );
    }));

  it("completes a rejected move whose pending unlink was lost, idempotently", () =>
    withHome((_home, paths) => {
      const event = makePutEvent();
      ok(writeOutboxEvent(paths, event).ok);
      mkdirSync(paths.rejected, { recursive: true });
      writeFileSync(
        join(paths.rejected, `${event.eventId}.json`),
        JSON.stringify({
          eventId: event.eventId,
          reason: "policy-changed",
          event: canonicalCollectionEvent(event),
        }),
      );
      deepStrictEqual(
        movePendingToRejected(paths, event.eventId, "policy-changed"),
        { ok: true },
      );
      strictEqual(
        existsSync(join(paths.pending, `${event.eventId}.json`)),
        false,
      );
      deepStrictEqual(
        movePendingToRejected(paths, event.eventId, "policy-changed"),
        { ok: true },
      );
    }));
});
