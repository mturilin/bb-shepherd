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
  needsAssessment,
  questionIn,
  signature,
  findPrLinks,
  normalize,
  parseRepoMap,
  prId,
  prUrl,
  resolveProject,
  statusOf,
  type Blocked,
  type Outcome,
  type PendingReport,
  type ProjectChoice,
  type PrRef,
  type PrSnapshot,
  type Status,
  type TrackedPr,
} from "./core.ts";
import type { GitHub } from "./github.ts";
import { mergeHistory, parseTimeline, shasIn, type HistoryRow, type HistoryStore } from "./history.ts";
import { chatPrompt, firstPrompt, type PromptSettings } from "./prompt.ts";
import { snapshotChanges, triage, triagePrompt, type TriageResult } from "./triage.ts";

export const CHANGED = "prs-changed";
/** bb thread statuses that mean a turn is running. */
const BUSY: ReadonlySet<string> = new Set(["active", "starting", "pending", "stopping"]);
const KEY = "prs";

export interface EngineSettings extends PromptSettings {
  providerId: string;
  model: string;
  harvestLinks: boolean;
  archiveOnMerge: boolean;
  repoProjects: string;
  /** Which shepherd threads appear in bb's main thread list. */
  sidebarThreads: "never" | "needs-you" | "always";
  triageCommand: string;
  triageModel: string;
}

export interface PrView extends TrackedPr {
  status: Status;
  /** The status GitHub alone gives, shown for PRs with shepherding off. */
  githubStatus: Status;
  projectName: string | null;
}

/** A start that could not happen, with the reason the panel shows. */
class BlockedError extends Error {
  readonly blocked: Blocked;
  constructor(blocked: Blocked) {
    super(blocked.message);
    this.blocked = blocked;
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
      scheduleVisibilitySync();
      return result;
    });
    chain = next.catch(() => undefined);
    return next;
  }

  /**
   * Shows a shepherd thread in bb's main thread list only when the setting
   * says so: by default while it needs the user or the user is talking in
   * it. Hidden threads stay reachable from the Shepherd page and links.
   */
  function wantsVisible(pr: TrackedPr, mode: EngineSettings["sidebarThreads"]): boolean {
    if (mode === "always") return true;
    if (mode === "never") return false;
    return statusOf(pr) === "needs-you" || pr.workingBy === "user";
  }

  let syncTimer: ReturnType<typeof setTimeout> | null = null;
  let syncing = false;
  function scheduleVisibilitySync(): void {
    if (syncTimer !== null) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      void syncVisibility().catch((cause) => bb.log.warn(`visibility sync failed: ${message(cause)}`));
    }, 500);
  }
  bb.onDispose(() => {
    if (syncTimer !== null) clearTimeout(syncTimer);
  });

  async function syncVisibility(): Promise<void> {
    if (syncing) return scheduleVisibilitySync();
    syncing = true;
    try {
      const mode = (await settings()).sidebarThreads;
      for (const pr of await read()) {
        if (pr.shepherdThreadId === null) continue;
        const thread = await bb.sdk.threads.get({ threadId: pr.shepherdThreadId }).catch(() => null);
        if (thread === null || thread.archivedAt !== null) continue;
        const visibility = wantsVisible(pr, mode) ? "visible" : "hidden";
        if (thread.visibility !== visibility) {
          await bb.sdk.threads.update({ threadId: thread.id, visibility }).catch((cause) =>
            bb.log.warn(`could not set ${thread.id} ${visibility}: ${message(cause)}`),
          );
        }
      }
    } finally {
      syncing = false;
    }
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
      originProjectId: null,
      seenAt: addedBy === "tool" || addedBy === "harvest" ? null : new Date().toISOString(),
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
      waitingChecks: [],
      pendingReport: null,
      assessedSignature: null,
      baseline: null,
      assessedAt: null,
      rebaseline: null,
      triageError: null,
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

  /** Shepherd threads bb says are running a turn right now. */
  async function busyThreads(prs: TrackedPr[]): Promise<Set<string>> {
    const busy = new Set<string>();
    await Promise.all(
      prs.map(async (pr) => {
        if (pr.shepherdThreadId === null) return;
        const thread = await bb.sdk.threads.get({ threadId: pr.shepherdThreadId }).catch(() => null);
        if (thread !== null && thread.archivedAt === null && BUSY.has(thread.status)) busy.add(pr.id);
      }),
    );
    return busy;
  }

  async function views(): Promise<PrView[]> {
    const prs = await read();
    const names = new Map<string, string>();
    for (const project of await projectChoices().catch(() => [])) names.set(project.id, project.name);
    const busy = await busyThreads(prs);
    return prs.map((pr) => {
      const projectId = pr.resolvedProjectId ?? pr.projectId;
      return {
        ...pr,
        // What bb says the thread is doing wins over the Shepherd's own
        // bookkeeping: a running shepherd is at work, whatever it reported.
        status: busy.has(pr.id) ? "working" : statusOf(pr),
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
        existing.originProjectId ??= origin.projectId;
        return { pr: existing, added: false };
      }
      const pr = blank(ref, addedBy);
      pr.originThreadId = origin.threadId;
      pr.originProjectId = origin.projectId;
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
      found.seenAt ??= new Date().toISOString();
    });
    if (pr !== null && before !== paused) {
      void history.log(id, { kind: paused ? "off" : "on", text: paused ? "Shepherding turned off." : "Shepherding turned on." });
    }
    // Turning shepherding on acts on the PR now, not at the next poll.
    if (pr !== null && !paused) void refresh([id]).catch((cause) => bb.log.warn(`check after turning on failed: ${message(cause)}`));
    return pr;
  }

  /** The user opened the PR: it is no longer "New". */
  async function markSeen(id: string): Promise<void> {
    const pr = (await read()).find((candidate) => candidate.id === id);
    if (pr === undefined || pr.seenAt !== null) return;
    await update(id, (found) => {
      found.seenAt ??= new Date().toISOString();
    });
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

  const offline = (name: string, hostId: string): Blocked => ({
    kind: "machine",
    message: `${name} is offline. The shepherd starts within a minute of it coming back.`,
    hostId,
  });

  /**
   * Messages the PR's shepherd thread, or starts one. Throws BlockedError
   * when it cannot (no project, machine offline).
   */
  async function ensureThread(pr: TrackedPr, prompt: string): Promise<string> {
    const s = await settings();
    const wantedProvider = s.providerId.trim();
    const wantedModel = s.model.trim();
    let retiredThreadId: string | null = null;
    if (pr.shepherdThreadId !== null) {
      const thread = await bb.sdk.threads.get({ threadId: pr.shepherdThreadId }).catch(() => null);
      if (thread !== null && thread.archivedAt === null) {
        if (wantedProvider !== "" && thread.providerId !== wantedProvider) {
          // WHY: BB cannot switch a thread's provider in place; spawn a fresh
          // thread on the configured provider and archive the old one only
          // after the new thread succeeds.
          retiredThreadId = thread.id;
        } else {
          if (thread.environmentId !== null) {
            const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId }).catch(() => null);
            if (environment !== null) {
              const host = await hostOnline(environment.hostId);
              if (!host.online) throw new BlockedError(offline(host.name, environment.hostId));
            }
          }
          if (wantedModel !== "") {
            await bb.sdk.threads.update({ threadId: thread.id, model: wantedModel }).catch((cause) =>
              bb.log.warn(`could not update model on ${thread.id}: ${message(cause)}`),
            );
          }
          await bb.sdk.threads.send({
            threadId: thread.id,
            mode: "auto",
            input: [{ type: "text", text: prompt, mentions: [] }],
          });
          return thread.id;
        }
      }
    }
    const project = resolveProject(pr, await projectChoices(), parseRepoMap(s.repoProjects));
    if (project === null) throw new BlockedError(noProject(pr));
    const full = await bb.sdk.projects.get({ projectId: project.id });
    const hostId = full.sources.find((source) => source.isDefault)?.hostId ?? full.sources[0]?.hostId;
    if (hostId === undefined) {
      throw new BlockedError({ kind: "project", message: `Project ${project.name} has no folder on any machine.` });
    }
    const host = await hostOnline(hostId);
    if (!host.online) throw new BlockedError(offline(host.name, hostId));
    const thread = await bb.sdk.threads.spawn({
      projectId: project.id,
      environment: {
        type: "host",
        hostId,
        workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
      },
      title: `🐕 ${pr.repo}#${pr.number}: ${pr.title}`.slice(0, 120),
      prompt,
      // A new shepherd thread is working, not asking: listed only if the
      // user wants every shepherd thread in the main list.
      visibility: s.sidebarThreads === "always" ? "visible" : "hidden",
      ...(wantedProvider === "" ? {} : { providerId: wantedProvider }),
      ...(wantedModel === "" ? {} : { model: wantedModel }),
      pluginMetadata: { shepherdPr: pr.id },
    });
    await update(pr.id, (stored) => {
      stored.shepherdThreadId = thread.id;
      stored.resolvedProjectId = project.id;
    });
    if (retiredThreadId !== null) {
      await bb.sdk.threads.archive({ threadId: retiredThreadId }).catch((cause) =>
        bb.log.warn(`could not archive superseded thread ${retiredThreadId}: ${message(cause)}`),
      );
    }
    return thread.id;
  }

  interface Wake {
    pr: TrackedPr;
    snapshot: PrSnapshot;
    reasons: string[];
    /** What the claim replaced, restored when the wake cannot start. */
    undo: Pick<TrackedPr, "assessedSignature" | "outcome" | "outcomeNote">;
  }

  /** Marks a PR as being worked on by its shepherd; returns what to undo. */
  function claim(pr: TrackedPr): Wake["undo"] {
    const undo = { assessedSignature: pr.assessedSignature, outcome: pr.outcome, outcomeNote: pr.outcomeNote };
    pr.workingSince = new Date().toISOString();
    pr.workingBy = "shepherd";
    pr.outcome = null;
    pr.outcomeNote = null;
    return undo;
  }

  /** Starts or messages the shepherd for a claimed wake; undoes the claim on failure. */
  async function wake({ pr, snapshot, reasons, undo }: Wake): Promise<boolean> {
    try {
      const threadId = await ensureThread(pr, firstPrompt(pr, snapshot, reasons, await settings()));
      await update(pr.id, (stored) => {
        stored.blocked = null;
      });
      void history.log(pr.id, { kind: "woke", text: `Shepherd woken: ${reasons[0] ?? "re-assess the PR"}`, threadId });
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

  /** PRs being triaged right now, so overlapping checks do not triage twice. */
  const triaging = new Set<string>();

  /**
   * Asks the triage model about one changed PR. Quiet answers become the
   * PR's state; an escalation wakes the shepherd with what changed.
   */
  async function assess(id: string): Promise<"quiet" | "woken" | "skipped"> {
    if (triaging.has(id)) return "skipped";
    triaging.add(id);
    try {
      const pr = (await read()).find((candidate) => candidate.id === id);
      if (pr === undefined || pr.snapshot === null || !needsAssessment(pr, pr.snapshot)) return "skipped";
      const snapshot = pr.snapshot;
      const changes = snapshotChanges(pr.baseline, snapshot);
      const since = pr.assessedAt;
      const cached = await history.read(id);
      const items = cached.github.items.filter((item) => (since === null ? true : item.at > since)).slice(-25);
      const s = await settings();
      let result: TriageResult;
      try {
        result = await triage(s.triageCommand, s.triageModel, triagePrompt(pr, snapshot, changes, items));
      } catch (cause) {
        bb.log.warn(`triage of ${id} failed: ${message(cause)}`);
        await update(id, (stored) => {
          stored.triageError = message(cause).slice(0, 300);
        });
        return "skipped";
      }
      if (result.decision !== "escalate") {
        const outcome: Outcome = result.decision === "waiting" ? "waiting" : "nothing-to-do";
        let changed = false;
        await update(id, (stored) => {
          // Only if nothing moved while the model was thinking.
          if (stored.snapshot === null || signature(stored.snapshot) !== signature(snapshot)) return;
          changed = stored.outcome !== outcome || stored.outcomeNote !== result.note;
          stored.outcome = outcome;
          stored.outcomeNote = result.note || null;
          stored.outcomeAt = new Date().toISOString();
          stored.assessedSignature = signature(snapshot);
          stored.baseline = snapshot;
          stored.assessedAt = new Date().toISOString();
          stored.triageError = null;
        });
        if (changed) {
          void history.log(id, { kind: "report", text: `Triage: ${LABEL[outcome]}${result.note ? `: ${result.note}` : "."}` });
        }
        return "quiet";
      }
      const claimed = await mutate((prs) => {
        const stored = prs.find((candidate) => candidate.id === id);
        if (stored === undefined || stored.workingSince !== null || stored.paused) return null;
        stored.triageError = null;
        return { pr: { ...stored }, undo: claim(stored) };
      });
      if (claimed === null) return "skipped";
      const reasons = [
        result.summary || result.note || "Something changed on this PR.",
        ...changes,
        ...items.map((item) => `${item.actor || "someone"} ${item.kind}: ${item.text}`).slice(-10),
        ...describeWake(snapshot),
      ];
      void history.log(id, { kind: "report", text: `Triage: escalated${result.note ? `: ${result.note}` : "."}` });
      return (await wake({ pr: claimed.pr, snapshot, reasons, undo: claimed.undo })) ? "woken" : "skipped";
    } finally {
      triaging.delete(id);
    }
  }

  /**
   * After a shepherd turn, the PR's state is the new baseline, unless
   * someone else acted during the turn; then it is triaged instead.
   */
  async function takeBaseline(id: string, viewer: string | null): Promise<void> {
    const pr = (await read()).find((candidate) => candidate.id === id);
    if (pr === undefined || pr.snapshot === null || pr.rebaseline === null) return;
    const turnStart = pr.rebaseline;
    const cached = await history.read(id);
    const others = cached.github.items.some((item) => item.at > turnStart && item.actor !== viewer);
    const snapshot = pr.snapshot;
    await update(id, (stored) => {
      stored.rebaseline = null;
      if (others || stored.snapshot === null || signature(stored.snapshot) !== signature(snapshot)) return;
      stored.assessedSignature = signature(snapshot);
      stored.baseline = snapshot;
    });
  }

  /** Polls GitHub for the given PRs (all open ones by default), triages changes, wakes shepherds. */
  async function refresh(ids?: string[]): Promise<{ checked: number; woken: number }> {
    const all = await read();
    const targets = all.filter((pr) =>
      ids === undefined ? pr.snapshot === null || pr.snapshot.state === "OPEN" : ids.includes(pr.id),
    );
    const results = await github.fetch(targets);
    const s = await settings();
    const projects = await projectChoices().catch(() => null);
    const repoMap = parseRepoMap(s.repoProjects);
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
        if (pr.snapshot?.state === "OPEN" && result.state !== "OPEN") {
          logs.push([pr.id, { kind: "done", text: result.state === "MERGED" ? "PR merged." : "PR closed." }]);
        }
        pr.snapshot = result;
        pr.title = result.title;
        if (projects !== null) {
          const project = resolveProject(pr, projects, repoMap);
          pr.resolvedProjectId = project?.id ?? null;
          if (project === null && pr.shepherdThreadId === null) pr.blocked = noProject(pr);
          else if (pr.blocked?.kind === "project") pr.blocked = null;
        }
        // A shepherd that stopped without its idle event reaching us.
        if (pr.workingSince !== null && pr.shepherdThreadId !== null) {
          const thread = await bb.sdk.threads.get({ threadId: pr.shepherdThreadId }).catch(() => null);
          if (thread === null || !BUSY.has(thread.status)) {
            for (const event of settle(pr, pr.shepherdThreadId, null, thread?.status === "error")) logs.push([pr.id, event]);
          }
        }
        if (result.state !== "OPEN") {
          pr.workingSince = null;
          pr.workingBy = null;
          if (s.archiveOnMerge && pr.shepherdThreadId !== null) toArchive.push(pr.shepherdThreadId);
        }
      }
    });
    for (const threadId of toArchive) {
      await bb.sdk.threads.archive({ threadId }).catch(() => undefined);
    }
    for (const [id, event] of logs) void history.log(id, event);
    const ids2 = targets.map((pr) => pr.id);
    await refreshTimelines(ids2).catch((cause) => bb.log.warn(`timeline refresh failed: ${message(cause)}`));
    const viewer = await github.viewer().catch(() => null);
    for (const id of ids2) await takeBaseline(id, viewer);
    let woken = 0;
    for (const pr of await read()) {
      if (!ids2.includes(pr.id) || pr.snapshot === null || !needsAssessment(pr, pr.snapshot)) continue;
      // Without a project an escalation could not start; the reason is shown.
      if (pr.blocked?.kind === "project") continue;
      if ((await assess(pr.id)) === "woken") woken += 1;
    }
    return { checked: results.size, woken };
  }

  const LABEL: Record<Outcome, string> = {
    fixed: "Fixed",
    "needs-you": "Needs you",
    "nothing-to-do": "Nothing to do",
    waiting: "Waiting on others",
  };

  /**
   * Applies a turn's report (or its absence) to the PR when the turn ends.
   * A final reply that ends with a question makes it "needs you" whatever
   * was reported. Returns history entries to log once the write is done.
   */
  function settle(
    pr: TrackedPr,
    threadId: string,
    finalText: string | null,
    failed: boolean,
  ): Array<Parameters<HistoryStore["log"]>[1]> {
    const logs: Array<Parameters<HistoryStore["log"]>[1]> = [];
    const by = pr.workingBy;
    const turnStart = pr.workingSince;
    const reported = pr.pendingReport;
    pr.pendingReport = null;
    pr.workingSince = null;
    pr.workingBy = null;
    const question = questionIn(finalText);
    let outcome: Outcome | null = reported?.outcome ?? null;
    let note = reported?.note.trim() ?? "";
    if (failed) {
      outcome = "needs-you";
      note = "The shepherd's turn failed.";
    } else if (question !== null && outcome !== "needs-you") {
      note = note ? `${question} (${note})` : question;
      outcome = "needs-you";
    } else if (outcome === null) {
      // A conversation the user started needs no report; a wake does.
      if (by !== "shepherd") return logs;
      outcome = "needs-you";
      note = "The shepherd stopped without reporting.";
    }
    for (const action of reported?.actions ?? []) {
      logs.push({ kind: "action", text: action, threadId, shas: shasIn(action) });
    }
    pr.outcome = outcome;
    pr.outcomeNote = note === "" ? null : note.slice(0, 2000);
    pr.outcomeAt = new Date().toISOString();
    // The shepherd assessed the PR; its own pushes and comments are not news.
    pr.rebaseline = turnStart ?? new Date().toISOString();
    pr.assessedAt = pr.outcomeAt;
    const checks = "";
    logs.push({
      kind: reported === null && !failed && question === null ? "no-report" : "report",
      text: `${LABEL[outcome]}${checks}${note ? `: ${note}` : "."}`,
      threadId,
      shas: shasIn(note),
    });
    return logs;
  }

  /**
   * Records what a shepherd thread reported. It takes effect when the turn
   * ends (the last report of a turn wins), or at once if the thread is
   * already idle.
   */
  async function report(
    threadId: string,
    outcome: Outcome,
    note: string,
    actions: string[] = [],
    waitingFor: string[] = [],
  ): Promise<TrackedPr | null> {
    const pending: PendingReport = { outcome, note, actions, waitingFor, at: new Date().toISOString() };
    const pr = await mutate((prs) => {
      const pr = prs.find((candidate) => candidate.shepherdThreadId === threadId);
      if (pr === undefined) return null;
      pr.pendingReport = pending;
      return pr;
    });
    if (pr === null) return null;
    const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
    if (thread !== null && !BUSY.has(thread.status)) await turnEnded(threadId, false, null);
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

  /** A shepherd turn ended: its report (or the lack of one) takes effect. */
  async function turnEnded(threadId: string, failed: boolean, finalText: string | null = null): Promise<void> {
    const result = await mutate((prs) => {
      const pr = prs.find((candidate) => candidate.shepherdThreadId === threadId);
      if (pr === undefined || (pr.workingSince === null && pr.pendingReport === null)) return null;
      return { id: pr.id, logs: settle(pr, threadId, finalText, failed) };
    });
    if (result !== null) {
      for (const event of result.logs) void history.log(result.id, event);
      // Take the fresh baseline now rather than at the next check.
      void refresh([result.id]).catch((cause) => bb.log.warn(`check after a shepherd turn failed: ${message(cause)}`));
    }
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
      const label = { fixed: "Fixed", "needs-you": "Needs you", "nothing-to-do": "Nothing to do", waiting: "Waiting on others" }[pr.outcome];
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
    // Items cached before node ids were stored cannot be expanded: refetch once.
    const stale = (await history.read(id)).github.items.some((item) => (item.kind === "comment" || item.kind === "review") && !item.nodeId);
    await refreshTimelines([id], stale).catch((cause) => bb.log.warn(`timeline refresh failed: ${message(cause)}`));
    const viewer = await github.viewer().catch(() => null);
    return mergeHistory(await history.read(id), viewer);
  }

  /**
   * PRs waiting only for an offline machine: checks those machines (no
   * GitHub call) and re-runs the PRs whose machine is back.
   */
  async function retryOffline(): Promise<number> {
    const waiting = (await read()).filter((pr) => !pr.paused && pr.blocked?.kind === "machine" && pr.blocked.hostId);
    const back: string[] = [];
    const seen = new Map<string, boolean>();
    for (const pr of waiting) {
      const hostId = pr.blocked!.hostId!;
      if (!seen.has(hostId)) seen.set(hostId, (await hostOnline(hostId)).online);
      if (seen.get(hostId)) back.push(pr.id);
    }
    if (back.length > 0) await refresh(back);
    return back.length;
  }

  /**
   * Asks the PR's shepherd to look again now, even if nothing changed: the
   * user's way to get a fresh outcome instead of editing state by hand.
   */
  async function recheck(id: string): Promise<void> {
    await refresh([id]);
    const claimed = await mutate((prs) => {
      const pr = prs.find((candidate) => candidate.id === id);
      if (pr === undefined) throw new Error(`Shepherd does not track ${id}.`);
      if (pr.snapshot === null) throw new Error(`${id} has not been read from GitHub yet.`);
      if (pr.snapshot.state !== "OPEN") throw new Error(`${id} is ${pr.snapshot.state.toLowerCase()}.`);
      if (pr.workingSince !== null) return null;
      const reasons = [
        "The user asked you to re-check this PR now. Look at its current state and report a fresh outcome.",
        ...describeWake(pr.snapshot),
      ];
      const undo = claim(pr);
      return { pr: { ...pr }, snapshot: pr.snapshot, reasons, undo };
    });
    if (claimed === null) throw new Error("The shepherd is already working on this PR.");
    void history.log(id, { kind: "replied", text: "You asked the shepherd to re-check." });
    await wake(claimed);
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
      if (thread !== null && thread.archivedAt === null) {
        const s = await settings();
        const wantedProvider = s.providerId.trim();
        const wantedModel = s.model.trim();
        if (wantedProvider === "" || thread.providerId === wantedProvider) {
          if (wantedModel !== "") {
            await bb.sdk.threads.update({ threadId: thread.id, model: wantedModel }).catch((cause) =>
              bb.log.warn(`could not update model on ${thread.id}: ${message(cause)}`),
            );
          }
          return thread.id;
        }
      }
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
    retryOffline,
    recheck,
    markSeen,
    syncVisibility,
    turnEnded,
    harvest,
    untracked,
    openChat,
    find,
    isShepherdThread,
  };
}

export type Shepherd = ReturnType<typeof createShepherd>;
