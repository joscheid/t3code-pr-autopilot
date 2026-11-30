import { execOrThrow } from "./exec.ts";
import { log } from "./logger.ts";
import type {
  CheckFailureInfo,
  MergeQueueTimelineEvent,
  PrReviewInfo,
  PrSnapshot,
  ReviewCommentInfo,
} from "./types.ts";

const FAILURE_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);

const FAILURE_STATES = new Set(["FAILURE", "ERROR"]);

export interface PrBasicInfo {
  repo: string;
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  merged: boolean;
  headRefName: string;
  headSha: string;
  baseRefName: string;
  author: string;
}

export interface GitHubClient {
  resolveCurrentUser(): Promise<string>;
  fetchOpenPullRequests(author: string, opts?: { maxOpenPrs?: number; includeRepos?: string[] }): Promise<PrSnapshot[]>;
  fetchPullRequest(repo: string, prNumber: number): Promise<PrBasicInfo | null>;
  findOpenPrsByCommit(repo: string, sha: string, author: string): Promise<PrBasicInfo[]>;
}

const OPEN_PRS_GRAPHQL = `
query OpenAuthorPRs($q: String!, $cursor: String) {
  search(query: $q, type: ISSUE, first: 10, after: $cursor) {
    pageInfo {
      hasNextPage
      endCursor
    }
    nodes {
      ... on PullRequest {
        number
        title
        url
        state
        isDraft
        merged
        headRefName
        headRefOid
        baseRefName
        author { login }
        repository { nameWithOwner }
        commits(last: 1) {
          nodes {
            commit {
              oid
              committedDate
              statusCheckRollup {
                state
                contexts(first: 50) {
                  nodes {
                    __typename
                    ... on CheckRun {
                      name
                      conclusion
                      detailsUrl
                    }
                    ... on StatusContext {
                      context
                      state
                      targetUrl
                    }
                  }
                }
              }
            }
          }
        }
        reviewThreads(first: 30) {
          nodes {
            id
            isResolved
            isOutdated
            path
            line
            comments(last: 5) {
              nodes {
                id
                databaseId
                author { login }
                body
                url
                createdAt
              }
            }
          }
        }
        reviews(last: 15) {
          nodes {
            id
            databaseId
            author { login }
            state
            body
            url
            submittedAt
            commit { oid }
          }
        }
        comments(last: 15) {
          nodes {
            id
            databaseId
            author { login }
            body
            url
            createdAt
          }
        }
        mergeQueueEntry {
          state
          position
          headCommit {
            oid
            statusCheckRollup {
              state
              contexts(first: 30) {
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    conclusion
                    detailsUrl
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                  }
                }
              }
            }
          }
        }
        timelineItems(last: 10, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
          nodes {
            __typename
            ... on AddedToMergeQueueEvent {
              id
              createdAt
              enqueuer { login }
            }
            ... on RemovedFromMergeQueueEvent {
              id
              createdAt
              reason
              actor { login }
              beforeCommit { oid }
            }
          }
        }
      }
    }
  }
}
`;

const SINGLE_PR_GRAPHQL = `
query SinglePR($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      title
      url
      state
      isDraft
      merged
      headRefName
      headRefOid
      baseRefName
      author { login }
      repository { nameWithOwner }
    }
  }
}
`;

function extractFailingChecks(rollup: any): CheckFailureInfo[] {
  const nodes: any[] = rollup?.contexts?.nodes ?? [];
  const failures: CheckFailureInfo[] = [];

  for (const node of nodes) {
    if (!node) continue;
    if (node.__typename === "CheckRun") {
      const conclusion = String(node.conclusion ?? "").toUpperCase();
      if (FAILURE_CONCLUSIONS.has(conclusion)) {
        failures.push({
          name: String(node.name ?? "unknown-check"),
          conclusion: conclusion.toLowerCase(),
          detailsUrl: node.detailsUrl ?? undefined,
          workflowName: node.checkSuite?.workflowRun?.workflow?.name ?? undefined,
        });
      }
    } else if (node.__typename === "StatusContext") {
      const state = String(node.state ?? "").toUpperCase();
      if (FAILURE_STATES.has(state)) {
        failures.push({
          name: String(node.context ?? "unknown-status"),
          conclusion: state.toLowerCase(),
          detailsUrl: node.targetUrl ?? undefined,
        });
      }
    }
  }

  return failures;
}

export function parseGraphqlPrNode(node: any): PrSnapshot | null {
  if (!node || !node.repository?.nameWithOwner || typeof node.number !== "number") {
    return null;
  }

  const headCommitNode = node.commits?.nodes?.[0]?.commit;
  const failingChecks = extractFailingChecks(headCommitNode?.statusCheckRollup);

  const unresolvedThreads: PrSnapshot["unresolvedThreads"] = [];
  for (const t of node.reviewThreads?.nodes ?? []) {
    if (!t || t.isResolved) continue;
    const comments: ReviewCommentInfo[] = (t.comments?.nodes ?? [])
      .filter(Boolean)
      .map((c: any) => ({
        id: String(c.databaseId ?? c.id),
        author: String(c.author?.login ?? "unknown"),
        body: String(c.body ?? ""),
        path: t.path ?? undefined,
        line: t.line ?? null,
        url: c.url ?? undefined,
        createdAt: String(c.createdAt ?? ""),
      }));
    if (comments.length > 0) {
      unresolvedThreads.push({
        id: String(t.id),
        path: String(t.path ?? ""),
        line: typeof t.line === "number" ? t.line : null,
        isOutdated: Boolean(t.isOutdated),
        comments,
      });
    }
  }

  const reviews: PrReviewInfo[] = (node.reviews?.nodes ?? [])
    .filter(Boolean)
    .map((r: any) => ({
      id: String(r.databaseId ?? r.id),
      author: String(r.author?.login ?? "unknown"),
      state: String(r.state ?? "").toUpperCase(),
      body: String(r.body ?? ""),
      url: r.url ?? undefined,
      submittedAt: String(r.submittedAt ?? ""),
      commitOid: r.commit?.oid ?? undefined,
    }));

  const issueComments: ReviewCommentInfo[] = (node.comments?.nodes ?? [])
    .filter(Boolean)
    .map((c: any) => ({
      id: String(c.databaseId ?? c.id),
      author: String(c.author?.login ?? "unknown"),
      body: String(c.body ?? ""),
      url: c.url ?? undefined,
      createdAt: String(c.createdAt ?? ""),
    }));

  const mqEntry = node.mergeQueueEntry
    ? {
        state: String(node.mergeQueueEntry.state ?? ""),
        position:
          typeof node.mergeQueueEntry.position === "number"
            ? node.mergeQueueEntry.position
            : null,
        headCommitOid: node.mergeQueueEntry.headCommit?.oid ?? null,
        failingChecks: extractFailingChecks(node.mergeQueueEntry.headCommit?.statusCheckRollup),
      }
    : null;

  const mergeQueueTimeline: MergeQueueTimelineEvent[] = [];
  for (const item of node.timelineItems?.nodes ?? []) {
    if (!item) continue;
    if (item.__typename === "AddedToMergeQueueEvent") {
      mergeQueueTimeline.push({
        id: String(item.id),
        type: "added",
        createdAt: String(item.createdAt ?? ""),
        actor: item.enqueuer?.login ?? null,
      });
    } else if (item.__typename === "RemovedFromMergeQueueEvent") {
      mergeQueueTimeline.push({
        id: String(item.id),
        type: "removed",
        reason: item.reason ?? null,
        createdAt: String(item.createdAt ?? ""),
        beforeCommitOid: item.beforeCommit?.oid ?? null,
        actor: item.actor?.login ?? null,
      });
    }
  }

  return {
    repo: String(node.repository.nameWithOwner),
    number: node.number,
    title: String(node.title ?? ""),
    url: String(node.url ?? ""),
    state: (node.state as PrSnapshot["state"]) ?? "OPEN",
    isDraft: Boolean(node.isDraft),
    merged: Boolean(node.merged),
    headRefName: String(node.headRefName ?? ""),
    headSha: String(node.headRefOid ?? headCommitNode?.oid ?? ""),
    headCommitCommittedAt: headCommitNode?.committedDate ?? null,
    baseRefName: String(node.baseRefName ?? ""),
    author: String(node.author?.login ?? ""),
    failingChecks,
    unresolvedThreads,
    reviews,
    issueComments,
    mergeQueueEntry: mqEntry,
    mergeQueueTimeline,
  };
}

export class GhCliGitHubClient implements GitHubClient {
  async resolveCurrentUser(): Promise<string> {
    const { stdout } = await execOrThrow(["gh", "api", "user", "--jq", ".login"], {
      timeoutMs: 15_000,
    });
    const login = stdout.trim();
    if (!login) {
      throw new Error("Unable to resolve GitHub username via `gh api user`");
    }
    return login;
  }

  async fetchOpenPullRequests(
    author: string,
    opts: { maxOpenPrs?: number; includeRepos?: string[] } = {},
  ): Promise<PrSnapshot[]> {
    const results: PrSnapshot[] = [];
    let cursor: string | null = null;
    const maxOpenPrs = opts.maxOpenPrs ?? 50;
    const repoQualifiers =
      opts.includeRepos && opts.includeRepos.length > 0 && opts.includeRepos.length <= 10
        ? ` ${opts.includeRepos.map((r) => `repo:${r}`).join(" ")}`
        : "";
    const query = `is:pr is:open author:${author}${repoQualifiers} sort:updated-desc`;
    const maxPages = maxOpenPrs > 0 ? Math.ceil(maxOpenPrs / 10) : 25;

    for (let page = 0; page < maxPages; page++) {
      const args = [
        "api",
        "graphql",
        "-f",
        `query=${OPEN_PRS_GRAPHQL}`,
        "-f",
        `q=${query}`,
      ];
      if (cursor) {
        args.push("-f", `cursor=${cursor}`);
      }

      const { stdout } = await execOrThrow(["gh", ...args], { timeoutMs: 30_000 });
      const parsed = JSON.parse(stdout);
      if (parsed.errors?.length) {
        log.warn("GraphQL partial errors while fetching open PRs", {
          errors: parsed.errors.map((e: any) => e.message),
        });
      }

      const search = parsed.data?.search;
      for (const node of search?.nodes ?? []) {
        const snapshot = parseGraphqlPrNode(node);
        if (snapshot) results.push(snapshot);
        if (maxOpenPrs > 0 && results.length >= maxOpenPrs) {
          return results;
        }
      }

      if (!search?.pageInfo?.hasNextPage || !search?.pageInfo?.endCursor) {
        break;
      }
      cursor = search.pageInfo.endCursor;
    }

    return results;
  }

  async fetchPullRequest(repo: string, prNumber: number): Promise<PrBasicInfo | null> {
    const [owner, name] = repo.split("/");
    if (!owner || !name) return null;

    try {
      const { stdout } = await execOrThrow(
        [
          "gh",
          "api",
          "graphql",
          "-f",
          `query=${SINGLE_PR_GRAPHQL}`,
          "-f",
          `owner=${owner}`,
          "-f",
          `name=${name}`,
          "-F",
          `number=${prNumber}`,
        ],
        { timeoutMs: 15_000 },
      );
      const parsed = JSON.parse(stdout);
      const pr = parsed.data?.repository?.pullRequest;
      if (!pr) return null;
      return {
        repo: String(pr.repository?.nameWithOwner ?? repo),
        number: pr.number,
        title: String(pr.title ?? ""),
        url: String(pr.url ?? ""),
        state: pr.state,
        isDraft: Boolean(pr.isDraft),
        merged: Boolean(pr.merged),
        headRefName: String(pr.headRefName ?? ""),
        headSha: String(pr.headRefOid ?? ""),
        baseRefName: String(pr.baseRefName ?? ""),
        author: String(pr.author?.login ?? ""),
      };
    } catch (err) {
      log.warn("Failed to fetch PR metadata", {
        repo,
        prNumber,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  async findOpenPrsByCommit(repo: string, sha: string, author: string): Promise<PrBasicInfo[]> {
    try {
      const { stdout } = await execOrThrow(
        ["gh", "api", `repos/${repo}/commits/${sha}/pulls`],
        { timeoutMs: 15_000 },
      );
      const list = JSON.parse(stdout) as any[];
      const targetAuthor = author.toLowerCase();
      return list
        .filter(
          (pr) =>
            pr &&
            pr.state === "open" &&
            String(pr.user?.login ?? "").toLowerCase() === targetAuthor,
        )
        .map((pr) => ({
          repo,
          number: pr.number,
          title: String(pr.title ?? ""),
          url: String(pr.html_url ?? ""),
          state: "OPEN" as const,
          isDraft: Boolean(pr.draft),
          merged: false,
          headRefName: String(pr.head?.ref ?? ""),
          headSha: String(pr.head?.sha ?? sha),
          baseRefName: String(pr.base?.ref ?? ""),
          author: String(pr.user?.login ?? ""),
        }));
    } catch (err) {
      log.debug("Failed to look up PRs for commit", {
        repo,
        sha,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }
}
