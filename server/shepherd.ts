// server/shepherd.ts — the Shepherd engine: tracked PRs, polling, waking.
//
// What: keeps the list of shepherded PRs, polls GitHub for them, and starts
// or messages one shepherd thread per PR when something it can act on
// changes.
// Why: the user wants every PR they open watched without thinking about
// it, small problems fixed without them, and the rest brought to them in a
// conversation that already knows the PR.
// Design notes:
// - GitHub is the source of truth for PR state; conversations only register
//   PRs (agent tool, harvested links, explicit import). A GitHub scan never
//   adds PRs silently: it lists untracked ones for the user to pick.
// - Listed PRs start with shepherding off (`paused`); the user turns it on
//   per PR, which checks that PR at once.
// - The project is resolved again on every check (see core.resolveProject),
//   so a project added or mapped later is picked up without any trigger.
// - A wake is claimed (marked handled) inside the poll's write so two
//   overlapping polls cannot wake twice, and undone if the thread cannot be
//   started or messaged, so the next check retries it. Why it could not
//   start is kept in `blocked` until a start succeeds.
// - One shepherd thread per PR, in the PR's bb project, in a managed
//   worktree on the machine that holds the project, linked back to the
//   thread the PR came from.
// - All list writes go through `mutate`, which serializes them.
// Gotchas: the shepherd thread runs on the project's machine (a laptop may
// be asleep); a wake for an offline machine waits for the next check.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  describeWake,
  fingerprint,
  findPrLinks,
  normalize,
  parseRepoMap,
  prId,
  prUrl,
  resolveProject,
  shouldWake,
  statusOf,
  type Blocked,
  type Outcome,
  type ProjectChoice,
  type PrRef,
  type PrSnapshot,
  type Status,
  type TrackedPr,
} from "./core.ts";
import type { GitHub } from "./github.ts";
import { mergeHistory, parseTimeline, shasIn, type HistoryRow, type HistoryStore } from "./history.ts";
import { chatPrompt, firstPrompt, type PromptSettings } from "./prompt.ts";

export const CHANGED = "prs-changed";
const KEY = "prs";

export interface EngineSettings extends PromptSettings {
  providerId: string;
  model: string;
  harvestLinks: boolean;
  archiveOnMerge: boolean;
  repoProjects: string;
}

export interface PrView extends TrackedPr {
  status: Status;
  /** The status GitHub alone gives, shown for PRs with shepherding off. */
  githubStatus: Status;
  projectName: string | null;
}

/** A start that could not happen, with the reason the panel shows. */
class BlockedError extends Error {
  constructor(readonly blocked: Blocked) {
    super(blocked.message);
  }
}

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export function createShepherd(
  bb: BbPluginApi,
  github: GitHub,
  settings: () => Promise<EngineSettings>,
  history: HistoryStore,
) {
  let chain: Promise<unknown> = Promise.resolve();

  async function read(): Promise<TrackedPr[]> {
    return ((await bb.storage.kv.get<TrackedPr[]>(KEY)) ?? []).map(normalize);
  }

  /** Serialized read-modify-write of the whole list. */
  function mutate<T>(change: (prs: TrackedPr[]) => T | Promise<T>): Promise<T> {
    const next = chain.then(async () => {
      const prs = await read();
      const result = await change(prs);
      await bb.storage.kv.set(KEY, prs);
      bb.realtime.publish(CHANGED, { count: prs.length });
      return result;
    });
    chain = next.catch(() => undefined);
    return next;
  }

  const update = (id: string, change: (pr: TrackedPr) => void) =>
    mutate((prs) => {
      const pr = prs.find((candidate) => candidate.id === id);
      if (pr !== undefined) change(pr);
      return pr ?? null;
    });

  function blank(ref: PrRef, addedBy: TrackedPr["addedBy"]): TrackedPr {
    return {
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
      id: prId(ref),
      url: prUrl(ref),
      title: `${ref.owner}/${ref.repo}#${ref.number}`,
      addedAt: new Date().toISOString(),
      addedBy,
      projectId: null,
      resolvedProjectId: null,
      blocked: null,
      originThreadId: null,
      shepherdThreadId: null,
      // Shepherding starts off: the user turns it on per PR in the panel.
      paused: true,
      snapshot: null,
      checkedAt: null,
      error: null,
      handledFingerprint: null,
      seenCommentIds: [],
      outcome: null,
      outcomeFingerprint: null,
      outcomeNote: null,
      outcomeAt: null,
      workingSince: null,
      workingBy: null,
    };
  }

  /** Standard projects with their remotes, for resolving and for the picker. */
  async function projectChoices(): Promise<ProjectChoice[]> {
    const projects = await bb.sdk.projects.list();
    return projects
      .filter((project) => project.kind === "standard")
      .map((project) => ({ id: project.id, name: project.name, gitRemoteUrl: project.gitRemoteUrl }));
  }

  const noProject = (pr: TrackedPr): Blocked => ({
    kind: "project",
    message: `No bb project for ${pr.owner}/${pr.repo}${
      pr.snapshot !== null && pr.snapshot.headRepo.toLowerCase() !== `${pr.owner}/${pr.repo}`.toLowerCase()
        ? ` or ${pr.snapshot.headRepo}`
        : ""
    }. Pick one for this PR, map the repo in settings, or add the repo as a project.`,
  });

  async function views(): Promise<PrView[]> {
    const prs = await read();
    const names = new Map<string, string>();
    for (const project of await projectChoices().catch(() => [])) names.set(project.id, project.name);
    return prs.map((pr) => {
      const projectId = pr.resolvedProjectId ?? pr.projectId;
      return {
        ...pr,
        status: statusOf(pr),
        githubStatus: statusOf({ ...pr, paused: false }),
        projectName: projectId === null ? null : names.get(projectId) ?? null,
      };
    });
  }

  /** Adds a PR, or fills in where it came from when it is already tracked. */
  async function add(
    ref: PrRef,
    addedBy: TrackedPr["addedBy"],
    origin: { threadId: string | null; projectId: string | null } = { threadId: null, projectId: null },
  ): Promise<{ pr: TrackedPr; added: boolean }> {
    const result = await mutate(async (prs) => {
      const existing = prs.find((pr) => pr.id === prId(ref));
      if (existing !== undefined) {
        existing.originThreadId ??= origin.threadId;
        existing.projectId ??= origin.projectId;
        return { pr: existing, added: false };
      }
      const pr = blank(ref, addedBy);
      pr.originThreadId = origin.threadId;
      pr.projectId = origin.projectId;
      prs.push(pr);
      return { pr, added: true };
    });
    if (result.added) {
      const how = { tool: "by an agent", harvest: "from a link in a conversation", import: "from a GitHub scan", ui: "from the panel", cli: "from the CLI" }[addedBy];
      void history.log(result.pr.id, {
        kind: "listed",
        text: `Listed ${how}; shepherding off.`,
        ...(origin.threadId === null ? {} : { threadId: origin.threadId }),
      });
    }
    if (result.added) void refresh([result.pr.id]).catch((cause) => bb.log.warn(`first check failed: ${message(cause)}`));
    return result;
  }

  async function remove(id: string): Promise<boolean> {
    return mutate((prs) => {
      const index = prs.findIndex((pr) => pr.id === id);
      if (index === -1) return false;
      prs.splice(index, 1);
      return true;
    }).then(async (removed) => {
      if (removed) await history.remove(id);
      return removed;
    });
  }

  async function setPaused(id: string, paused: boolean): Promise<TrackedPr | null> {
    const before = (await read()).find((candidate) => candidate.id === id)?.paused;
    const pr = await update(id, (found) => {
      found.paused = paused;
    });
    if (pr !== null && before !== paused) {
      void history.log(id, { kind: paused ? "off" : "on", text: paused ? "Shepherding turned off." : "Shepherding turned on." });
    }
    // Turning shepherding on acts on the PR now, not at the next poll.
    if (pr !== null && !paused) void refresh([id]).catch((cause) => bb.log.warn(`check after turning on failed: ${message(cause)}`));
    return pr;
  }

  /** Picks the PR's project by hand; null goes back to automatic matching. */
  async function setProject(id: string, projectId: string | null): Promise<TrackedPr | null> {
    if (projectId !== null && !(await projectChoices()).some((project) => project.id === projectId)) {
      throw new Error(`No bb project ${projectId}.`);
    }
    const pr = await update(id, (found) => {
      found.projectId = projectId;
      if (found.blocked?.kind === "project") found.blocked = null;
    });
    if (pr !== null) {
      const name = projectId === null ? null : (await projectChoices()).find((project) => project.id === projectId)?.name;
      void history.log(id, { kind: "project", text: name ? `Project set to ${name}.` : "Project set to match automatically." });
      void refresh([id]).catch((cause) => bb.log.warn(`check after picking a project failed: ${message(cause)}`));
    }
    return pr;
  }

  async function hostOnline(hostId: string): Promise<{ online: boolean; name: string }> {
    const host = await bb.sdk.hosts.get({ hostId }).catch(() => null);
    return { online: host?.status === "connected", name: host?.name ?? hostId };
  }

  const offline = (name: string): Blocked => ({
    kind: "machine",
    message: `${name} is offline. The shepherd starts at the first check after it is back.`,
  });

  /**
   * Messages the PR's shepherd thread, or starts one. Throws BlockedError
   * when it cannot (no project, machine offline).
   */
  async function ensureThread(pr: TrackedPr, prompt: string): Promise<string> {
    if (pr.shepherdThreadId !== null) {
      const thread = await bb.sdk.threads.get({ threadId: pr.shepherdThreadId }).catch(() => null);
      if (thread !== null && thread.archivedAt === null) {
        if (thread.environmentId !== null) {
          const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId }).catch(() => null);
          if (environment !== null) {
            const host = await hostOnline(environment.hostId);
            if (!host.online) throw new BlockedError(offline(host.name));
          }
        }
        await bb.sdk.threads.send({
          threadId: thread.id,
          mode: "auto",
          input: [{ type: "text", text: prompt, mentions: [] }],
        });
        return thread.id;
      }
    }
    const s = await settings();
    const project = resolveProject(pr, await projectChoices(), parseRepoMap(s.repoProjects));
    if (project === null) throw new BlockedError(noProject(pr));
    const full = await bb.sdk.projects.get({ projectId: project.id });
    const hostId = full.sources.find((source) => source.isDefault)?.hostId ?? full.sources[0]?.hostId;
    if (hostId === undefined) {
      throw new BlockedError({ kind: "project", message: `Project ${project.name} has no folder on any machine.` });
    }
    const host = await hostOnline(hostId);
    if (!host.online) throw new BlockedError(offline(host.name));
    const thread = await bb.sdk.threads.spawn({
      projectId: project.id,
      environment: {
        type: "host",
        hostId,
        workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
      },
      title: `🐕 ${pr.repo}#${pr.number}: ${pr.title}`.slice(0, 120),
      prompt,
      ...(s.providerId.trim() === "" ? {} : { providerId: s.providerId.trim() }),
      ...(s.model.trim() === "" ? {} : { model: s.model.trim() }),
      pluginMetadata: { shepherdPr: pr.id },
    });
    await update(pr.id, (stored) => {
      stored.shepherdThreadId = thread.id;
      stored.resolvedProjectId = project.id;
    });
    return thread.id;
  }

  interface Wake {
    pr: TrackedPr;
    snapshot: PrSnapshot;
    reasons: string[];
    /** What the claim replaced, restored when the wake cannot start. */
    undo: Pick<TrackedPr, "handledFingerprint" | "seenCommentIds" | "outcome" | "outcomeNote">;
  }

  /** Starts or messages the shepherd for a claimed wake; undoes the claim on failure. */
  async function wake({ pr, snapshot, reasons, undo }: Wake): Promise<boolean> {
    try {
      const threadId = await ensureThread(pr, firstPrompt(pr, snapshot, reasons, await settings()));
      await update(pr.id, (stored) => {
        stored.blocked = null;
      });
      void history.log(pr.id, { kind: "woke", text: `Shepherd woken: ${reasons.join(" ")}`, threadId });
      return true;
    } catch (cause) {
      const blocked = cause instanceof BlockedError ? cause.blocked : { kind: "start" as const, message: message(cause) };
      await update(pr.id, (stored) => {
        Object.assign(stored, undo);
        stored.workingSince = null;
        stored.workingBy = null;
        stored.blocked = blocked;
      });
      void history.log(pr.id, { kind: "blocked", text: `Could not start: ${blocked.message}` });
      return false;
    }
  }

  /** Polls GitHub for the given PRs (all open ones by default) and wakes shepherds. */
  async function refresh(ids?: string[]): Promise<{ checked: number; woken: number }> {
    const all = await read();
    const targets = all.filter((pr) =>
      ids === undefined ? pr.snapshot === null || pr.snapshot.state === "OPEN" : ids.includes(pr.id),
    );
    const results = await github.fetch(targets);
    const s = await settings();
    const projects = await projectChoices().catch(() => null);
    const repoMap = parseRepoMap(s.repoProjects);
    const toWake: Wake[] = [];
    const toArchive: string[] = [];
    const logs: Array<[string, Parameters<HistoryStore["log"]>[1]]> = [];
    await mutate(async (prs) => {
      for (const pr of prs) {
        const result = results.get(pr.id);
        if (result === undefined) continue;
        pr.checkedAt = new Date().toISOString();
        if (result instanceof Error) {
          pr.error = result.message;
          continue;
        }
        pr.error = null;
        // Comments already there when the Shepherd first sees a PR are history,
        // not news: only later ones wake the shepherd.
        if (pr.snapshot === null) pr.seenCommentIds = [...result.otherCommentIds];
        if (pr.snapshot?.state === "OPEN" && result.state !== "OPEN") {
          logs.push([pr.id, { kind: "done", text: result.state === "MERGED" ? "PR merged." : "PR closed." }]);
        }
        pr.snapshot = result;
        pr.title = result.title;
        if (projects !== null) {
          const project = resolveProject(pr, projects, repoMap);
          pr.resolvedProjectId = project?.id ?? null;
          if (project === null) {
            pr.blocked = noProject(pr);
            if (!pr.paused && fingerprint(pr, result) !== null) {
              logs.push([pr.id, { kind: "blocked", text: `Could not start: ${pr.blocked.message}` }]);
            }
          }
          else if (pr.blocked?.kind === "project") pr.blocked = null;
        }
        // A shepherd that stopped without reporting (crash, missed event).
        if (pr.workingSince !== null && pr.shepherdThreadId !== null) {
          const thread = await bb.sdk.threads.get({ threadId: pr.shepherdThreadId }).catch(() => null);
          if (thread === null || thread.status === "idle" || thread.status === "error") {
            pr.workingSince = null;
            pr.workingBy = null;
          }
        }
        if (result.state !== "OPEN") {
          pr.workingSince = null;
          pr.workingBy = null;
          if (s.archiveOnMerge && pr.shepherdThreadId !== null) toArchive.push(pr.shepherdThreadId);
          continue;
        }
        const print = shouldWake(pr, result);
        if (print === null) continue;
        // Without a project the start would fail; the reason is already shown.
        if (pr.blocked?.kind === "project" && pr.shepherdThreadId === null) continue;
        const undo = {
          handledFingerprint: pr.handledFingerprint,
          seenCommentIds: pr.seenCommentIds,
          outcome: pr.outcome,
          outcomeNote: pr.outcomeNote,
        };
        const reasons = describeWake(pr, result);
        pr.handledFingerprint = print;
        pr.seenCommentIds = [...result.otherCommentIds];
        pr.workingSince = new Date().toISOString();
        pr.workingBy = "shepherd";
        pr.outcome = null;
        pr.outcomeNote = null;
        toWake.push({ pr: { ...pr }, snapshot: result, reasons, undo });
      }
    });
    for (const threadId of toArchive) {
      await bb.sdk.threads.archive({ threadId }).catch(() => undefined);
    }
    for (const [id, event] of logs) void history.log(id, event);
    let woken = 0;
    for (const claimed of toWake) if (await wake(claimed)) woken += 1;
    await refreshTimelines(targets.map((pr) => pr.id)).catch((cause) => bb.log.warn(`timeline refresh failed: ${message(cause)}`));
    return { checked: results.size, woken };
  }

  /** Records what a shepherd thread reported about its PR. */
  async function report(threadId: string, outcome: Outcome, note: string, actions: string[] = []): Promise<TrackedPr | null> {
    const pr = await mutate((prs) => {
      const pr = prs.find((candidate) => candidate.shepherdThreadId === threadId);
      if (pr === undefined) return null;
      pr.outcome = outcome;
      pr.outcomeNote = note.trim() === "" ? null : note.trim().slice(0, 2000);
      pr.outcomeAt = new Date().toISOString();
      pr.outcomeFingerprint = pr.handledFingerprint;
      pr.workingSince = null;
      pr.workingBy = null;
      return pr;
    });
    if (pr !== null) {
      for (const action of actions) {
        void history.log(pr.id, { kind: "action", text: action, threadId, shas: shasIn(action) });
      }
      const label = { fixed: "Fixed", "needs-you": "Needs you", "nothing-to-do": "Nothing to do" }[outcome];
      void history.log(pr.id, { kind: "report", text: `${label}${note.trim() ? `: ${note.trim()}` : "."}`, threadId, shas: shasIn(note) });
    }
    return pr;
  }

  /**
   * A shepherd thread started a turn the Shepherd did not send: the user
   * replied there. Their reply answers a pending "needs you".
   */
  async function turnStarted(threadId: string): Promise<void> {
    await mutate((prs) => {
      const pr = prs.find((candidate) => candidate.shepherdThreadId === threadId);
      if (pr === undefined || pr.workingSince !== null) return;
      pr.workingSince = new Date().toISOString();
      pr.workingBy = "user";
      pr.outcome = null;
      pr.outcomeNote = null;
      void history.log(pr.id, { kind: "replied", text: "You replied in the shepherd thread.", threadId });
    });
  }

  /**
   * A shepherd turn ended. A turn the Shepherd started that did not report
   * needs the user; a turn the user started that did not report was just a
   * conversation.
   */
  async function turnEnded(threadId: string, failed: boolean): Promise<void> {
    await mutate((prs) => {
      const pr = prs.find((candidate) => candidate.shepherdThreadId === threadId);
      if (pr === undefined || pr.workingSince === null) return;
      const by = pr.workingBy;
      pr.workingSince = null;
      pr.workingBy = null;
      if (by === "user" && !failed) return;
      pr.outcome = "needs-you";
      pr.outcomeFingerprint = pr.handledFingerprint;
      pr.outcomeNote = failed ? "The shepherd's turn failed." : "The shepherd stopped without reporting.";
      pr.outcomeAt = new Date().toISOString();
      void history.log(pr.id, { kind: "no-report", text: pr.outcomeNote, threadId });
    });
  }

  async function isShepherdThread(threadId: string): Promise<boolean> {
    return (await read()).some((pr) => pr.shepherdThreadId === threadId);
  }

  /**
   * Refetches the GitHub timeline of PRs whose `updatedAt` moved since it
   * was cached, and seeds a history for PRs listed before history existed.
   */
  async function refreshTimelines(ids: string[], force = false): Promise<void> {
    const prs = (await read()).filter((pr) => ids.includes(pr.id) && pr.snapshot !== null);
    const stale: TrackedPr[] = [];
    for (const pr of prs) {
      if (!(await history.exists(pr.id))) await seed(pr);
      const cached = await history.read(pr.id);
      if (force || cached.github.updatedAt !== pr.snapshot!.updatedAt) stale.push(pr);
    }
    if (stale.length === 0) return;
    const fetched = await github.timelines(stale);
    for (const pr of stale) {
      const nodes = fetched.get(pr.id);
      if (nodes === undefined || nodes instanceof Error) continue;
      await history.cacheGitHub(pr.id, pr.snapshot!.updatedAt, parseTimeline(nodes, pr.url));
    }
  }

  /** What is known about a PR from before history was kept. */
  async function seed(pr: TrackedPr): Promise<void> {
    await history.log(pr.id, { at: pr.addedAt, kind: "listed", text: "Listed." });
    if (pr.outcome !== null && pr.outcomeAt !== null) {
      const label = { fixed: "Fixed", "needs-you": "Needs you", "nothing-to-do": "Nothing to do" }[pr.outcome];
      await history.log(pr.id, {
        at: pr.outcomeAt,
        kind: "report",
        text: `${label}${pr.outcomeNote ? `: ${pr.outcomeNote}` : "."}`,
        shas: shasIn(pr.outcomeNote ?? ""),
        ...(pr.shepherdThreadId === null ? {} : { threadId: pr.shepherdThreadId }),
      });
    }
  }

  /** The PR's history for the panel, refreshing a stale GitHub cache first. */
  async function historyRows(id: string): Promise<HistoryRow[]> {
    await refreshTimelines([id]).catch((cause) => bb.log.warn(`timeline refresh failed: ${message(cause)}`));
    const viewer = await github.viewer().catch(() => null);
    return mergeHistory(await history.read(id), viewer);
  }

  /** Adds PRs the user authored that a thread linked in its last reply. */
  async function harvest(threadId: string, projectId: string, text: string | null): Promise<void> {
    if (text === null || !(await settings()).harvestLinks) return;
    const links = findPrLinks(text);
    if (links.length === 0 || (await isShepherdThread(threadId))) return;
    const tracked = new Set((await read()).map((pr) => pr.id));
    const fresh = links.filter((ref) => !tracked.has(prId(ref)));
    if (fresh.length === 0) return;
    const me = await github.viewer();
    const snapshots = await github.fetch(fresh);
    for (const ref of fresh) {
      const snapshot = snapshots.get(prId(ref));
      if (snapshot === undefined || snapshot instanceof Error) continue;
      if (snapshot.author !== me || snapshot.state !== "OPEN") continue;
      await add(ref, "harvest", { threadId, projectId });
    }
  }

  /** The user's open PRs on GitHub that the Shepherd does not track yet. */
  async function untracked() {
    const tracked = new Set((await read()).map((pr) => pr.id));
    return (await github.myOpenPrs()).filter((pr) => !tracked.has(prId(pr)));
  }

  /** Opens (or reuses) the PR's shepherd thread for a conversation with the user. */
  async function openChat(id: string): Promise<string> {
    const pr = (await read()).find((candidate) => candidate.id === id);
    if (pr === undefined) throw new Error(`Shepherd does not track ${id}.`);
    if (pr.shepherdThreadId !== null) {
      const thread = await bb.sdk.threads.get({ threadId: pr.shepherdThreadId }).catch(() => null);
      if (thread !== null && thread.archivedAt === null) return thread.id;
    }
    return ensureThread(pr, chatPrompt(pr));
  }

  async function find(input: string): Promise<TrackedPr | null> {
    const prs = await read();
    const needle = input.trim().toLowerCase();
    return prs.find((pr) => pr.id === needle || pr.url.toLowerCase() === needle) ?? null;
  }

  return {
    read,
    views,
    projectChoices,
    add,
    remove,
    setPaused,
    setProject,
    refresh,
    report,
    turnStarted,
    historyRows,
    turnEnded,
    harvest,
    untracked,
    openChat,
    find,
    isShepherdThread,
  };
}

export type Shepherd = ReturnType<typeof createShepherd>;
