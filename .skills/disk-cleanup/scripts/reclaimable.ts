#!/usr/bin/env bun
// Prints, per directory, the size du reports and the size its deletion would free.
// du counts APFS clone blocks once per clone, so it cannot answer the second question.
import { dlopen, FFIType, ptr } from "bun:ffi";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ATTR_BIT_MAP_COUNT = 5;
const ATTR_CMNEXT_PRIVATESIZE = 0x8;
const FSOPT_NOFOLLOW = 0x1;
const FSOPT_ATTR_CMN_EXTENDED = 0x20;

const roots = process.argv.slice(2);
if (process.platform !== "darwin" || roots.length === 0) {
  console.error("usage (macOS only): bun reclaimable.ts <dir>...");
  process.exit(2);
}

const { symbols } = dlopen("libSystem.B.dylib", {
  getattrlist: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.u64],
    returns: FFIType.i32,
  },
});

// struct attrlist: u16 bitmapcount, u16 reserved, then common/vol/dir/file/fork as u32.
const request = new Uint8Array(24);
const requestView = new DataView(request.buffer);
requestView.setUint16(0, ATTR_BIT_MAP_COUNT, true);
requestView.setUint32(20, ATTR_CMNEXT_PRIVATESIZE, true);
const reply = new Uint8Array(64);
const replyView = new DataView(reply.buffer);

function getPrivateSize(path: string): number | undefined {
  const status = symbols.getattrlist(
    ptr(Buffer.from(`${path}\0`)),
    ptr(request),
    ptr(reply),
    reply.byteLength,
    FSOPT_NOFOLLOW | FSOPT_ATTR_CMN_EXTENDED,
  );
  // The reply starts with a u32 length, and the value follows without padding.
  return status === 0 ? Number(replyView.getBigInt64(4, true)) : undefined;
}

function measure(root: string) {
  const remainingLinks = new Map<number, number>();
  let allocated = 0;
  let reclaimable = 0;
  let unreadable = 0;
  const visit = (path: string): void => {
    try {
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        for (const name of readdirSync(path)) visit(join(path, name));
        return;
      }
      const known = remainingLinks.get(stat.ino);
      if (known === undefined) allocated += stat.blocks * 512;
      const remaining = (known ?? stat.nlink) - 1;
      remainingLinks.set(stat.ino, remaining);
      // A hard link outside the root keeps the blocks alive.
      if (remaining > 0) return;
      const size = getPrivateSize(path);
      if (size === undefined) unreadable += 1;
      else reclaimable += size;
    } catch {
      unreadable += 1;
    }
  };
  visit(root);
  return { allocated, reclaimable, unreadable };
}

const toMiB = (bytes: number): string => (bytes / 2 ** 20).toFixed(1);
let failed = false;
console.log("reclaimable_MiB\tdu_MiB\tunreadable\tpath");
for (const root of roots) {
  const { allocated, reclaimable, unreadable } = measure(root);
  failed ||= unreadable > 0;
  console.log(
    [toMiB(reclaimable), toMiB(allocated), unreadable, root].join("\t"),
  );
}
process.exit(failed ? 1 : 0);
