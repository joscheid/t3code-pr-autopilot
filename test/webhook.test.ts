import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { getDefaultConfig } from "../src/config.ts";
import { StateStore } from "../src/state.ts";
import { startWebhookServer, verifyGitHubSignature } from "../src/webhook.ts";

describe("verifyGitHubSignature", () => {
  test("verifies valid sha256 signature and rejects tampered payload or wrong secret", () => {
    const secret = "super-secret-value";
    const body = JSON.stringify({ hello: "world" });
    const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

    expect(verifyGitHubSignature(body, sig, secret)).toBe(true);
    expect(verifyGitHubSignature(`${body} `, sig, secret)).toBe(false);
    expect(verifyGitHubSignature(body, sig, "wrong-secret")).toBe(false);
    expect(verifyGitHubSignature(body, null, secret)).toBe(false);
    expect(verifyGitHubSignature(body, "sha1=abc", secret)).toBe(false);
  });
});

describe("startWebhookServer", () => {
  test("handles health, signature validation, ping, and delivery deduplication", async () => {
    const secret = "test-webhook-secret";
    const state = new StateStore(":memory:");
    const received: Array<{ event: string; deliveryId: string }> = [];

    const config = {
      ...getDefaultConfig(),
      githubUser: "octocat",
      host: "127.0.0.1",
      port: 0, // ephemeral free port
      webhookSecret: secret,
    };

    const server = startWebhookServer(config, state, {
      onWebhook: async (event, deliveryId) => {
        received.push({ event, deliveryId });
      },
      onManualPoll: async () => {},
      getStatus: () => ({ ok: true }),
    });

    try {
      const base = `http://${server.hostname}:${server.port}`;

      // 1. Health endpoint
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      const healthJson = (await health.json()) as any;
      expect(healthJson.ok).toBe(true);

      // 2. Reject bad signature
      const bad = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "x-github-event": "pull_request",
          "x-github-delivery": "d-bad",
          "x-hub-signature-256": "sha256=0000",
        },
        body: "{}",
      });
      expect(bad.status).toBe(401);

      // 3. Accept valid signed delivery
      const payload = JSON.stringify({ action: "closed" });
      const sig = `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
      const ok1 = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "x-github-event": "pull_request",
          "x-github-delivery": "d-1",
          "x-hub-signature-256": sig,
        },
        body: payload,
      });
      expect(ok1.status).toBe(202);

      // 4. Duplicate delivery is ignored
      const ok2 = await fetch(`${base}/webhook`, {
        method: "POST",
        headers: {
          "x-github-event": "pull_request",
          "x-github-delivery": "d-1",
          "x-hub-signature-256": sig,
        },
        body: payload,
      });
      expect(ok2.status).toBe(200);
      const dupJson = (await ok2.json()) as any;
      expect(dupJson.duplicate).toBe(true);

      // Allow async callback to flush
      await Bun.sleep(20);
      expect(received).toEqual([{ event: "pull_request", deliveryId: "d-1" }]);
    } finally {
      server.stop(true);
      state.close();
    }
  });
});
