// bb-shepherd — server entry of the Shepherd plugin.
//
// What: wires the Shepherd engine (server/shepherd.ts) into bb: settings, a
// poller, agent tools, the `bb shepherd` command, RPC for the panel, and the
// thread events that harvest PR links and notice when a shepherd finishes.
// Why: every PR the user opens should be watched automatically, easy fixes
// shipped without them, and the rest brought to them as a conversation.
// Design notes:
// - Agents register PRs with the native `shepherd_add_pr` tool; its
//   instructions ask every agent to do so by default after opening a PR.
//   Harvesting PR links from replies is the safety net when one forgets.
// - The poller is a background service (not a cron schedule) so the
//   interval is a setting; it re-reads settings every round.
// Gotchas: GitHub is read with the `gh` CLI on the bb server host.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { parsePrRef, statusOf, type TrackedPr } from "./server/core.ts";
import { createGitHub } from "./server/github.ts";
import { createHistory, type HistoryRow } from "./server/history.ts";
import { REPORT_TOOL } from "./server/prompt.ts";
import { CHANGED, createShepherd, type EngineSettings, type PrView } from "./server/shepherd.ts";

export type { PrView } from "./server/shepherd.ts";
export type { Status } from "./server/core.ts";
export type { HistoryRow } from "./server/history.ts";

const looseJson = z.custom<any>(() => true);

export const rpcContract = defineRpcContract({
  prs_list: { input: z.null(), output: z.object({ prs: z.array(looseJson) as z.ZodType<PrView[]> }) },
  prs_add: { input: z.object({ ref: z.string().min(1).max(300) }), output: z.object({ id: z.string(), added: z.boolean() }) },
  prs_remove: { input: z.object({ id: z.string() }), output: z.object({ removed: z.boolean() }) },
  prs_pause: { input: z.object({ id: z.string(), paused: z.boolean() }), output: z.object({ ok: z.boolean() }) },
  prs_check: { input: z.null(), output: z.object({ checked: z.number(), woken: z.number() }) },
  prs_recheck: { input: z.object({ id: z.string() }), output: z.object({ ok: z.boolean() }) },
  prs_open_chat: { input: z.object({ id: z.string() }), output: z.object({ threadId: z.string() }) },
  prs_history_item: {
    input: z.object({ id: z.string(), kind: z.string(), nodeId: z.string().nullable(), sha: z.string().nullable() }),
    output: z.object({
      body: z.string(),
      comments: z.array(z.object({ path: z.string(), line: z.number().nullable(), body: z.string() })),
      files: z.array(z.object({ name: z.string(), additions: z.number(), deletions: z.number() })),
    }),
  },
  prs_seen: { input: z.object({ id: z.string() }), output: z.object({ ok: z.boolean() }) },
  prs_history: {
    input: z.object({ id: z.string() }),
    output: z.object({ rows: z.array(looseJson) as z.ZodType<HistoryRow[]> }),
  },
  prs_projects: {
    input: z.null(),
    output: z.object({ projects: z.array(z.object({ id: z.string(), name: z.string() })) }),
  },
  prs_set_project: {
    input: z.object({ id: z.string(), projectId: z.string().nullable() }),
    output: z.object({ ok: z.boolean() }),
  },
  prs_scan: {
    input: z.null(),
    output: z.object({
      prs: z.array(z.object({ owner: z.string(), repo: z.string(), number: z.number(), title: z.string(), url: z.string() })),
    }),
  },
});

const DEFAULT_FIXES = [
  "missing or wrong code comments and docstrings",
  "lint, formatting and import-order failures",
  "type errors and compile errors with an obvious fix",
  "typos and wording in code, docs and messages",
  "a change a reviewer spelled out exactly (a suggestion block or a one-line request)",
  "a clean rebase or a merge with only mechanical conflicts",
  "re-running a check that failed for an infrastructure reason",
].join("\n");

function line(pr: TrackedPr): string {
  return `${statusOf(pr).padEnd(17)} ${pr.id}  ${pr.title}`;
}

export default async function plugin(bb: BbPluginApi) {
  const settingsApi = bb.settings.define({
    autoFix: {
      type: "boolean",
      label: "Push easy fixes without asking",
      description: "When off, the shepherd only investigates and asks you.",
      default: true,
    },
    allowedFixes: {
      type: "string",
      label: "Fixes the shepherd may push without asking",
      description: "One kind per line. Anything else is brought to you.",
      experimental_multiline: true,
      default: DEFAULT_FIXES,
    },
    pollMinutes: {
      type: "number",
      label: "Check GitHub every (minutes)",
      default: 10,
    },
    providerId: {
      type: "string",
      label: "Shepherd provider",
      description: "Provider for shepherd threads (the coding model), as listed by `bb provider list`. Empty uses the project default.",
      default: "antigravity-cli",
    },
    model: {
      type: "string",
      label: "Shepherd model",
      description: "Model for shepherd threads, woken only when triage escalates. Empty uses the provider default.",
      default: "gemini-4-neon",
    },
    harvestLinks: {
      type: "boolean",
      label: "Pick up PR links from conversations",
      description: "Adds your own open PRs that an agent links in a reply, in case it forgot to register them.",
      default: true,
    },
    archiveOnMerge: {
      type: "boolean",
      label: "Archive the shepherd thread when its PR is merged or closed",
      default: true,
    },
    repoProjects: {
      type: "string",
      label: "Repo → project",
      description:
        "One `owner/repo = project` per line (project name or id), for checkouts whose git remote is not the PR's repo or fork. Example: acme/kernel = kernel-checkout",
      experimental_multiline: true,
      default: "",
    },
    sidebarThreads: {
      type: "select",
      label: "Shepherd threads in the main thread list",
      description: "The Shepherd page always shows every PR's conversation. This decides which shepherd threads also appear in bb's main thread list.",
      options: ["needs-you", "never", "always"],
      experimental_optionLabels: { "needs-you": "Only when they need you", never: "Never", always: "Always" },
      default: "needs-you",
    },
    triageModel: {
      type: "string",
      label: "Triage model",
      description: "Small model that looks at every change on a shepherded PR and decides whether the shepherd must act. Run through the triage command.",
      default: "gemini-helium",
    },
    triageCommand: {
      type: "string",
      label: "Triage command",
      description: "The Antigravity CLI on the bb server host (`agy`), run as `agy -p --model <triage model> --mode plan`.",
      default: "agy",
    },
    ghCommand: {
      type: "string",
      label: "gh command",
      description: "Path to the GitHub CLI on the bb server host.",
      default: "gh",
    },
  });

  let ghCommand = "gh";
  const settings = async (): Promise<EngineSettings & { pollMinutes: number }> => {
    const s = await settingsApi.get();
    ghCommand = s.ghCommand.trim() || "gh";
    return {
      autoFix: s.autoFix,
      allowedFixes: s.allowedFixes,
      providerId: s.providerId,
      model: s.model,
      harvestLinks: s.harvestLinks,
      archiveOnMerge: s.archiveOnMerge,
      repoProjects: s.repoProjects,
      sidebarThreads: (["never", "needs-you", "always"].includes(s.sidebarThreads) ? s.sidebarThreads : "needs-you") as EngineSettings["sidebarThreads"],
      triageModel: s.triageModel.trim() || "gemini-helium",
      triageCommand: s.triageCommand.trim() || "agy",
      pollMinutes: Math.max(2, s.pollMinutes || 10),
    };
  };
  await settings();
  const github = createGitHub(() => ghCommand);
  const shepherd = createShepherd(bb, github, settings, createHistory(bb));
  // Settings are read on every use, so a changed visibility setting applies
  // at the next sync; run one shortly after load to sort existing threads.
  const firstSync = setTimeout(() => void shepherd.syncVisibility().catch(() => undefined), 5_000);
  bb.onDispose(() => clearTimeout(firstSync));

  async function addFromText(
    ref: string,
    addedBy: TrackedPr["addedBy"],
    origin?: { threadId: string | null; projectId: string | null },
  ) {
    const parsed = parsePrRef(ref);
    if (parsed === null) throw new Error(`"${ref}" is not a GitHub pull request URL or owner/repo#number.`);
    return shepherd.add(parsed, addedBy, origin);
  }

  async function lookup(input: string) {
    const parsed = parsePrRef(input);
    return shepherd.find(parsed === null ? input : `${parsed.owner}/${parsed.repo}#${parsed.number}`);
  }

  // Expanded history items, fetched once per load: their text rarely changes.
  const details = new Map<string, Awaited<ReturnType<typeof github.detail>>>();

  // --- Panel RPC ---------------------------------------------------------
  bb.rpc.register(rpcContract, {
    prs_list: async () => ({ prs: await shepherd.views() }),
    prs_add: async ({ ref }) => {
      const { pr, added } = await addFromText(ref, "ui");
      return { id: pr.id, added };
    },
    prs_remove: async ({ id }) => ({ removed: await shepherd.remove(id) }),
    prs_pause: async ({ id, paused }) => ({ ok: (await shepherd.setPaused(id, paused)) !== null }),
    prs_check: () => shepherd.refresh(),
    prs_recheck: async ({ id }) => {
      await shepherd.recheck(id);
      return { ok: true };
    },
    prs_open_chat: async ({ id }) => ({ threadId: await shepherd.openChat(id) }),
    prs_history: async ({ id }) => ({ rows: await shepherd.historyRows(id) }),
    prs_history_item: async ({ id, kind, nodeId, sha }) => {
      const pr = await shepherd.find(id);
      if (pr === null) throw new Error(`Shepherd does not track ${id}.`);
      const key = `${kind}:${nodeId ?? ""}:${sha ?? ""}`;
      const cached = details.get(key);
      if (cached !== undefined) return cached;
      const detail = await github.detail(pr, { kind, ...(nodeId ? { nodeId } : {}), ...(sha ? { sha } : {}) });
      details.set(key, detail);
      if (details.size > 500) details.delete(details.keys().next().value!);
      return detail;
    },
    prs_seen: async ({ id }) => {
      await shepherd.markSeen(id);
      return { ok: true };
    },
    prs_projects: async () => ({
      projects: (await shepherd.projectChoices()).map(({ id, name }) => ({ id, name })),
    }),
    prs_set_project: async ({ id, projectId }) => ({ ok: (await shepherd.setProject(id, projectId)) !== null }),
    prs_scan: async () => ({ prs: await shepherd.untracked() }),
  });

  // --- Agent tools -------------------------------------------------------
  const failure = (cause: unknown) => ({
    content: [{ type: "text" as const, text: cause instanceof Error ? cause.message : String(cause) }],
    isError: true,
  });

  bb.agents.registerTool({
    name: "shepherd_add_pr",
    description:
      "Register a GitHub pull request with the Shepherd, which watches it, fixes small problems and asks the user about the rest. Accepts a PR URL or owner/repo#number.",
    instructions:
      "Whenever you open a GitHub pull request (with `gh pr create` or any other way), call `shepherd_add_pr` with its URL right away, without asking: the user wants every PR they open listed in the Shepherd panel, where they turn shepherding on per PR.",
    presentation: { label: { pending: "Adding PR to the Shepherd", completed: "Added PR to the Shepherd" } },
    parameters: z.object({ pr: z.string().describe("PR URL, e.g. https://github.com/owner/repo/pull/12, or owner/repo#12") }),
    async execute({ pr }, { threadId, projectId }) {
      try {
        const result = await addFromText(pr, "tool", { threadId, projectId });
        return result.added
          ? `Listed ${result.pr.id} in the Shepherd panel. Shepherding stays off until the user turns it on there.`
          : `The Shepherd already lists ${result.pr.id}.`;
      } catch (cause) {
        return failure(cause);
      }
    },
  });

  bb.agents.registerTool({
    name: "shepherd_list",
    description: "List the pull requests the Shepherd watches, with their status.",
    presentation: { label: { pending: "Listing shepherded PRs", completed: "Listed shepherded PRs" } },
    parameters: z.object({}),
    async execute() {
      const prs = await shepherd.read();
      return prs.length === 0 ? "The Shepherd watches no PRs." : prs.map(line).join("\n");
    },
  });

  bb.agents.registerTool({
    name: "shepherd_scan_github",
    description:
      "List the user's open GitHub pull requests that the Shepherd does not watch yet. Use it when the user asks to add their existing PRs, then add the ones they want with shepherd_add_pr.",
    presentation: { label: { pending: "Scanning GitHub for open PRs", completed: "Scanned GitHub for open PRs" } },
    parameters: z.object({}),
    async execute() {
      try {
        const prs = await shepherd.untracked();
        return prs.length === 0
          ? "Every open PR you authored is already shepherded."
          : prs.map((pr) => `${pr.url}  ${pr.title}`).join("\n");
      } catch (cause) {
        return failure(cause);
      }
    },
  });

  bb.agents.registerTool({
    name: "shepherd_remove_pr",
    description: "Stop the Shepherd from watching a pull request.",
    presentation: { label: { pending: "Removing PR from the Shepherd", completed: "Removed PR from the Shepherd" } },
    parameters: z.object({ pr: z.string().describe("PR URL or owner/repo#number") }),
    async execute({ pr }) {
      const found = await lookup(pr);
      if (found === null) return failure(`The Shepherd does not watch ${pr}.`);
      await shepherd.remove(found.id);
      return `The Shepherd no longer watches ${found.id}.`;
    },
  });

  bb.agents.registerTool({
    name: REPORT_TOOL,
    description:
      "Shepherd threads only: report how this turn on the PR ended. outcome is fixed, nothing-to-do, waiting (someone other than the user must act), or needs-you (with the question in note).",
    presentation: { label: { pending: "Reporting to the Shepherd", completed: "Reported to the Shepherd" } },
    parameters: z.object({
      outcome: z.enum(["fixed", "nothing-to-do", "waiting", "needs-you"]),
      note: z.string().max(2000).describe("One or two sentences: what you did, or what you need from the user."),
      actions: z
        .array(z.string().max(300))
        .max(20)
        .default([])
        .describe(
          "Each thing you did this turn, one line each, with commit SHAs where you pushed, e.g. \"Pushed 1a2b3c4d: fix the lint error\" or \"Replied to the review thread on parser.c\". Empty when you did nothing.",
        ),
    }),
    async execute({ outcome, note, actions }, { threadId }) {
      const pr = await shepherd.report(threadId, outcome, note, actions);
      if (pr === null) return failure("This thread is not a shepherd thread; nothing was recorded.");
      return `Recorded "${outcome}" for ${pr.id}.`;
    },
  });

  // --- Thread events -----------------------------------------------------
  // The panel shows a shepherd thread's live state (see shepherd.views), so
  // every start and end of a shepherd turn refreshes it.
  const changed = () => bb.realtime.publish(CHANGED, { at: Date.now() });
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    void (async () => {
      if (await shepherd.isShepherdThread(thread.id)) {
        await shepherd.turnEnded(thread.id, false, lastAssistantText);
        changed();
      } else {
        await shepherd.harvest(thread.id, thread.projectId, lastAssistantText);
      }
    })().catch((cause) => bb.log.warn(`thread.idle handling failed: ${String(cause)}`));
  });
  // A turn in a shepherd thread the Shepherd did not start is the user
  // replying; it answers a pending "needs you".
  bb.events.on("thread.active", ({ thread }) => {
    void (async () => {
      if (!(await shepherd.isShepherdThread(thread.id))) return;
      await shepherd.turnStarted(thread.id);
      changed();
    })().catch(() => undefined);
  });
  bb.events.on("thread.failed", ({ thread }) => {
    void (async () => {
      if (!(await shepherd.isShepherdThread(thread.id))) return;
      await shepherd.turnEnded(thread.id, true);
      changed();
    })().catch(() => undefined);
  });

  // --- Poller ------------------------------------------------------------
  bb.background.service("poller", {
    async start(signal) {
      while (!signal.aborted) {
        const { pollMinutes } = await settings();
        // A round (gh calls, starting threads) can take minutes. bb gives a
        // stopping service only a short window, so stop waiting for the round
        // on abort; it finishes on its own, and its writes are serialized.
        const round = shepherd.refresh().then(
          ({ checked, woken }) => {
            if (woken > 0) bb.log.info(`checked ${checked} PRs, woke ${woken} shepherds`);
          },
          (cause) => bb.log.warn(`poll failed: ${cause instanceof Error ? cause.message : String(cause)}`),
        );
        await Promise.race([
          round,
          new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true })),
        ]);
        if (signal.aborted) break;
        // Wait for the next round in one-minute steps; each step re-checks
        // machines that PRs are waiting on (no GitHub call unless one is back).
        for (let minute = 0; minute < pollMinutes && !signal.aborted; minute += 1) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 60_000);
            signal.addEventListener("abort", () => { clearTimeout(timer); resolve(undefined); }, { once: true });
          });
          if (signal.aborted) break;
          await Promise.race([
            shepherd.retryOffline().catch((cause) => bb.log.warn(`offline retry failed: ${String(cause)}`)),
            new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true })),
          ]);
        }
      }
    },
  });

  // --- CLI ---------------------------------------------------------------
  const usage = [
    "Usage:",
    "  bb shepherd list [--json]          PRs the Shepherd watches",
    "  bb shepherd add <pr-url>            Watch a PR",
    "  bb shepherd remove <pr-url|id>      Stop watching a PR",
    "  bb shepherd on <pr-url|id>          Turn shepherding on for a PR",
    "  bb shepherd off <pr-url|id>         Keep listing the PR, but do not shepherd it",
    "  bb shepherd scan [--json]           Your open PRs on GitHub not watched yet",
    "  bb shepherd import-all              List every PR `scan` finds (shepherding off)",
    "  bb shepherd project <pr> <project>  Shepherd the PR in this project (name or id; `auto` to match)",
    "  bb shepherd check                   Poll GitHub now",
  ].join("\n");
  const sub = (name: string, summary: string, args = "") => ({ name, summary, usage: `bb shepherd ${name}${args}` });
  bb.cli.register({
    name: "shepherd",
    summary: "Watch your pull requests and fix the easy problems",
    commands: [
      sub("list", "List watched PRs", " [--json]"),
      sub("add", "Watch a PR", " <pr-url>"),
      sub("remove", "Stop watching a PR", " <pr-url|id>"),
      sub("on", "Turn shepherding on for a PR", " <pr-url|id>"),
      sub("off", "Turn shepherding off for a PR", " <pr-url|id>"),
      sub("scan", "List your untracked open PRs", " [--json]"),
      sub("import-all", "Watch all your untracked open PRs"),
      sub("project", "Pick the project a PR is shepherded in", " <pr-url|id> <project|auto>"),
      sub("check", "Poll GitHub now"),
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const [command, ...rest] = argv.filter((arg) => arg !== "--json");
      const arg = rest.join(" ").trim();
      const ok = (value: unknown, text: string) => ({ exitCode: 0, stdout: json ? JSON.stringify(value) : text });
      const fail = (text: string) => ({ exitCode: 1, stderr: text });
      try {
        switch (command) {
          case undefined:
          case "help":
          case "--help":
            return { exitCode: 0, stdout: usage };
          case "list": {
            const prs = await shepherd.read();
            return ok(prs, prs.length === 0 ? "No PRs." : prs.map(line).join("\n"));
          }
          case "add": {
            if (arg === "") break;
            const { pr, added } = await addFromText(arg, "cli");
            return ok({ id: pr.id, added }, added ? `Listed ${pr.id} (shepherding off; turn it on with "bb shepherd on")` : `Already listed ${pr.id}`);
          }
          case "remove":
          case "off":
          case "on":
          case "pause":
          case "resume": {
            if (arg === "") break;
            const pr = await lookup(arg);
            if (pr === null) return fail(`Not watching ${arg}. Run "bb shepherd list".`);
            if (command === "remove") await shepherd.remove(pr.id);
            else await shepherd.setPaused(pr.id, command === "off" || command === "pause");
            const verb = command === "remove" ? "Removed" : command === "off" || command === "pause" ? "Shepherding off for" : "Shepherding on for";
            return ok({ id: pr.id }, `${verb} ${pr.id}`);
          }
          case "scan": {
            const prs = await shepherd.untracked();
            return ok(prs, prs.length === 0 ? "No untracked open PRs." : prs.map((pr) => `${pr.url}  ${pr.title}`).join("\n"));
          }
          case "import-all": {
            const prs = await shepherd.untracked();
            for (const pr of prs) await shepherd.add(pr, "import");
            return ok({ added: prs.length }, `Now watching ${prs.length} more PR(s).`);
          }
          case "project": {
            const [target, ...name] = rest;
            const wanted = name.join(" ").trim();
            if (target === undefined || wanted === "") break;
            const pr = await lookup(target);
            if (pr === null) return fail(`Not watching ${target}. Run "bb shepherd list".`);
            if (wanted === "auto") {
              await shepherd.setProject(pr.id, null);
              return ok({ id: pr.id, projectId: null }, `${pr.id} now matches its project automatically.`);
            }
            const project = (await shepherd.projectChoices()).find(
              (candidate) => candidate.id === wanted || candidate.name.toLowerCase() === wanted.toLowerCase(),
            );
            if (project === undefined) return fail(`No bb project "${wanted}". Run "bb project list".`);
            await shepherd.setProject(pr.id, project.id);
            return ok({ id: pr.id, projectId: project.id }, `${pr.id} is shepherded in ${project.name}.`);
          }
          case "check": {
            const result = await shepherd.refresh();
            return ok(result, `Checked ${result.checked} PR(s), woke ${result.woken} shepherd(s).`);
          }
        }
      } catch (cause) {
        return fail(cause instanceof Error ? cause.message : String(cause));
      }
      return fail(usage);
    },
  });
}
