import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import { createVodImageTask, callVodControlApi } from "./tencent-vod-aigc";
import { getAiTaskTraceSnapshot, runWithAiTaskTrace, type AiTaskTraceContext } from "./ai-task-context";
vi.mock("axios", () => ({ default: { post: vi.fn() } }));
const post = vi.mocked(axios.post);

beforeEach(() => {
  vi.stubEnv("TENCENT_VOD_SID", "test-id");
  vi.stubEnv("TENCENT_VOD_SKEY", "test-key");
  vi.stubEnv("TENCENT_VOD_SUB_APP_ID", "123");
  post.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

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
  it("HTTP200精确no event响应规范化为空队列，保留原RequestId且不污染ALS", async () => {
    const data = Object.freeze({ Response: Object.freeze({
      Error: Object.freeze({ Code: "ResourceNotFound", Message: "no event" }),
      RequestId: "  worker-empty-request  ",
    }) });
    post.mockResolvedValue({ status: 200, data });
    const context: AiTaskTraceContext = {
      traceTaskId: "unrelated",
      providerTraces: [{ provider: "tencent-vod", providerTaskId: "existing-task", providerRequestId: "existing-request" }],
      onProviderTrace: vi.fn(),
      onProviderSubmission: vi.fn(),
    };
    const before = getAiTaskTraceSnapshot(context);
    await runWithAiTaskTrace(context, async () => {
      await expect(callVodControlApi("PullEvents", {})).resolves.toEqual({
        Response: { EventSet: [], RequestId: "  worker-empty-request  " },
      });
      expect(getAiTaskTraceSnapshot()).toEqual(before);
    });
    expect(data.Response.Error).toEqual({ Code: "ResourceNotFound", Message: "no event" });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][2]?.headers?.["X-TC-Action"]).toBe("PullEvents");
    expect(context.onProviderTrace).not.toHaveBeenCalled();
    expect(context.onProviderSubmission).not.toHaveBeenCalled();
    expect(context.providerSubmissions).toBeUndefined();
  });

  it.each(["DescribeEventConfig", "ConfirmEvents", "DescribeTaskDetail", "DescribeTasks"])(
    "%s不能将相同code/message当作空队列", async (action) => {
      post.mockResolvedValue({ status: 200, data: { Response: {
        Error: { Code: "ResourceNotFound", Message: "no event" }, RequestId: "worker-error",
      } } });
      await expect(callVodControlApi(action, {})).rejects.toThrow(`VOD control request failed: ${action}`);
      expect(post).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { Code: "UnauthorizedOperation", Message: "no event" },
    { Code: "AuthFailure.SignatureFailure", Message: "no event" },
    { Code: "InternalError", Message: "no event" },
    { Code: "ResourceNotFound.Task", Message: "no event" },
    { Code: "resourcenotfound", Message: "no event" },
    { Code: " ResourceNotFound", Message: "no event" },
    { Code: "ResourceNotFound", Message: "No event" },
    { Code: "ResourceNotFound", Message: "no event " },
    { Code: "ResourceNotFound", Message: "no events" },
    { Code: "ResourceNotFound", Message: "no event: denied" },
    { Code: "ResourceNotFound" },
    { Message: "no event" },
  ])("PullEvents其他业务错误仍报错：%j", async (error) => {
    post.mockResolvedValue({ status: 200, data: { Response: { Error: error, RequestId: "worker-error" } } });
    const context: AiTaskTraceContext = { traceTaskId: "unrelated", onProviderTrace: vi.fn(), onProviderSubmission: vi.fn() };
    const before = getAiTaskTraceSnapshot(context);
    await expect(runWithAiTaskTrace(context, () => callVodControlApi("PullEvents", {})))
      .rejects.toThrow("VOD control request failed: PullEvents");
    expect(getAiTaskTraceSnapshot(context)).toEqual(before);
    expect(context.onProviderTrace).not.toHaveBeenCalled();
    expect(context.onProviderSubmission).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([
    { code: "ECONNRESET" },
    { code: "ECONNABORTED" },
    { response: { status: 403, data: { Response: {
      Error: { Code: "ResourceNotFound", Message: "no event" }, RequestId: "worker-http-error",
    } } } },
  ])("网络、超时或非成功HTTP错误原样抛出：%j", async (details) => {
    const error = Object.assign(new Error("transport failed"), details);
    post.mockRejectedValue(error);
    const context: AiTaskTraceContext = { traceTaskId: "unrelated", onProviderTrace: vi.fn(), onProviderSubmission: vi.fn() };
    const before = getAiTaskTraceSnapshot(context);
    await expect(runWithAiTaskTrace(context, () => callVodControlApi("PullEvents", {}))).rejects.toBe(error);
    expect(getAiTaskTraceSnapshot(context)).toEqual(before);
    expect(context.onProviderTrace).not.toHaveBeenCalled();
    expect(context.onProviderSubmission).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("成功事件响应原样返回，不丢失事件或请求号", async () => {
    const data = { Response: { EventSet: [{ EventHandle: "event-handle", EventType: "AigcImageTask" }], RequestId: "worker-events" } };
    post.mockResolvedValue({ status: 200, data });
    await expect(callVodControlApi("PullEvents", {})).resolves.toBe(data);
  });

  it("空队列、业务错误和网络错误均不记录签名、凭据、请求体或上游消息", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const)
      .map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    const payload = { SecretProbe: "test-sensitive-payload" };
    post.mockResolvedValueOnce({ status: 200, data: { Response: {
      Error: { Code: "ResourceNotFound", Message: "no event" }, RequestId: "worker-empty",
    } } });
    await expect(callVodControlApi("PullEvents", payload)).resolves.toEqual({ Response: { EventSet: [], RequestId: "worker-empty" } });
    post.mockResolvedValueOnce({ status: 200, data: { Response: {
      Error: { Code: "UnauthorizedOperation", Message: "test-sensitive-upstream-message" },
    } } });
    await expect(callVodControlApi("PullEvents", payload)).rejects.toThrow(/^VOD control request failed: PullEvents$/);
    const error = Object.assign(new Error("test-sensitive-transport-message"), {
      config: { headers: { Authorization: "test-sensitive-signature" }, data: payload },
    });
    post.mockRejectedValueOnce(error);
    await expect(callVodControlApi("PullEvents", payload)).rejects.toBe(error);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
});
