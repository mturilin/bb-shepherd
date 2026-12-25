// server/core.ts — pure Shepherd logic: PR references, snapshots, statuses.
//
// What: parses GitHub PR links, decides when a PR must be looked at again,
// and derives the status the panel shows.
// Why: the poller, the agent tools, link harvesting and the UI all need the
// same answers, and this is the part worth unit-testing without bb.
// Design notes:
// - A PR is identified by "owner/repo#number", lower-cased owner/repo.
// - Any change on a PR gets assessed: its signature (GitHub's updatedAt,
//   head commit, CI, review, mergeability, state) is compared with the one
//   at the last assessment. There is no filter for "changes that matter";
//   the triage model decides that (server/triage.ts).
// - The latest assessment is the state. Nothing sticks across a change.
// - The shepherd's own work during its turn is not news: when its turn
//   ends, the PR's state at that point becomes the new baseline.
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

export type Outcome = "fixed" | "needs-you" | "nothing-to-do" | "waiting";

export interface TrackedPr extends PrRef {
  id: string;
  url: string;
  title: string;
  addedAt: string;
  addedBy: "tool" | "harvest" | "import" | "ui" | "cli";
  /** Project the user picked for this PR. */
  projectId: string | null;
  /** Project of the thread that opened the PR (context only; never used to pick the checkout). */
  originProjectId: string | null;
  /** When the user first opened or switched this PR; until then an agent-listed PR is "New". */
  seenAt: string | null;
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
  /**
   * Failing checks the shepherd said only someone else can clear (a
   * maintainer approving CI, an admin re-running a job). They do not wake
   * the shepherd again on this PR until they stop failing once.
   */
  waitingChecks: string[];
  /**
   * What the shepherd reported during the current turn. It takes effect when
   * the turn ends: agents often report and then keep working.
   */
  pendingReport: PendingReport | null;
  /** signature() of the PR when it was last assessed (by triage or the shepherd). */
  assessedSignature: string | null;
  /** The snapshot at that assessment, to tell what changed since. */
  baseline: PrSnapshot | null;
  assessedAt: string | null;
  /**
   * When a shepherd turn that just ended started: its fresh state becomes the
   * baseline unless someone else acted on GitHub since then.
   */
  rebaseline: string | null;
  /** Why the last triage failed; it is retried at the next check. */
  triageError: string | null;
}

export interface PendingReport {
  outcome: Outcome;
  note: string;
  actions: string[];
  waitingFor: string[];
  at: string;
}

/**
 * The question a reply ends with, if any: its last non-empty line, when it
 * ends with "?". A shepherd that reports "nothing to do" but closes by
 * asking the user something still needs the user.
 */
export function questionIn(text: string | null): string | null {
  if (text === null) return null;
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const last = lines.at(-1) ?? "";
  const plain = last.replace(/^[>#*_`\s-]+|[*_`\s]+$/g, "");
  return plain.endsWith("?") ? plain.slice(0, 400) : null;
}

export interface Blocked {
  kind: "project" | "machine" | "start";
  message: string;
  /** The offline machine, re-checked every minute without calling GitHub. */
  hostId?: string;
}

/** Fills fields added after a PR was first stored. */
export function normalize(pr: TrackedPr): TrackedPr {
  return {
    ...pr,
    resolvedProjectId: pr.resolvedProjectId ?? null,
    blocked: pr.blocked ?? null,
    workingBy: pr.workingBy ?? null,
    waitingChecks: pr.waitingChecks ?? [],
    pendingReport: pr.pendingReport ?? null,
    assessedSignature: pr.assessedSignature ?? null,
    baseline: pr.baseline ?? null,
    assessedAt: pr.assessedAt ?? null,
    rebaseline: typeof pr.rebaseline === "string" ? pr.rebaseline : null,
    triageError: pr.triageError ?? null,
    // Before originProjectId existed, the opening thread's project was stored
    // as projectId for agent-listed PRs; it was never the user's pick.
    ...(pr.originProjectId === undefined && (pr.addedBy === "tool" || pr.addedBy === "harvest")
      ? { originProjectId: pr.projectId ?? null, projectId: null }
      : { originProjectId: pr.originProjectId ?? null }),
    seenAt: pr.seenAt === undefined ? (pr.addedBy === "tool" || pr.addedBy === "harvest" ? null : pr.addedAt) : pr.seenAt,
  };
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
 * The project a PR's shepherd works in: the one the user picked, then the
 * repo map, then a project whose remote is the PR's repo, then one whose
 * remote is the fork the PR comes from. Nothing else.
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
  // The opening thread's project is not a fallback: an agent may open a PR
  // for another repo than its own thread's, and guessing would put the
  // shepherd in the wrong checkout. With no match the user picks.
  return null;
}

export type Status =
  | "error"
  | "blocked"
  | "offline"
  | "waiting-others"
  | "merged"
  | "closed"
  | "paused"
  | "new"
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

/** Everything about a PR that, when it changes, means it must be looked at again. */
export function signature(snapshot: PrSnapshot): string {
  return [
    snapshot.state,
    snapshot.isDraft ? "draft" : "ready",
    snapshot.updatedAt,
    snapshot.headSha,
    snapshot.checks,
    [...snapshot.failingChecks].sort().join(","),
    snapshot.reviewDecision ?? "",
    snapshot.mergeable,
    snapshot.unresolvedThreadIds.length,
  ].join("|");
}

/** Whether the PR changed since its last assessment and should be triaged. */
export function needsAssessment(pr: TrackedPr, snapshot: PrSnapshot): boolean {
  if (pr.paused || pr.workingSince !== null || snapshot.state !== "OPEN") return false;
  return signature(snapshot) !== pr.assessedSignature;
}

/** The one status the panel shows for a PR. */
export function statusOf(pr: TrackedPr): Status {
  const s = pr.snapshot;
  if (s === null) return pr.error === null ? "unchecked" : "error";
  if (s.state === "MERGED") return "merged";
  if (s.state === "CLOSED") return "closed";
  if (pr.error !== null) return "error";
  if (pr.paused) return pr.seenAt === null ? "new" : "paused";
  if (pr.workingSince !== null) return "working";
  if (pr.blocked !== null) return pr.blocked.kind === "machine" ? "offline" : "blocked";
  // A shepherd turn that just ended is the latest assessment, even before
  // its fresh baseline is taken.
  const current = pr.rebaseline !== null || pr.assessedSignature === signature(s);
  if (current) {
    // The latest assessment is the state.
    if (pr.outcome === "needs-you") return "needs-you";
    if (pr.outcome === "waiting") return "waiting-others";
    if (s.checks === "PENDING") return "ci-running";
    if (s.isDraft) return "draft";
    if (s.reviewDecision === "APPROVED") return "approved";
    if (pr.outcome !== null) return "waiting-review";
  }
  // Not assessed yet at this state: what GitHub alone says.
  if (s.checks === "FAILURE") return "ci-failing";
  if (s.mergeable === "CONFLICTING") return "conflict";
  if (s.reviewDecision === "CHANGES_REQUESTED") return "changes-requested";
  if (s.unresolvedThreadIds.length > 0) return "comments";
  if (s.checks === "PENDING") return "ci-running";
  if (s.isDraft) return "draft";
  if (s.reviewDecision === "APPROVED") return "approved";
  return "waiting-review";
}

/** The PR's open problems, one line each, for the shepherd agent. */
export function describeWake(snapshot: PrSnapshot): string[] {
  const lines: string[] = [];
  if (snapshot.checks === "FAILURE") {
    lines.push(`CI is failing at ${snapshot.headSha.slice(0, 8)}: ${snapshot.failingChecks.join(", ") || "unnamed checks"}.`);
  }
  if (snapshot.mergeable === "CONFLICTING") lines.push(`The branch conflicts with ${snapshot.baseRef}.`);
  if (snapshot.reviewDecision === "CHANGES_REQUESTED") lines.push("A reviewer requested changes.");
  if (snapshot.unresolvedThreadIds.length > 0) {
    lines.push(`${snapshot.unresolvedThreadIds.length} review thread(s) are unresolved.`);
  }
  return lines;
}
