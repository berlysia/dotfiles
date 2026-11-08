import type { Access } from "./classify.ts";
import type { OwnerResult } from "./owner.ts";

export type Source = "ghtkn" | "org" | "default";
type Input = {
  owner: Exclude<OwnerResult, { kind: "other-host" }>;
  access: Access;
  human: boolean;
  approved: boolean;
  humanAsked: boolean;
  deliveryPolicyMerge: boolean;
};

export function selectSource({
  owner,
  access,
  human,
  approved,
  humanAsked,
  deliveryPolicyMerge,
}: Input): { source: Source } | { stop: "approval" | "confirm-human" } {
  switch (owner.kind) {
    case "self":
      return { source: "ghtkn" };
    case "company":
      if (access === "write" && !human && !approved && !deliveryPolicyMerge)
        return { stop: "approval" };
      return { source: "org" };
    case "other":
      if (humanAsked) return { stop: "confirm-human" };
      return {
        source: approved ? "org" : access === "read" ? "ghtkn" : "default",
      };
    case "undetermined":
      if (humanAsked) return { stop: "confirm-human" };
      if (
        access === "read" &&
        (owner.cause === "no-target" ||
          (owner.cause === "split" && !owner.companyInvolved))
      )
        return { source: "ghtkn" };
      if (access === "write" && !human && !approved)
        return { stop: "approval" };
      return { source: "default" };
  }
}
