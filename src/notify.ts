import { log } from "./logger.ts";
import type { StalledReview } from "./classifier.ts";

export type NotifyFn = (text: string) => Promise<boolean>;

/** Posts `{ "text": ... }` to a Slack-compatible incoming webhook. Never throws. */
export function createWebhookNotifier(url: string, timeoutMs = 10_000): NotifyFn {
  return async (text) => {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        log.warn("Notification webhook rejected message", { status: res.status });
        return false;
      }
      return true;
    } catch (err) {
      log.warn("Notification webhook failed", { error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  };
}

export function stalledReviewMessage(
  pr: { repo: string; number: number; title: string; url: string },
  stalled: StalledReview,
): string {
  const short = (sha?: string) => (sha ? sha.slice(0, 7) : "?");
  const review = stalled.reviewUrl ? `<${stalled.reviewUrl}|requested changes>` : "requested changes";
  return [
    `<${pr.url}|${pr.repo}#${pr.number}> ${pr.title}`,
    `@${stalled.reviewer} ${review} on \`${short(stalled.reviewedSha)}\`. The PR is now at \`${short(stalled.headSha)}\` (committed ${stalled.headCommittedAt}) with CI not failing and no open review threads, and @${stalled.reviewer} has not reviewed again. Ask them for another review.`,
  ].join("\n");
}
