// server/triage.ts — the cheap model that watches every change on a PR.
//
// What: builds a description of what changed on a PR since it was last
// assessed, asks a small model (Gemini Helium through the `agy` CLI by
// default) whether that matters, and parses its structured answer.
// Why: anything can happen on a PR — comments from anyone, edits, reviews,
// cancelled runs, pushes — and every change must be looked at. Waking the
// coding model for each one is too expensive; a small model can tell
// "nothing changes the next step" from "someone has to think about this".
// Design notes:
// - One non-interactive `agy -p` run in plan mode, with a JSON schema: no
//   tools, no worktree, no thread. The PR data is in the prompt.
// - Three answers: fine (nothing to do), waiting (someone other than the
//   user must act), escalate (work, a reply, a decision, or unsure). Only
//   the coding model may decide that the user is needed.
// - Pure prompt/diff builders are exported for tests.
// Gotchas: runs on the bb server host; `agy` must be installed and signed in
// there (the "Triage command" setting points at it). Each run is a short
// conversation in agy's own history.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PrSnapshot, TrackedPr } from "./core.ts";
import type { GitHubItem } from "./history.ts";

const run = promisify(execFile);

export type TriageDecision = "fine" | "waiting" | "escalate";

export interface TriageResult {
  decision: TriageDecision;
  /** One status line for the panel. */
  note: string;
  /** For the coding model when escalating: what changed and why it matters. */
  summary: string;
}

const SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    decision: { type: "string", enum: ["fine", "waiting", "escalate"] },
    note: { type: "string" },
    summary: { type: "string" },
  },
  required: ["decision", "note", "summary"],
});

/** Differences between two snapshots, one line each. */
export function snapshotChanges(before: PrSnapshot | null, after: PrSnapshot): string[] {
  if (before === null) return ["First look at this PR."];
  const lines: string[] = [];
  if (before.state !== after.state) lines.push(`State: ${before.state} → ${after.state}.`);
  if (before.isDraft !== after.isDraft) lines.push(after.isDraft ? "Marked as draft." : "Marked ready for review.");
  if (before.title !== after.title) lines.push(`Title changed to "${after.title}".`);
  if (before.headSha !== after.headSha) lines.push(`New head commit ${after.headSha.slice(0, 8)} (was ${before.headSha.slice(0, 8)}).`);
  const failedBefore = [...before.failingChecks].sort().join(", ");
  const failedNow = [...after.failingChecks].sort().join(", ");
  if (before.checks !== after.checks || failedBefore !== failedNow) {
    lines.push(`CI: ${before.checks}${failedBefore ? ` (${failedBefore})` : ""} → ${after.checks}${failedNow ? ` (${failedNow})` : ""}.`);
  }
  if (before.reviewDecision !== after.reviewDecision) lines.push(`Review decision: ${before.reviewDecision ?? "none"} → ${after.reviewDecision ?? "none"}.`);
  if (before.mergeable !== after.mergeable) lines.push(`Mergeable: ${before.mergeable} → ${after.mergeable}.`);
  if (before.unresolvedThreadIds.length !== after.unresolvedThreadIds.length) {
    lines.push(`Unresolved review threads: ${before.unresolvedThreadIds.length} → ${after.unresolvedThreadIds.length}.`);
  }
  if (before.updatedAt !== after.updatedAt && lines.length === 0) {
    lines.push("The PR was updated (a comment, edit, label or review; see the timeline below).");
  }
  return lines;
}

/** The triage prompt: the PR now, what changed, and the last assessment. */
export function triagePrompt(pr: TrackedPr, snapshot: PrSnapshot, changes: string[], items: GitHubItem[]): string {
  const timeline = items.length === 0
    ? "(no new timeline items)"
    : items.map((item) => `- ${item.at} ${item.actor || "someone"} ${item.kind}: ${item.text}`).join("\n");
  return [
    "You watch a GitHub pull request for its author. Something on it changed. Decide whether it matters.",
    "You have no tools. Do not run commands, open links or look anything up: answer only from the information below, in the required JSON.",
    "",
    `PR: ${pr.owner}/${pr.repo}#${pr.number} "${snapshot.title}" (${snapshot.url})`,
    `Now: state ${snapshot.state}${snapshot.isDraft ? " (draft)" : ""}; CI ${snapshot.checks}${snapshot.failingChecks.length ? ` (failing: ${snapshot.failingChecks.join(", ")})` : ""}; review ${snapshot.reviewDecision ?? "none"}; mergeable ${snapshot.mergeable}; unresolved review threads ${snapshot.unresolvedThreadIds.length}.`,
    `Previous assessment: ${pr.outcome ?? "none"}${pr.outcomeNote ? ` — ${pr.outcomeNote}` : ""}`,
    "",
    "What changed since then:",
    ...changes.map((line) => `- ${line}`),
    "",
    "New timeline items (comments, reviews, commits, labels) since then:",
    timeline,
    "",
    "Answer with:",
    '- decision "fine": nothing anyone needs to do right now beyond normal progress (a bot refreshed a comment or label, CI started or passed, a routine update consistent with the previous assessment).',
    '- decision "waiting": the next step belongs to someone other than the author: a maintainer, reviewer, tester, or CI approval. Say who in note.',
    '- decision "escalate": anything that may need a code change, a reply, a decision by the author, or that you are unsure about — for example a new comment or review from a person, a failing check, a conflict, a question, the PR closed or edited by someone else.',
    "When in doubt, escalate. note: one short status line for a dashboard. summary: for the engineer who handles an escalation, what changed and why it matters; empty otherwise.",
  ].join("\n");
}

/**
 * Runs one triage, retrying once when the CLI produces no answer (the model
 * sometimes reaches for a tool; plan mode refuses it and the run ends
 * empty). Tools stay refused on purpose: the prompt holds text anyone can
 * write on GitHub. Throws with the CLI's own reason after the retry.
 */
export async function triage(command: string, model: string, prompt: string): Promise<TriageResult> {
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const text = attempt === 0 ? prompt : `${prompt}\n\nReminder: no tools are available. Reply with the JSON object only.`;
    const { stdout, stderr } = await run(
      command,
      ["-p", text, "--model", model, "--mode", "plan", "--output-format", "json", "--json-schema", SCHEMA, "--print-timeout", "180s"],
      { timeout: 240_000, maxBuffer: 8 * 1024 * 1024 },
    );
    if (stdout.trim() === "") {
      lastError = stderr.trim().split("\n").at(-1)?.slice(0, 300) || "no output";
      continue;
    }
    return parseTriage(stdout);
  }
  throw new Error(`triage produced no answer: ${lastError}`);
}

function parseTriage(stdout: string): TriageResult {
  const out = JSON.parse(stdout);
  const result = out.structured_output ?? JSON.parse(String(out.response ?? "{}"));
  if (!["fine", "waiting", "escalate"].includes(result?.decision)) {
    throw new Error(`triage answered off-schema: ${String(stdout).slice(0, 200)}`);
  }
  return {
    decision: result.decision,
    note: String(result.note ?? "").trim().slice(0, 500),
    summary: String(result.summary ?? "").trim().slice(0, 2000),
  };
}
