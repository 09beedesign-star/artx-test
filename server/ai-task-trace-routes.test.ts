import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Express } from "express";
import type { Server } from "node:http";
import { __resetAiTaskTraceStoreForTests, getAiTaskTrace } from "./ai-task-trace-store";
import { __resetBackgroundImageTaskStoreForTests, getBackgroundImageTask, saveBackgroundImageTask } from "./background-image-task-store";
import { recordProviderTrace } from "./ai-task-context";

const mocks = vi.hoisted(() => ({
  app: undefined as Express | undefined,
  generate: vi.fn(), orchestrate: vi.fn(), recordUsage: vi.fn(), afford: vi.fn(), persistTrace: vi.fn(),
  saveTask: vi.fn(), readTrace: vi.fn(),
}));
vi.mock("./background-image-task-store", async (original) => {
  const actual = await original<typeof import("./background-image-task-store")>();
  return { ...actual, saveBackgroundImageTask: async (...args: Parameters<typeof actual.saveBackgroundImageTask>) => {
    await mocks.saveTask(...args);
    return actual.saveBackgroundImageTask(...args);
  } };
});
vi.mock("./ai-task-trace-store", async (original) => {
  const actual = await original<typeof import("./ai-task-trace-store")>();
  return { ...actual, recordAiTaskProviderTrace: async (...args: Parameters<typeof actual.recordAiTaskProviderTrace>) => {
    await mocks.persistTrace(...args);
    return actual.recordAiTaskProviderTrace(...args);
  }, getAiTaskTrace: async (...args: Parameters<typeof actual.getAiTaskTrace>) => {
    await mocks.readTrace(...args);
    return actual.getAiTaskTrace(...args);
  } };
});
vi.mock("./env", () => ({}));
vi.mock("http", () => ({ createServer: (app: Express) => {
  mocks.app = app;
  return { listen: () => undefined };
} }));
vi.mock("./auth-store", async (original) => ({
  ...await original<typeof import("./auth-store")>(),
  getSessionUserFromAuthorization: vi.fn(async (authorization: string) => authorization === "Bearer invalid"
    ? { status: 401, body: { error: "未登录" } }
    : { status: 200, body: { user: { id: authorization === "Bearer other" ? "other" : "owner", username: "tester", allowedAiModels: [] } } }),
  getAdminSessionFromAuthorization: vi.fn(async (authorization: string) => ({ status: authorization === "Bearer admin" ? 200 : 403, body: {} })),
}));
vi.mock("./admin-store", async (original) => ({
  ...await original<typeof import("./admin-store")>(),
  assertCanUseAiImageModel: vi.fn(), assertUserCanAffordAiUsage: mocks.afford,
  quoteAdminAiUsage: vi.fn(async () => ({ chargedCredits: 10 })),
  reserveTestAccountAiUsage: vi.fn(async () => ({ status: "reserved" })),
  releaseTestAccountAiUsage: vi.fn(), recordAiUsage: mocks.recordUsage,
}));
vi.mock("./user-model-access", () => ({ assertUserCanUseSelectableModel: vi.fn(), resolveRequestAccessModel: vi.fn() }));
vi.mock("./image-generation", async (original) => ({ ...await original<typeof import("./image-generation")>(), generateImages: mocks.generate }));
vi.mock("./ai-orchestrator", async (original) => ({ ...await original<typeof import("./ai-orchestrator")>(), AIOrchestrator: class { run = mocks.orchestrate; } }));
vi.mock("./local-image-storage", async (original) => ({ ...await original<typeof import("./local-image-storage")>(), storeGeneratedImagesForUser: vi.fn(async (images) => images) }));
vi.mock("./notifications", () => ({ sendOpsNotification: vi.fn(), sendUserEmailNotification: vi.fn() }));

let server: Server;
let base = "";
async function post(route: string, body: unknown, authorization = "Bearer owner") {
  return fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json", authorization }, body: JSON.stringify(body) });
}
beforeAll(async () => {
  await import("./index");
  await vi.waitFor(() => expect(mocks.app).toBeDefined());
  const http = await vi.importActual<typeof import("node:http")>("node:http");
  server = http.createServer(mocks.app!);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});
afterAll(async () => { if (server) await new Promise<void>((resolve) => server.close(() => resolve())); });
beforeEach(() => {
  __resetAiTaskTraceStoreForTests(); __resetBackgroundImageTaskStoreForTests(); vi.clearAllMocks();
  mocks.afford.mockResolvedValue(undefined);
  mocks.persistTrace.mockReset().mockResolvedValue(undefined);
  mocks.saveTask.mockReset().mockResolvedValue(undefined);
  mocks.readTrace.mockReset().mockResolvedValue(undefined);
  mocks.recordUsage.mockResolvedValue({ chargedCredits: 0 });
  mocks.generate.mockResolvedValue({ images: [{ src: "/uploads/test.png", width: 1024, height: 1024 }] });
  mocks.orchestrate.mockResolvedValue({ capability: "text_to_image", model: "image2.6", images: [{ src: "/uploads/test.png", width: 1024, height: 1024 }] });
});

describe("任务追踪真实路由", () => {
  it("后台预检拦截已持久 trace、返回相同 ID，不调用上游与计费", async () => {
    mocks.afford.mockRejectedValue(new Error("预检余额不足"));
    const response = await post("/api/images/tasks", { taskId: "preflight", generationId: "gen-preflight", prompt: "test" });
    expect(response.headers.get("x-task-id")).toBe("preflight");
    expect(await response.json()).toMatchObject({ taskId: "preflight", generationId: "gen-preflight" });
    expect(await getAiTaskTrace("preflight")).toMatchObject({ status: "failed", phase: "preflight", providerStarted: false, providerResponseStatus: "not_started" });
    expect(mocks.generate).not.toHaveBeenCalled(); expect(mocks.recordUsage).not.toHaveBeenCalled();
  });

  it("同步图片成功贯通审计 ID；重复请求不重复上游", async () => {
    const body = { taskId: "sync", generationId: "gen-sync", source: "regenerate", parentTaskId: "parent", prompt: "test" };
    const response = await post("/api/images/generate", body);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ taskId: "sync", generationId: "gen-sync" });
    expect(mocks.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ backendTaskId: "sync", generationId: "gen-sync", parentTaskId: "parent", source: "regenerate", status: "success" }));
    const duplicate = await post("/api/images/generate", body);
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ duplicate: true, code: "TASK_ALREADY_PROCESSED" });
    expect(mocks.generate).toHaveBeenCalledTimes(1);
  });

  it("历史中文 generationId 作为父任务可再次生成", async () => {
    for (const parentTaskId of ["快捷编辑结果-123", "3D渲染结果-456"]) {
      const response = await post("/api/images/generate", { taskId: `child-${parentTaskId}`, parentTaskId, prompt: "test" });
      expect(response.status).toBe(200);
      expect(await getAiTaskTrace(`child-${parentTaskId}`)).toMatchObject({ status: "completed", parentTaskId });
    }
  });

  it("客户端失败先到不阻止真实 POST，同 ID 重复受理仍只生成一次", async () => {
    await post("/api/ai/task-events", { taskId: "early", status: "failed", error: "前端等待超时" });
    const response = await post("/api/images/generate", { taskId: "early", prompt: "test" });
    expect(response.status).toBe(200);
    expect(await getAiTaskTrace("early")).toMatchObject({ status: "completed", route: "/api/images/generate", clientEvents: [expect.objectContaining({ error: "前端等待超时" })] });
    expect((await post("/api/images/generate", { taskId: "early", prompt: "test" })).status).toBe(409);
    expect(mocks.generate).toHaveBeenCalledTimes(1);
  });

  it("已开始供应商调用但无响应 ID 的失败明确为 unknown", async () => {
    mocks.generate.mockRejectedValue(new Error("网络连接中断"));
    const response = await post("/api/images/generate", { taskId: "unknown", prompt: "test" });
    expect(await response.json()).toMatchObject({ taskId: "unknown", phase: "unknown", providerStarted: true, providerResponseStatus: "unknown" });
    expect(await getAiTaskTrace("unknown")).toMatchObject({ phase: "unknown", providerResponseStatus: "unknown" });
  });

  it("后台无响应失败的 GET 同样明确 unknown，不声称未受理", async () => {
    mocks.orchestrate.mockRejectedValue(new Error("响应前连接断开"));
    await post("/api/images/tasks", { taskId: "background-unknown", prompt: "test" });
    await vi.waitFor(async () => {
      const response = await fetch(`${base}/api/images/tasks/background-unknown`, { headers: { authorization: "Bearer owner" } });
      expect(await response.json()).toMatchObject({ status: "failed", phase: "unknown", providerStarted: true, providerResponseStatus: "unknown" });
    });
  });

  it("预检未结束时并发 duplicate 后立刻 GET 不出现 404", async () => {
    let release!: () => void;
    mocks.afford.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const first = post("/api/images/tasks", { taskId: "creating", prompt: "test" });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    try {
      const duplicate = await post("/api/images/tasks", { taskId: "creating", prompt: "test" });
      expect(duplicate.status).toBe(202);
      const polled = await fetch(`${base}/api/images/tasks/creating`, { headers: { authorization: "Bearer owner" } });
      expect(polled.status).toBe(202);
      expect(await polled.json()).toMatchObject({ taskId: "creating", status: "pending" });
    } finally { release(); }
    expect((await first).status).toBe(200);
    await vi.waitFor(async () => expect((await getAiTaskTrace("creating"))?.status).toBe("completed"));
    expect(mocks.orchestrate).toHaveBeenCalledTimes(1);
  });

  it("后台成功 GET 同时保留结果与 context 的全部真实 ID", async () => {
    mocks.orchestrate.mockImplementation(async () => {
      await recordProviderTrace({ providerTaskId: "upstream-a", providerRequestId: "request-a" });
      await recordProviderTrace({ providerTaskId: "upstream-b", providerRequestId: "request-b" });
      return { capability: "text_to_image", model: "image2.6", images: [{ src: "/uploads/test.png", width: 1024, height: 1024 }], providerTaskId: "result-c", providerTaskIds: ["upstream-a", "result-c"] };
    });
    await post("/api/images/tasks", { taskId: "all-ids", prompt: "test" });
    await vi.waitFor(async () => {
      const response = await fetch(`${base}/api/images/tasks/all-ids`, { headers: { authorization: "Bearer owner" } });
      expect(await response.json()).toMatchObject({ status: "completed", providerTaskIds: ["upstream-a", "upstream-b", "result-c"], providerRequestIds: ["request-a", "request-b"] });
    });
  });

  it("成功 trace 收尾失败不阻断结果落库与查询，不重复上游和计费", async () => {
    mocks.persistTrace.mockImplementation(async () => {
      if (mocks.recordUsage.mock.calls.length) throw new Error("成功追踪收尾失败");
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await post("/api/images/tasks", { taskId: "success-trace-outage", prompt: "test" });
      await vi.waitFor(async () => {
        const response = await fetch(`${base}/api/images/tasks/success-trace-outage`, { headers: { authorization: "Bearer owner" } });
        expect(await response.json()).toMatchObject({ status: "completed", images: [{ src: "/uploads/test.png" }] });
      });
      await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("[ai-task-trace] 成功任务追踪持久化失败", expect.objectContaining({ taskId: "success-trace-outage" })));
      expect(mocks.orchestrate).toHaveBeenCalledTimes(1);
      expect(mocks.recordUsage).toHaveBeenCalledTimes(1);
      expect(mocks.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ status: "success" }));
      expect((await getBackgroundImageTask("success-trace-outage"))?.status).toBe("completed");
    } finally { warning.mockRestore(); }
  });

  it("结果保存瞬时失败仅重试保存，不重复供应商与成功计费", async () => {
    let completedAttempts = 0;
    mocks.saveTask.mockImplementation(async (task) => {
      if (task.status === "completed" && ++completedAttempts === 1) throw new Error("结果库瞬时故障");
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await post("/api/images/tasks", { taskId: "save-retry", prompt: "test" });
      await vi.waitFor(async () => expect((await getBackgroundImageTask("save-retry"))?.status).toBe("completed"));
      await vi.waitFor(async () => expect((await getAiTaskTrace("save-retry"))?.status).toBe("completed"));
      expect(completedAttempts).toBe(2);
      expect(mocks.orchestrate).toHaveBeenCalledTimes(1);
      expect(mocks.recordUsage).toHaveBeenCalledTimes(1);
      expect(mocks.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ status: "success" }));
      expect(warning).toHaveBeenCalledWith("[background-image-task] 结果持久化失败", expect.objectContaining({ taskId: "save-retry", attempt: 1 }));
    } finally { warning.mockRestore(); }
  });

  it("结果保存持续失败最多尝试三次且可观测，不记失败费用或重跑上游", async () => {
    mocks.saveTask.mockImplementation(async (task) => {
      if (task.status === "completed") throw new Error("结果库持续故障");
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await post("/api/images/tasks", { taskId: "save-outage", prompt: "test" });
      await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("[ai-task-trace] 成功任务收尾持久化失败", { taskId: "save-outage" }));
      expect(mocks.saveTask.mock.calls.filter(([task]) => task.status === "completed")).toHaveLength(3);
      expect(warning).toHaveBeenCalledWith("[background-image-task] 结果持久化失败", expect.objectContaining({ taskId: "save-outage", status: "completed", attempt: 3, error: "结果库持续故障" }));
      expect((await getAiTaskTrace("save-outage"))?.status).toBe("completed");
      expect(mocks.orchestrate).toHaveBeenCalledTimes(1);
      expect(mocks.recordUsage).toHaveBeenCalledTimes(1);
      expect(mocks.recordUsage).not.toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
    } finally { warning.mockRestore(); }
  });

  it("GET 超时不终结活跃 trace，旧 pending 快照与成功竞态不覆盖最终结果", async () => {
    let finish!: () => void;
    let releaseRead!: () => void;
    mocks.orchestrate.mockImplementation(async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return { capability: "text_to_image", model: "image2.6", images: [{ src: "/uploads/test.png", width: 1024, height: 1024 }] };
    });
    await post("/api/images/tasks", { taskId: "timeout-race", prompt: "test" });
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    const pending = (await getBackgroundImageTask("timeout-race"))!;
    await saveBackgroundImageTask({ ...pending, createdAt: Date.now() - 11 * 60 * 1000 });
    let racingGet: Promise<Response> | undefined;
    try {
      const timedOut = await fetch(`${base}/api/images/tasks/timeout-race`, { headers: { authorization: "Bearer owner" } });
      expect(await timedOut.json()).toMatchObject({ status: "failed", error: "图片生成任务超时，请稍后重试" });
      expect((await getAiTaskTrace("timeout-race"))?.status).toBe("pending");
      expect((await getBackgroundImageTask("timeout-race"))?.status).toBe("pending");
      mocks.readTrace.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseRead = resolve; }));
      racingGet = fetch(`${base}/api/images/tasks/timeout-race`, { headers: { authorization: "Bearer owner" } });
      await vi.waitFor(() => expect(releaseRead).toBeTypeOf("function"));
      finish();
      await vi.waitFor(async () => expect((await getBackgroundImageTask("timeout-race"))?.status).toBe("completed"));
      await vi.waitFor(async () => expect((await getAiTaskTrace("timeout-race"))?.status).toBe("completed"));
      releaseRead();
      expect((await racingGet).status).toBe(200);
      const final = await fetch(`${base}/api/images/tasks/timeout-race`, { headers: { authorization: "Bearer owner" } });
      expect(await final.json()).toMatchObject({ status: "completed", images: [{ src: "/uploads/test.png" }] });
      expect((await getBackgroundImageTask("timeout-race"))?.status).toBe("completed");
      expect((await getAiTaskTrace("timeout-race"))?.status).toBe("completed");
      expect(mocks.orchestrate).toHaveBeenCalledTimes(1);
      expect(mocks.recordUsage).toHaveBeenCalledTimes(1);
    } finally {
      finish?.(); releaseRead?.();
      if (racingGet) await racingGet;
    }
  });

  it("上游 ID 在任务执行结束前即已持久化", async () => {
    let finish!: () => void;
    mocks.orchestrate.mockImplementation(async () => {
      await recordProviderTrace({ providerTaskId: "persisted-early", providerRequestId: "request-early" });
      await new Promise<void>((resolve) => { finish = resolve; });
      return { capability: "text_to_image", model: "image2.6", images: [{ src: "/uploads/test.png", width: 1024, height: 1024 }] };
    });
    await post("/api/images/tasks", { taskId: "live-trace", prompt: "test" });
    try {
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      expect(await getAiTaskTrace("live-trace")).toMatchObject({ status: "pending", providerTaskId: "persisted-early", providerRequestId: "request-early" });
    } finally { finish?.(); }
    await vi.waitFor(async () => expect((await getAiTaskTrace("live-trace"))?.status).toBe("completed"));
  });

  it.each(["/api/images/generate", "/api/images/tasks", "/api/ai/orchestrate"])("%s 的追踪写入完成前不会继续上游", async (route) => {
    let release!: () => void;
    let continued = false;
    mocks.persistTrace.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const handler = async () => {
      await recordProviderTrace({ providerTaskId: "gated-provider", providerRequestId: "gated-request" });
      continued = true;
      return { capability: "text_to_image", model: "image2.6", images: [{ src: "/uploads/test.png", width: 1024, height: 1024 }] };
    };
    mocks.generate.mockImplementation(handler);
    mocks.orchestrate.mockImplementation(handler);
    const request = post(route, { taskId: "gated", prompt: "test" });
    try {
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      expect(mocks.persistTrace).toHaveBeenCalledWith("gated", "owner", [expect.objectContaining({ providerTaskId: "gated-provider", providerRequestId: "gated-request" })]);
      expect(continued).toBe(false);
      expect((await getAiTaskTrace("gated"))?.providerTaskIds).toEqual([]);
      expect(mocks.recordUsage).not.toHaveBeenCalled();
    } finally { release?.(); }
    expect((await request).status).toBe(200);
    await vi.waitFor(async () => expect(await getAiTaskTrace("gated")).toMatchObject({ status: "completed", providerTaskId: "gated-provider", providerRequestId: "gated-request" }));
    expect(continued).toBe(true);
  });

  it.each(["/api/images/generate", "/api/images/tasks", "/api/ai/orchestrate"])("%s 追踪首次落库失败时停止后续上游且不记录成功费用", async (route) => {
    let continued = false;
    mocks.persistTrace.mockRejectedValueOnce(new Error("追踪存储暂不可用"));
    const handler = async () => {
      await recordProviderTrace({ providerTaskId: "created-before-error" });
      continued = true;
      return { capability: "text_to_image", model: "image2.6", images: [] };
    };
    mocks.generate.mockImplementation(handler);
    mocks.orchestrate.mockImplementation(handler);
    const response = await post(route, { taskId: "trace-write-failed", prompt: "test" });
    expect(response.status).toBe(route === "/api/images/tasks" ? 200 : 500);
    await vi.waitFor(async () => expect(await getAiTaskTrace("trace-write-failed")).toMatchObject({ status: "failed", providerTaskId: "created-before-error" }));
    await vi.waitFor(() => expect(mocks.recordUsage).toHaveBeenCalled());
    expect(continued).toBe(false);
    expect(mocks.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", outputUnits: 0 }));
    expect(mocks.recordUsage).not.toHaveBeenCalledWith(expect.objectContaining({ status: "success" }));
    if (route === "/api/images/tasks") await vi.waitFor(async () => {
      const polled = await fetch(`${base}/api/images/tasks/trace-write-failed`, { headers: { authorization: "Bearer owner" } });
      expect(await polled.json()).toMatchObject({ status: "failed", providerTaskId: "created-before-error" });
    });
  });

  it("后台追踪存储持续失败仍收敛结果表状态，不产生未处理拒绝", async () => {
    mocks.persistTrace.mockRejectedValue(new Error("追踪库持续不可用"));
    mocks.orchestrate.mockImplementation(async () => {
      await recordProviderTrace({ providerTaskId: "created-before-outage" });
      throw new Error("不应继续上游");
    });
    const response = await post("/api/images/tasks", { taskId: "trace-outage", prompt: "test" });
    expect(response.status).toBe(200);
    await vi.waitFor(async () => {
      const polled = await fetch(`${base}/api/images/tasks/trace-outage`, { headers: { authorization: "Bearer owner" } });
      expect(await polled.json()).toMatchObject({ status: "failed", error: "追踪库持续不可用", providerTaskId: "created-before-outage" });
    });
    expect(mocks.recordUsage).not.toHaveBeenCalledWith(expect.objectContaining({ status: "success" }));
  });

  it("后台同 ID 并发只调用一次，上游创建后失败仍保留全部关联且失败输出为零", async () => {
    mocks.orchestrate.mockImplementation(async () => {
      recordProviderTrace({ providerTaskId: "vod-created", providerRequestId: "req-created", provider: "VOD" });
      throw new Error("上游轮询失败");
    });
    await Promise.all(Array.from({ length: 6 }, () => post("/api/images/tasks", { taskId: "background", generationId: "generation", prompt: "test" })));
    await vi.waitFor(async () => expect((await getAiTaskTrace("background"))?.status).toBe("failed"));
    expect(mocks.orchestrate).toHaveBeenCalledTimes(1);
    expect(await getAiTaskTrace("background")).toMatchObject({ providerTaskId: "vod-created", providerRequestId: "req-created" });
    expect(mocks.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", outputUnits: 0, backendTaskId: "background", generationId: "generation", providerRequestId: "req-created", providerTaskIds: ["vod-created"] }));
  });

  it("电商编排成功与失败同样返回并持久客户端 ID", async () => {
    let response = await post("/api/ai/orchestrate", { taskId: "commerce-ok", generationId: "gen-commerce", source: "commerce", prompt: "生成图片" });
    expect(await response.json()).toMatchObject({ taskId: "commerce-ok", generationId: "gen-commerce" });
    mocks.orchestrate.mockRejectedValue(new Error("编排失败"));
    response = await post("/api/ai/orchestrate", { taskId: "commerce-fail", prompt: "生成图片" });
    expect(await response.json()).toMatchObject({ taskId: "commerce-fail" });
    expect(await getAiTaskTrace("commerce-fail")).toMatchObject({ status: "failed" });
  });

  it("用户隔离、管理员检索及客户端不能覆盖已成功任务", async () => {
    await post("/api/images/generate", { taskId: "secure", prompt: "test" });
    expect((await fetch(`${base}/api/ai/tasks/secure`, { headers: { authorization: "Bearer other" } })).status).toBe(404);
    expect((await post("/api/images/tasks", { taskId: "secure" }, "Bearer other")).status).toBe(404);
    expect((await post("/api/ai/task-events", { taskId: "secure", status: "failed", error: "前端加载失败" })).status).toBe(200);
    expect((await getAiTaskTrace("secure"))?.status).toBe("completed");
    const admin = await fetch(`${base}/api/admin/ai-task-traces?query=secure`, { headers: { authorization: "Bearer admin" } });
    expect(await admin.json()).toMatchObject({ traces: [expect.objectContaining({ taskId: "secure" })] });
    expect((await fetch(`${base}/api/admin/ai-task-traces`)).status).toBe(403);
  });

  it("未登录请求只有服务端 requestId，不会创建用户任务", async () => {
    const response = await post("/api/images/tasks", { taskId: "unauthorized" }, "Bearer invalid");
    expect(response.status).toBe(401); expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(await getAiTaskTrace("unauthorized")).toBeUndefined();
  });
});
