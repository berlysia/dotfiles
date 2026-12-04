import { parseOriginUrl } from "../agent-collection/origin.ts";

const PUBLIC_FORGE_HOSTS = new Set([
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "codeberg.org",
]);

/**
 * The host of an origin URL when it is a check term on its own: a private
 * host names a company, a public forge's host does not. Null for a public
 * forge or a URL that does not parse. Both the writer of a redirect hold and
 * its reader call this, so they cannot disagree on which terms a hold needs.
 */
export function privateOriginHost(url: string): string | null {
  const parsed = parseOriginUrl(url);
  if (!parsed.ok) return null;
  const host = parsed.value.host.toLowerCase();
  return PUBLIC_FORGE_HOSTS.has(host) ? null : host;
}
