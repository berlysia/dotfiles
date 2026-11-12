import type {
  FeedbackDeps,
  GhRunResult,
} from "../../lib/dotfiles-feedback/deps.ts";
import {
  FEEDBACK_LABEL,
  FEEDBACK_REPO,
  PUBLIC_REPO,
} from "../../lib/dotfiles-feedback/constants.ts";
export type GhCall = {
  argv: readonly string[];
  options: Parameters<FeedbackDeps["runGh"]>[1];
};
export type FakeIssue = {
  number: number;
  state: string;
  body: string;
  user: string;
  pull_request: boolean;
  title?: string;
  updatedAt?: string;
  labels?: string[];
};
export type FakeComment = {
  id: number;
  user: string;
  body: string;
  createdAt: string;
};
export type FailureKind = "network" | "auth" | "timeout" | "malformed";
const FAILURES: Record<FailureKind, GhRunResult> = {
  network: { code: 1, stdout: "", stderr: "could not resolve host" },
  auth: { code: 4, stdout: "", stderr: "gh auth login" },
  timeout: { code: null, stdout: "", stderr: "", timedOut: true },
  malformed: { code: 0, stdout: "{broken", stderr: "" },
};
export function fakeGh() {
  const calls: GhCall[] = [];
  // 宛先ごとの issue。`issues` は従来の個人用 repo の一覧（既存テストのため同じ配列）。
  const issues: FakeIssue[] = [];
  const repoIssues = new Map<string, FakeIssue[]>([[FEEDBACK_REPO, issues]]);
  const publicIssues: FakeIssue[] = [];
  // 宛先ごとの `gh repo view` の応答。無い repo は下の既定値を使う。
  const repos = new Map<
    string,
    { owner: string; isPrivate: boolean; viewerPermission: string }
  >();
  // 同じ番号でも宛先 repo が違えば別の issue。コメントも repo ごとに分ける。
  const commentLists = new Map<string, FakeComment[]>();
  const commentKey = (repo: string, number: number) => `${repo}#${number}`;
  // 既存のテストは個人用 repo のコメントを番号で引く。
  const comments = {
    get: (number: number): FakeComment[] | undefined =>
      commentLists.get(commentKey(FEEDBACK_REPO, number)),
  };
  const failures: {
    match: (argv: readonly string[]) => boolean;
    kind: FailureKind;
  }[] = [];
  const full = (issue: FakeIssue) => ({
    title: "",
    updatedAt: "2026-10-29T00:00:00Z",
    labels: [FEEDBACK_LABEL],
    ...issue,
  });
  const arg = (argv: readonly string[], name: string) =>
    argv.find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1);
  // `--repo <owner/repo>` を取る。無ければ従来の個人用 repo。
  const container = (argv: readonly string[]) =>
    arg(argv, "--repo") ?? argv[argv.indexOf("--repo") + 1] ?? FEEDBACK_REPO;
  const fake = {
    calls,
    issues,
    publicIssues,
    comments,
    login: "berlysia",
    owner: "berlysia",
    isPrivate: true,
    viewerPermission: "ADMIN",
    // 宛先 repo ごとの応答。owner を org にすると actor と分けられる。
    repo(
      name: string,
      value: { owner?: string; isPrivate?: boolean; viewerPermission?: string },
    ) {
      const view = {
        owner: value.owner ?? "berlysia",
        isPrivate: value.isPrivate ?? true,
        viewerPermission: value.viewerPermission ?? "ADMIN",
      };
      repos.set(name, view);
      // `gh repo view` は host/owner/repo の正規形でも呼ばれる（J1 の verifyDestination）。
      if (name.split("/").length === 2) repos.set(`github.com/${name}`, view);
      return fake.issuesIn(name);
    },
    issuesIn(name: string): FakeIssue[] {
      const existing = repoIssues.get(name);
      if (existing) return existing;
      const created: FakeIssue[] = [];
      repoIssues.set(name, created);
      return created;
    },
    intercept: null as ((call: GhCall) => Promise<GhRunResult | null>) | null,
    // token-env 経路で GH_TOKEN として渡された値（テストの照合用。保存はしない）。
    tokens: [] as string[],
    // 指定した呼び出しを失敗・timeout・壊れた応答にする。
    failWhen(match: (argv: readonly string[]) => boolean, kind: FailureKind) {
      failures.push({ match, kind });
    },
    addComment(
      number: number,
      comment: Partial<FakeComment> & { body: string },
      repo: string = FEEDBACK_REPO,
    ) {
      const key = commentKey(repo, number);
      const list = commentLists.get(key) ?? [];
      list.push({
        id: list.length + 1,
        user: "berlysia",
        createdAt: "2026-10-29T00:00:00Z",
        ...comment,
      });
      commentLists.set(key, list);
    },
    run: (async (argv, options) => {
      const call = { argv: [...argv], options };
      calls.push(call);
      const failure = failures.find((entry) => entry.match(call.argv));
      if (failure) return FAILURES[failure.kind];
      const intercepted = await fake.intercept?.(call);
      if (intercepted) return intercepted;
      let stdout = "";
      // token-env の資格情報が渡っているかをテストから確かめるための控え。
      if (options.env.GH_TOKEN !== undefined)
        fake.tokens.push(options.env.GH_TOKEN);
      if (argv[0] === "api" && argv.includes("user"))
        // `--jq .login` は素の login を返す（J1 の verifyDestination がそのまま照合する）。
        stdout = argv.includes("--jq")
          ? fake.login
          : JSON.stringify({ login: fake.login });
      else if (argv[0] === "repo") {
        const name = repos.get(argv[2] ?? "");
        stdout = JSON.stringify({
          isPrivate: name?.isPrivate ?? fake.isPrivate,
          owner: { login: name?.owner ?? fake.owner },
          viewerPermission: name?.viewerPermission ?? fake.viewerPermission,
        });
      } else if (argv[0] === "api") {
        const endpoint = argv.find((value) => value.startsWith("repos/")) ?? "";
        const comment = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(
          endpoint,
        );
        const single = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(endpoint);
        if (comment)
          stdout = (
            commentLists.get(
              commentKey(
                endpoint.split("/").slice(1, 3).join("/"),
                Number(comment[1]),
              ),
            ) ?? []
          )
            .map((value) => JSON.stringify(value))
            .join("\n");
        else if (single) {
          const found = fake
            .issuesIn(endpoint.split("/").slice(1, 3).join("/"))
            .find((issue) => issue.number === Number(single[1]));
          if (!found)
            return { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
          stdout = JSON.stringify(full(found));
        } else {
          const state = argv
            .find((value) => value.startsWith("state="))
            ?.slice(6);
          const source = endpoint.startsWith(`repos/${PUBLIC_REPO}/`)
            ? publicIssues
            : fake.issuesIn(endpoint.split("/").slice(1, 3).join("/"));
          stdout = source
            .filter(
              (issue) => !state || state === "all" || issue.state === state,
            )
            .map((issue) => JSON.stringify(full(issue)))
            .join("\n");
        }
      } else if (argv[0] === "issue" && argv[1] === "create") {
        const target = arg(argv, "--repo") ?? argv[argv.indexOf("--repo") + 1];
        const list =
          target === PUBLIC_REPO
            ? publicIssues
            : fake.issuesIn(target ?? FEEDBACK_REPO);
        const number = list.length + 1;
        list.push({
          number,
          state: "open",
          title: arg(argv, "--title") ?? "",
          body: options.stdin ?? "",
          user: "berlysia",
          pull_request: false,
        });
        stdout = `https://github.com/${target ?? FEEDBACK_REPO}/issues/${number}\n`;
      } else if (argv[0] === "issue" && argv[1] === "comment") {
        fake.addComment(
          Number(argv[2]),
          { body: options.stdin ?? "", user: fake.login },
          container(argv),
        );
      } else if (argv[0] === "issue" && argv[1] === "edit") {
        const found = fake
          .issuesIn(container(argv))
          .find((issue) => issue.number === Number(argv[2]));
        const label = arg(argv, "--add-label");
        if (found && label)
          found.labels = [...(found.labels ?? [FEEDBACK_LABEL]), label];
      } else if (argv[0] === "issue" && argv[1] === "close") {
        const found = fake
          .issuesIn(container(argv))
          .find((issue) => issue.number === Number(argv[2]));
        if (found) found.state = "closed";
      }
      return { code: 0, stdout, stderr: "" };
    }) satisfies FeedbackDeps["runGh"],
  };
  return fake;
}
