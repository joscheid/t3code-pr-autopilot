import { describe, expect, test } from "bun:test";
import {
  classifySnapshot,
  classifyWebhookEvent,
  parseMergeQueuePrNumber,
} from "../src/classifier.ts";
import { getDefaultConfig } from "../src/config.ts";
import type { GitHubClient, PrBasicInfo } from "../src/github.ts";
import type { AppConfig, PrSnapshot } from "../src/types.ts";

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...getDefaultConfig(),
    githubUser: "octocat",
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    repo: "acme/widgets",
    number: 796,
    title: "Fix merge queue flakes",
    url: "https://github.com/acme/widgets/pull/796",
    state: "OPEN",
    isDraft: false,
    merged: false,
    headRefName: "fix/mq",
    headSha: "abc1234567890",
    headCommitCommittedAt: "2026-11-30T10:00:00Z",
    baseRefName: "main",
    author: "octocat",
    failingChecks: [],
    unresolvedThreads: [],
    reviews: [],
    issueComments: [],
    mergeQueueEntry: null,
    mergeQueueTimeline: [],
    ...overrides,
  };
}

const fakeGithub = (
  pr: PrBasicInfo | null = {
    repo: "acme/widgets",
    number: 796,
    title: "Fix merge queue flakes",
    url: "https://github.com/acme/widgets/pull/796",
    state: "OPEN",
    isDraft: false,
    merged: false,
    headRefName: "fix/mq",
    headSha: "abc1234567890",
    baseRefName: "main",
    author: "octocat",
  },
): Pick<GitHubClient, "fetchPullRequest" | "findOpenPrsByCommit"> => ({
  async fetchPullRequest() {
    return pr;
  },
  async findOpenPrsByCommit() {
    return pr ? [pr] : [];
  },
});

describe("parseMergeQueuePrNumber", () => {
  test("extracts PR number from GitHub merge queue branch", () => {
    expect(parseMergeQueuePrNumber("gh-readonly-queue/main/pr-796-deadbeef123")).toBe(796);
    expect(
      parseMergeQueuePrNumber("refs/heads/gh-readonly-queue/release/v2/pr-42-0123abcd"),
    ).toBe(42);
    expect(parseMergeQueuePrNumber("feat/normal-branch")).toBeNull();
    expect(parseMergeQueuePrNumber(undefined)).toBeNull();
  });
});

describe("classifySnapshot", () => {
  test("triggers full-stop on failing CI and unresolved review comments", () => {
    const pr = makeSnapshot({
      failingChecks: [
        { name: "typecheck", conclusion: "failure", detailsUrl: "https://ci/1" },
      ],
      unresolvedThreads: [
        {
          id: "thread-1",
          path: "src/app.ts",
          line: 42,
          isOutdated: false,
          comments: [
            {
              id: "c1",
              author: "reviewer1",
              body: "Please handle null here",
              createdAt: "2026-11-30T11:00:00Z",
            },
          ],
        },
      ],
    });

    const triggers = classifySnapshot(pr, makeConfig());
    expect(triggers.length).toBe(2);
    expect(triggers.every((t) => t.mode === "full-stop")).toBe(true);
    expect(triggers.map((t) => t.kind).sort()).toEqual(["ci_failure", "review_comment"]);
  });

  test("review thread dedupe key matches the webhook review-comment key for the same comment", () => {
    const pr = makeSnapshot({
      unresolvedThreads: [
        {
          id: "PRRT_thread",
          path: "src/foo.ts",
          line: 10,
          isOutdated: false,
          comments: [
            {
              id: "9001",
              author: "copilot-pull-request-reviewer",
              body: "This leaks a timer",
              createdAt: "2026-11-30T11:00:00Z",
            },
          ],
        },
      ],
    });

    const [trigger] = classifySnapshot(pr, makeConfig());
    expect(trigger!.dedupeKey).toBe("review-comment:9001");
  });

  test("ignoreAuthors matches app logins with or without the [bot] suffix", () => {
    const pr = makeSnapshot({
      issueComments: [
        {
          id: "1",
          author: "github-actions[bot]",
          body: "Preview deployed",
          createdAt: "2026-11-30T11:00:00Z",
        },
        {
          id: "2",
          author: "linear-code",
          body: "Linked to ENG-1",
          createdAt: "2026-11-30T11:00:00Z",
        },
      ],
    });

    const triggers = classifySnapshot(
      pr,
      makeConfig({ ignoreAuthors: ["github-actions", "linear-code"] }),
    );
    expect(triggers).toEqual([]);
  });

  test("ignores unresolved thread when user replied last or thread is outdated", () => {
    const pr = makeSnapshot({
      unresolvedThreads: [
        {
          id: "t1",
          path: "a.ts",
          line: 1,
          isOutdated: false,
          comments: [
            { id: "c1", author: "reviewer1", body: "nit", createdAt: "2026-11-30T11:00:00Z" },
            { id: "c2", author: "octocat", body: "Fixed!", createdAt: "2026-11-30T11:05:00Z" },
          ],
        },
        {
          id: "t2",
          path: "b.ts",
          line: 2,
          isOutdated: true,
          comments: [
            { id: "c3", author: "reviewer1", body: "old", createdAt: "2026-11-30T10:30:00Z" },
          ],
        },
      ],
    });

    expect(classifySnapshot(pr, makeConfig())).toEqual([]);
  });

  test("triggers full-send on merge queue entry failure", () => {
    const pr = makeSnapshot({
      mergeQueueEntry: {
        state: "UNMERGEABLE",
        position: 1,
        headCommitOid: "mqsha999",
        failingChecks: [{ name: "e2e", conclusion: "failure" }],
      },
    });

    const triggers = classifySnapshot(pr, makeConfig());
    expect(triggers.length).toBe(1);
    expect(triggers[0]!.kind).toBe("merge_queue_failure");
    expect(triggers[0]!.mode).toBe("full-send");
  });

  test("triggers full-send when removed from merge queue with failure reason after head commit", () => {
    const pr = makeSnapshot({
      mergeQueueTimeline: [
        {
          id: "ev-1",
          type: "added",
          createdAt: "2026-11-30T10:10:00Z",
        },
        {
          id: "ev-2",
          type: "removed",
          reason: "BUILD_FAILURE",
          createdAt: "2026-11-30T10:20:00Z",
          beforeCommitOid: "abc1234567890",
        },
      ],
    });

    const triggers = classifySnapshot(pr, makeConfig());
    expect(triggers.length).toBe(1);
    expect(triggers[0]!.kind).toBe("merge_queue_failure");
    expect(triggers[0]!.mode).toBe("full-send");
  });

  test("does not trigger when manually removed from merge queue", () => {
    const pr = makeSnapshot({
      mergeQueueTimeline: [
        {
          id: "ev-2",
          type: "removed",
          reason: "MANUAL",
          createdAt: "2026-11-30T10:20:00Z",
          beforeCommitOid: "abc1234567890",
        },
      ],
    });

    expect(classifySnapshot(pr, makeConfig())).toEqual([]);
  });

  test("skips draft PRs unless includeDrafts is true", () => {
    const pr = makeSnapshot({
      isDraft: true,
      failingChecks: [{ name: "unit", conclusion: "failure" }],
    });

    expect(classifySnapshot(pr, makeConfig({ includeDrafts: false }))).toEqual([]);
    expect(classifySnapshot(pr, makeConfig({ includeDrafts: true })).length).toBe(1);
  });
});

describe("classifyWebhookEvent", () => {
  test("handles pull_request.closed merged -> emits PrClosedEvent", async () => {
    const res = await classifyWebhookEvent(
      "pull_request",
      {
        action: "closed",
        repository: { full_name: "acme/widgets" },
        pull_request: {
          number: 796,
          html_url: "https://github.com/acme/widgets/pull/796",
          merged: true,
          user: { login: "octocat" },
          head: { ref: "fix/mq" },
        },
      },
      makeConfig(),
      fakeGithub(),
    );

    expect(res.triggers).toEqual([]);
    expect(res.closedPrs.length).toBe(1);
    expect(res.closedPrs[0]!.merged).toBe(true);
    expect(res.closedPrs[0]!.prNumber).toBe(796);
  });

  test("handles check_run failure on merge queue branch -> full-send", async () => {
    const res = await classifyWebhookEvent(
      "check_run",
      {
        action: "completed",
        repository: { full_name: "acme/widgets" },
        check_run: {
          name: "integration-tests",
          conclusion: "failure",
          head_sha: "mqsha123",
          html_url: "https://github.com/acme/widgets/runs/1",
          check_suite: {
            head_branch: "gh-readonly-queue/main/pr-796-abc123",
            head_sha: "mqsha123",
            pull_requests: [],
          },
          pull_requests: [],
        },
      },
      makeConfig(),
      fakeGithub(),
    );

    expect(res.triggers.length).toBe(1);
    expect(res.triggers[0]!.kind).toBe("merge_queue_failure");
    expect(res.triggers[0]!.mode).toBe("full-send");
  });

  test("handles workflow_run failure on normal PR -> full-stop", async () => {
    const res = await classifyWebhookEvent(
      "workflow_run",
      {
        action: "completed",
        repository: { full_name: "acme/widgets" },
        workflow_run: {
          name: "CI",
          event: "pull_request",
          conclusion: "failure",
          head_branch: "fix/mq",
          head_sha: "abc1234567890",
          html_url: "https://github.com/acme/widgets/actions/runs/55",
          pull_requests: [{ number: 796 }],
        },
      },
      makeConfig(),
      fakeGithub(),
    );

    expect(res.triggers.length).toBe(1);
    expect(res.triggers[0]!.kind).toBe("ci_failure");
    expect(res.triggers[0]!.mode).toBe("full-stop");
  });

  test("handles pull_request_review_comment from another user -> full-stop", async () => {
    const res = await classifyWebhookEvent(
      "pull_request_review_comment",
      {
        action: "created",
        repository: { full_name: "acme/widgets" },
        pull_request: {
          number: 796,
          state: "open",
          draft: false,
          title: "Fix",
          html_url: "https://github.com/acme/widgets/pull/796",
          user: { login: "octocat" },
          head: { ref: "fix/mq", sha: "abc123" },
          base: { ref: "main" },
        },
        comment: {
          id: 9001,
          path: "src/foo.ts",
          line: 10,
          body: "This leaks a timer",
          user: { login: "copilot-pull-request-reviewer[bot]" },
          html_url: "https://github.com/acme/widgets/pull/796#discussion_r9001",
        },
      },
      makeConfig(),
      fakeGithub(),
    );

    expect(res.triggers.length).toBe(1);
    expect(res.triggers[0]!.kind).toBe("review_comment");
    expect(res.triggers[0]!.mode).toBe("full-stop");
    expect(res.triggers[0]!.dedupeKey).toBe("review-comment:9001");
  });

  test("ignores comments authored by the PR owner themselves", async () => {
    const res = await classifyWebhookEvent(
      "pull_request_review_comment",
      {
        action: "created",
        repository: { full_name: "acme/widgets" },
        pull_request: {
          number: 796,
          state: "open",
          draft: false,
          html_url: "https://github.com/acme/widgets/pull/796",
          user: { login: "octocat" },
          head: { ref: "fix/mq", sha: "abc123" },
          base: { ref: "main" },
        },
        comment: {
          id: 9002,
          body: "Done!",
          user: { login: "octocat" },
        },
      },
      makeConfig(),
      fakeGithub(),
    );

    expect(res.triggers).toEqual([]);
  });

  test("handles pull_request.dequeued failure -> full-send", async () => {
    const res = await classifyWebhookEvent(
      "pull_request",
      {
        action: "dequeued",
        reason: "BUILD_FAILURE",
        repository: { full_name: "acme/widgets" },
        pull_request: {
          number: 796,
          draft: false,
          title: "Fix",
          html_url: "https://github.com/acme/widgets/pull/796",
          user: { login: "octocat" },
          head: { ref: "fix/mq", sha: "abc123" },
          base: { ref: "main" },
          updated_at: "2026-11-30T12:00:00Z",
        },
      },
      makeConfig(),
      fakeGithub(),
    );

    expect(res.triggers.length).toBe(1);
    expect(res.triggers[0]!.kind).toBe("merge_queue_failure");
    expect(res.triggers[0]!.mode).toBe("full-send");
  });
});
