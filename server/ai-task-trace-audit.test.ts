import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let dataDir = "";
beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), "artx-trace-audit-"));
  vi.resetModules();
  vi.stubEnv("ARTX_ADMIN_DATA_BACKEND", "json");
  vi.stubEnv("ARTX_AUTH_DATA_BACKEND", "json");
  vi.stubEnv("ARTX_DATA_DIR", dataDir);
  vi.stubEnv("ADMIN_SESSION_SECRET", "test-secret");
  vi.stubEnv("ARTX_BOOTSTRAP_ADMIN_USERNAME", "admin@example.com");
  vi.stubEnv("ARTX_BOOTSTRAP_ADMIN_PASSWORD", "secure-admin-password");
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(dataDir, { recursive: true, force: true }); });

describe("任务追踪现有审计与计费", () => {
  it("供应商创建后失败审计保留全部 ID，同时费用积分为零且账本不扣款", async () => {
    const store = await import("./admin-store");
    const record = await store.recordAiUsage({
      userId: "trace-owner", username: "trace@example.com", capability: "图片生成", capabilityKey: "text_to_image",
      provider: "腾讯云 VOD", model: "image2.6", generationId: "front-gen", backendTaskId: "site-task",
      parentTaskId: "parent-task", source: "left-tools", providerTaskId: "vod-task", providerTaskIds: ["vod-task", "retry-task"],
      providerRequestId: "request-id", providerRequestIds: ["request-id"],
      status: "failed", outputUnits: 0, failureReason: "轮询失败",
      chargedCredits: 100, estimatedCost: 50,
    });
    expect(record).toMatchObject({ generationId: "front-gen", backendTaskId: "site-task", parentTaskId: "parent-task", source: "left-tools",
      providerTaskIds: ["vod-task", "retry-task"], providerRequestId: "request-id", providerRequestIds: ["request-id"], chargedCredits: 0, estimatedCost: 0 });
    const { handleAuthAction } = await import("./auth-store");
    const login = await handleAuthAction("login", { username: "admin@example.com", password: "secure-admin-password" });
    const authorization = `Bearer ${(login.body as { token: string }).token}`;
    const detail = await store.handleAdminApiRequest("GET", "users/trace-owner/detail", authorization);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ aiTasks: [expect.objectContaining({ backendTaskId: "site-task", chargedCredits: 0 })] });
    const credits = await store.handleAdminApiRequest("GET", "credits", authorization);
    expect((credits.body as { credits: Array<{ userId: string; delta: number }> }).credits.filter((entry) => entry.userId === "trace-owner" && entry.delta < 0)).toEqual([]);
  });
});
