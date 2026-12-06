import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetAiTaskTraceStoreForTests, beginAiTaskTrace, finishAiTaskTrace, getAiTaskTrace,
  recordAiTaskProviderTrace, listAiTaskTraces, recordAiTaskClientEvent, failInterruptedAiTaskTraces,
} from "./ai-task-trace-store";
import { __resetBackgroundImageTaskStoreForTests, getBackgroundImageTask, saveBackgroundImageTask } from "./background-image-task-store";

beforeEach(() => { __resetAiTaskTraceStoreForTests(); __resetBackgroundImageTaskStoreForTests(); vi.useRealTimers(); });
const begin = (taskId = "task-1", ownerUserId = "owner-1") => beginAiTaskTrace({ taskId, ownerUserId, route: "/api/images/tasks" });

describe("独立任务追踪存储", () => {
  it("同 ID 并发受理只允许一个执行者，不会重复调用上游", async () => {
    const upstream = vi.fn();
    await Promise.all(Array.from({ length: 30 }, async () => {
      const accepted = await begin();
      if (accepted.created) upstream();
    }));
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(await listAiTaskTraces()).toHaveLength(1);
  });

  it("成功和失败都使用客户端传入的 taskId 与 generationId", async () => {
    for (const status of ["completed", "failed"] as const) {
      const { trace } = await beginAiTaskTrace({ taskId: `task-${status}`, generationId: `gen-${status}`, ownerUserId: "owner-1", route: "/api/ai/orchestrate" });
      await finishAiTaskTrace(trace.taskId, trace.ownerUserId, { status, error: status === "failed" ? "预检余额不足" : undefined });
      expect(await getAiTaskTrace(trace.taskId)).toMatchObject({ taskId: `task-${status}`, generationId: `gen-${status}`, status });
    }
  });

  it("跨用户不能抢占、读取、修改任务或引用另一用户父任务", async () => {
    await begin();
    expect(await getAiTaskTrace("task-1", "owner-2")).toBeUndefined();
    await expect(begin("task-1", "owner-2")).rejects.toMatchObject({ status: 404 });
    await expect(finishAiTaskTrace("task-1", "owner-2", { status: "failed" })).rejects.toMatchObject({ status: 404 });
    await expect(beginAiTaskTrace({ taskId: "child", parentTaskId: "task-1", ownerUserId: "owner-2", route: "test" })).rejects.toMatchObject({ status: 404 });
    expect(await getAiTaskTrace("child")).toBeUndefined();
  });

  it("拒绝原型属性及不合法 ID，生成号可用于同用户幂等", async () => {
    await expect(begin("__proto__")).rejects.toMatchObject({ status: 400 });
    await expect(begin("a/b")).rejects.toMatchObject({ status: 400 });
    const first = await beginAiTaskTrace({ taskId: "one", generationId: "gen", ownerUserId: "owner-1", route: "test" });
    const second = await beginAiTaskTrace({ taskId: "two", generationId: "gen", ownerUserId: "owner-1", route: "test" });
    expect(second.created).toBe(false);
    expect(second.trace.taskId).toBe(first.trace.taskId);
  });

  it("接受历史中文父任务 ID，仍拒绝控制字符、斜杠、原型键及超长 ID", async () => {
    for (const parentTaskId of ["快捷编辑结果-123", "3D渲染结果-456", "生成结果_一二三"]) {
      const { trace } = await beginAiTaskTrace({ taskId: `child-${parentTaskId}`, parentTaskId, ownerUserId: "owner-1", route: "test" });
      expect(trace.parentTaskId).toBe(parentTaskId);
    }
    for (const id of ["a/b", "a\\b", "a\n", "a\u0000", "__proto__", "constructor", "prototype", "中".repeat(181)]) {
      await expect(begin(id)).rejects.toMatchObject({ status: 400 });
    }
    expect((await begin("中".repeat(180))).created).toBe(true);
  });

  it("先到客户端失败记录可原子升级为唯一服务端执行者，并保留事件", async () => {
    await recordAiTaskClientEvent("owner-1", { taskId: "early", generationId: "generation", error: "网络超时", status: "failed" });
    await expect(begin("early", "owner-2")).rejects.toMatchObject({ status: 404 });
    const accepted = await Promise.all(Array.from({ length: 30 }, () => beginAiTaskTrace({ taskId: "early", generationId: "generation", source: "regenerate", ownerUserId: "owner-1", route: "/api/images/tasks" })));
    expect(accepted.filter((item) => item.created)).toHaveLength(1);
    expect(await getAiTaskTrace("early")).toMatchObject({ status: "pending", phase: "start", route: "/api/images/tasks", clientEvents: [expect.objectContaining({ error: "网络超时" })] });
    expect((await getAiTaskTrace("early"))?.error).toBeUndefined();
    await recordAiTaskClientEvent("owner-1", { taskId: "early", error: "再次超时" });
    expect((await getAiTaskTrace("early"))?.status).toBe("pending");
  });

  it("预检失败与已调用但无上游响应的失败明确区分", async () => {
    await begin("preflight");
    await finishAiTaskTrace("preflight", "owner-1", { status: "failed", providerStarted: false });
    expect(await getAiTaskTrace("preflight")).toMatchObject({ phase: "preflight", providerStarted: false, providerResponseStatus: "not_started" });
    await begin("unknown");
    await finishAiTaskTrace("unknown", "owner-1", { status: "failed", providerStarted: true });
    expect(await getAiTaskTrace("unknown")).toMatchObject({ phase: "unknown", providerStarted: true, providerResponseStatus: "unknown" });
  });

  it("上游建任务后失败保留全部上游 ID、父任务和来源，可检索", async () => {
    await begin("parent");
    await beginAiTaskTrace({ taskId: "child", generationId: "generation", parentTaskId: "parent", source: "left-tools", ownerUserId: "owner-1", route: "test" });
    await recordAiTaskProviderTrace("child", "owner-1", [{ providerTaskId: "vod-123", providerRequestId: "request-456", provider: "VOD", phase: "create" }]);
    expect((await getAiTaskTrace("child"))?.phase).toBe("provider");
    await finishAiTaskTrace("child", "owner-1", { status: "failed", error: "轮询失败" });
    for (const query of ["child", "generation", "vod-123", "request-456", "parent"]) {
      expect((await listAiTaskTraces(query)).some((trace) => trace.taskId === "child")).toBe(true);
    }
  });

  it("客户端失败上报不可覆盖服务端成功或正在执行的状态", async () => {
    await begin();
    await recordAiTaskClientEvent("owner-1", { taskId: "task-1", status: "failed", error: "轮询超时" });
    expect((await getAiTaskTrace("task-1"))?.status).toBe("pending");
    await finishAiTaskTrace("task-1", "owner-1", { status: "completed" });
    await recordAiTaskClientEvent("owner-1", { taskId: "task-1", status: "failed", error: "加载失败" });
    const trace = await getAiTaskTrace("task-1");
    expect(trace?.status).toBe("completed");
    expect(trace?.clientEvents).toHaveLength(2);
    await expect(recordAiTaskClientEvent("owner-2", { taskId: "task-1", error: "篡改" })).rejects.toMatchObject({ status: 404 });
  });

  it("无服务端任务的前端失败可关联，脱敏后不存图片、密钥或提示词字段", async () => {
    await recordAiTaskClientEvent("owner-1", {
      taskId: "client-failure", generationId: "gen", parentTaskId: "unknown-parent", source: "regenerate",
      error: `token=secret-value Bearer abc.def sk-test123 data:image/png;base64,AAAA`, phase: "preflight", status: "failed",
      ...{ prompt: "绝不存储的提示词" },
    });
    const trace = await getAiTaskTrace("client-failure");
    expect(trace?.status).toBe("failed");
    const serialized = JSON.stringify(trace);
    for (const secret of ["secret-value", "abc.def", "sk-test123", "base64,AAAA", "绝不存储的提示词"]) expect(serialized).not.toContain(secret);
  });

  it("进程重启只中断进行中任务，保留上游 ID，不改变已完成状态", async () => {
    await begin("pending"); await begin("done");
    await recordAiTaskProviderTrace("pending", "owner-1", [{ providerTaskId: "provider-created" }]);
    await finishAiTaskTrace("done", "owner-1", { status: "completed" });
    expect(await failInterruptedAiTaskTraces()).toBe(1);
    expect(await getAiTaskTrace("pending")).toMatchObject({ phase: "interrupted", status: "failed", providerTaskId: "provider-created" });
    expect((await getAiTaskTrace("done"))?.status).toBe("completed");
  });

  it("24 小时结果表过期不会删除长期 trace 或允许同 ID 重跑", async () => {
    vi.useFakeTimers();
    await begin("old");
    await finishAiTaskTrace("old", "owner-1", { status: "completed" });
    await saveBackgroundImageTask({ taskId: "old", status: "completed", input: {}, ownerUserId: "owner-1", createdAt: Date.now(), updatedAt: Date.now() });
    vi.advanceTimersByTime(25 * 60 * 60 * 1000);
    await saveBackgroundImageTask({ taskId: "new", status: "pending", input: {}, ownerUserId: "owner-1", createdAt: Date.now(), updatedAt: Date.now() });
    expect(await getBackgroundImageTask("old")).toBeUndefined();
    expect((await getAiTaskTrace("old"))?.status).toBe("completed");
    expect((await begin("old")).created).toBe(false);
  });
});
