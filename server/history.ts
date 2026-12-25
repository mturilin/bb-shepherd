// server/history.ts — what happened to each shepherded PR.
//
// What: one storage value per PR holding (1) the Shepherd's own events —
// listed, turned on/off, woken, could not start, reported, user replied —
// and (2) a trimmed cache of the PR's GitHub timeline (commits, reviews,
// comments, meaningful labels, merge/close). The panel shows both merged.
// Why: the user wants to see what the shepherd already did on a PR. GitHub
// knows commits and comments but not why the shepherd woke, what it decided,
// or that a commit pushed from the user's account was the shepherd's.
// Design notes:
// - GitHub data is cached, not copied forever: it is refetched only when
//   the poll sees the PR's `updatedAt` move, so quiet PRs cost no calls.
// - Bodies are cut to ~300 characters with a link to the full item, and
//   both lists keep their latest 100 entries, so a value stays far below
//   bb's 256 KB kv limit.
// - A commit counts as the shepherd's when its SHA appears in a shepherd
//   report, or it was authored by the viewer while a shepherd turn ran.
// Gotchas: an edit to an old comment may not move the PR's `updatedAt`, so
// the trimmed text can lag; the link always opens the live comment.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export const HISTORY_CHANGED = "history-changed";
const LIMIT = 100;
const BODY = 300;

export type ShepherdEventKind =
  | "listed"
  | "on"
  | "off"
  | "project"
  | "woke"
  | "blocked"
  | "report"
  | "action"
  | "replied"
  | "no-report"
  | "done";

export interface ShepherdEvent {
  at: string;
  kind: ShepherdEventKind;
  text: string;
  /** Thread the event happened in, for a link to the full conversation. */
  threadId?: string;
  /** Commit SHAs mentioned by the event (pushed by the shepherd). */
  shas?: string[];
}

export type GitHubItemKind = "commit" | "comment" | "review" | "label" | "force-push" | "merged" | "closed" | "reopened" | "ready";

export interface GitHubItem {
  at: string;
  kind: GitHubItemKind;
  actor: string;
  text: string;
  url?: string;
  sha?: string;
  /** GitHub node id, to fetch the full text when the user expands the item. */
  nodeId?: string;
}

export interface History {
  events: ShepherdEvent[];
  github: { updatedAt: string | null; fetchedAt: string | null; items: GitHubItem[] };
}

/** One merged row for the panel. */
export interface HistoryRow {
  at: string;
  source: "shepherd" | "github";
  kind: string;
  actor: string | null;
  text: string;
  url: string | null;
  threadId: string | null;
  byShepherd: boolean;
  /** For expanding: the GitHub node id or commit SHA behind the row. */
  nodeId: string | null;
  sha: string | null;
}

const empty = (): History => ({ events: [], github: { updatedAt: null, fetchedAt: null, items: [] } });

export function trim(text: string, max = BODY): string {
  const flat = text.replace(/<!--[\s\S]*?-->/g, "").replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** Commit SHAs (7–40 hex chars with at least one letter and one digit) in a text. */
export function shasIn(text: string): string[] {
  return [...new Set((text.match(/\b[0-9a-f]{7,40}\b/g) ?? []).filter((s) => /[a-f]/.test(s) && /\d/.test(s)))];
}

// Labels worth a history line; the rest (area:, blast:, door:) is noise here.
const LABEL_SIGNAL = /fail|change|block|conflict|ready|approv|merge|review|stale|hold/i;

/** Turns GitHub timelineItems nodes into trimmed history items. */
export function parseTimeline(nodes: any[], prUrl: string): GitHubItem[] {
  const items: GitHubItem[] = [];
  for (const node of nodes) {
    switch (node?.__typename) {
      case "PullRequestCommit": {
        const commit = node.commit ?? {};
        items.push({
          at: String(commit.committedDate),
          kind: "commit",
          actor: String(commit.author?.user?.login ?? commit.author?.name ?? ""),
          text: trim(String(commit.messageHeadline ?? "")),
          url: commit.url ? String(commit.url) : `${prUrl}/commits/${commit.oid}`,
          sha: String(commit.oid),
        });
        break;
      }
      case "IssueComment":
        items.push({ at: node.createdAt, kind: "comment", actor: node.author?.login ?? "", text: trim(String(node.body ?? "")), url: node.url, nodeId: node.id });
        break;
      case "PullRequestReview": {
        const inline = (node.comments?.totalCount ?? 0) as number;
        const body = trim(String(node.body ?? ""));
        const verdict = String(node.state ?? "").toLowerCase().replace(/_/g, " ");
        items.push({
          at: node.submittedAt ?? node.createdAt,
          kind: "review",
          actor: node.author?.login ?? "",
          text: trim(`${verdict}${inline > 0 ? ` (${inline} inline comment${inline === 1 ? "" : "s"})` : ""}${body ? `: ${body}` : ""}`),
          url: node.url,
          nodeId: node.id,
        });
        break;
      }
      case "LabeledEvent":
        if (LABEL_SIGNAL.test(node.label?.name ?? "")) {
          items.push({ at: node.createdAt, kind: "label", actor: node.actor?.login ?? "", text: `labeled ${node.label.name}` });
        }
        break;
      case "HeadRefForcePushedEvent":
        items.push({ at: node.createdAt, kind: "force-push", actor: node.actor?.login ?? "", text: "force-pushed the branch" });
        break;
      case "MergedEvent":
        items.push({ at: node.createdAt, kind: "merged", actor: node.actor?.login ?? "", text: "merged the PR" });
        break;
      case "ClosedEvent":
        items.push({ at: node.createdAt, kind: "closed", actor: node.actor?.login ?? "", text: "closed the PR" });
        break;
      case "ReopenedEvent":
        items.push({ at: node.createdAt, kind: "reopened", actor: node.actor?.login ?? "", text: "reopened the PR" });
        break;
      case "ReadyForReviewEvent":
        items.push({ at: node.createdAt, kind: "ready", actor: node.actor?.login ?? "", text: "marked the PR ready for review" });
        break;
    }
  }
  return items.slice(-LIMIT);
}

/** Merges both lists newest first, marking the commits the shepherd pushed. */
export function mergeHistory(history: History, viewer: string | null): HistoryRow[] {
  const shepherdShas = new Set(history.events.flatMap((event) => event.shas ?? []));
  // Windows when a shepherd turn ran: from a wake or reply to its end.
  const windows: Array<[number, number]> = [];
  let open: number | null = null;
  for (const event of [...history.events].sort((a, b) => a.at.localeCompare(b.at))) {
    const t = Date.parse(event.at);
    if (event.kind === "woke" || event.kind === "replied") open = t;
    else if ((event.kind === "report" || event.kind === "no-report") && open !== null) {
      windows.push([open, t + 60_000]);
      open = null;
    }
  }
  if (open !== null) windows.push([open, Date.now()]);
  const pushedByShepherd = (item: GitHubItem) => {
    if (item.sha === undefined) return false;
    if ([...shepherdShas].some((sha) => item.sha!.startsWith(sha))) return true;
    const t = Date.parse(item.at);
    return item.actor === viewer && windows.some(([from, to]) => t >= from && t <= to);
  };
  const rows: HistoryRow[] = [
    ...history.events.map((event) => ({
      at: event.at,
      source: "shepherd" as const,
      kind: event.kind,
      actor: null,
      text: event.text,
      url: null,
      threadId: event.threadId ?? null,
      byShepherd: true,
      nodeId: null,
      sha: event.shas?.[0] ?? null,
    })),
    ...history.github.items.map((item) => ({
      at: item.at,
      source: "github" as const,
      kind: item.kind,
      actor: item.actor || null,
      text: item.text,
      url: item.url ?? null,
      threadId: null,
      byShepherd: pushedByShepherd(item),
      nodeId: item.nodeId ?? null,
      sha: item.sha ?? null,
    })),
  ];
  return rows.sort((a, b) => b.at.localeCompare(a.at));
}

export function createHistory(bb: BbPluginApi) {
  let chain: Promise<unknown> = Promise.resolve();
  const key = (id: string) => `history:${id}`;

  async function read(id: string): Promise<History> {
    const stored = await bb.storage.kv.get<History>(key(id));
    return stored === undefined ? empty() : { ...empty(), ...stored };
  }

  function change(id: string, apply: (history: History) => boolean | void): Promise<void> {
    const next = chain.then(async () => {
      const history = await read(id);
      if (apply(history) === false) return;
      history.events = history.events.slice(-LIMIT);
      history.github.items = history.github.items.slice(-LIMIT);
      await bb.storage.kv.set(key(id), history);
      bb.realtime.publish(HISTORY_CHANGED, { id });
    });
    chain = next.catch((cause) => bb.log.warn(`history write failed: ${String(cause)}`));
    return next;
  }

  /** Appends a Shepherd event. A "blocked" equal to the last one is skipped. */
  function log(id: string, event: Omit<ShepherdEvent, "at"> & { at?: string }): Promise<void> {
    return change(id, (history) => {
      if (event.kind === "blocked") {
        const last = [...history.events].reverse().find((e) => e.kind === "blocked" || e.kind === "woke" || e.kind === "report");
        if (last?.kind === "blocked" && last.text === event.text) return false;
      }
      history.events.push({ ...event, at: event.at ?? new Date().toISOString() });
    }).catch(() => undefined);
  }

  /** Stores a fresh GitHub timeline for the PR. */
  function cacheGitHub(id: string, updatedAt: string, items: GitHubItem[]): Promise<void> {
    return change(id, (history) => {
      history.github = { updatedAt, fetchedAt: new Date().toISOString(), items };
    });
  }

  async function exists(id: string): Promise<boolean> {
    return (await bb.storage.kv.get(key(id))) !== undefined;
  }

  async function remove(id: string): Promise<void> {
    await bb.storage.kv.delete(key(id)).catch(() => undefined);
  }

  return { read, log, cacheGitHub, exists, remove };
}

export type HistoryStore = ReturnType<typeof createHistory>;
