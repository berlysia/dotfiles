import type { Access } from "./classify.ts";
import type { OwnerResult } from "./owner.ts";

export type Source = "ghtkn" | "org" | "pat";
export type AuthSource = "mine" | "org" | "pat";
type Input = {
  owner: Exclude<OwnerResult, { kind: "other-host" }>;
  access: Access;
  human: boolean;
  approved: boolean;
  humanAsked: boolean;
  deliveryPolicyMerge: boolean;
  /**
   * The call is one of delivery-policy's fixed GraphQL reads carrying its
   * mark (route.ts). Optional: absent is false.
   */
  deliveryPolicyRead?: boolean;
  requested?: AuthSource | undefined;
};

type Selection = { source: Source } | { stop: "approval" | "confirm-human" };
export type Decision = Selection & { warnings: string[] };

function automaticSource({
  owner,
  access,
  human,
  approved,
  humanAsked,
  deliveryPolicyMerge,
  deliveryPolicyRead,
}: Input): Selection {
  switch (owner.kind) {
    case "self":
      return { source: "ghtkn" };
    case "used-org":
      if (access === "write" && !human && !approved && !deliveryPolicyMerge)
        return { stop: "approval" };
      return { source: "org" };
    case "other":
      if (humanAsked) return { stop: "confirm-human" };
      return {
        source: approved ? "org" : access === "read" ? "ghtkn" : "pat",
      };
    case "undetermined":
      // delivery-policy reads a PR of a used org it names: the App token
      // cannot see that org's private repos.
      if (
        deliveryPolicyRead === true &&
        access === "read" &&
        owner.cause === "no-target" &&
        owner.callKind === "graphql" &&
        owner.graphqlOrgs.length > 0
      )
        return { source: "org" };
      if (humanAsked) return { stop: "confirm-human" };
      if (
        access === "read" &&
        owner.cause === "split" &&
        owner.usedOrgInvolved &&
        owner.allTrusted
      )
        return { source: "org" };
      if (
        access === "read" &&
        (owner.cause === "no-target" ||
          (owner.cause === "split" && !owner.usedOrgInvolved))
      )
        return { source: "ghtkn" };
      if (access === "write" && !human && !approved)
        return { stop: "approval" };
      return { source: "pat" };
  }
}

export function selectSource(input: Input): Decision {
  const { requested, access, owner } = input;
  const automatic = automaticSource({
    ...input,
    humanAsked: requested && access === "read" ? false : input.humanAsked,
  });
  if (!requested)
    return { ...automatic, warnings: reachWarnings(input, automatic) };
  if (access === "write")
    return {
      ...automatic,
      warnings: [
        owner.kind === "undetermined" && owner.reason === "alias or extension"
          ? "gh-auth: GH_AUTH_SOURCE does not apply to aliases or extensions because their access cannot be classified"
          : "gh-auth: GH_AUTH_SOURCE does not apply to writes",
      ],
    };
  if (
    requested === "org" &&
    !input.human &&
    !input.approved &&
    !("source" in automatic && automatic.source === "org")
  )
    return { stop: "approval", warnings: [] };
  return { source: requested === "mine" ? "ghtkn" : requested, warnings: [] };
}

function reachWarnings(
  { owner, access }: Input,
  selection: Selection,
): string[] {
  if (access !== "read" || !("source" in selection)) return [];
  const retry =
    "; retry with GH_AUTH_SOURCE=org (AI calls may require approval)";
  if (
    owner.kind === "undetermined" &&
    owner.cause === "split" &&
    owner.usedOrgInvolved &&
    selection.source === "pat"
  )
    return [
      `gh-auth: PAT results may omit private repositories in used orgs ${(owner.usedOrgOwners ?? []).join(", ")}; other owners: ${(owner.otherOwners ?? []).join(", ")}${retry}`,
    ];
  if (selection.source !== "ghtkn") return [];
  if (
    owner.kind === "undetermined" &&
    owner.cause === "no-target" &&
    owner.hasUsedOrgs &&
    owner.callKind === "search"
  )
    return [
      `gh-auth: the App token may omit private repositories in your used orgs for this search${retry}`,
    ];
  if (owner.callKind === "graphql" && owner.graphqlOrgs.length > 0)
    return [
      `gh-auth: the App token may omit private repositories in used orgs ${owner.graphqlOrgs.join(", ")} mentioned by this GraphQL call${retry}`,
    ];
  if (
    owner.kind === "undetermined" &&
    owner.cause === "no-target" &&
    owner.repoScoped &&
    owner.remoteState === "unreadable"
  )
    return [
      `gh-auth: the cwd remote could not be read; the App token may omit private repositories in your used orgs${retry}`,
    ];
  return [];
}
