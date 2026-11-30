import { describe, expect, test } from "bun:test";
import { getDefaultConfig } from "../src/config.ts";
import type { ExecutionEnvironment, HostHealth } from "../src/environments.ts";
import type { GitHubClient, PrBasicInfo } from "../src/github.ts";
import { Orchestrator, environmentCapacity } from "../src/orchestrator.ts";
import { StateStore } from "../src/state.ts";
import {
  isSafeWorktreeToRemove,
  type ProjectThreadSummary,
  type StartThreadParams,
  type T3Client,
  type T3ThreadInfo,
} from "../src/t3.ts";
import type { AppConfig, PrSnapshot, TrackedSession, TriggerEvent } from "../src/types.ts";

const REPO = "acme/widgets";
const HEALTHY: HostHealth = { reachable: true, cpus: 16, cpuBusy: 0.2, memAvailableRatio: 0.6 };

interface FakeEnv extends ExecutionEnvironment {
  started: StartThreadParams[];
  sent: Array<{ threadId: string; message: string }>;
  cleaned: TrackedSession[];
  killed: string[];
  threadStatus: Map<string, string>;
  foreignThreads: ProjectThreadSummary[];
  health: HostHealth;
  failFirstStart: boolean;
  extraRunning: string[];
}

function makeEnv(name: string, opts: { maxSessions?: number; repos?: string[] } = {}): FakeEnv {
  const repos = new Map((opts.repos ?? [REPO]).map((r) => [r, `/repos/${name}/${r.split("/")[1]}`]));
  let counter = 0;
  const env: FakeEnv = {
    name,
    maxSessions: opts.maxSessions ?? 2,
    started: [],
    sent: [],
    cleaned: [],
    killed: [],
    threadStatus: new Map(),
    foreignThreads: [],
    health: HEALTHY,
    failFirstStart: false,
    extraRunning: [],
    async probeHealth() {
      return env.health;
    },
    async listRunningThreadIds() {
      return [
        ...[...env.threadStatus].filter(([, status]) => status === "running").map(([id]) => id),
        ...env.foreignThreads.filter((t) => t.status === "running").map((t) => t.threadId),
        ...env.extraRunning,
      ];
    },
    async resolveRepoPath(repo) {
      return repos.get(repo.toLowerCase()) ?? null;
    },
    async listRepos() {
      return repos;
    },
    t3: {} as T3Client,
  };
  const t3: T3Client = {
    async listThreads() {
      return env.foreignThreads;
    },
    async planWorktree(_repoPath, headRefName) {
      return { baseRef: `origin/${headRefName}`, branchName: headRefName, usesCustomBranch: false };
    },
    async startThread(params) {
      env.started.push(params);
      if (env.failFirstStart) {
        env.failFirstStart = false;
        throw new Error("Simulated provider quota error");
      }
      const threadId = `${name}-thread-${++counter}`;
      env.threadStatus.set(threadId, "running");
      return {
        threadId,
        threadLink: `https://app.t3.codes/threads/${name}/${threadId}`,
        worktreePath: `/t3/worktrees/${threadId}`,
        worktreeBranch: params.worktreeBranch,
      };
    },
    async sendMessage(threadId, message) {
      env.sent.push({ threadId, message });
    },
    async showThread(threadId): Promise<T3ThreadInfo | null> {
      const status = env.threadStatus.get(threadId);
      if (!status) return null;
      return {
        threadId,
        projectId: "p",
        title: "t",
        link: null,
        status,
        latestRunId: "r",
        pendingRequestCount: 0,
        branch: "b",
        worktreePath: `/t3/worktrees/${threadId}`,
        archived: false,
        settled: false,
      };
    },
    async cleanupSession(session) {
      env.cleaned.push(session);
    },
    async killWorktreeProcesses(worktreePath) {
      env.killed.push(worktreePath);
      return 1;
    },
  };
  (env as { t3: T3Client }).t3 = t3;
  return env;
}

function livePr(number: number, overrides: Partial<PrBasicInfo> = {}): PrBasicInfo {
  return {
    repo: REPO,
    number,
    title: `PR ${number}`,
    url: `https://github.com/${REPO}/pull/${number}`,
    state: "OPEN",
    isDraft: false,
    merged: false,
    headRefName: `branch-${number}`,
    headSha: `sha-${number}`,
    baseRefName: "main",
    author: "octocat",
    ...overrides,
  };
}

function makeGithub(openPrs: PrSnapshot[], live: Map<number, PrBasicInfo>): GitHubClient {
  return {
    async resolveCurrentUser() {
      return "octocat";
    },
    async fetchOpenPullRequests() {
      return openPrs;
    },
    async fetchPullRequest(_repo, number) {
      return live.get(number) ?? livePr(number);
    },
    async findOpenPrsByCommit() {
      return [];
    },
  };
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...getDefaultConfig(),
    githubUser: "octocat",
    debounceMs: 0,
    prCooldownSeconds: 300,
    ...overrides,
  };
}

function trigger(prNumber: number, mode: "full-stop" | "full-send" = "full-stop"): TriggerEvent {
  return {
    dedupeKey: `ci:${prNumber}:${mode}`,
    kind: mode === "full-send" ? "merge_queue_failure" : "ci_failure",
    mode,
    repo: REPO,
    prNumber,
    prUrl: `https://github.com/${REPO}/pull/${prNumber}`,
    prTitle: `PR ${prNumber}`,
    headRefName: `branch-${prNumber}`,
    headSha: `sha-${prNumber}`,
    baseRefName: "main",
    source: "poll",
    summary: `CI failed on ${prNumber}`,
    details: "test: failure",
    occurredAt: new Date().toISOString(),
  };
}

function queue(orchestrator: Orchestrator, t: TriggerEvent): void {
  orchestrator.enqueueTrigger(t, true);
  orchestrator.flushPrBatch(`${t.repo.toLowerCase()}#${t.prNumber}`);
}

describe("Orchestrator", () => {
  test("falls back across models, escalates to full-send on the same thread, and cleans up on merge", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha");
    env.failFirstStart = true;
    const openPrs: PrSnapshot[] = [
      {
        repo: REPO,
        number: 796,
        title: "PR 796",
        url: `https://github.com/${REPO}/pull/796`,
        state: "OPEN",
        isDraft: false,
        merged: false,
        headRefName: "branch-796",
        headSha: "sha-796",
        headCommitCommittedAt: "2026-11-30T10:00:00Z",
        baseRefName: "main",
        author: "octocat",
        failingChecks: [{ name: "test", conclusion: "failure" }],
        unresolvedThreads: [],
        reviews: [],
        issueComments: [],
        mergeQueueEntry: null,
        mergeQueueTimeline: [],
      },
    ];
    const live = new Map<number, PrBasicInfo>();
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub(openPrs, live), [env]);

    const poll1 = await orchestrator.runPollCycle();
    expect(poll1.sessionsDispatched).toBe(1);
    expect(env.started.map((p) => p.modelProfile.name)).toEqual(["gemini-4-neon-high", "opus-5.5-medium"]);
    expect(env.started[1]!.message).toContain("full stop");
    expect(env.started[1]!.message).toContain("Do NOT call `watch_pull_request`");

    const poll2 = await orchestrator.runPollCycle();
    expect(poll2.triggersFound).toBe(0);

    const threadId = state.getActiveSession(`${REPO}#796`)!.threadId;
    env.threadStatus.set(threadId, "completed");
    queue(orchestrator, trigger(796, "full-send"));
    await orchestrator.runSchedulerTick();
    expect(env.sent).toHaveLength(1);
    expect(env.sent[0]!.threadId).toBe(threadId);
    expect(env.sent[0]!.message).toContain("ESCALATION to full send");
    expect(state.getActiveSession(`${REPO}#796`)?.mode).toBe("full-send");

    openPrs.length = 0;
    live.set(796, livePr(796, { state: "MERGED", merged: true }));
    const poll3 = await orchestrator.runPollCycle();
    expect(poll3.sessionsCleanedUp).toBe(1);
    expect(env.cleaned[0]!.threadId).toBe(threadId);
    expect(state.getSession(`${REPO}#796`)?.status).toBe("cleaned_up");
    orchestrator.stop();
    state.close();
  });

  test("re-polling does not re-count triggers already waiting in the queue", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha");
    env.health = { ...HEALTHY, cpuBusy: 0.95 };
    const snapshot: PrSnapshot = {
      repo: REPO,
      number: 40,
      title: "PR 40",
      url: `https://github.com/${REPO}/pull/40`,
      state: "OPEN",
      isDraft: false,
      merged: false,
      headRefName: "branch-40",
      headSha: "sha-40",
      headCommitCommittedAt: "2026-11-30T10:00:00Z",
      baseRefName: "main",
      author: "octocat",
      failingChecks: [{ name: "test", conclusion: "failure" }],
      unresolvedThreads: [],
      reviews: [],
      issueComments: [],
      mergeQueueEntry: null,
      mergeQueueTimeline: [],
    };
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([snapshot], new Map()), [env]);
    expect((await orchestrator.runPollCycle()).triggersFound).toBe(1);
    expect((await orchestrator.runPollCycle()).triggersFound).toBe(0);
    expect(state.listJobs()).toHaveLength(1);
    orchestrator.stop();
    state.close();
  });

  test("caps busy sessions per environment and balances new work across environments", async () => {
    const state = new StateStore(":memory:");
    const a = makeEnv("alpha", { maxSessions: 3 });
    const b = makeEnv("beta", { maxSessions: 3 });
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [a, b]);

    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) queue(orchestrator, trigger(n));
    const tick1 = await orchestrator.runSchedulerTick();
    expect(tick1.dispatched).toBe(6);
    expect(a.started).toHaveLength(3);
    expect(b.started).toHaveLength(3);
    expect(state.listJobs()).toHaveLength(2);

    expect((await orchestrator.runSchedulerTick()).dispatched).toBe(0);

    const finished = state.listActiveSessions().find((s) => s.environment === "beta")!;
    b.threadStatus.set(finished.threadId, "completed");
    expect((await orchestrator.runSchedulerTick()).dispatched).toBe(1);
    expect(b.started).toHaveLength(4);
    expect(a.started).toHaveLength(3);
    orchestrator.stop();
    state.close();
  });

  test("a warm host stops growing and an overloaded host takes nothing new", async () => {
    const state = new StateStore(":memory:");
    const warm = makeEnv("alpha", { maxSessions: 3 });
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [warm]);
    queue(orchestrator, trigger(50));
    await orchestrator.runSchedulerTick();
    expect(warm.started).toHaveLength(1);

    warm.health = { ...HEALTHY, cpuBusy: 0.7 };
    queue(orchestrator, trigger(51));
    await orchestrator.runSchedulerTick();
    expect(warm.started).toHaveLength(1);

    warm.health = HEALTHY;
    await orchestrator.runSchedulerTick();
    expect(warm.started).toHaveLength(2);
    orchestrator.stop();
    state.close();
  });

  test("routes away from an overloaded host and to the host that has the clone", async () => {
    const state = new StateStore(":memory:");
    const overloaded = makeEnv("alpha");
    overloaded.health = { reachable: true, cpus: 24, cpuBusy: 0.97, memAvailableRatio: 0.1 };
    const mac = makeEnv("beta");
    const noClone = makeEnv("tiny", { repos: [] });
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [
      overloaded,
      noClone,
      mac,
    ]);

    queue(orchestrator, trigger(10));
    await orchestrator.runSchedulerTick();
    expect(overloaded.started).toHaveLength(0);
    expect(noClone.started).toHaveLength(0);
    expect(mac.started).toHaveLength(1);
    expect(state.getActiveSession(`${REPO}#10`)?.environment).toBe("beta");
    orchestrator.stop();
    state.close();
  });

  test("defers when another T3 thread is already working on the PR", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha");
    env.foreignThreads = [
      {
        threadId: "human-thread",
        status: "running",
        title: "manual fix",
        createdBy: "user",
        link: null,
        pullRequests: [{ repository: REPO, number: 20 }],
      },
    ];
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [env]);

    queue(orchestrator, trigger(20));
    await orchestrator.runSchedulerTick();
    expect(env.started).toHaveLength(0);
    const job = state.getJob(`${REPO}#20`);
    expect(job?.deferReason).toContain("already working on this PR");
    expect(Date.parse(job!.notBefore)).toBeGreaterThan(Date.now());
    orchestrator.stop();
    state.close();
  });

  test("re-attaches to an idle dispatcher thread for the PR but never messages a user's thread", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("beta");
    env.threadStatus.set("earlier-dispatch", "completed");
    env.threadStatus.set("users-thread", "completed");
    env.foreignThreads = [
      {
        threadId: "users-thread",
        status: "completed",
        title: "Multi-region API routing",
        createdBy: "user",
        link: null,
        pullRequests: [{ repository: REPO, number: 21 }, { repository: REPO, number: 22 }],
      },
      {
        threadId: "earlier-dispatch",
        status: "completed",
        title: "[PR full-stop] widgets#21 Fix",
        createdBy: "agent",
        link: null,
        pullRequests: [{ repository: REPO, number: 21 }],
      },
    ];
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [env]);

    queue(orchestrator, trigger(21));
    queue(orchestrator, trigger(22));
    await orchestrator.runSchedulerTick();
    expect(env.sent.map((s) => s.threadId)).toEqual(["earlier-dispatch"]);
    expect(env.started.map((p) => p.worktreeBranch)).toEqual(["branch-22"]);
    expect(env.sent.some((s) => s.threadId === "users-thread")).toBe(false);
    orchestrator.stop();
    state.close();
  });

  test("counts every busy thread on the host, including ones it did not start", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha", { maxSessions: 3 });
    env.foreignThreads = ["u1", "u2"].map((threadId) => ({
      threadId,
      status: "running",
      title: "user work",
      createdBy: "user",
      link: null,
      pullRequests: [],
    }));
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [env]);

    for (const n of [60, 61, 62]) queue(orchestrator, trigger(n));
    const tick = await orchestrator.runSchedulerTick();
    expect(tick.dispatched).toBe(1);
    expect(tick.environments[0]!.busy).toBe(3);
    orchestrator.stop();
    state.close();
  });

  test("sheds load after the grace period and requeues the newest session to resume", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha", { maxSessions: 2 });
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [env]);
    queue(orchestrator, trigger(30));
    queue(orchestrator, trigger(31));
    await orchestrator.runSchedulerTick();
    expect(env.started).toHaveLength(2);

    env.health = { reachable: true, cpus: 24, cpuBusy: 0.99, memAvailableRatio: 0.05 };
    await orchestrator.runSchedulerTick();
    expect(env.killed).toHaveLength(0);

    const realNow = Date.now;
    Date.now = () => realNow() + 3 * 60_000;
    try {
      await orchestrator.runSchedulerTick();
    } finally {
      Date.now = realNow;
    }
    expect(env.killed).toHaveLength(1);
    expect(env.sent.at(-1)!.message).toContain("Load shedding");
    expect(state.listJobs().map((j) => j.kind)).toEqual(["resume"]);
    orchestrator.stop();
    state.close();
  });

  test("counts subagents and threads in unscanned projects from the host's running runs", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha", { maxSessions: 3 });
    env.extraRunning = ["subagent-of-586", "user-thread-elsewhere"];
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [env]);

    for (const n of [70, 71]) queue(orchestrator, trigger(n));
    const tick = await orchestrator.runSchedulerTick();
    expect(tick.dispatched).toBe(1);
    expect(env.started).toHaveLength(1);
    orchestrator.stop();
    state.close();
  });

  test("takes nothing when the running-thread census is unavailable", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha");
    env.listRunningThreadIds = async () => null;
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [env]);
    queue(orchestrator, trigger(80));
    expect((await orchestrator.runSchedulerTick()).dispatched).toBe(0);
    orchestrator.stop();
    state.close();
  });

  test("does not shed sessions on a busy but healthy host", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha", { maxSessions: 1 });
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [env]);
    queue(orchestrator, trigger(90));
    await orchestrator.runSchedulerTick();
    env.extraRunning = ["user-a", "user-b", "user-c"];
    const realNow = Date.now;
    try {
      await orchestrator.runSchedulerTick();
      Date.now = () => realNow() + 5 * 60_000;
      await orchestrator.runSchedulerTick();
    } finally {
      Date.now = realNow;
    }
    expect(env.killed).toHaveLength(0);
    orchestrator.stop();
    state.close();
  });

  test("environmentCapacity holds steady when warm and drops to zero when overloaded", () => {
    const config = { overloadCpuBusy: 0.85, minMemAvailableRatio: 0.15 };
    expect(environmentCapacity(2, 0, HEALTHY, config)).toBe(2);
    expect(environmentCapacity(2, 1, { ...HEALTHY, cpuBusy: 0.7 }, config)).toBe(1);
    expect(environmentCapacity(2, 1, { ...HEALTHY, cpuBusy: 0.9 }, config)).toBe(0);
    expect(environmentCapacity(2, 0, { ...HEALTHY, memAvailableRatio: 0.1 }, config)).toBe(0);
    expect(environmentCapacity(2, 0, { ...HEALTHY, reachable: false }, config)).toBe(0);
  });

  test("isSafeWorktreeToRemove refuses primary repo root and unrelated paths", () => {
    expect(isSafeWorktreeToRemove("/home/u/repo", "/home/u/repo", "/home/u/.t3")).toBe(false);
    expect(isSafeWorktreeToRemove("/home/u/.t3/worktrees/repo/x", "/home/u/repo", "/home/u/.t3")).toBe(true);
    expect(isSafeWorktreeToRemove("/tmp/other", "/home/u/repo", "/home/u/.t3")).toBe(false);
  });
});
