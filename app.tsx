// bb-shepherd — frontend of the Shepherd plugin.
//
// What: the Shepherd sidebar — every PR as a conversation-like row, grouped
// by what needs the user, each with its options (shepherding on/off,
// re-check, project, GitHub, remove) — and, in the main area, the selected
// PR's shepherd conversation, live.
// Why: PRs are conversations with extra options. The user reads and answers
// shepherds here, so shepherd threads can stay out of bb's main thread list.
// Design notes:
// - There is no overview page: the sidebar is the plugin (bb's
//   `experimental_sidebar` on the nav panel). Each PR is a three-line card
//   after the user's bb-sidebar thread cards: project and status, title,
//   branch and glyphs; options in a "⋯" menu (in the status slot on hover)
//   and on right-click.
// - Opening the page without a PR selects the most urgent one.
// - The server publishes "prs-changed" after every write, so lists refetch
//   instead of polling. The rail badge counts PRs that need the user.
// Gotchas: React and @get-bb/plugin-sdk/app come from bb at load time; this
// file must be loaded by bb, not imported directly. Icon names are bb's own
// set (e.g. ArrowReloadHorizontal), not Lucide's; unknown names fall back to
// a lightning bolt.
import { useCallback, useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { definePluginApp, Markdown, ThreadChat, UrlLink, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type { HistoryRow, PrView, rpcContract, Status } from "./server";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type Project = { id: string; name: string };
type Tone = "critical" | "warning" | "active" | "good" | "muted";

const STATUS: Record<Status, { label: string; tone: Tone }> = {
  "needs-you": { label: "Needs you", tone: "critical" },
  blocked: { label: "Can't start", tone: "critical" },
  offline: { label: "Machine offline", tone: "muted" },
  "waiting-others": { label: "Waiting on others", tone: "muted" },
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
  paused: { label: "Off", tone: "muted" },
  new: { label: "New", tone: "active" },
  unchecked: { label: "Checking…", tone: "muted" },
  merged: { label: "Merged", tone: "good" },
  closed: { label: "Closed", tone: "muted" },
};

/** Sidebar sections, top to bottom. */
const GROUPS: Array<{ title: string; statuses: Status[] }> = [
  { title: "New", statuses: ["new"] },
  { title: "Needs you", statuses: ["needs-you", "blocked", "error"] },
  { title: "At work", statuses: ["working", "ci-failing", "conflict", "changes-requested", "comments"] },
  { title: "Waiting", statuses: ["waiting-others", "offline", "ci-running", "waiting-review", "draft", "approved", "unchecked"] },
  { title: "Off", statuses: ["paused"] },
  { title: "Done", statuses: ["merged", "closed"] },
];
/** Sections folded until opened. */
const FOLDED = new Set(["Off", "Done"]);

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
type Detail = { body: string; comments: Array<{ path: string; line: number | null; body: string }>; files: Array<{ name: string; additions: number; deletions: number }> };

/** One history entry; click to expand in place, with its full text and links. */
function HistoryEntry({ prId, row }: { prId: string; row: HistoryRow }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const expandable = row.source === "shepherd" ? row.text.length > 90 || row.threadId !== null : ["comment", "review", "commit"].includes(row.kind) || row.url !== null;
  const toggle = () => {
    if (!expandable) return;
    const next = !open;
    setOpen(next);
    if (next && detail === null && row.source === "github" && ["comment", "review", "commit"].includes(row.kind)) {
      rpc.call("prs_history_item", { id: prId, kind: row.kind, nodeId: row.nodeId, sha: row.sha }).then(setDetail, (cause) =>
        setFailed(cause instanceof Error ? cause.message : String(cause)),
      );
    }
  };
  const who = row.source === "shepherd" || (row.byShepherd && row.kind === "commit") ? "🐕" : row.actor;
  return (
    <li className={cn("relative py-1 text-xs", open && "-ml-1 my-1 rounded-md border border-border bg-background px-2 py-1.5")}>
      <span
        aria-hidden
        className={cn("absolute top-2.5 size-1.5 rounded-full", open ? "-left-3" : "-left-[13px]", row.byShepherd ? "bg-primary" : "bg-muted-foreground/60")}
      />
      <button type="button" onClick={toggle} className={cn("w-full text-left", expandable && "cursor-pointer")} aria-expanded={expandable ? open : undefined}>
        <span className="mr-1 tabular-nums text-muted-foreground">{when(row.at)}</span>
        {who ? <span className={cn("mr-1 font-medium", row.byShepherd && "text-primary")}>{who}</span> : null}
        <span className={cn(open ? "text-foreground" : "text-muted-foreground", !open && "line-clamp-2")}>{row.text}</span>
        {expandable ? <span className="ml-1 text-muted-foreground/60">{open ? "▾" : "▸"}</span> : null}
      </button>
      {open ? (
        <div className="mt-1.5 space-y-1.5">
          {failed !== null ? <p className="text-destructive">{failed}</p> : null}
          {row.source === "github" && ["comment", "review", "commit"].includes(row.kind) && detail === null && failed === null ? (
            <p className="text-muted-foreground">Loading…</p>
          ) : null}
          {detail?.body ? (
            <div className="max-h-64 overflow-y-auto border-l-2 border-border pl-2 text-[12px]">
              <Markdown content={detail.body.slice(0, 6000)} />
            </div>
          ) : null}
          {detail?.comments.map((comment, index) => (
            <div key={index} className="border-l-2 border-border pl-2 text-muted-foreground">
              <span className="font-mono text-[11px]">{comment.path}{comment.line !== null ? `:${comment.line}` : ""}</span> — {comment.body.slice(0, 400)}
            </div>
          ))}
          {detail && detail.files.length > 0 ? (
            <div className="space-y-0.5">
              {detail.files.map((file) => (
                <div key={file.name} className="flex gap-1.5 font-mono text-[11px]">
                  <span className="min-w-0 flex-1 truncate">{file.name}</span>
                  <span className="text-emerald-600 dark:text-emerald-400">+{file.additions}</span>
                  <span className="text-destructive">−{file.deletions}</span>
                </div>
              ))}
            </div>
          ) : null}
          <div className="flex gap-3 text-[11px] text-primary">
            {row.threadId !== null ? (
              <button type="button" className="hover:underline" onClick={() => navigate.toThread(row.threadId!)}>
                Open in thread ↗
              </button>
            ) : null}
            {row.url !== null ? (
              <UrlLink href={row.url} className="hover:underline">
                {row.kind === "commit" ? "Diff on GitHub ↗" : "GitHub ↗"}
              </UrlLink>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}

/** The PR's history: the Shepherd's own events and its cached GitHub timeline, newest first. */
function PrHistory({ id }: { id: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const [rows, setRows] = useState<HistoryRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);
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
  if (error !== null) return <p className="px-1 text-xs text-destructive">{error}</p>;
  if (rows === null) return <p className="px-1 text-xs text-muted-foreground">Loading…</p>;
  if (rows.length === 0) return <p className="px-1 text-xs text-muted-foreground">Nothing yet.</p>;
  const shown = all ? rows : rows.slice(0, 12);
  return (
    <div>
      <ol className="relative ml-3 border-l border-border pl-3">
        {shown.map((row, index) => (
          <HistoryEntry key={`${row.at}-${row.kind}-${index}`} prId={id} row={row} />
        ))}
      </ol>
      {rows.length > shown.length ? (
        <button type="button" className="mt-1 px-1 text-xs text-muted-foreground hover:text-foreground" onClick={() => setAll(true)}>
          Show all {rows.length} ›
        </button>
      ) : null}
    </div>
  );
}



/** The one line that explains a PR's status, or null. */
function detailOf(pr: PrView): string | null {
  const s = pr.snapshot;
  const shown = pr.paused ? pr.githubStatus : pr.status;
  if (pr.status === "error") return pr.error;
  if (pr.triageError !== null && pr.status !== "working") return `Triage failed, retrying at the next check: ${pr.triageError}`;
  if (shown === "blocked" || shown === "offline") return pr.blocked?.message ?? null;
  if (shown === "waiting-others") return pr.outcomeNote;
  if (pr.status === "needs-you" || pr.outcomeNote !== null) return pr.outcomeNote;
  if (pr.status === "ci-failing" && s !== null) return s.failingChecks.join(", ");
  return null;
}

/** Where a PR lives under the Shepherd page: prs/<owner>/<repo>/<number>. */
const PANEL = "prs";
const subPathOf = (pr: { owner: string; repo: string; number: number }) => `${pr.owner}/${pr.repo}/${pr.number}`;
function prIdOf(subPath: string): string | null {
  const parts = subPath.split("/").filter(Boolean).map(decodeURIComponent);
  if (parts.length !== 3 || !/^\d+$/.test(parts[2]!)) return null;
  return `${parts[0]!.toLowerCase()}/${parts[1]!.toLowerCase()}#${parts[2]}`;
}


const DOT: Record<Tone, string> = {
  critical: "bg-destructive",
  warning: "bg-amber-500",
  active: "bg-primary",
  good: "bg-emerald-500",
  muted: "bg-muted-foreground/40",
};

/** The status a row shows: GitHub's own when shepherding is off. */
const shownStatus = (pr: PrView): Status => (pr.status === "new" ? "new" : pr.paused ? pr.githubStatus : pr.status);

/** The most urgent PR, opened when the page has none selected. */
function firstPr(prs: PrView[]): PrView | null {
  for (const group of [GROUPS[1]!, GROUPS[2]!, GROUPS[0]!, GROUPS[3]!]) {
    const found = prs.find((pr) => group.statuses.includes(pr.status));
    if (found !== undefined) return found;
  }
  return prs[0] ?? null;
}

/** Projects for the per-PR project menu, loaded once per surface. */
function useProjects(report: (cause: unknown) => void): Project[] {
  const rpc = useRpc<typeof rpcContract>();
  const [projects, setProjects] = useState<Project[]>([]);
  useEffect(() => {
    rpc.call("prs_projects").then((result) => setProjects(result.projects), report);
  }, [rpc, report]);
  return projects;
}

type Menu = {
  Item: typeof DropdownMenuItem | typeof ContextMenuItem;
  Check: typeof DropdownMenuCheckboxItem | typeof ContextMenuCheckboxItem;
  Separator: typeof DropdownMenuSeparator | typeof ContextMenuSeparator;
  Sub: typeof DropdownMenuSub | typeof ContextMenuSub;
  SubTrigger: typeof DropdownMenuSubTrigger | typeof ContextMenuSubTrigger;
  SubContent: typeof DropdownMenuSubContent | typeof ContextMenuSubContent;
  Radios: typeof DropdownMenuRadioGroup | typeof ContextMenuRadioGroup;
  Radio: typeof DropdownMenuRadioItem | typeof ContextMenuRadioItem;
};
const DROPDOWN: Menu = {
  Item: DropdownMenuItem,
  Check: DropdownMenuCheckboxItem,
  Separator: DropdownMenuSeparator,
  Sub: DropdownMenuSub,
  SubTrigger: DropdownMenuSubTrigger,
  SubContent: DropdownMenuSubContent,
  Radios: DropdownMenuRadioGroup,
  Radio: DropdownMenuRadioItem,
};
const CONTEXT: Menu = {
  Item: ContextMenuItem,
  Check: ContextMenuCheckboxItem,
  Separator: ContextMenuSeparator,
  Sub: ContextMenuSub,
  SubTrigger: ContextMenuSubTrigger,
  SubContent: ContextMenuSubContent,
  Radios: ContextMenuRadioGroup,
  Radio: ContextMenuRadioItem,
};

/** A PR's options; the same items in the "⋯" menu and on right-click. */
function PrMenuItems({ pr, projects, menu, report }: { pr: PrView; projects: Project[]; menu: Menu; report: (cause: unknown) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const { Item, Separator, Sub, SubTrigger, SubContent, Radios, Radio } = menu;
  const open = pr.snapshot?.state === "OPEN";
  const call = (work: Promise<unknown>) => void work.catch(report);
  const matched = pr.projectId === null && pr.projectName !== null ? ` (${pr.projectName})` : " (no match)";
  return (
    <>
      <Item onSelect={() => call(rpc.call("prs_pause", { id: pr.id, paused: !pr.paused }))}>
        <Icon name={pr.paused ? "Eye" : "EyeOff"} className="size-4" />
        {pr.paused ? "Start shepherding" : "Stop shepherding"}
      </Item>
      {pr.status === "new" ? (
        <Item onSelect={() => call(rpc.call("prs_seen", { id: pr.id }))}>
          <Icon name="Check" className="size-4" />
          Not now
        </Item>
      ) : null}
      <Item
        disabled={pr.paused || !open || pr.status === "working"}
        onSelect={() => call(rpc.call("prs_recheck", { id: pr.id }))}
      >
        <Icon name="ArrowReloadHorizontal" className="size-4" />
        Re-check now
      </Item>
      <Sub>
        <SubTrigger>
          <Icon name="FolderOpen" className="size-4" />
          Project
        </SubTrigger>
        <SubContent>
          <Radios
            value={pr.projectId ?? ""}
            onValueChange={(value) => call(rpc.call("prs_set_project", { id: pr.id, projectId: value === "" ? null : value }))}
          >
            <Radio value="">{`Auto${matched}`}</Radio>
            {projects.map((project) => (
              <Radio key={project.id} value={project.id}>
                {project.name}
              </Radio>
            ))}
          </Radios>
        </SubContent>
      </Sub>
      <Item asChild>
        <UrlLink href={pr.url}>
          <Icon name="Github" className="size-4" />
          Open on GitHub
        </UrlLink>
      </Item>
      <Separator />
      <Item
        onSelect={() =>
          call(
            rpc.call("prs_remove", { id: pr.id }).then(() => navigate.toPluginPanel(PANEL, { replace: true })),
          )
        }
      >
        <Icon name="CircleX" className="size-4" />
        Remove from Shepherd
      </Item>
    </>
  );
}

/** "3m", "2h", "4d": the card's age, as bb-sidebar shows it. */
function shortAge(iso: string | null | undefined): string {
  if (!iso) return "";
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

const LABEL_TONE: Record<Tone, string> = {
  critical: "text-destructive",
  warning: "text-amber-600 dark:text-amber-400",
  active: "text-primary",
  good: "text-emerald-600 dark:text-emerald-400",
  muted: "text-muted-foreground",
};

/** Statuses that are news; the rest show the card's age instead, like bb-sidebar. */
const LOUD: ReadonlySet<Status> = new Set<Status>([
  "needs-you",
  "blocked",
  "error",
  "working",
  "ci-failing",
  "conflict",
  "changes-requested",
  "comments",
  "approved",
  "waiting-others",
  "offline",
]);

/** The dog on a card: shepherding's on/off switch. */
function DogToggle({ pr, report }: { pr: PrView; report: (cause: unknown) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const on = !pr.paused;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={on ? "Shepherding on: click to stop" : "Shepherding off: click to start"}
      title={on ? "Shepherding on: click to stop" : "Shepherding off: click to start"}
      onClick={(event) => {
        event.stopPropagation();
        rpc.call("prs_pause", { id: pr.id, paused: on }).catch(report);
      }}
      className={cn(
        "pointer-events-auto relative inline-flex h-[18px] w-7 shrink-0 items-center justify-center rounded-full transition-colors",
        on ? "bg-primary/15 ring-1 ring-inset ring-primary/40" : "opacity-60 ring-1 ring-inset ring-border grayscale hover:opacity-100",
      )}
    >
      {pr.status === "working" ? (
        <Icon name="Loading" className="size-3 animate-spin text-primary" />
      ) : (
        <Icon name="shepherd/dog" className={cn("size-3", on ? "text-primary" : "text-muted-foreground")} />
      )}
    </button>
  );
}

/** CI and review glyphs, then the dog switch, for the card's third line. */
function CardGlyphs({ pr, report }: { pr: PrView; report: (cause: unknown) => void }) {
  const s = pr.snapshot;
  const glyph = (name: string, label: string, className: string) => (
    <span title={label} className="inline-flex">
      <Icon name={name} aria-label={label} className={cn("size-3 shrink-0", className)} />
    </span>
  );
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {s === null || s.state !== "OPEN" ? null : s.checks === "FAILURE" ? (
        glyph("CircleX", `CI failing: ${s.failingChecks.join(", ") || "unnamed checks"}`, "text-destructive/80")
      ) : s.checks === "PENDING" ? (
        glyph("Clock", "CI running", "text-muted-foreground/70")
      ) : s.checks === "SUCCESS" ? (
        glyph("CircleCheck", "CI passed", "text-emerald-600/80 dark:text-emerald-400/80")
      ) : null}
      {s?.reviewDecision === "APPROVED" ? (
        <span className="text-[10px] leading-none text-emerald-600 dark:text-emerald-400">approved</span>
      ) : s?.reviewDecision === "CHANGES_REQUESTED" ? (
        <span className="text-[10px] leading-none text-amber-600 dark:text-amber-400">changes</span>
      ) : null}
      {s === null || s.state === "OPEN" ? <DogToggle pr={pr} report={report} /> : null}
    </span>
  );
}

/** One PR as a three-line card, after the user's bb-sidebar thread cards. */
function PrRow({
  pr,
  active,
  projects,
  report,
}: {
  pr: PrView;
  active: boolean;
  projects: Project[];
  report: (cause: unknown) => void;
}) {
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const shown = shownStatus(pr);
  const { label, tone } = STATUS[shown];
  const detail = detailOf(pr);
  const quiet = (pr.paused && shown !== "new") || shown === "merged" || shown === "closed";
  const loud = !pr.paused && LOUD.has(shown);
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <li
          title={`${pr.owner}/${pr.repo}#${pr.number} · ${label}${detail ? `\n${detail}` : ""}`}
          className={cn(
            "group/card relative rounded-md px-2.5 py-1.5 transition-colors duration-150 ease-out motion-reduce:transition-none",
            active ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/60",
          )}
        >
          <button
            type="button"
            aria-current={active ? "page" : undefined}
            aria-label={`${pr.title}, ${label}`}
            onClick={() => navigate.toPluginPanel(PANEL, { subPath: subPathOf(pr) })}
            className="absolute inset-0 cursor-pointer rounded-md"
          />
          <div className="pointer-events-none relative flex h-5 min-w-0 items-center gap-1.5">
            <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
              {shown === "new" ? (
                <span aria-label="New" className="size-1.5 shrink-0 rounded-full bg-primary" />
              ) : (
                <Icon name="GitPullRequest" className="size-3 shrink-0" />
              )}
              <span className="min-w-0 truncate">{pr.projectName ?? `${pr.owner}/${pr.repo}`}</span>
            </span>
            <span className={cn("relative flex h-5 shrink-0 items-center justify-end", shown === "new" ? "min-w-20" : "min-w-14")}>
              <span
                className={cn(
                  "text-[11px] tabular-nums transition-opacity duration-150 group-hover/card:opacity-0 group-has-[[data-state=open]]/card:opacity-0",
                  loud ? cn("font-medium", LABEL_TONE[tone]) : "text-muted-foreground",
                )}
              >
                {loud ? label : shortAge(pr.snapshot?.updatedAt ?? pr.checkedAt)}
              </span>
              {shown === "new" ? (
                <span className="pointer-events-auto absolute inset-y-0 right-6 flex items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover/card:opacity-100">
                  <button
                    type="button"
                    title="Not now: keep it listed, off"
                    aria-label={`Not now: ${pr.repo}#${pr.number}`}
                    className="flex size-6 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                    onClick={(event) => {
                      event.stopPropagation();
                      rpc.call("prs_seen", { id: pr.id }).catch(report);
                    }}
                  >
                    <Icon name="Check" className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Remove from Shepherd"
                    aria-label={`Remove ${pr.repo}#${pr.number}`}
                    className="flex size-6 items-center justify-center rounded text-muted-foreground hover:text-destructive"
                    onClick={(event) => {
                      event.stopPropagation();
                      rpc.call("prs_remove", { id: pr.id }).catch(report);
                    }}
                  >
                    <Icon name="X" className="size-3.5" />
                  </button>
                </span>
              ) : null}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={`Options for ${pr.repo}#${pr.number}`}
                    className="pointer-events-auto absolute inset-y-0 right-0 flex w-6 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity duration-150 hover:text-foreground focus-visible:opacity-100 group-hover/card:opacity-100 data-[state=open]:opacity-100"
                  >
                    <Icon name="MoreHorizontal" className="size-4" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-48">
                  <PrMenuItems pr={pr} projects={projects} menu={DROPDOWN} report={report} />
                </DropdownMenuContent>
              </DropdownMenu>
            </span>
          </div>
          <div
            className={cn(
              "pointer-events-none relative mt-0.5 truncate text-sm",
              quiet ? "text-muted-foreground" : "text-foreground",
              shown === "needs-you" && "font-medium",
            )}
          >
            <span className="text-muted-foreground">#{pr.number}</span> {pr.title}
          </div>
          <div className="pointer-events-none relative mt-0.5 flex h-4 items-center gap-1.5 text-[11px] text-muted-foreground">
            <Icon name="GitBranch" className="size-3 shrink-0 text-muted-foreground/60" />
            <span className="min-w-0 flex-1 truncate font-mono">{pr.snapshot?.headRef ?? `${pr.owner}/${pr.repo}`}</span>
            <CardGlyphs pr={pr} report={report} />
          </div>
        </li>
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-48">
        <PrMenuItems pr={pr} projects={projects} menu={CONTEXT} report={report} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

type Untracked = Array<{ owner: string; repo: string; number: number; title: string; url: string }>;

/** The Shepherd sidebar: add, scan and refresh on top; every PR below, grouped. */
function PrSidebar({ subPath }: PluginNavPanelProps) {
  const { rpc, prs, error, report, refetch } = usePrs();
  const projects = useProjects(report);
  const selected = prIdOf(subPath);
  const [adding, setAdding] = useState(false);
  const [ref, setRef] = useState("");
  const [found, setFound] = useState<Untracked | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(Object.fromEntries([...FOLDED].map((title) => [title, true])));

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
  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (ref.trim() === "") return;
    void run("add", async () => {
      await rpc.call("prs_add", { ref: ref.trim() });
      setRef("");
      setAdding(false);
    });
  };
  const tool = (label: string, icon: string, onClick: () => void, spinning = false) => (
    <Button variant="ghost" size="icon" className="size-7 text-muted-foreground" aria-label={label} disabled={busy !== null} onClick={onClick}>
      <Icon name={icon} className={cn("size-4", spinning && "animate-spin")} />
    </Button>
  );

  return (
    <nav className="flex h-full min-h-0 flex-col" aria-label="Shepherded PRs">
      <div className="flex h-10 shrink-0 items-center gap-1 px-2.5">
        <Icon name="shepherd/dog" className="size-4 text-muted-foreground" />
        <span className="flex-1 text-xs font-medium text-muted-foreground">Pull requests</span>
        {tool("Add a PR", "Plus", () => setAdding(!adding))}
        {tool("Find my open PRs on GitHub", "Search", () => void run("scan", async () => setFound((await rpc.call("prs_scan")).prs)))}
        {tool(
          "Check GitHub now",
          "ArrowReloadHorizontal",
          () =>
            void run("check", async () => {
              await rpc.call("prs_check");
              refetch();
            }),
          busy === "check",
        )}
      </div>
      {adding ? (
        <form onSubmit={add} className="flex shrink-0 gap-1 px-2 pb-2">
          <Input
            autoFocus
            value={ref}
            onChange={(event) => setRef(event.target.value)}
            onKeyDown={(event) => event.key === "Escape" && setAdding(false)}
            placeholder="PR URL or owner/repo#123"
            aria-label="PR to add"
            className="h-8 text-xs"
          />
        </form>
      ) : null}
      {error === null ? null : (
        <p role="alert" className="shrink-0 px-3 pb-2 text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {found === null ? null : (
          <section className="mb-3 rounded-md border border-border p-1">
            <div className="flex items-center gap-1 px-1.5 py-1 text-xs text-muted-foreground">
              <span className="flex-1">Your open PRs not listed · {found.length}</span>
              {found.length > 1 ? (
                <button
                  type="button"
                  className="hover:text-foreground"
                  onClick={() => {
                    for (const pr of found) rpc.call("prs_add", { ref: pr.url }).catch(report);
                    setFound([]);
                  }}
                >
                  Add all
                </button>
              ) : null}
              <button type="button" aria-label="Close" className="hover:text-foreground" onClick={() => setFound(null)}>
                <Icon name="X" className="size-3.5" />
              </button>
            </div>
            <ul>
              {found.map((pr) => (
                <li key={pr.url} className="flex h-8 items-center gap-2 rounded-md px-1.5 text-xs hover:bg-sidebar-accent/60">
                  <span className="max-w-[40%] shrink truncate text-muted-foreground/70">
                    {pr.repo}#{pr.number}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{pr.title}</span>
                  <button
                    type="button"
                    aria-label={`Add ${pr.repo}#${pr.number}`}
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => {
                      setFound((current) => current?.filter((candidate) => candidate.url !== pr.url) ?? null);
                      rpc.call("prs_add", { ref: pr.url }).catch(report);
                    }}
                  >
                    <Icon name="Plus" className="size-4" />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {prs === null ? (
          <p className="px-2.5 text-xs text-muted-foreground">Loading…</p>
        ) : prs.length === 0 ? (
          <p className="px-2.5 text-xs text-muted-foreground">
            No PRs yet. Agents add the PRs they open; use + or the search button to add yours.
          </p>
        ) : (
          GROUPS.map((group) => {
            const rows = prs.filter((pr) => group.statuses.includes(pr.status));
            if (rows.length === 0) return null;
            const folded = collapsed[group.title] === true;
            return (
              <section key={group.title} className="mb-1">
                <button
                  type="button"
                  aria-expanded={!folded}
                  onClick={() => setCollapsed({ ...collapsed, [group.title]: !folded })}
                  className="flex h-8 w-full items-center gap-2 px-2.5 text-left text-xs text-muted-foreground hover:text-foreground"
                >
                  <span>{group.title}</span>
                  <span className="tabular-nums text-muted-foreground/60">{rows.length}</span>
                  <span aria-hidden className="h-px flex-1 bg-border" />
                  <Icon name={folded ? "ChevronDown" : "ChevronUp"} className="size-3.5" />
                </button>
                {folded ? null : (
                  <ul>
                    {rows.map((pr) => (
                      <PrRow key={pr.id} pr={pr} active={pr.id === selected} projects={projects} report={report} />
                    ))}
                  </ul>
                )}
              </section>
            );
          })
        )}
      </div>
    </nav>
  );
}

/** A right-sidebar section with a title that folds it. */
function Section({ title, children, defaultOpen = true }: { title: ReactNode; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="border-b border-border px-3 py-2.5 last:border-b-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-1.5 pb-1.5 text-left text-xs font-semibold text-foreground"
      >
        <span className="flex-1">{title}</span>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} className="size-3.5 text-muted-foreground" />
      </button>
      {open ? children : null}
    </section>
  );
}

/** A labelled on/off switch. */
function Switch({ on, onToggle, disabled = false }: { on: boolean; onToggle: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      disabled={disabled}
      onClick={onToggle}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
        on ? "bg-emerald-500" : "bg-muted-foreground/30",
      )}
    >
      <span className={cn("inline-block size-4 rounded-full bg-background shadow transition-transform", on ? "translate-x-4" : "translate-x-0.5")} />
    </button>
  );
}

/** Everything about the selected PR, beside its conversation. */
function PrDetails({ pr, projects, report }: { pr: PrView; projects: Project[]; report: (cause: unknown) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const s = pr.snapshot;
  const open = s?.state === "OPEN";
  const shown = shownStatus(pr);
  const detail = detailOf(pr);
  const call = (work: Promise<unknown>) => void work.catch(report);
  const matched = pr.projectId === null && pr.projectName !== null ? ` (${pr.projectName})` : " (no match)";
  return (
    <aside className="flex w-72 shrink-0 flex-col overflow-y-auto border-l border-border bg-sidebar/40" aria-label="PR details">
      <Section title="Shepherding">
        <div className="flex items-center gap-2.5 px-1">
          <Switch on={!pr.paused} disabled={!open} onToggle={() => call(rpc.call("prs_pause", { id: pr.id, paused: !pr.paused }))} />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold">{pr.paused ? "Off" : "On"}</div>
            <div className="text-[11px] text-muted-foreground">
              {pr.paused ? "Listed only. Nothing is watched." : "Watches every change and fixes easy problems."}
            </div>
          </div>
        </div>
        {pr.paused || !open ? null : (
          <Button
            variant="outline"
            size="sm"
            className="mt-2 h-7"
            disabled={pr.status === "working"}
            onClick={() => call(rpc.call("prs_recheck", { id: pr.id }))}
          >
            <Icon name="ArrowReloadHorizontal" className="size-3.5" />
            Re-check now
          </Button>
        )}
      </Section>
      <Section title="Status">
        <div className="space-y-1.5 px-1 text-xs">
          <StatusChip status={shown} />
          {detail ? <p className="leading-relaxed">{detail}</p> : null}
          <p className="text-[11px] text-muted-foreground">
            {pr.outcomeAt ? `Assessed ${ago(pr.outcomeAt)} · ` : ""}checked {ago(pr.checkedAt)}
          </p>
        </div>
      </Section>
      <Section title="Pull request">
        <dl className="grid grid-cols-[76px_minmax(0,1fr)] gap-x-2 gap-y-1.5 px-1 text-xs">
          <dt className="text-muted-foreground">Project</dt>
          <dd className="min-w-0">
            <select
              aria-label="Project this PR is shepherded in"
              value={pr.projectId ?? ""}
              onChange={(event) => call(rpc.call("prs_set_project", { id: pr.id, projectId: event.target.value === "" ? null : event.target.value }))}
              className="w-full truncate rounded border border-border bg-transparent px-1 py-0.5 text-xs"
            >
              <option value="">{`Auto${matched}`}</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </dd>
          <dt className="text-muted-foreground">Branch</dt>
          <dd className="truncate font-mono">{s?.headRef ?? "—"}</dd>
          <dt className="text-muted-foreground">Review</dt>
          <dd>{s?.reviewDecision === "APPROVED" ? "Approved" : s?.reviewDecision === "CHANGES_REQUESTED" ? "Changes requested" : s?.reviewDecision === "REVIEW_REQUIRED" ? "Required" : "—"}</dd>
          <dt className="text-muted-foreground">Mergeable</dt>
          <dd>{s?.mergeable === "MERGEABLE" ? "Yes" : s?.mergeable === "CONFLICTING" ? "Conflicts" : "Checking"}</dd>
          <dt className="text-muted-foreground">Threads</dt>
          <dd>{s ? `${s.unresolvedThreadIds.length} unresolved` : "—"}</dd>
        </dl>
      </Section>
      <Section title={`Checks${s ? ` · ${s.checks === "SUCCESS" ? "passing" : s.checks === "FAILURE" ? "failing" : s.checks === "PENDING" ? "running" : "none"}` : ""}`}>
        <div className="space-y-1 px-1 text-xs">
          {s === null || s.failingChecks.length === 0 ? (
            <p className="text-muted-foreground">{s?.checks === "PENDING" ? "Checks are running." : s?.checks === "SUCCESS" ? "All checks passed." : "No failing checks."}</p>
          ) : (
            s.failingChecks.map((name) => (
              <div key={name} className="flex items-center gap-1.5">
                <span className="size-1.5 shrink-0 rounded-full bg-destructive" />
                <span className="truncate">{name}</span>
              </div>
            ))
          )}
        </div>
      </Section>
      <Section title="History">
        <PrHistory id={pr.id} />
      </Section>
    </aside>
  );
}

/** The selected PR: its conversation (or a prompt to turn shepherding on), with its details on the right. */
function PrScreen({ id }: { id: string }) {
  const { rpc, prs, error, report } = usePrs();
  const projects = useProjects(report);
  const [busy, setBusy] = useState(false);
  const pr = prs?.find((candidate) => candidate.id === id) ?? null;
  useEffect(() => {
    if (pr !== null && pr.seenAt === null) rpc.call("prs_seen", { id: pr.id }).catch(() => undefined);
  }, [rpc, pr?.id, pr?.seenAt]);
  if (prs === null) return <div className="p-6 text-sm text-muted-foreground">Loading…</div>;
  if (pr === null) return <div className="p-6 text-sm text-muted-foreground">Shepherd does not list {id}.</div>;
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(false);
    }
  };
  const open = pr.snapshot?.state === "OPEN";
  const matched = pr.projectId === null && pr.projectName !== null ? ` (${pr.projectName})` : " (no match)";
  return (
    <div className="flex h-full min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-sm font-semibold">{pr.title}</h1>
            <UrlLink href={pr.url} className="font-mono text-xs text-muted-foreground hover:underline">
              {pr.owner}/{pr.repo}#{pr.number} ↗
            </UrlLink>
          </div>
          {!open ? (
            <StatusChip status={pr.status} />
          ) : pr.paused ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-xs font-semibold text-muted-foreground">
              <Icon name="shepherd/dog" className="size-3.5 opacity-60" /> Off
            </span>
          ) : (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
              <Icon name="shepherd/dog" className="size-3.5" /> Shepherding
            </span>
          )}
        </header>
        {error === null ? null : <p role="alert" className="px-4 pt-2 text-xs text-destructive">{error}</p>}
        {pr.paused && open ? (
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6">
            <div className="max-w-md text-center">
              <Icon name="shepherd/dog" className="mx-auto size-9 text-primary" />
              <h2 className="mt-2 text-base font-semibold">Shepherd this PR?</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {pr.addedBy === "tool" || pr.addedBy === "harvest" ? "An agent opened it and listed it here. " : ""}Shepherding is off. Turn it on and the
                shepherd will:
              </p>
              <ul className="mx-auto mt-2 max-w-sm list-disc space-y-0.5 pl-5 text-left text-sm text-muted-foreground">
                <li>look at every change: comments, reviews, CI, edits</li>
                <li>fix easy problems itself and push them to the PR</li>
                <li>ask you here when something needs you</li>
              </ul>
              <div className="mt-4 flex items-center justify-center gap-2 text-xs text-muted-foreground">
                Runs in
                <select
                  aria-label="Project this PR is shepherded in"
                  value={pr.projectId ?? ""}
                  onChange={(event) =>
                    void run(() => rpc.call("prs_set_project", { id: pr.id, projectId: event.target.value === "" ? null : event.target.value }))
                  }
                  className="rounded border border-border bg-transparent px-2 py-1 text-xs text-foreground"
                >
                  <option value="">{`Auto${matched}`}</option>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="mt-4 flex justify-center gap-2">
                <Button disabled={busy} onClick={() => void run(() => rpc.call("prs_pause", { id: pr.id, paused: false }))}>
                  <Icon name="shepherd/dog" className="size-4" />
                  Turn on shepherding
                </Button>
                <Button variant="outline" disabled={busy} onClick={() => void run(() => rpc.call("prs_remove", { id: pr.id }))}>
                  Remove from list
                </Button>
              </div>
            </div>
          </div>
        ) : pr.shepherdThreadId !== null ? (
          <ThreadChat key={pr.shepherdThreadId} threadId={pr.shepherdThreadId} variant="full" layout="contained" className="min-h-0 flex-1" />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
            <p>{open ? "The shepherd hasn't needed to start a conversation for this PR yet." : "This PR is done."}</p>
            {open ? (
              <Button variant="outline" disabled={busy} onClick={() => void run(() => rpc.call("prs_open_chat", { id: pr.id }))}>
                <Icon name="MessageSquare" className="size-4" />
                Talk to the shepherd
              </Button>
            ) : null}
          </div>
        )}
      </div>
      <PrDetails pr={pr} projects={projects} report={report} />
    </div>
  );
}

/** The main area: the selected PR's conversation; with none selected, the most urgent PR. */
function ShepherdPage({ subPath }: PluginNavPanelProps) {
  const { prs } = usePrs();
  const navigate = useBbNavigate();
  const id = prIdOf(subPath);
  useEffect(() => {
    if (id !== null || prs === null) return;
    const first = firstPr(prs);
    if (first !== null) navigate.toPluginPanel(PANEL, { subPath: subPathOf(first), replace: true });
  }, [id, prs, navigate]);
  if (id === null) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        {prs !== null && prs.length === 0 ? "No PRs yet. Add one from the sidebar." : "Loading…"}
      </div>
    );
  }
  return <PrScreen key={id} id={id} />;
}

function useNeedsYouBadge() {
  const { prs } = usePrs();
  const count = prs?.filter((pr) => pr.status === "needs-you" || pr.status === "blocked" || pr.status === "error").length ?? 0;
  return count === 0 ? null : { count, tone: "critical" as const, label: `${count} PR(s) need you` };
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "shepherd",
    title: "Shepherd",
    icon: "shepherd/dog",
    path: PANEL,
    component: ShepherdPage,
    experimental_sidebar: PrSidebar,
    experimental_useBadge: useNeedsYouBadge,
  });
});
