import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import { flushAiTaskTrace, getAiTaskTraceSnapshot, recordProviderTrace, runWithAiTaskTrace, type AiTaskTraceContext, type ProviderTrace } from "./ai-task-context";
import { createVodImageExpandTask, createVodImageTask, generateImageWithVod, pollVodTask } from "./tencent-vod-aigc";
import { generateImages, removeImageBackground } from "./image-generation";
import { generateText } from "./text-generation";

vi.mock("axios", () => ({ default: { post: vi.fn() } }));
const post = vi.mocked(axios.post);

beforeEach(() => {
  vi.stubEnv("TENCENT_VOD_SID", "test-secret-id");
  vi.stubEnv("TENCENT_VOD_SKEY", "test-secret-key");
  vi.stubEnv("TENCENT_VOD_SUB_APP_ID", "1");
  post.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const created = () => ({ data: { Response: { TaskId: "vod-task-1", RequestId: "create-request-1" } }, headers: {} });
const finished = () => ({ data: { Response: {
  TaskId: "vod-task-1", RequestId: "poll-request-1", Status: "FINISH",
  AigcImageTask: { Status: "FINISH", ErrCode: 0, Output: { FileInfos: [{
    FileUrl: "https://example.test/result.png", MetaData: { Width: 10, Height: 10 },
  }] } },
} }, headers: {} });

describe("供应商追踪上下文", () => {
  it("本地校验失败从未调用上游，两个编号数组都必须为空", async () => {
    const context: AiTaskTraceContext = {};
    await expect(runWithAiTaskTrace(context, () => generateImages({ prompt: "" }))).rejects.toMatchObject({
      providerTaskIds: [], providerRequestIds: [],
    });
    expect(getAiTaskTraceSnapshot(context).providerTraces).toEqual([]);
    expect(post).not.toHaveBeenCalled();
  });

  it("忽略空字段和额外敏感字段", async () => {
    const context: AiTaskTraceContext = {};
    await runWithAiTaskTrace(context, async () => {
      recordProviderTrace({ providerTaskId: " ", provider: "vod" });
      recordProviderTrace({ providerRequestId: "request-1", key: "secret", image: "base64" } as never);
      await expect(generateImages({ prompt: "" })).rejects.toThrow("Missing prompt");
    });
    const snapshot = getAiTaskTraceSnapshot(context);
    expect(snapshot.providerTaskIds).toEqual([]);
    expect(snapshot.providerRequestIds).toEqual(["request-1"]);
    expect(JSON.stringify(snapshot)).not.toMatch(/secret|base64/);
    expect(post).not.toHaveBeenCalled();
    expect(getAiTaskTraceSnapshot().providerTraces).toEqual([]);
  });

  it("并发任务各自隔离，快照不能反向改写上下文", async () => {
    const contexts: AiTaskTraceContext[] = [{}, {}];
    await Promise.all(contexts.map((context, i) => runWithAiTaskTrace(context, async () => {
      await Promise.resolve();
      recordProviderTrace({ providerTaskId: `task-${i}` });
      await Promise.resolve();
      expect(getAiTaskTraceSnapshot().providerTaskIds).toEqual([`task-${i}`]);
    })));
    const first = getAiTaskTraceSnapshot(contexts[0]);
    first.providerTraces[0].providerTaskId = "tampered";
    expect(getAiTaskTraceSnapshot(contexts[0]).providerTaskId).toBe("task-0");
  });

  it("同步和异步错误保持原实例与类型，同时附带追踪", async () => {
    const error = new TypeError("落图失败");
    const context: AiTaskTraceContext = {};
    await expect(runWithAiTaskTrace(context, async () => {
      recordProviderTrace({ providerTaskId: "real-task" });
      throw error;
    })).rejects.toBe(error);
    expect(error).toMatchObject({ providerTaskIds: ["real-task"] });
    const frozen = Object.freeze(new Error("冻结错误"));
    expect(() => runWithAiTaskTrace({}, () => { throw frozen; })).toThrow(frozen);
  });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("追踪即时串行持久化", () => {
  it("捕获后立即排队，逐条等待完成且 flush 可在上下文外等待", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const started = deferred<void>();
    const writes = vi.fn<(trace: ProviderTrace) => Promise<void>>()
      .mockImplementationOnce(() => { started.resolve(); return first.promise; })
      .mockImplementationOnce(() => second.promise);
    const context: AiTaskTraceContext = { onProviderTrace: writes };
    let finished = false;
    const task = runWithAiTaskTrace(context, async () => {
      const a = recordProviderTrace({ providerTaskId: "task-1" });
      const b = recordProviderTrace({ providerRequestId: "request-2" });
      await Promise.all([a, b]);
    }).then(() => { finished = true; });
    await started.promise;
    expect(writes).toHaveBeenCalledTimes(1);
    const flushed = flushAiTaskTrace(context);
    first.resolve();
    await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(2));
    expect(finished).toBe(false);
    second.resolve();
    await flushed;
    await task;
    expect(finished).toBe(true);
  });

  it.each(["轮询", "下载"])("创建编号写入阻塞时不会开始后续%s", async () => {
    const gate = deferred<void>();
    const started = deferred<void>();
    const nextStage = vi.fn();
    const context: AiTaskTraceContext = { onProviderTrace: async () => { started.resolve(); await gate.promise; } };
    const task = runWithAiTaskTrace(context, async () => {
      const response = await Promise.resolve({ task_id: "created-real-task" });
      await recordProviderTrace({ providerTaskId: response.task_id, phase: "create" });
      nextStage();
    });
    await started.promise;
    expect(getAiTaskTraceSnapshot(context).providerTaskIds).toEqual(["created-real-task"]);
    expect(nextStage).not.toHaveBeenCalled();
    gate.resolve();
    await task;
    expect(nextStage).toHaveBeenCalledOnce();
  });

  it("重复响应头和重复阶段编号只写一次，但重复调用仍等待同一笔写入", async () => {
    const gate = deferred<void>();
    const writes = vi.fn(() => gate.promise);
    const context: AiTaskTraceContext = { onProviderTrace: writes };
    const task = runWithAiTaskTrace(context, async () => {
      const first = recordProviderTrace({ provider: "relay", phase: "response", providerRequestId: " request-1 " });
      const duplicate = recordProviderTrace({ provider: "relay", phase: "body", providerRequestId: "request-1" });
      expect(duplicate).toBe(first);
      await duplicate;
      await recordProviderTrace({ provider: "relay", phase: "body", providerRequestId: "request-1", providerTaskId: "task-1" });
    });
    await vi.waitFor(() => expect(writes).toHaveBeenCalledOnce());
    gate.resolve();
    await task;
    expect(writes).toHaveBeenCalledTimes(2);
    expect(getAiTaskTraceSnapshot(context).providerTraces).toHaveLength(2);
  });

  it("持久化拒绝会中止后续阶段，flush 和重复编号不能掩盖失败", async () => {
    const error = new Error("写入失败");
    const writes = vi.fn().mockRejectedValue(error);
    const nextStage = vi.fn();
    const context: AiTaskTraceContext = { onProviderTrace: writes };
    await expect(runWithAiTaskTrace(context, async () => {
      await recordProviderTrace({ providerTaskId: "real-task" });
      nextStage();
    })).rejects.toBe(error);
    expect(nextStage).not.toHaveBeenCalled();
    await expect(flushAiTaskTrace(context)).rejects.toBe(error);
    await expect(runWithAiTaskTrace(context, () => recordProviderTrace({ providerTaskId: "real-task" }))).rejects.toBe(error);
    expect(writes).toHaveBeenCalledOnce();
    expect(context.providerTracePersistenceError).toBe(error);
    expect(error).toMatchObject({ providerTaskIds: ["real-task"] });
  });

  it("首笔写失败仍保存已收到的后续编号，但屏障保持首错且禁止继续业务", async () => {
    const error = new Error("首笔写入失败");
    const writes = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(undefined);
    const nextStage = vi.fn();
    const context: AiTaskTraceContext = { onProviderTrace: writes };
    await expect(runWithAiTaskTrace(context, async () => {
      const results = await Promise.allSettled([
        recordProviderTrace({ providerRequestId: "header-request" }),
        recordProviderTrace({ providerTaskId: "body-task" }),
        recordProviderTrace({ providerRequestId: "body-request" }),
      ]);
      expect(results.every((result) => result.status === "rejected" && result.reason === error)).toBe(true);
      await flushAiTaskTrace();
      nextStage();
    })).rejects.toBe(error);
    expect(writes.mock.calls.map(([entry]) => entry)).toMatchObject([
      { providerRequestId: "header-request" }, { providerTaskId: "body-task" }, { providerRequestId: "body-request" },
    ]);
    expect(nextStage).not.toHaveBeenCalled();
    await expect(flushAiTaskTrace(context)).rejects.toBe(error);
    expect(getAiTaskTraceSnapshot(context).providerTaskIds).toEqual(["body-task"]);
  });

  it("未 await 的旧调用也必须在任务返回前 flush，失败不能静默成功", async () => {
    const error = new Error("落盘失败");
    const context: AiTaskTraceContext = { onProviderTrace: vi.fn().mockRejectedValue(error) };
    await expect(runWithAiTaskTrace(context, async () => {
      void recordProviderTrace({ providerTaskId: "real-task" });
      return "上游已成功";
    })).rejects.toBe(error);
  });

  it.each([false, true])("供应商原始异常和落盘异常并存时不丢原异常，冻结=%s", async (frozen) => {
    const providerError = new TypeError("供应商原始错误", { cause: new Error("上游原因") });
    if (frozen) Object.freeze(providerError);
    const persistenceError = new Error("数据库失败");
    const gate = deferred<void>();
    const context: AiTaskTraceContext = { onProviderTrace: () => gate.promise };
    let settled = false;
    const task = runWithAiTaskTrace(context, async () => {
      void recordProviderTrace({ providerRequestId: "upstream-error-request" });
      throw providerError;
    });
    const assertion = expect(task).rejects.toBe(providerError).then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    gate.reject(persistenceError);
    await assertion;
    expect(providerError.message).toBe("供应商原始错误");
    expect(providerError.cause).toMatchObject({ message: "上游原因" });
    expect(context.providerTracePersistenceError).toBe(persistenceError);
    expect(getAiTaskTraceSnapshot(context).providerRequestIds).toEqual(["upstream-error-request"]);
    if (!frozen) expect(providerError).toMatchObject({ providerTracePersistenceError: persistenceError });
    await expect(flushAiTaskTrace(context)).rejects.toBe(persistenceError);
  });

  it("内部捕获写入失败也不能让任务以成功状态结束", async () => {
    const error = new Error("写失败后禁止静默继续");
    const context: AiTaskTraceContext = { onProviderTrace: vi.fn().mockRejectedValue(error) };
    await expect(runWithAiTaskTrace(context, async () => {
      try {
        await recordProviderTrace({ providerTaskId: "real-task" });
      } catch {}
      return "伪成功";
    })).rejects.toBe(error);
  });

  it("同步供应商抛错仍等待已启动的写入并保留原始实例", async () => {
    const providerError = new Error("同步供应商错误");
    const persistenceError = new Error("持久化错误");
    const context: AiTaskTraceContext = { onProviderTrace: vi.fn().mockRejectedValue(persistenceError) };
    await expect(runWithAiTaskTrace(context, () => {
      void recordProviderTrace({ providerRequestId: "real-request" });
      throw providerError;
    })).rejects.toBe(providerError);
    expect(providerError).toMatchObject({ providerTracePersistenceError: persistenceError });
  });

  it("一个任务阻塞或失败不会堵住另一个任务的持久化", async () => {
    const gate = deferred<void>();
    const firstContext: AiTaskTraceContext = { onProviderTrace: () => gate.promise };
    const secondWrite = vi.fn().mockResolvedValue(undefined);
    const secondContext: AiTaskTraceContext = { onProviderTrace: secondWrite };
    const first = runWithAiTaskTrace(firstContext, () => recordProviderTrace({ providerTaskId: "first-task" }));
    const error = new Error("第一个任务写失败");
    const firstAssertion = expect(first).rejects.toBe(error);
    await runWithAiTaskTrace(secondContext, () => recordProviderTrace({ providerTaskId: "second-task" }));
    expect(secondWrite).toHaveBeenCalledOnce();
    await expect(flushAiTaskTrace(secondContext)).resolves.toBeUndefined();
    gate.reject(error);
    await firstAssertion;
    expect(getAiTaskTraceSnapshot(secondContext).providerTaskIds).toEqual(["second-task"]);
  });

  it("持久化回调同步抛错也转为可 await 的拒绝", async () => {
    const error = new Error("同步写入异常");
    const context: AiTaskTraceContext = { onProviderTrace: () => { throw error; } };
    await expect(runWithAiTaskTrace(context, async () => {
      await recordProviderTrace({ providerTaskId: "real-task" });
    })).rejects.toBe(error);
    await expect(flushAiTaskTrace(context)).rejects.toBe(error);
  });

  it("空编号不写入，持久化收到的对象不能反向改写上下文", async () => {
    const writes = vi.fn(async (trace: ProviderTrace) => { trace.providerTaskId = "tampered"; });
    const context: AiTaskTraceContext = { onProviderTrace: writes };
    await runWithAiTaskTrace(context, async () => {
      await recordProviderTrace({ providerTaskId: " " });
      await recordProviderTrace({ providerTaskId: "real-task" });
    });
    expect(writes).toHaveBeenCalledOnce();
    expect(getAiTaskTraceSnapshot(context).providerTaskIds).toEqual(["real-task"]);
    await expect(flushAiTaskTrace()).resolves.toBeUndefined();
  });
});

describe("VOD 实际响应追踪", () => {
  it.each(["普通生图", "Kling 扩图"])("%s 创建返回后立即可见 TaskId 和 RequestId", async (kind) => {
    post.mockResolvedValueOnce(created());
    const context: AiTaskTraceContext = {};
    await runWithAiTaskTrace(context, async () => {
      const result = kind === "普通生图"
        ? await createVodImageTask({ prompt: "test" })
        : await createVodImageExpandTask({ imageUrl: "https://example.test/input.png", right: 0.2 });
      expect(result.taskId).toBe("vod-task-1");
      expect(getAiTaskTraceSnapshot().providerRequestIds).toEqual(["create-request-1"]);
    });
    expect(getAiTaskTraceSnapshot(context).providerTaskIds).toEqual(["vod-task-1"]);
  });

  it("创建拒绝仍保留腾讯 RequestId，不伪造 TaskId", async () => {
    post.mockResolvedValueOnce({ data: { Response: { RequestId: "rejected-request", Error: { Code: "Denied", Message: "denied" } } }, headers: {} });
    const context: AiTaskTraceContext = {};
    await expect(runWithAiTaskTrace(context, () => createVodImageTask({ prompt: "test" }))).rejects.toMatchObject({
      providerRequestIds: ["rejected-request"], providerTaskIds: [],
    });
    expect(getAiTaskTraceSnapshot(context).providerTaskId).toBeUndefined();
  });

  it("HTTP 异常响应也保留 RequestId，且错误不被替换", async () => {
    const error = Object.assign(new Error("HTTP 403"), { response: { data: { Response: { RequestId: "http-error-request" } } } });
    post.mockRejectedValueOnce(error);
    const context: AiTaskTraceContext = {};
    await expect(runWithAiTaskTrace(context, () => createVodImageTask({ prompt: "test" }))).rejects.toBe(error);
    expect(error).toMatchObject({ providerRequestIds: ["http-error-request"], providerTaskIds: [] });
  });

  it("轮询任务失败后外层重抛仍保留创建号和所有请求号", async () => {
    post.mockResolvedValueOnce(created()).mockResolvedValueOnce({ data: { Response: {
      TaskId: "vod-task-1", RequestId: "poll-failed-request", Status: "FAIL", AigcImageTask: { Message: "failed" },
    } }, headers: {} });
    const context: AiTaskTraceContext = {};
    await expect(runWithAiTaskTrace(context, () => generateImages({ prompt: "test", model: "vod-gem" }))).rejects.toMatchObject({
      providerTaskIds: ["vod-task-1"], providerRequestIds: ["create-request-1", "poll-failed-request"],
    });
  });

  it("轮询 API 拒绝后仍能读取先前 TaskId 和错误 RequestId", async () => {
    post.mockResolvedValueOnce(created());
    const context: AiTaskTraceContext = {};
    await runWithAiTaskTrace(context, async () => {
      const { taskId } = await createVodImageTask({ prompt: "test" });
      post.mockRejectedValueOnce({ response: { data: { Response: { RequestId: "poll-api-error" } } } });
      expect((await pollVodTask(taskId, 1, 0)).status).toBe("failed");
    });
    expect(getAiTaskTraceSnapshot(context)).toMatchObject({ providerTaskIds: ["vod-task-1"], providerRequestIds: ["create-request-1", "poll-api-error"] });
  });

  it("上游成功但下载或图片处理失败也保留 TaskId", async () => {
    post.mockResolvedValueOnce(created()).mockResolvedValueOnce(finished());
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("download failed")));
    const context: AiTaskTraceContext = {};
    await expect(runWithAiTaskTrace(context, () => generateImages({
      prompt: "test", model: "vod-gem", targetWidth: 1024, targetHeight: 1024,
    }))).rejects.toMatchObject({ providerTaskIds: ["vod-task-1"], providerRequestIds: ["create-request-1", "poll-request-1"] });
  });

  it("完整成功链同样保留编号", async () => {
    post.mockResolvedValueOnce(created()).mockResolvedValueOnce(finished());
    const context: AiTaskTraceContext = {};
    await expect(runWithAiTaskTrace(context, () => generateImageWithVod({ prompt: "test" }))).resolves.toMatchObject({ taskId: "vod-task-1" });
    expect(getAiTaskTraceSnapshot(context).providerRequestIds).toEqual(["create-request-1", "poll-request-1"]);
  });
});

describe("中转站真实编号分类", () => {
  it("同步响应只有请求号时，不会误轮询为 task_id", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://example.test/v1");
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: "completion-real", data: [] }), {
      headers: { "x-request-id": "relay-request-real" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const context: AiTaskTraceContext = {};
    await expect(runWithAiTaskTrace(context, () => generateImages({ prompt: "test", model: "test-relay-model" }))).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getAiTaskTraceSnapshot(context)).toMatchObject({ providerTaskIds: [], providerRequestIds: ["relay-request-real", "completion-real"] });
  });

  it("HTTP 错误响应先记录请求号和任务号，再被外层包装错误", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://example.test/v1");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ task_id: "rejected-task", request_id: "relay-error-body", error: { message: "denied" } }), {
      status: 403, headers: { "x-request-id": "relay-error-header" },
    })));
    const context: AiTaskTraceContext = {};
    await expect(runWithAiTaskTrace(context, () => generateImages({ prompt: "test", model: "test-relay-model" }))).rejects.toMatchObject({
      providerTaskIds: ["rejected-task"], providerRequestIds: ["relay-error-header", "relay-error-body"],
    });
  });
});

describe("文本供应商响应追踪", () => {
  it("候选失败后继续调用成功候选，两次真实请求号都保留", async () => {
    vi.stubEnv("AI_TEXT_API_KEY", "test-text-key");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ request_id: "text-denied", error: { message: "denied" } }), { status: 403 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "completion-1", choices: [{ message: { content: "正文" } }] }), { headers: { "x-request-id": "text-success" } }));
    vi.stubGlobal("fetch", fetchMock);
    const context: AiTaskTraceContext = {};
    await expect(runWithAiTaskTrace(context, () => generateText({ prompt: "test" }))).resolves.toMatchObject({ text: "正文" });
    expect(getAiTaskTraceSnapshot(context)).toMatchObject({ providerTaskIds: [], providerRequestIds: ["text-denied", "text-success", "completion-1"] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("PicWish 错误响应追踪", () => {
  it("创建响应被拒仍保存真实 task/request 号", async () => {
    vi.stubEnv("PICWISH_API_KEY", "test-picwish-key");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      status: 400, message: "bad image", data: { task_id: "picwish-task" }, request_id: "picwish-body-request",
    }), { status: 400, headers: { "x-request-id": "picwish-header-request" } })));
    const context: AiTaskTraceContext = {};
    await expect(runWithAiTaskTrace(context, () => removeImageBackground({ imageSrc: "data:image/png;base64,dGVzdA==" }))).rejects.toThrow();
    expect(getAiTaskTraceSnapshot(context)).toMatchObject({ providerTaskIds: ["picwish-task"], providerRequestIds: ["picwish-header-request", "picwish-body-request"] });
  });
});
