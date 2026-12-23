// server/core.ts — pure Shepherd logic: PR references, snapshots, statuses.
//
// What: parses GitHub PR links, turns a GitHub PR snapshot into an
// actionable fingerprint, and derives the status the panel shows.
// Why: the poller, the agent tools, link harvesting and the UI all need the
// same answers, and this is the part worth unit-testing without bb.
// Design notes:
// - A PR is identified by "owner/repo#number", lower-cased owner/repo.
// - The fingerprint covers only what the shepherd can act on (failing
//   checks at a head commit, conflicts, unresolved review threads, requested
//   changes, comments from other people). The shepherd's own replies are
//   posted from the user's account, so comments by the viewer are left out;
//   otherwise every reply would wake the shepherd again.
// - A PR wakes the shepherd only when its fingerprint differs from the one
//   it last handled, so an unchanged PR costs no model tokens. A change
//   counts as handled only once a shepherd thread exists for the PR, so a
//   wake that could not start (no project, machine offline) is retried.
// - "Needs you" stays until the user answers in the shepherd thread or a
//   new change wakes the shepherd, whatever CI does meanwhile.
// Gotchas: GitHub reports `mergeable` as UNKNOWN while it computes it; that
// is treated as "no conflict" until it settles.

export type PrState = "OPEN" | "MERGED" | "CLOSED";
export type ChecksState = "SUCCESS" | "FAILURE" | "PENDING" | "NONE";

export interface PrRef {
  owner: string;
  repo: string;
  number: number;
}

/** What one GitHub poll says about a PR. */
export interface PrSnapshot {
  title: string;
  url: string;
  state: PrState;
  isDraft: boolean;
  author: string;
  headRef: string;
  /** "owner/repo" the PR's branch lives in: the fork for a fork PR. */
  headRepo: string;
  /** When anything on the PR last changed; refreshes the cached timeline. */
  updatedAt: string;
  baseRef: string;
  headSha: string;
  checks: ChecksState;
  failingChecks: string[];
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  /** Ids of reviews that requested changes, newest last. */
  changesRequestedReviewIds: string[];
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /** Ids of unresolved review threads. */
  unresolvedThreadIds: string[];
  /** Ids of conversation comments written by someone other than the viewer. */
  otherCommentIds: string[];
}

export type Outcome = "fixed" | "needs-you" | "nothing-to-do";

export interface TrackedPr extends PrRef {
  id: string;
  url: string;
  title: string;
  addedAt: string;
  addedBy: "tool" | "harvest" | "import" | "ui" | "cli";
  /** Project chosen by the user, or the project of the thread that opened the PR. */
  projectId: string | null;
  /** Project the last check resolved (explicit, mapped or matched by remote). */
  resolvedProjectId: string | null;
  /** Why the shepherd could not start, retried every check; null when it can. */
  blocked: Blocked | null;
  originThreadId: string | null;
  shepherdThreadId: string | null;
  paused: boolean;
  snapshot: PrSnapshot | null;
  checkedAt: string | null;
  error: string | null;
  /** Fingerprint the shepherd was last woken for. */
  handledFingerprint: string | null;
  /** Comment ids already seen when the PR was last handled. */
  seenCommentIds: string[];
  /** What the shepherd agent last reported, and for which fingerprint. */
  outcome: Outcome | null;
  outcomeFingerprint: string | null;
  outcomeNote: string | null;
  outcomeAt: string | null;
  /** Set while the shepherd thread works on the PR. */
  workingSince: string | null;
  /** Who started the current turn: a wake, or the user replying in the thread. */
  workingBy: "shepherd" | "user" | null;
}

export interface Blocked {
  kind: "project" | "machine" | "start";
  message: string;
}

/** Fills fields added after a PR was first stored. */
export function normalize(pr: TrackedPr): TrackedPr {
  return { ...pr, resolvedProjectId: pr.resolvedProjectId ?? null, blocked: pr.blocked ?? null, workingBy: pr.workingBy ?? null };
}

/**
 * Parses the "repo → project" setting: one `owner/repo = project` per line,
 * where project is a bb project name or id. Blank lines and # comments are
 * skipped; keys are lower-cased.
 */
export function parseRepoMap(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*/, "").trim();
    const match = /^([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\s*(?:=|->|:)\s*(.+)$/.exec(line);
    if (match !== null) map.set(match[1]!.toLowerCase(), match[2]!.trim());
  }
  return map;
}

export interface ProjectChoice {
  id: string;
  name: string;
  gitRemoteUrl: string | null;
}

/**
 * The project a PR's shepherd works in: the one the user picked (or the
 * thread that opened the PR was in), then the repo map, then a project whose
 * remote is the PR's repo, then one whose remote is the fork the PR comes
 * from.
 */
export function resolveProject(
  pr: TrackedPr,
  projects: ProjectChoice[],
  repoMap: Map<string, string>,
): ProjectChoice | null {
  if (pr.projectId !== null) {
    const chosen = projects.find((project) => project.id === pr.projectId);
    if (chosen !== undefined) return chosen;
  }
  const byName = (value: string) =>
    projects.find((project) => project.id === value || project.name.toLowerCase() === value.toLowerCase());
  const base = `${pr.owner}/${pr.repo}`.toLowerCase();
  const head = pr.snapshot?.headRepo.toLowerCase() ?? "";
  for (const repo of [base, head]) {
    const mapped = repo === "" ? undefined : repoMap.get(repo);
    const project = mapped === undefined ? undefined : byName(mapped);
    if (project !== undefined) return project;
  }
  for (const repo of [base, head]) {
    if (repo === "") continue;
    const project = projects.find((candidate) => repoOfRemote(candidate.gitRemoteUrl) === repo);
    if (project !== undefined) return project;
  }
  return null;
}

export type Status =
  | "error"
  | "blocked"
  | "merged"
  | "closed"
  | "paused"
  | "needs-you"
  | "working"
  | "ci-failing"
  | "conflict"
  | "changes-requested"
  | "comments"
  | "ci-running"
  | "approved"
  | "draft"
  | "waiting-review"
  | "unchecked";

const PR_URL = /https?:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)/g;

export function prId(ref: PrRef): string {
  return `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.number}`;
}

export function prUrl(ref: PrRef): string {
  return `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`;
}

/** Every distinct GitHub PR linked in `text`, in order of appearance. */
export function findPrLinks(text: string): PrRef[] {
  const found = new Map<string, PrRef>();
  for (const match of text.matchAll(PR_URL)) {
    const ref = { owner: match[1]!, repo: match[2]!.replace(/\.git$/, ""), number: Number(match[3]) };
    if (!found.has(prId(ref))) found.set(prId(ref), ref);
  }
  return [...found.values()];
}

/** Parses a PR URL or an "owner/repo#123" shorthand. */
export function parsePrRef(input: string): PrRef | null {
  const trimmed = input.trim();
  const [link] = findPrLinks(trimmed);
  if (link !== undefined) return link;
  const short = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)#(\d+)$/.exec(trimmed);
  if (short === null) return null;
  return { owner: short[1]!, repo: short[2]!, number: Number(short[3]) };
}

/** The repo a git remote URL points to, for matching PRs to bb projects. */
export function repoOfRemote(remote: string | null): string | null {
  if (remote === null) return null;
  const match = /github\.com[:/]([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(remote.trim());
  return match === null ? null : `${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}`;
}

/** Comment ids that arrived since the PR was last handled. */
export function newComments(pr: TrackedPr, snapshot: PrSnapshot): string[] {
  const seen = new Set(pr.seenCommentIds);
  return snapshot.otherCommentIds.filter((id) => !seen.has(id));
}

/**
 * A stable summary of what the shepherd could act on, or null when there is
 * nothing to act on.
 */
export function fingerprint(pr: TrackedPr, snapshot: PrSnapshot): string | null {
  if (snapshot.state !== "OPEN") return null;
  const parts: string[] = [];
  if (snapshot.checks === "FAILURE") {
    parts.push(`checks:${snapshot.headSha}:${[...snapshot.failingChecks].sort().join(",")}`);
  }
  if (snapshot.mergeable === "CONFLICTING") parts.push(`conflict:${snapshot.headSha}`);
  if (snapshot.unresolvedThreadIds.length > 0) {
    parts.push(`threads:${[...snapshot.unresolvedThreadIds].sort().join(",")}`);
  }
  if (snapshot.reviewDecision === "CHANGES_REQUESTED") {
    parts.push(`changes:${snapshot.changesRequestedReviewIds.at(-1) ?? ""}`);
  }
  const fresh = newComments(pr, snapshot);
  if (fresh.length > 0) parts.push(`comments:${fresh.sort().join(",")}`);
  return parts.length === 0 ? null : parts.join("|");
}

/** Whether a poll should wake the shepherd for this PR now. */
export function shouldWake(pr: TrackedPr, snapshot: PrSnapshot): string | null {
  if (pr.paused || pr.workingSince !== null) return null;
  const print = fingerprint(pr, snapshot);
  // Without a shepherd thread nothing was ever handled, whatever is stored.
  const handled = pr.shepherdThreadId === null ? null : pr.handledFingerprint;
  if (print === null || print === handled) return null;
  return print;
}

/** The one status the panel shows for a PR. */
export function statusOf(pr: TrackedPr): Status {
  const s = pr.snapshot;
  if (s === null) return pr.error === null ? "unchecked" : "error";
  if (s.state === "MERGED") return "merged";
  if (s.state === "CLOSED") return "closed";
  if (pr.error !== null) return "error";
  if (pr.paused) return "paused";
  if (pr.workingSince !== null) return "working";
  if (pr.outcome === "needs-you") return "needs-you";
  if (pr.blocked !== null && fingerprint(pr, s) !== null) return "blocked";
  if (s.checks === "FAILURE") return "ci-failing";
  if (s.mergeable === "CONFLICTING") return "conflict";
  if (s.reviewDecision === "CHANGES_REQUESTED") return "changes-requested";
  if (s.unresolvedThreadIds.length > 0) return "comments";
  if (s.checks === "PENDING") return "ci-running";
  if (s.isDraft) return "draft";
  if (s.reviewDecision === "APPROVED") return "approved";
  return "waiting-review";
}

/** One line for the shepherd agent saying what changed. */
export function describeWake(pr: TrackedPr, snapshot: PrSnapshot): string[] {
  const lines: string[] = [];
  if (snapshot.checks === "FAILURE") {
    lines.push(`CI is failing at ${snapshot.headSha.slice(0, 8)}: ${snapshot.failingChecks.join(", ") || "unknown checks"}.`);
  }
  if (snapshot.mergeable === "CONFLICTING") lines.push(`The branch conflicts with ${snapshot.baseRef}.`);
  if (snapshot.reviewDecision === "CHANGES_REQUESTED") lines.push("A reviewer requested changes.");
  if (snapshot.unresolvedThreadIds.length > 0) {
    lines.push(`${snapshot.unresolvedThreadIds.length} review thread(s) are unresolved.`);
  }
  const fresh = newComments(pr, snapshot).length;
  if (fresh > 0) lines.push(`${fresh} new comment(s) from other people.`);
  return lines;
}
