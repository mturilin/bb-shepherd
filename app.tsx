// bb-shepherd — frontend of the Shepherd plugin: the panel in the left rail.
//
// What: lists every shepherded PR with its status, grouped by what needs
// the user, and opens each PR's shepherd conversation in its project.
// Why: one place to see which PRs are moving, which are being fixed, and
// which wait for an answer.
// Design notes: the server publishes "prs-changed" after every write, so
// the list refetches instead of polling. The rail badge counts PRs that
// need the user.
// Gotchas: React and @get-bb/plugin-sdk/app come from bb at load time; this
// file must be loaded by bb, not imported directly.
import { useCallback, useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { definePluginApp, UrlLink, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { HistoryRow, PrView, rpcContract, Status } from "./server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type Tone = "critical" | "warning" | "active" | "good" | "muted";

const STATUS: Record<Status, { label: string; tone: Tone }> = {
  "needs-you": { label: "Needs you", tone: "critical" },
  blocked: { label: "Can't start", tone: "critical" },
  error: { label: "Error", tone: "critical" },
  working: { label: "Shepherd fixing", tone: "active" },
  "ci-failing": { label: "CI failing", tone: "warning" },
  conflict: { label: "Conflict", tone: "warning" },
  "changes-requested": { label: "Changes requested", tone: "warning" },
  comments: { label: "Comments open", tone: "warning" },
  "ci-running": { label: "CI running", tone: "muted" },
  "waiting-review": { label: "Waiting for review", tone: "muted" },
  draft: { label: "Draft", tone: "muted" },
  approved: { label: "Approved", tone: "good" },
  paused: { label: "Shepherding off", tone: "muted" },
  unchecked: { label: "Checking…", tone: "muted" },
  merged: { label: "Merged", tone: "good" },
  closed: { label: "Closed", tone: "muted" },
};

const GROUPS: Array<{ title: string; statuses: Status[] }> = [
  { title: "Needs you", statuses: ["needs-you", "blocked", "error"] },
  { title: "Shepherd at work", statuses: ["working", "ci-failing", "conflict", "changes-requested", "comments"] },
  { title: "Waiting", statuses: ["ci-running", "waiting-review", "draft", "approved", "unchecked"] },
  { title: "Not shepherded", statuses: ["paused"] },
  { title: "Done", statuses: ["merged", "closed"] },
];

const TONE_CLASS: Record<Tone, string> = {
  critical: "bg-destructive/15 text-destructive",
  warning: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  active: "bg-primary/15 text-primary",
  good: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  muted: "bg-muted text-muted-foreground",
};

function ago(iso: string | null): string {
  if (iso === null) return "never";
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

function usePrs() {
  const rpc = useRpc<typeof rpcContract>();
  const [prs, setPrs] = useState<PrView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const report = useCallback((cause: unknown) => {
    setError(cause instanceof Error ? cause.message : String(cause));
  }, []);
  const refetch = useCallback(() => {
    rpc.call("prs_list").then((result) => {
      setPrs(result.prs);
      setError(null);
    }, report);
  }, [rpc, report]);
  useEffect(refetch, [refetch]);
  useRealtime("prs-changed", refetch);
  return { rpc, prs, error, report, refetch };
}

function StatusChip({ status }: { status: Status }) {
  const { label, tone } = STATUS[status];
  return (
    <span className={cn("inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium", TONE_CLASS[tone])}>
      {status === "working" ? <Icon name="Loading" className="mr-1 size-3 animate-spin" /> : null}
      {label}
    </span>
  );
}

/** On/off switch for shepherding one PR. */
function ShepherdSwitch({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={on ? "Shepherding on" : "Shepherding off"}
      onClick={onToggle}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        on ? "bg-primary" : "bg-muted-foreground/30",
      )}
    >
      <span
        className={cn(
          "inline-block size-4 rounded-full bg-background shadow transition-transform",
          on ? "translate-x-4" : "translate-x-0.5",
        )}
      />
    </button>
  );
}

type Project = { id: string; name: string };

const HISTORY_ICON: Record<string, string> = {
  listed: "Plus",
  on: "Eye",
  off: "EyeOff",
  project: "FolderOpen",
  woke: "Bell",
  blocked: "Alert",
  report: "CircleCheck",
  action: "EditFile",
  replied: "MessageSquare",
  "no-report": "CircleQuestion",
  done: "CircleCheck",
  commit: "DiffModified",
  comment: "MessageSquare",
  review: "Eye",
  label: "ListView",
  "force-push": "GitBranch",
  merged: "GitMerge",
  closed: "CircleX",
  reopened: "RotateCcw",
  ready: "GitPullRequest",
};

function when(iso: string): string {
  const date = new Date(iso);
  return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`;
}

/** The PR's history: the Shepherd's own events merged with its cached GitHub timeline. */
function PrHistory({ id }: { id: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [rows, setRows] = useState<HistoryRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    rpc.call("prs_history", { id }).then(
      (result) => setRows(result.rows),
      (cause) => setError(cause instanceof Error ? cause.message : String(cause)),
    );
  }, [rpc, id]);
  useEffect(load, [load]);
  useRealtime("history-changed", (payload: unknown) => {
    if ((payload as { id?: string } | null)?.id === id) load();
  });
  if (error !== null) return <p className="ml-7 mt-2 text-xs text-destructive">{error}</p>;
  if (rows === null) return <p className="ml-7 mt-2 text-xs text-muted-foreground">Loading history…</p>;
  if (rows.length === 0) return <p className="ml-7 mt-2 text-xs text-muted-foreground">Nothing yet.</p>;
  return (
    <ol className="ml-7 mt-2 max-h-80 space-y-1.5 overflow-y-auto border-l border-border pl-3">
      {rows.map((row, index) => (
        <li key={`${row.at}-${index}`} className="flex items-start gap-2 text-xs">
          <Icon
            name={HISTORY_ICON[row.kind] ?? "Minus"}
            className={cn("mt-0.5 size-3.5 shrink-0", row.byShepherd ? "text-primary" : "text-muted-foreground")}
          />
          <span className="w-24 shrink-0 tabular-nums text-muted-foreground">{when(row.at)}</span>
          <span className="min-w-0 flex-1">
            {row.byShepherd && row.source === "github" ? <span className="mr-1 font-medium text-primary">🐕 shepherd</span> : null}
            {row.source === "shepherd" ? <span className="mr-1 font-medium text-primary">🐕</span> : null}
            {row.actor !== null && !(row.byShepherd && row.source === "github") ? (
              <span className="mr-1 font-medium">{row.actor}</span>
            ) : null}
            <span className="text-muted-foreground">{row.text}</span>
            {row.url !== null ? (
              <UrlLink href={row.url} className="ml-1 text-primary hover:underline">
                GitHub
              </UrlLink>
            ) : null}
            {row.threadId !== null ? (
              <button type="button" className="ml-1 text-primary hover:underline" onClick={() => navigate.toThread(row.threadId!)}>
                thread
              </button>
            ) : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** Which project the PR is shepherded in: matched automatically, or picked. */
function ProjectPicker({
  pr,
  projects,
  onPick,
}: {
  pr: PrView;
  projects: Project[];
  onPick: (projectId: string | null) => void;
}) {
  const matched = pr.projectId === null && pr.projectName !== null ? ` (${pr.projectName})` : "";
  return (
    <select
      aria-label="Project this PR is shepherded in"
      value={pr.projectId ?? ""}
      onChange={(event) => onPick(event.target.value === "" ? null : event.target.value)}
      className="max-w-44 truncate rounded border border-border bg-transparent px-1 py-0.5 text-xs text-muted-foreground hover:text-foreground"
    >
      <option value="">{`Auto${matched || " (no match)"}`}</option>
      {projects.map((project) => (
        <option key={project.id} value={project.id}>
          {project.name}
        </option>
      ))}
    </select>
  );
}

function PrRow({
  pr,
  projects,
  onAction,
  onProject,
}: {
  pr: PrView;
  projects: Project[];
  onAction: (action: "chat" | "pause" | "remove") => void;
  onProject: (projectId: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const s = pr.snapshot;
  const shown = pr.paused ? pr.githubStatus : pr.status;
  const detail =
    pr.status === "error"
      ? pr.error
      : shown === "blocked"
        ? pr.blocked?.message ?? null
      : pr.status === "needs-you" || pr.outcomeNote !== null
        ? pr.outcomeNote
        : pr.status === "ci-failing" && s !== null
          ? s.failingChecks.join(", ")
          : null;
  return (
    <li className="py-3 text-sm">
      <div className="flex items-start gap-3">
      <Button
        variant="ghost"
        size="icon"
        className="-ml-2 size-6 shrink-0 text-muted-foreground"
        aria-label={open ? "Hide history" : "Show history"}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-4" />
      </Button>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <StatusChip status={shown} />
          <span className="min-w-0 truncate font-medium">{pr.title}</span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          <UrlLink href={pr.url} className="font-mono hover:underline">
            {pr.repo}#{pr.number}
          </UrlLink>
          <span>·</span>
          <ProjectPicker pr={pr} projects={projects} onPick={onProject} />
          <span>· checked {ago(pr.checkedAt)}</span>
        </div>
        {detail ? <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{detail}</p> : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <label className="mr-1 flex items-center gap-1.5 text-xs text-muted-foreground">
          <ShepherdSwitch on={!pr.paused} onToggle={() => onAction("pause")} />
          <span className="hidden sm:inline">Shepherd</span>
        </label>
        <Button variant="outline" size="sm" onClick={() => onAction("chat")}>
          <Icon name="MessageSquare" className="size-4" />
          Chat
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="size-8 text-muted-foreground"
          aria-label="Remove from the list"
          onClick={() => onAction("remove")}
        >
          <Icon name="X" className="size-4" />
        </Button>
      </div>
      </div>
      {open ? <PrHistory id={pr.id} /> : null}
    </li>
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

type Untracked = Array<{ owner: string; repo: string; number: number; title: string; url: string }>;

function ScanResults({
  found,
  onAdd,
  onClose,
}: {
  found: Untracked;
  onAdd: (url: string) => void;
  onClose: () => void;
}) {
  return (
    <div className="mt-4 rounded-lg border border-border bg-card px-4 py-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium">Your open PRs not shepherded yet</h2>
        <div className="flex gap-1">
          {found.length > 1 ? (
            <Button variant="outline" size="sm" onClick={() => found.forEach((pr) => onAdd(pr.url))}>
              Add all
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
      {found.length === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">Every open PR you authored is already shepherded.</p>
      ) : (
        <ul className="mt-2 divide-y divide-border">
          {found.map((pr) => (
            <li key={pr.url} className="flex items-center gap-3 py-2 text-sm">
              <span className="font-mono text-xs text-muted-foreground">
                {pr.owner}/{pr.repo}#{pr.number}
              </span>
              <span className="min-w-0 flex-1 truncate">{pr.title}</span>
              <Button variant="outline" size="sm" onClick={() => onAdd(pr.url)}>
                Add
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ShepherdPage() {
  const { rpc, prs, error, report, refetch } = usePrs();
  const navigate = useBbNavigate();
  const [ref, setRef] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [found, setFound] = useState<Untracked | null>(null);

  const add = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (ref.trim() === "") return;
    setBusy("add");
    try {
      await rpc.call("prs_add", { ref: ref.trim() });
      setRef("");
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(null);
    }
  };

  const [projects, setProjects] = useState<Project[]>([]);
  useEffect(() => {
    rpc.call("prs_projects").then((result) => setProjects(result.projects), report);
  }, [rpc, report]);

  const act = async (pr: PrView, action: "chat" | "pause" | "remove") => {
    setBusy(pr.id);
    try {
      if (action === "chat") {
        const { threadId } = await rpc.call("prs_open_chat", { id: pr.id });
        navigate.toThread(threadId);
      } else if (action === "pause") {
        await rpc.call("prs_pause", { id: pr.id, paused: !pr.paused });
      } else {
        await rpc.call("prs_remove", { id: pr.id });
      }
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(null);
    }
  };

  const run = async (name: string, work: () => Promise<void>) => {
    setBusy(name);
    try {
      await work();
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-3xl px-4 pb-4 pt-3 md:px-5 md:pt-4">
        <p className="text-sm text-muted-foreground">
          Every PR an agent opens is listed here with shepherding off. Turn the switch on for a PR and the shepherd watches it, fixes
          easy problems itself, and asks you about the rest in the PR's chat.
        </p>
        <form onSubmit={add} className="mt-4 flex items-center gap-2">
          <Input
            value={ref}
            onChange={(event) => setRef(event.target.value)}
            placeholder="https://github.com/owner/repo/pull/123"
            aria-label="PR to shepherd"
          />
          <Button type="submit" disabled={busy !== null || ref.trim() === ""}>
            <Icon name="Plus" className="size-4" />
            Add
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy !== null}
            onClick={() => run("scan", async () => setFound((await rpc.call("prs_scan")).prs))}
          >
            <Icon name="Search" className="size-4" />
            Scan GitHub
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Check GitHub now"
            disabled={busy !== null}
            onClick={() => run("check", async () => { await rpc.call("prs_check"); refetch(); })}
          >
            <Icon name="ArrowReloadHorizontal" className={cn("size-4", busy === "check" && "animate-spin")} />
          </Button>
        </form>
        {error === null ? null : (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {error}
          </p>
        )}
        {found === null ? null : (
          <ScanResults
            found={found}
            onClose={() => setFound(null)}
            onAdd={(url) => {
              setFound((current) => current?.filter((pr) => pr.url !== url) ?? null);
              rpc.call("prs_add", { ref: url }).catch(report);
            }}
          />
        )}
        <div className="mt-4 space-y-5">
          {prs === null ? (
            <EmptyState>Loading…</EmptyState>
          ) : prs.length === 0 ? (
            <EmptyState>No PRs yet. Open one with an agent, paste a link above, or scan GitHub for your open PRs.</EmptyState>
          ) : (
            GROUPS.map((group) => {
              const rows = prs.filter((pr) => group.statuses.includes(pr.status));
              if (rows.length === 0) return null;
              return (
                <section key={group.title}>
                  <h2 className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    {group.title} · {rows.length}
                  </h2>
                  <ul className="divide-y divide-border rounded-lg border border-border bg-card px-4">
                    {rows.map((pr) => (
                      <PrRow
                        key={pr.id}
                        pr={pr}
                        projects={projects}
                        onAction={(action) => void act(pr, action)}
                        onProject={(projectId) => {
                          rpc.call("prs_set_project", { id: pr.id, projectId }).catch(report);
                        }}
                      />
                    ))}
                  </ul>
                </section>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

function useNeedsYouBadge() {
  const { prs } = usePrs();
  const count = prs?.filter((pr) => pr.status === "needs-you" || pr.status === "error").length ?? 0;
  return count === 0 ? null : { count, tone: "critical" as const, label: `${count} PR(s) need you` };
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "shepherd",
    title: "Shepherd",
    icon: "shepherd/dog",
    path: "prs",
    component: ShepherdPage,
    experimental_useBadge: useNeedsYouBadge,
  });
});
