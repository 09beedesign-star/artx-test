import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import { createVodImageTask, callVodControlApi } from "./tencent-vod-aigc";
import { runWithAiTaskTrace, type AiTaskTraceContext } from "./ai-task-context";
vi.mock("axios", () => ({ default: { post: vi.fn() } }));
const post = vi.mocked(axios.post);

beforeEach(() => {
  vi.stubEnv("TENCENT_VOD_SID", "test-id");
  vi.stubEnv("TENCENT_VOD_SKEY", "test-key");
  vi.stubEnv("TENCENT_VOD_SUB_APP_ID", "123");
  post.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("VOD创建响应丢失前的持久关联", () => {
  it("先持久unknown，再发送含同一attempt的SessionContext和去重码", async () => {
    const order: string[] = [];
    const context: AiTaskTraceContext = {
      traceTaskId: "regenerate-123",
      onProviderSubmission: async (s) => { order.push(s.state); },
    };
    post.mockImplementation(async (_url, body) => {
      order.push("POST");
      const request = JSON.parse(body as string);
      const correlation = JSON.parse(request.SessionContext);
      expect(correlation).toEqual({ v: 1, taskId: "regenerate-123", attemptId: context.providerSubmissions![0].attemptId });
      expect(request.SessionId).toBe(correlation.attemptId);
      expect(request.SessionId.length).toBeLessThanOrEqual(50);
      expect(request.SubAppId).toBe(123);
      return { data: { Response: { TaskId: "123-AigcImageTask-real", RequestId: "request" } } };
    });
    await runWithAiTaskTrace(context, () => createVodImageTask({ prompt: "cup", model: "vod-gem-3.1" }));
    expect(order).toEqual(["unknown", "POST", "accepted"]);
  });

  it("创建响应丢失不再重POST，已发送关联仍对应持久unknown", async () => {
    const error = new Error("response lost");
    post.mockRejectedValue(error);
    const saved: unknown[] = [];
    const context: AiTaskTraceContext = { traceTaskId: "image-task-1", onProviderSubmission: async (s) => { saved.push({ ...s }); } };
    await expect(runWithAiTaskTrace(context, () => createVodImageTask({ prompt: "cup" }))).rejects.toBe(error);
    expect(post).toHaveBeenCalledTimes(1);
    expect(saved).toEqual([expect.objectContaining({ state: "unknown" })]);
    expect(JSON.parse(JSON.parse(post.mock.calls[0][1] as string).SessionContext).attemptId).toBe(context.providerSubmissions![0].attemptId);
  });

  it("unknown未落盘时零创建POST", async () => {
    const context: AiTaskTraceContext = { traceTaskId: "task", onProviderSubmission: async () => { throw new Error("database unavailable"); } };
    await expect(runWithAiTaskTrace(context, () => createVodImageTask({ prompt: "cup" }))).rejects.toThrow("database unavailable");
    expect(post).not.toHaveBeenCalled();
  });

  it("并发任务关联不串号", async () => {
    post.mockResolvedValue({ data: { Response: { TaskId: "real", RequestId: "req" } } });
    await Promise.all(["task-a", "task-b"].map((traceTaskId) => runWithAiTaskTrace({ traceTaskId }, () => createVodImageTask({ prompt: traceTaskId }))));
    const sent = post.mock.calls.map((c) => JSON.parse(JSON.parse(c[1] as string).SessionContext));
    expect(new Set(sent.map((c) => c.taskId))).toEqual(new Set(["task-a", "task-b"]));
    expect(new Set(sent.map((c) => c.attemptId)).size).toBe(2);
  });
});

describe("独立VOD控制接口", () => {
  it("强制当前SubAppId并不将后台请求证据串入生成上下文", async () => {
    post.mockResolvedValue({ data: { Response: { RequestId: "worker-request", EventSet: [] } } });
    const context: AiTaskTraceContext = { traceTaskId: "unrelated", onProviderTrace: vi.fn() };
    await runWithAiTaskTrace(context, () => callVodControlApi("PullEvents", { SubAppId: 999 }));
    expect(JSON.parse(post.mock.calls[0][1] as string).SubAppId).toBe(123);
    expect(post.mock.calls[0][2]?.timeout).toBe(10000);
    expect(context.onProviderTrace).not.toHaveBeenCalled();
    expect(context.providerSubmissions).toBeUndefined();
  });
  it("禁止利用控制接口新建付费任务", async () => {
    await expect(callVodControlApi("CreateAigcImageTask", {})).rejects.toThrow("not allowed");
    expect(post).not.toHaveBeenCalled();
  });
  it("HTTP200业务错误不能当成功消费", async () => {
    post.mockResolvedValue({ data: { Response: { Error: { Code: "UnauthorizedOperation" } } } });
    await expect(callVodControlApi("PullEvents", {})).rejects.toThrow("VOD control request failed");
  });
});
