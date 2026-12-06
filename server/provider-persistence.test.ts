import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import { getAiTaskTraceSnapshot, runWithAiTaskTrace, type AiTaskTraceContext, type ProviderTrace } from "./ai-task-context";
import { generateHunyuan3DWithVod, generateImageWithVod, pollVodHunyuan3DTask, pollVodTask } from "./tencent-vod-aigc";
import { generateImages, removeImageBackground } from "./image-generation";
import { generateText } from "./text-generation";

vi.mock("axios", () => ({ default: { post: vi.fn() } }));
const post = vi.mocked(axios.post);

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("TENCENT_VOD_SID", "test-id");
  vi.stubEnv("TENCENT_VOD_SKEY", "test-key");
  vi.stubEnv("TENCENT_VOD_SUB_APP_ID", "1");
  vi.stubEnv("PICWISH_API_KEY", "test-key");
  vi.stubEnv("AI_IMAGE_API_KEY", "test-key");
  vi.stubEnv("AI_IMAGE_BASE_URL", "https://provider.test/v1");
  vi.stubEnv("AI_TEXT_API_KEY", "test-key");
  vi.stubEnv("AI_TEXT_API_KEY_OVERRIDE", "");
  vi.stubEnv("AI_TEXT_BASE_URL", "https://provider.test/v1");
  vi.stubEnv("AI_TEXT_CANDIDATE_TIMEOUT_MS", "30000");
  post.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function blockedContext() {
  const gate = deferred<void>();
  const started = deferred<ProviderTrace>();
  const writes = vi.fn((trace: ProviderTrace) => { started.resolve(trace); return gate.promise; });
  const context: AiTaskTraceContext = { onProviderTrace: writes };
  return { gate, started, writes, context };
}

const vodResponse = (requestId = "create-request") => ({
  data: { Response: { TaskId: "real-vod-task", RequestId: requestId } }, headers: {},
});
const picwishBody = (immediate: boolean) => ({
  status: 200, data: { task_id: "real-picwish-task", ...(immediate ? { image: "https://provider.test/result.png" } : { state: 0 }) },
});

describe("真实供应商函数的落盘屏障", () => {
  it.each(["VOD 图片", "VOD 自动降级", "VOD 3D"])("%s 创建写入未完成时轮询零次，拒绝后不产生第二次付费调用", async (kind) => {
    post.mockResolvedValue(vodResponse());
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { gate, started, context } = blockedContext();
    const error = new TypeError("持久化不可用，不能当作网络错误重试");
    const task = runWithAiTaskTrace(context, () => kind === "VOD 3D"
      ? generateHunyuan3DWithVod({ prompt: "物体" })
      : kind === "VOD 自动降级"
        ? generateImages({ prompt: "物体", model: "auto" })
        : generateImageWithVod({ prompt: "物体" }));
    const rejected = expect(task).rejects.toBe(error);
    expect(await started.promise).toMatchObject({ providerTaskId: "real-vod-task", providerRequestId: "create-request" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(post).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    gate.reject(error);
    await rejected;
    expect(post).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([false, true])("PicWish 创建落盘前不轮询/下载，即时结果=%s", async (immediate) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(picwishBody(immediate))));
    vi.stubGlobal("fetch", fetchMock);
    const { gate, started, context } = blockedContext();
    const error = new TypeError("PicWish 写失败");
    const task = runWithAiTaskTrace(context, () => removeImageBackground({ imageSrc: "data:image/png;base64,dGVzdA==" }));
    const rejected = expect(task).rejects.toBe(error);
    expect(await started.promise).toMatchObject({ providerTaskId: "real-picwish-task" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    gate.reject(error);
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["PicWish", "图片中转"])("%s 轮询新增编号写入期间不下载，写失败不重新创建任务", async (kind) => {
    const isPicwish = kind === "PicWish";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(isPicwish ? picwishBody(false) : { task_id: "real-relay-task" })))
      .mockResolvedValueOnce(new Response(JSON.stringify(isPicwish
        ? { status: 200, request_id: "new-poll-request", data: { task_id: "real-picwish-task", state: 1, image: "https://provider.test/result.png" } }
        : { request_id: "new-poll-request", status: "success", data: [{ url: "https://provider.test/result.png" }] })));
    vi.stubGlobal("fetch", fetchMock);
    const { gate, started, context } = blockedContext();
    context.onProviderTrace = vi.fn().mockResolvedValueOnce(undefined).mockImplementationOnce(trace => {
      started.resolve(trace);
      return gate.promise;
    });
    const error = new TypeError("poll timed out; images api is not supported");
    const task = runWithAiTaskTrace(context, () => isPicwish
      ? removeImageBackground({ imageSrc: "data:image/png;base64,dGVzdA==" })
      : generateImages({ prompt: "物体", model: "test-relay-model" }));
    const rejected = expect(task).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await started.promise).toMatchObject({ providerRequestId: "new-poll-request" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    gate.reject(error);
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(["响应头", "响应体"])("图片中转%s落盘前不读后续响应/轮询/下载，拒绝不重试或降级", async (phase) => {
    const response = new Response(JSON.stringify({ task_id: "real-relay-task" }), {
      headers: phase === "响应头" ? { "x-request-id": "real-relay-request" } : {},
    });
    const readBody = vi.spyOn(response, "text");
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetchMock);
    const { gate, started, context } = blockedContext();
    const error = new TypeError("images api is not supported; response_format; timed out");
    const task = runWithAiTaskTrace(context, () => generateImages({ prompt: "物体", model: "test-relay-model" }));
    const rejected = expect(task).rejects.toBe(error);
    await started.promise;
    await vi.advanceTimersByTimeAsync(5000);
    expect(readBody).toHaveBeenCalledTimes(phase === "响应头" ? 0 : 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    gate.reject(error);
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["响应头", "响应体"])("文本%s落盘阻塞时不读后续响应/校验，拒绝不调用下一候选", async (phase) => {
    const response = new Response(JSON.stringify({ id: "real-text-completion", choices: [{ message: { content: "正文" } }] }), {
      headers: phase === "响应头" ? { "x-request-id": "real-text-request" } : {},
    });
    const readBody = vi.spyOn(response, "text");
    const validateOutput = vi.fn(() => false);
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetchMock);
    const { gate, started, context } = blockedContext();
    const error = new TypeError("文本写失败");
    const task = runWithAiTaskTrace(context, () => generateText({ prompt: "物体", validateOutput }));
    const rejected = expect(task).rejects.toBe(error);
    await started.promise;
    await vi.advanceTimersByTimeAsync(5000);
    expect(readBody).toHaveBeenCalledTimes(phase === "响应头" ? 0 : 1);
    expect(validateOutput).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    gate.reject(error);
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(validateOutput).not.toHaveBeenCalled();
  });

  it("文本候选超时也不能绕过仍阻塞的持久化开始下一次付费调用", async () => {
    vi.stubEnv("AI_TEXT_CANDIDATE_TIMEOUT_MS", "10");
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { headers: { "x-request-id": "slow-write" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { gate, started, context } = blockedContext();
    const error = new Error("写失败");
    const task = runWithAiTaskTrace(context, () => generateText({ prompt: "物体" }));
    const rejected = expect(task).rejects.toThrow("文本请求超时");
    await started.promise;
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    gate.reject(error);
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(context.providerTracePersistenceError).toBe(error);
  });

  it.each(["图片", "3D"])("VOD %s轮询捕获的新请求号写失败不会被轮询重试吞掉", async (kind) => {
    post.mockResolvedValue(vodResponse("poll-request"));
    const error = new RangeError("轮询写入失败");
    const context: AiTaskTraceContext = { onProviderTrace: vi.fn().mockRejectedValue(error) };
    await expect(runWithAiTaskTrace(context, () => kind === "图片"
      ? pollVodTask("real-vod-task", 3, 0)
      : pollVodHunyuan3DTask("real-vod-task", { intervalMs: 0 }))).rejects.toBe(error);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("VOD 原始 HTTP 错误与落盘失败并存，保留原实例、类型和 cause，冻结=%s", async (frozen) => {
    const cause = new Error("原原因");
    const providerError = Object.assign(new TypeError("供应商 HTTP 错误", { cause }), {
      response: { data: { Response: { RequestId: "failed-http-request" } } },
    });
    if (frozen) Object.freeze(providerError);
    post.mockRejectedValue(providerError);
    const persistenceError = new Error("数据库写失败");
    const context: AiTaskTraceContext = { onProviderTrace: vi.fn().mockRejectedValue(persistenceError) };
    await expect(runWithAiTaskTrace(context, () => generateImages({ prompt: "物体", model: "auto" }))).rejects.toBe(providerError);
    expect(providerError).toBeInstanceOf(TypeError);
    expect(providerError.cause).toBe(cause);
    expect(context.providerTracePersistenceError).toBe(persistenceError);
    expect(getAiTaskTraceSnapshot(context).providerRequestIds).toEqual(["failed-http-request"]);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("VOD 创建落盘成功后才允许轮询，轮询号落盘成功后才返回结果", async () => {
    post.mockResolvedValueOnce(vodResponse()).mockResolvedValueOnce({ data: { Response: {
      TaskId: "real-vod-task", RequestId: "poll-request", Status: "FINISH",
      AigcImageTask: { Status: "FINISH", Output: { FileInfos: [{ FileUrl: "https://provider.test/result.png" }] } },
    } }, headers: {} });
    const first = deferred<void>();
    const second = deferred<void>();
    const created = deferred<void>();
    const polled = deferred<void>();
    const context: AiTaskTraceContext = { onProviderTrace: vi.fn()
      .mockImplementationOnce(() => { created.resolve(); return first.promise; })
      .mockImplementationOnce(() => { polled.resolve(); return second.promise; }) };
    let complete = false;
    const task = runWithAiTaskTrace(context, () => generateImageWithVod({ prompt: "物体" })).then(result => { complete = true; return result; });
    await created.promise;
    expect(post).toHaveBeenCalledTimes(1);
    first.resolve();
    await polled.promise;
    expect(post).toHaveBeenCalledTimes(2);
    expect(complete).toBe(false);
    second.resolve();
    await expect(task).resolves.toMatchObject({ taskId: "real-vod-task" });
    expect(complete).toBe(true);
  });
});
