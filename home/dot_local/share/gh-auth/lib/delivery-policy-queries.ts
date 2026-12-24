// The GraphQL reads of delivery-policy (~/.claude/hooks/cli/delivery-policy.ts)
// that may use the org token without approval when they carry its mark
// (GH_AUTH_CALLER=delivery-policy-read). Copied, not imported: the wrapper
// must not run code from the hooks tree. tests/gh-auth-source.test.ts checks
// that these strings equal delivery-policy's PR_QUERY, SHA_QUERY and
// CHECKS_QUERY.
//
// With the mark alone any process could read any private data of a used org
// through GraphQL; the fixed texts limit it to a PR's title, state, head
// sha and check results.

export const DELIVERY_POLICY_QUERIES: ReadonlySet<string> = new Set([
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){title state author{login} baseRepository{nameWithOwner} baseRefName headRefName isCrossRepository changedFiles mergeStateStatus}}}",
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid state}}}",
  "query($owner:String!,$name:String!,$sha:GitObjectID!){repository(owner:$owner,name:$name){object(oid:$sha){... on Commit{status{contexts{context state creator{__typename}}} checkSuites(first:100){nodes{app{databaseId} checkRuns(first:100){nodes{name status conclusion}}}}}}}}",
]);

const FIELD_FLAGS = new Set(["-f", "--raw-field", "-F", "--field"]);
const VARIABLES = new Set(["owner", "name", "number", "sha"]);

/**
 * True only for `api graphql` followed by field pairs and nothing else: one
 * `query=` equal to a fixed text, and the variables those texts use. Any
 * other flag (`--input`, `--hostname`, `--jq`, a header) makes it false.
 */
export function isDeliveryPolicyQuery(args: readonly string[]): boolean {
  if (args[0] !== "api" || args[1] !== "graphql") return false;
  let queries = 0;
  for (let i = 2; i < args.length; i += 2) {
    const flag = args[i] ?? "";
    const value = args[i + 1];
    if (!FIELD_FLAGS.has(flag) || value === undefined) return false;
    const eq = value.indexOf("=");
    if (eq <= 0) return false;
    const name = value.slice(0, eq);
    const body = value.slice(eq + 1);
    if (name === "query") {
      if (!DELIVERY_POLICY_QUERIES.has(body)) return false;
      queries++;
    } else if (!VARIABLES.has(name) || body.startsWith("@")) {
      return false;
    }
  }
  return queries === 1;
}
