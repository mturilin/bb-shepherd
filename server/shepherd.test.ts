// server/shepherd.test.ts — tests for Shepherd thread lifecycle and provider rotation.
//
// What: covers rotating shepherd threads when the configured provider changes,
// preserving the old thread when the target host is offline, and updating the
// sticky model when reusing a thread on the same provider.
// Why: BB cannot switch a thread's provider in place, so stale threads must be
// archived and replaced without losing them on transient host-offline errors.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TrackedPr } from "./core.ts";
import type { GitHub } from "./github.ts";
import type { HistoryStore } from "./history.ts";
import { createShepherd, type EngineSettings } from "./shepherd.ts";

function makePr(over: Partial<TrackedPr> = {}): TrackedPr {
  return {
    owner: "acme",
    repo: "app",
    number: 42,
    id: "acme/app#42",
    url: "https://github.com/acme/app/pull/42",
    title: "Fix bug",
    addedAt: "2026-12-22T00:00:00Z",
    addedBy: "ui",
    projectId: "proj_1",
    resolvedProjectId: "proj_1",
    blocked: null,
    originThreadId: null,
    originProjectId: null,
    seenAt: "2026-12-22T00:00:00Z",
    shepherdThreadId: "thr_old",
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
    waitingChecks: [],
    pendingReport: null,
    assessedSignature: null,
    baseline: null,
    assessedAt: null,
    rebaseline: null,
    triageError: null,
    ...over,
  };
}

function makeHarness(options: {
  initialPr: TrackedPr;
  existingThread: { id: string; providerId: string; archivedAt: number | null; environmentId: string | null; status: string };
  settings: Partial<EngineSettings>;
  hostOnline?: boolean;
}) {
  let stored: TrackedPr[] = [options.initialPr];
  const archived: string[] = [];
  const updated: Array<{ threadId: string; model?: string | null; visibility?: string }> = [];
  const spawned: Array<{ providerId?: string; model?: string }> = [];
  const sent: string[] = [];
  const disposers: Array<() => void> = [];

  const bb = {
    storage: {
      kv: {
        async get() {
          return structuredClone(stored);
        },
        async set(_key: string, value: TrackedPr[]) {
          stored = structuredClone(value);
        },
      },
    },
    realtime: { publish() {} },
    log: { info() {}, warn() {} },
    onDispose(fn: () => void) {
      disposers.push(fn);
    },
    sdk: {
      projects: {
        async list() {
          return [{ id: "proj_1", name: "app", kind: "standard", gitRemoteUrl: "git@github.com:acme/app.git" }];
        },
        async get() {
          return { id: "proj_1", name: "app", sources: [{ hostId: "host_1", isDefault: true }] };
        },
      },
      hosts: {
        async get() {
          return { id: "host_1", name: "kitchen", status: options.hostOnline === false ? "disconnected" : "connected" };
        },
      },
      environments: {
        async get() {
          return { id: "env_1", hostId: "host_1" };
        },
      },
      threads: {
        async get({ threadId }: { threadId: string }) {
          if (threadId === options.existingThread.id) return options.existingThread;
          return { id: threadId, providerId: options.settings.providerId ?? "antigravity-cli", archivedAt: null, environmentId: "env_1", status: "idle", visibility: "hidden" };
        },
        async spawn(args: { providerId?: string; model?: string }) {
          spawned.push({ providerId: args.providerId, model: args.model });
          return { id: "thr_new" };
        },
        async send({ threadId }: { threadId: string }) {
          sent.push(threadId);
        },
        async update(args: { threadId: string; model?: string | null; visibility?: string }) {
          updated.push(args);
        },
        async archive({ threadId }: { threadId: string }) {
          archived.push(threadId);
        },
      },
    },
  } as unknown as BbPluginApi;

  const github = {} as GitHub;
  const history = {
    async read() { return { events: [], github: { updatedAt: null, fetchedAt: null, items: [] } }; },
    async exists() { return true; },
    async log() {},
    async cacheGitHub() {},
    async remove() {},
  } as unknown as HistoryStore;

  const engineSettings: EngineSettings = {
    autoFix: true,
    allowedFixes: "",
    providerId: "antigravity-cli",
    model: "gemini-4-neon",
    harvestLinks: true,
    archiveOnMerge: true,
    repoProjects: "",
    sidebarThreads: "needs-you",
    triageCommand: "agy",
    triageModel: "gemini-helium",
    ...options.settings,
  };

  const shepherd = createShepherd(bb, github, async () => engineSettings, history);
  const cleanup = () => {
    for (const fn of disposers) fn();
  };
  return { shepherd, archived, updated, spawned, sent, getStored: () => stored, cleanup };
}

test("openChat rotates to a new thread and archives the old one when providerId mismatches", async () => {
  const h = makeHarness({
    initialPr: makePr({ shepherdThreadId: "thr_old" }),
    existingThread: { id: "thr_old", providerId: "claude-code", archivedAt: null, environmentId: "env_1", status: "error" },
    settings: { providerId: "antigravity-cli", model: "gemini-4-neon" },
  });
  try {
    const threadId = await h.shepherd.openChat("acme/app#42");
    assert.equal(threadId, "thr_new");
    assert.deepEqual(h.spawned, [{ providerId: "antigravity-cli", model: "gemini-4-neon" }]);
    assert.deepEqual(h.archived, ["thr_old"]);
    assert.equal(h.getStored()[0]!.shepherdThreadId, "thr_new");
  } finally {
    h.cleanup();
  }
});

test("openChat does not archive the old thread if the host is offline when rotating", async () => {
  const h = makeHarness({
    initialPr: makePr({ shepherdThreadId: "thr_old" }),
    existingThread: { id: "thr_old", providerId: "claude-code", archivedAt: null, environmentId: "env_1", status: "idle" },
    settings: { providerId: "antigravity-cli", model: "gemini-4-neon" },
    hostOnline: false,
  });
  try {
    await assert.rejects(() => h.shepherd.openChat("acme/app#42"), /offline/);
    assert.deepEqual(h.archived, []);
    assert.deepEqual(h.spawned, []);
    assert.equal(h.getStored()[0]!.shepherdThreadId, "thr_old");
  } finally {
    h.cleanup();
  }
});

test("openChat reuses thread and updates sticky model when providerId matches", async () => {
  const h = makeHarness({
    initialPr: makePr({ shepherdThreadId: "thr_old" }),
    existingThread: { id: "thr_old", providerId: "antigravity-cli", archivedAt: null, environmentId: "env_1", status: "idle" },
    settings: { providerId: "antigravity-cli", model: "gemini-4-neon" },
  });
  try {
    const threadId = await h.shepherd.openChat("acme/app#42");
    assert.equal(threadId, "thr_old");
    assert.deepEqual(h.spawned, []);
    assert.deepEqual(h.archived, []);
    assert.deepEqual(h.updated, [{ threadId: "thr_old", model: "gemini-4-neon" }]);
  } finally {
    h.cleanup();
  }
});
