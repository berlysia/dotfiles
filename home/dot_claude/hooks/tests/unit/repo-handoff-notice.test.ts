#!/usr/bin/env node --test

import { strictEqual } from "node:assert";
import { describe, it } from "node:test";
import {
  buildRepoHandoffNotice,
  insideRepository,
  REPO_HANDOFF_NOTICE,
  REPO_HANDOFF_NOTICE_DISABLE_ENV,
} from "../../lib/repo-handoff-notice.ts";

const HOME = "/home/u";
const INSTALLED = `${HOME}/.local/share/repo-handoff/main.ts`;
const fs =
  (...paths: string[]) =>
  (p: string) =>
    paths.includes(p);

describe("insideRepository", () => {
  it("祖先の .git をディレクトリでもファイルでも見つける", () => {
    strictEqual(insideRepository("/w/app/src/lib", fs("/w/app/.git")), true);
    strictEqual(insideRepository("/w", fs("/w/app/.git")), false);
    strictEqual(insideRepository("/", fs()), false);
  });
});

describe("buildRepoHandoffNotice", () => {
  it("repository の外で、repo-handoff が配置されていれば案内を出す", () => {
    strictEqual(
      buildRepoHandoffNotice(HOME, HOME, {}, fs(INSTALLED)),
      REPO_HANDOFF_NOTICE,
    );
    strictEqual(
      buildRepoHandoffNotice(`${HOME}/workspace`, HOME, {}, fs(INSTALLED)),
      REPO_HANDOFF_NOTICE,
    );
  });

  it("repository の中・未配置・無効のときは出さない", () => {
    strictEqual(
      buildRepoHandoffNotice(
        `${HOME}/workspace/app`,
        HOME,
        {},
        fs(INSTALLED, `${HOME}/workspace/app/.git`),
      ),
      null,
    );
    strictEqual(buildRepoHandoffNotice(HOME, HOME, {}, fs()), null);
    strictEqual(
      buildRepoHandoffNotice(
        HOME,
        HOME,
        { [REPO_HANDOFF_NOTICE_DISABLE_ENV]: "1" },
        fs(INSTALLED),
      ),
      null,
    );
  });
});
