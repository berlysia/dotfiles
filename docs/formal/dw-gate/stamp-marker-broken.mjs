// Broken variant of stamp-marker: the stamp before the fix, which wrote
// `design-hash=<no design sections>` when no design section was present.
import { computeDocumentHash, parseLatestAutoReviewMarker } from "./lib.mjs";
import { domain as baseDomain, stampOnce } from "./stamp-marker.mjs";

export const domain = baseDomain;

export function property(s) {
  const { ok, after } = stampOnce(s);
  if (!ok) return false;
  const old =
    s.sections.length === 0
      ? after.replace("design-hash=none", "design-hash=<no design sections>")
      : after;
  const marker = parseLatestAutoReviewMarker(old);
  return (
    marker !== null &&
    marker.verdict === "pass" &&
    marker.hash === computeDocumentHash(old)
  );
}
