import { describe, expect, test } from "bun:test";
import {
  buildCleanupPrompt,
  buildFollowUpPrompt,
  buildInitialPrompt,
  buildResumePrompt,
  buildThreadTitle,
} from "../src/prompts.ts";
import type { PromptConfig, TriggerEvent } from "../src/types.ts";

const plainPrompts: PromptConfig = { fullStopSkill: null, fullSendSkill: null, extraInstructions: "" };

const sampleTrigger: TriggerEvent = {
  dedupeKey: "k1",
  kind: "ci_failure",
  mode: "full-stop",
  repo: "acme/widgets",
  prNumber: 796,
  prUrl: "https://github.com/acme/widgets/pull/796",
  source: "webhook",
  summary: "CI check failed: typecheck",
  details: "Check: typecheck\nConclusion: failure",
  occurredAt: "2026-11-30T12:00:00Z",
};

describe("prompts", () => {
  test("builds full-stop prompt with explicit no-merge instruction and custom branch push note", () => {
    const prompt = buildInitialPrompt({
      repo: "acme/widgets",
      prNumber: 796,
      prUrl: "https://github.com/acme/widgets/pull/796",
      prTitle: "Fix flakes",
      headRefName: "fix/flakes",
      baseRefName: "main",
      headSha: "deadbeef",
      worktreeBranch: "pr-auto/pr-796-abc12",
      mode: "full-stop",
      triggers: [sampleTrigger],
      prompts: plainPrompts,
    });

    expect(prompt).toContain("full stop");
    expect(prompt).toContain("WITHOUT merging");
    expect(prompt).toContain("git push origin HEAD:fix/flakes");
  });

  test("builds full-send prompt for merge queue failure", () => {
    const prompt = buildInitialPrompt({
      repo: "acme/widgets",
      prNumber: 796,
      prUrl: "https://github.com/acme/widgets/pull/796",
      headRefName: "fix/flakes",
      baseRefName: "main",
      mode: "full-send",
      triggers: [{ ...sampleTrigger, kind: "merge_queue_failure", mode: "full-send" }],
      prompts: plainPrompts,
    });

    expect(prompt).toContain("full send");
    expect(prompt).toContain("merge queue");
    expect(prompt).toContain("re-enter the merge queue");
  });

  test("names configured skills and appends extra instructions only when set", () => {
    const base = {
      repo: "acme/widgets",
      prNumber: 7,
      prUrl: "https://github.com/acme/widgets/pull/7",
      headRefName: "fix",
      baseRefName: "main",
      triggers: [sampleTrigger],
    };
    const plain = buildInitialPrompt({ ...base, mode: "full-stop", prompts: plainPrompts });
    expect(plain).not.toContain("skill");

    const custom = buildInitialPrompt({
      ...base,
      mode: "full-send",
      prompts: { fullStopSkill: "my-stop", fullSendSkill: "my-send", extraInstructions: "Use pnpm." },
    });
    expect(custom).toContain("Follow the `my-send` skill");
    expect(custom.endsWith("Use pnpm.")).toBe(true);
  });

  test("builds concise thread titles and cleanup prompt", () => {
    expect(
      buildThreadTitle({
        repo: "acme/widgets",
        prNumber: 796,
        mode: "full-send",
        prTitle: "Fix flakes",
      }),
    ).toBe("[MQ full-send] widgets#796 Fix flakes");

    const cleanup = buildCleanupPrompt({
      prUrl: "https://github.com/acme/widgets/pull/796",
      prNumber: 796,
      action: "archive",
    });
    expect(cleanup).toContain("unwatch_pull_request");
    expect(cleanup).toContain(`"action": "archive"`);
  });

  test("instructs resolving merge conflicts against baseRefName in initial and follow-up prompts", () => {
    const conflictTrigger: TriggerEvent = {
      ...sampleTrigger,
      dedupeKey: "merge-conflict:deadbeef:main",
      kind: "merge_conflict",
      summary: "Merge conflicts with main on deadbee",
      details: "PR #796 (fix/flakes -> main) has merge conflicts.",
    };

    const initial = buildInitialPrompt({
      repo: "acme/widgets",
      prNumber: 796,
      prUrl: "https://github.com/acme/widgets/pull/796",
      headRefName: "fix/flakes",
      baseRefName: "main",
      headSha: "deadbeef",
      mode: "full-stop",
      triggers: [conflictTrigger],
      prompts: plainPrompts,
    });
    expect(initial).toContain("origin/main");
    expect(initial).toContain("merge conflicts");
    expect(initial).toContain("WITHOUT merging");

    const followUp = buildFollowUpPrompt({
      repo: "acme/widgets",
      prNumber: 796,
      prUrl: "https://github.com/acme/widgets/pull/796",
      headRefName: "fix/flakes",
      baseRefName: "main",
      headSha: "deadbeef",
      mode: "full-stop",
      triggers: [conflictTrigger],
      prompts: plainPrompts,
      escalatedToFullSend: false,
    });
    expect(followUp).toContain("origin/main");
    expect(followUp).toContain("resolve the merge conflicts");
  });

  test("tells every dispatched session to settle its thread when done, with mode-specific completion and blocker guards", () => {
    const base = {
      repo: "acme/widgets",
      prNumber: 796,
      prUrl: "https://github.com/acme/widgets/pull/796",
      headRefName: "fix/flakes",
      baseRefName: "main",
      triggers: [sampleTrigger],
      prompts: plainPrompts,
    };
    const fullStopPrompts = [
      buildInitialPrompt({ ...base, mode: "full-stop" }),
      buildFollowUpPrompt({ ...base, mode: "full-stop", escalatedToFullSend: false }),
      buildResumePrompt({ prUrl: base.prUrl, prNumber: base.prNumber, mode: "full-stop", prompts: plainPrompts }),
    ];
    for (const prompt of fullStopPrompts) {
      expect(prompt).toContain('`t3_thread_organize` with `{ "action": "settle" }`');
      expect(prompt).toContain("everything is fixed and pushed, or the events needed no change");
      expect(prompt).toContain("Do not settle if you are blocked, could not resolve something, or need user input.");
    }

    const fullSendPrompts = [
      buildInitialPrompt({ ...base, mode: "full-send" }),
      buildFollowUpPrompt({ ...base, mode: "full-send", escalatedToFullSend: true }),
      buildResumePrompt({ prUrl: base.prUrl, prNumber: base.prNumber, mode: "full-send", prompts: plainPrompts }),
    ];
    for (const prompt of fullSendPrompts) {
      expect(prompt).toContain('`t3_thread_organize` with `{ "action": "settle" }`');
      expect(prompt).toContain("(the PR is merged or handed off to the merge queue / auto-merge)");
      expect(prompt).not.toContain("everything is fixed and pushed");
      expect(prompt).not.toContain("events needed no change");
      expect(prompt).toContain(
        "Do not settle if you are blocked, could not resolve something, could not merge or hand off to the merge queue / auto-merge, or need user input.",
      );
    }
  });
});
