// server/github.ts — reads PR state from GitHub through the `gh` CLI.
//
// What: one batched GraphQL query for every tracked PR, plus a search for
// the user's own open PRs.
// Why: `gh` is already signed in on the bb server host, so the plugin needs
// no token setting of its own, and one aliased query per poll keeps a
// 10-minute poll far below GitHub's rate limits.
// Design notes: PRs are fetched in chunks of 25 aliases; a missing PR (deleted
// repo, lost access) comes back as an error on that PR alone.
// Gotchas: runs `gh` on the bb server host's PATH; set the "gh command"
// setting when gh lives elsewhere. Comments by the viewer are dropped here
// so the shepherd's own replies never wake it again (see core.ts).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ChecksState, PrRef, PrSnapshot } from "./core.ts";
import { prId } from "./core.ts";

const run = promisify(execFile);

const FAILED_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

// Bots (CI reporters, CLA checkers, coverage) comment on every PR; their
// comments are not questions for the shepherd.
function isBot(author: any): boolean {
  return author?.__typename === "Bot" || String(author?.login ?? "").endsWith("[bot]");
}

const FRAGMENT = `
fragment F on PullRequest {
  title url state isDraft updatedAt headRefName baseRefName headRefOid mergeable reviewDecision
  author { login }
  headRepository { nameWithOwner }
  commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { nodes {
    __typename
    ... on CheckRun { name conclusion status }
    ... on StatusContext { context state }
  } } } } } }
  reviews(last: 20, states: CHANGES_REQUESTED) { nodes { id } }
  reviewThreads(first: 100) { nodes { id isResolved } }
  comments(last: 50) { nodes { id author { __typename login } } }
}`;

const TIMELINE = `
fragment T on PullRequest {
  timelineItems(last: 100, itemTypes: [PULL_REQUEST_COMMIT, ISSUE_COMMENT, PULL_REQUEST_REVIEW, LABELED_EVENT,
    HEAD_REF_FORCE_PUSHED_EVENT, MERGED_EVENT, CLOSED_EVENT, REOPENED_EVENT, READY_FOR_REVIEW_EVENT]) {
    nodes {
      __typename
      ... on PullRequestCommit { commit { oid url messageHeadline committedDate author { name user { login } } } }
      ... on IssueComment { id createdAt url body author { login } }
      ... on PullRequestReview { id createdAt submittedAt url state body author { login } comments { totalCount } }
      ... on LabeledEvent { createdAt actor { login } label { name } }
      ... on HeadRefForcePushedEvent { createdAt actor { login } }
      ... on MergedEvent { createdAt actor { login } }
      ... on ClosedEvent { createdAt actor { login } }
      ... on ReopenedEvent { createdAt actor { login } }
      ... on ReadyForReviewEvent { createdAt actor { login } }
    }
  }
}`;

export interface ItemDetail {
  body: string;
  comments: Array<{ path: string; line: number | null; body: string }>;
  files: Array<{ name: string; additions: number; deletions: number }>;
}

export interface GitHub {
  viewer(): Promise<string>;
  fetch(refs: PrRef[]): Promise<Map<string, PrSnapshot | Error>>;
  /** Raw timelineItems nodes per PR id (parsed in history.ts). */
  timelines(refs: PrRef[]): Promise<Map<string, any[] | Error>>;
  /** Full text of one history item, fetched when the user expands it. */
  detail(ref: PrRef, item: { kind: string; nodeId?: string; sha?: string }): Promise<ItemDetail>;
  myOpenPrs(): Promise<Array<PrRef & { title: string; url: string }>>;
}

export function createGitHub(gh: () => string): GitHub {
  let viewerLogin: string | null = null;

  async function graphql(query: string): Promise<any> {
    const { stdout } = await run(gh(), ["api", "graphql", "-f", `query=${query}`], {
      timeout: 60_000,
      maxBuffer: 32 * 1024 * 1024,
    }).catch((cause: { stdout?: string; stderr?: string; message: string }) => {
      // gh exits non-zero when any alias errors but still prints the data.
      if (cause.stdout) return { stdout: cause.stdout };
      throw new Error((cause.stderr || cause.message).trim());
    });
    return JSON.parse(stdout);
  }

  async function viewer(): Promise<string> {
    if (viewerLogin === null) {
      const out = await graphql("query { viewer { login } }");
      viewerLogin = String(out.data.viewer.login);
    }
    return viewerLogin;
  }

  function toSnapshot(node: any, me: string): PrSnapshot {
    const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup ?? null;
    const contexts: any[] = rollup?.contexts?.nodes ?? [];
    const failing = contexts
      .filter((c) =>
        c.__typename === "CheckRun"
          ? FAILED_CONCLUSIONS.has(c.conclusion)
          : c.state === "FAILURE" || c.state === "ERROR",
      )
      .map((c) => String(c.name ?? c.context));
    let checks: ChecksState = "NONE";
    if (rollup !== null) {
      if (rollup.state === "SUCCESS") checks = "SUCCESS";
      else if (rollup.state === "FAILURE" || rollup.state === "ERROR" || failing.length > 0) checks = "FAILURE";
      else checks = "PENDING";
    }
    return {
      title: String(node.title),
      url: String(node.url),
      state: node.state,
      isDraft: Boolean(node.isDraft),
      author: String(node.author?.login ?? ""),
      headRef: String(node.headRefName),
      headRepo: String(node.headRepository?.nameWithOwner ?? ""),
      updatedAt: String(node.updatedAt ?? ""),
      baseRef: String(node.baseRefName),
      headSha: String(node.headRefOid),
      checks,
      failingChecks: failing,
      reviewDecision: node.reviewDecision ?? null,
      changesRequestedReviewIds: (node.reviews?.nodes ?? []).map((r: any) => String(r.id)),
      mergeable: node.mergeable ?? "UNKNOWN",
      unresolvedThreadIds: (node.reviewThreads?.nodes ?? [])
        .filter((t: any) => !t.isResolved)
        .map((t: any) => String(t.id)),
      otherCommentIds: (node.comments?.nodes ?? [])
        .filter((c: any) => c.author?.login !== me && !isBot(c.author))
        .map((c: any) => String(c.id)),
    };
  }

  async function fetch(refs: PrRef[]): Promise<Map<string, PrSnapshot | Error>> {
    const results = new Map<string, PrSnapshot | Error>();
    if (refs.length === 0) return results;
    const me = await viewer();
    for (let start = 0; start < refs.length; start += 25) {
      const chunk = refs.slice(start, start + 25);
      const body = chunk
        .map(
          (ref, i) =>
            `p${i}: repository(owner: ${JSON.stringify(ref.owner)}, name: ${JSON.stringify(ref.repo)}) { pullRequest(number: ${ref.number}) { ...F } }`,
        )
        .join("\n");
      try {
        const out = await graphql(`query {\n${body}\n}\n${FRAGMENT}`);
        chunk.forEach((ref, i) => {
          const node = out.data?.[`p${i}`]?.pullRequest;
          if (node) {
            results.set(prId(ref), toSnapshot(node, me));
          } else {
            const error = (out.errors ?? []).find((e: any) => e.path?.[0] === `p${i}`);
            results.set(prId(ref), new Error(error?.message ?? "GitHub returned no data for this PR"));
          }
        });
      } catch (cause) {
        for (const ref of chunk) {
          results.set(prId(ref), cause instanceof Error ? cause : new Error(String(cause)));
        }
      }
    }
    return results;
  }

  async function timelines(refs: PrRef[]): Promise<Map<string, any[] | Error>> {
    const results = new Map<string, any[] | Error>();
    for (let start = 0; start < refs.length; start += 10) {
      const chunk = refs.slice(start, start + 10);
      const body = chunk
        .map(
          (ref, i) =>
            `t${i}: repository(owner: ${JSON.stringify(ref.owner)}, name: ${JSON.stringify(ref.repo)}) { pullRequest(number: ${ref.number}) { ...T } }`,
        )
        .join("\n");
      try {
        const out = await graphql(`query {\n${body}\n}\n${TIMELINE}`);
        chunk.forEach((ref, i) => {
          const nodes = out.data?.[`t${i}`]?.pullRequest?.timelineItems?.nodes;
          results.set(prId(ref), Array.isArray(nodes) ? nodes : new Error("GitHub returned no timeline for this PR"));
        });
      } catch (cause) {
        for (const ref of chunk) results.set(prId(ref), cause instanceof Error ? cause : new Error(String(cause)));
      }
    }
    return results;
  }

  async function detail(ref: PrRef, item: { kind: string; nodeId?: string; sha?: string }): Promise<ItemDetail> {
    const empty: ItemDetail = { body: "", comments: [], files: [] };
    if (item.kind === "commit" && item.sha) {
      const { stdout } = await run(gh(), ["api", `repos/${ref.owner}/${ref.repo}/commits/${item.sha}`], {
        timeout: 60_000,
        maxBuffer: 32 * 1024 * 1024,
      });
      const commit = JSON.parse(stdout);
      return {
        ...empty,
        body: String(commit.commit?.message ?? ""),
        files: (commit.files ?? []).slice(0, 40).map((file: any) => ({
          name: String(file.filename),
          additions: Number(file.additions ?? 0),
          deletions: Number(file.deletions ?? 0),
        })),
      };
    }
    if (!item.nodeId) return empty;
    const out = await graphql(`query { node(id: ${JSON.stringify(item.nodeId)}) {
      ... on IssueComment { body }
      ... on PullRequestReview { body comments(first: 30) { nodes { path line originalLine body } } }
    } }`);
    const node = out.data?.node ?? {};
    return {
      ...empty,
      body: String(node.body ?? ""),
      comments: (node.comments?.nodes ?? []).map((c: any) => ({
        path: String(c.path ?? ""),
        line: c.line ?? c.originalLine ?? null,
        body: String(c.body ?? ""),
      })),
    };
  }

  async function myOpenPrs() {
    const { stdout } = await run(
      gh(),
      ["search", "prs", "--author", "@me", "--state", "open", "--limit", "200", "--json", "number,title,url,repository"],
      { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
    );
    const rows: any[] = JSON.parse(stdout);
    return rows.map((row) => {
      const [owner, repo] = String(row.repository.nameWithOwner).split("/");
      return { owner: owner!, repo: repo!, number: Number(row.number), title: String(row.title), url: String(row.url) };
    });
  }

  return { viewer, fetch, timelines, detail, myOpenPrs };
}
