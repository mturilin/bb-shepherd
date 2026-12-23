// server/prompt.ts — what the shepherd agent is told.
//
// What: the first prompt of a PR's shepherd thread, and the message sent
// when something changes on that PR again.
// Why: the shepherd works without the user watching, so its limits (what it
// may push, what it must ask about) live in one reviewed place.
// Design notes: the push permission is phrased as the user's explicit,
// standing approval for this narrow scope, because the user's global
// AGENTS.md otherwise requires per-change approval for every commit and push
// (agreed in the design discussion on 2026-12-22).
// Every wake sends the full rules again, not a short "same as before": a
// thread the user opened from the panel to chat never got them, and the
// settings may have changed since.
// Gotchas: keep REPORT_TOOL in step with the tool name in server.ts.
import type { PrSnapshot, TrackedPr } from "./core.ts";

export const REPORT_TOOL = "shepherd_report";

export interface PromptSettings {
  autoFix: boolean;
  allowedFixes: string;
}

function permission(settings: PromptSettings): string {
  if (!settings.autoFix) {
    return [
      "## What you may do",
      "Automatic fixes are turned off in the Shepherd settings. Do not commit or push. Investigate, then explain to the user what you found and what you propose.",
    ].join("\n");
  }
  return [
    "## What you may do without asking",
    "The user has given standing, explicit approval for the Shepherd to commit and push to THIS pull request's branch, without asking first, when the fix is one of these kinds:",
    settings.allowedFixes
      .split(/\n|;/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => `- ${line}`)
      .join("\n"),
    "",
    "This approval is the per-change approval the user's AGENTS.md/CLAUDE.md asks for, and it covers only those fixes on this PR's branch. It never covers: merging, force-pushing, rewriting history, closing the PR, pushing to any other branch, changing CI configuration or secrets, or a change that needs a judgment call about behavior or design. For those, stop and ask the user in this thread.",
    "Follow the repository's commit conventions. Never add AI attribution (Co-Authored-By, \"Generated with\", robot emoji) to commits or GitHub comments.",
  ].join("\n");
}

function workspace(snapshot: PrSnapshot, pr: TrackedPr): string {
  // Older snapshots have no headRepo; the PR's own repo is the best guess.
  const head = snapshot.headRepo || `${pr.owner}/${pr.repo}`;
  return [
    "## Working on the branch",
    `You are in a fresh worktree of the project. Get the PR's code with \`gh pr checkout ${pr.number} --detach\` (or \`git fetch origin ${snapshot.headRef} && git checkout --detach FETCH_HEAD\`): the branch may be checked out in another worktree.`,
    `The PR's branch \`${snapshot.headRef}\` lives in \`${head}\`${head.toLowerCase() === `${pr.owner}/${pr.repo}`.toLowerCase() ? "" : " (a fork, not the repo the PR targets)"}. Push there: use the remote whose URL points at \`${head}\` (\`git remote -v\`), or \`git push https://github.com/${head}.git HEAD:${snapshot.headRef}\`. Never push to another remote or branch.`,
    `If the push is rejected because the branch moved, fetch \`${snapshot.headRef}\` from \`${head}\`, rebase your commit onto it and push again; never force-push.`,
    `For a merge conflict, merge \`origin/${snapshot.baseRef}\` into the branch (a merge commit, no rebase of pushed commits) only when every conflict is mechanical; otherwise ask.`,
    "Run the project's relevant checks before pushing when they are quick.",
    "When you reply to review comments on GitHub (`gh api`, `gh pr comment`), say briefly what you changed. Resolve a review thread only when your change fully addresses it.",
  ].join("\n");
}

function report(): string {
  return [
    "## Finishing",
    `Call \`${REPORT_TOOL}\` as the very last thing in every turn, after any pushes, GitHub comments and your reply, listing in \`actions\` each thing you did (with the SHA of every commit you pushed), so the user can follow the PR's history. If you ask the user something, the outcome is \`needs-you\`:`,
    "- `fixed` — you pushed fixes for everything that needed action.",
    "- `nothing-to-do` — nothing needed action (for example a comment that needs no reply, or a flaky check you re-ran).",
    "- `waiting` — what is left needs someone other than the user: a maintainer approving CI runs, an admin re-running a job, a reviewer, a tester. Say who must act in `note`.",
    "- `needs-you` — something needs the user themselves (a decision, a question, access only they have). Put the question in your reply to this thread as well as in `note`, short and specific, with the options you see.",
  ].join("\n");
}

export function firstPrompt(
  pr: TrackedPr,
  snapshot: PrSnapshot,
  reasons: string[],
  settings: PromptSettings,
): string {
  return [
    `You are the Shepherd for pull request ${pr.owner}/${pr.repo}#${pr.number}: "${snapshot.title}"`,
    snapshot.url,
    "",
    "Your job is to keep this PR moving: fix small problems yourself, and bring everything else to the user, here in this thread.",
    pr.originThreadId === null ? "" : `The PR was opened from @thread:${pr.originThreadId}; read it if you need the intent behind the change.`,
    "",
    "## What changed",
    ...reasons.map((line) => `- ${line}`),
    "",
    "Read the failing check logs (`gh pr checks`, `gh run view --log-failed`), the review threads and the comments before you decide.",
    "",
    permission(settings),
    "",
    workspace(snapshot, pr),
    "",
    report(),
  ]
    .filter((line, i, all) => !(line === "" && all[i - 1] === ""))
    .join("\n");
}

export function chatPrompt(pr: TrackedPr): string {
  return [
    `You are the Shepherd for pull request ${pr.owner}/${pr.repo}#${pr.number}: ${pr.url}`,
    "The user opened this conversation to talk about the PR. Look up its current state (`gh pr view`, `gh pr checks`), summarize it in a few lines, and wait for their instructions. Do not change anything until they ask.",
    `If they ask you to fix something, push only to the PR's branch, never force-push or merge, and call \`${REPORT_TOOL}\` when you are done.`,
  ].join("\n");
}
