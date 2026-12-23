// server/core.test.ts — tests for PR parsing, wake decisions and statuses.
//
// What: covers the rules that decide when a shepherd agent is woken and what
// the panel shows.
// Why: a wrong rule here either burns model tokens every poll or silently
// never wakes the shepherd.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  findPrLinks,
  parsePrRef,
  parseRepoMap,
  prId,
  resolveProject,
  repoOfRemote,
  shouldWake,
  statusOf,
  type PrSnapshot,
  type TrackedPr,
} from "./core.ts";

function snap(over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    title: "Fix it",
    url: "https://github.com/o/r/pull/1",
    state: "OPEN",
    isDraft: false,
    author: "me",
    headRef: "feature",
    headRepo: "o/r",
    updatedAt: "2026-12-22T00:00:00Z",
    baseRef: "main",
    headSha: "abc123",
    checks: "SUCCESS",
    failingChecks: [],
    reviewDecision: null,
    changesRequestedReviewIds: [],
    mergeable: "MERGEABLE",
    unresolvedThreadIds: [],
    otherCommentIds: [],
    ...over,
  };
}

function tracked(over: Partial<TrackedPr> = {}): TrackedPr {
  return {
    owner: "o",
    repo: "r",
    number: 1,
    id: "o/r#1",
    url: "https://github.com/o/r/pull/1",
    title: "Fix it",
    addedAt: "2026-12-22T00:00:00Z",
    addedBy: "tool",
    projectId: null,
    resolvedProjectId: null,
    blocked: null,
    originThreadId: null,
    shepherdThreadId: null,
    paused: false,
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
    ...over,
  };
}

test("finds each PR link once, ignoring issue links", () => {
  const text =
    "Opened https://github.com/Acme/web-app/pull/42 and see https://github.com/acme/web-app/pull/42/files, issue https://github.com/acme/web-app/issues/7, also https://github.com/x/y.z/pull/3.";
  assert.deepEqual(findPrLinks(text).map(prId), ["acme/web-app#42", "x/y.z#3"]);
});

test("parses URLs and owner/repo#n shorthand", () => {
  assert.deepEqual(parsePrRef("acme/web#12"), { owner: "acme", repo: "web", number: 12 });
  assert.equal(parsePrRef("not a pr"), null);
  assert.equal(prId(parsePrRef(" https://github.com/A/B/pull/9 ")!), "a/b#9");
});

test("maps git remotes to repos", () => {
  assert.equal(repoOfRemote("git@github.com:Acme/Web.git"), "acme/web");
  assert.equal(repoOfRemote("https://github.com/acme/web"), "acme/web");
  assert.equal(repoOfRemote("https://gitlab.com/acme/web"), null);
  assert.equal(repoOfRemote(null), null);
});

test("a quiet PR never wakes the shepherd", () => {
  assert.equal(shouldWake(tracked(), snap()), null);
  assert.equal(shouldWake(tracked(), snap({ checks: "PENDING" })), null);
});

test("failing CI wakes once per head commit", () => {
  const failing = snap({ checks: "FAILURE", failingChecks: ["lint"] });
  const print = shouldWake(tracked(), failing);
  assert.notEqual(print, null);
  assert.equal(shouldWake(tracked({ handledFingerprint: print, shepherdThreadId: "thr_1" }), failing), null);
  assert.notEqual(shouldWake(tracked({ handledFingerprint: print, shepherdThreadId: "thr_1" }), { ...failing, headSha: "def456" }), null);
});

test("only comments from other people, and only new ones, wake it", () => {
  const pr = tracked({ seenCommentIds: ["c1"] });
  assert.equal(shouldWake(pr, snap({ otherCommentIds: ["c1"] })), null);
  assert.notEqual(shouldWake(pr, snap({ otherCommentIds: ["c1", "c2"] })), null);
});

test("paused or working PRs are not woken", () => {
  const failing = snap({ checks: "FAILURE" });
  assert.equal(shouldWake(tracked({ paused: true }), failing), null);
  assert.equal(shouldWake(tracked({ workingSince: "2026-12-22T00:00:00Z" }), failing), null);
});

test("merged PRs never wake", () => {
  assert.equal(shouldWake(tracked(), snap({ state: "MERGED", checks: "FAILURE" })), null);
});

test("statuses", () => {
  assert.equal(statusOf(tracked()), "unchecked");
  assert.equal(statusOf(tracked({ snapshot: snap() })), "waiting-review");
  assert.equal(statusOf(tracked({ snapshot: snap({ reviewDecision: "APPROVED" }) })), "approved");
  assert.equal(statusOf(tracked({ snapshot: snap({ checks: "FAILURE" }) })), "ci-failing");
  assert.equal(statusOf(tracked({ snapshot: snap({ state: "MERGED" }) })), "merged");
  assert.equal(statusOf(tracked({ snapshot: snap(), workingSince: "x" })), "working");
  assert.equal(statusOf(tracked({ snapshot: snap(), error: "boom" })), "error");
});

test("needs-you holds until answered, even after CI goes green", () => {
  const failing = snap({ checks: "FAILURE", failingChecks: ["e2e"] });
  const print = shouldWake(tracked(), failing)!;
  const asked = tracked({ snapshot: failing, handledFingerprint: print, outcome: "needs-you", outcomeFingerprint: print });
  assert.equal(statusOf(asked), "needs-you");
  assert.equal(statusOf({ ...asked, snapshot: snap({ checks: "PENDING" }) }), "needs-you");
  assert.equal(statusOf({ ...asked, outcome: null }), "ci-failing");
});

test("a change marked handled without a shepherd thread is retried", () => {
  const failing = snap({ checks: "FAILURE", failingChecks: ["lint"] });
  const print = shouldWake(tracked(), failing)!;
  assert.equal(shouldWake(tracked({ handledFingerprint: print, shepherdThreadId: null }), failing), print);
  assert.equal(shouldWake(tracked({ handledFingerprint: print, shepherdThreadId: "thr_1" }), failing), null);
});

test("blocked shows only while there is something to do", () => {
  const blocked = { kind: "machine" as const, message: "laptop is offline." };
  assert.equal(statusOf(tracked({ snapshot: snap({ checks: "FAILURE" }), blocked })), "blocked");
  assert.equal(statusOf(tracked({ snapshot: snap(), blocked })), "waiting-review");
});

test("repo map parsing", () => {
  const map = parseRepoMap("# checkouts\nAcme/Kernel = kernel-checkout\n\nbad line\nme/x -> X Project");
  assert.deepEqual([...map], [["acme/kernel", "kernel-checkout"], ["me/x", "X Project"]]);
});

test("project resolution: pick, map, remote, fork", () => {
  const projects = [
    { id: "p1", name: "kernel-checkout", gitRemoteUrl: "https://github.com/mirror/kernel.git" },
    { id: "p2", name: "fork-clone", gitRemoteUrl: "git@github.com:me/linux.git" },
    { id: "p3", name: "upstream", gitRemoteUrl: "https://github.com/o/r" },
  ];
  const fork = snap({ headRepo: "me/linux" });
  const none = new Map<string, string>();
  assert.equal(resolveProject(tracked({ snapshot: snap() }), projects, none)?.id, "p3");
  assert.equal(resolveProject(tracked({ owner: "acme", repo: "linux", snapshot: fork }), projects, none)?.id, "p2");
  const map = parseRepoMap("acme/linux = kernel-checkout");
  assert.equal(resolveProject(tracked({ owner: "acme", repo: "linux", snapshot: fork }), projects, map)?.id, "p1");
  assert.equal(resolveProject(tracked({ projectId: "p2", snapshot: snap() }), projects, none)?.id, "p2");
  assert.equal(resolveProject(tracked({ owner: "x", repo: "y", snapshot: snap({ headRepo: "x/y" }) }), projects, none), null);
});
