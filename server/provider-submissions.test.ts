import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import sharp from "sharp";
import { beginProviderSubmission, flushAiTaskTrace, getAiTaskTraceSnapshot, recordProviderTrace, runWithAiTaskTrace, type AiTaskTraceContext } from "./ai-task-context";
import { __resetAiTaskTraceStoreForTests, beginAiTaskTrace, failInterruptedAiTaskTraces, finishAiTaskTrace, getAiTaskTrace, listAiTaskTraces, recordAiTaskProviderSubmission, recordAiTaskProviderTrace } from "./ai-task-trace-store";
import { createVodImageTask, createVodImageExpandTask } from "./tencent-vod-aigc";
import { createProductBackground, enhanceImage, eraseImageObjects, expandImageWithPicWish, removeImageBackground, removeImageWatermark } from "./image-generation";

vi.mock("axios", () => ({ default: { post: vi.fn() } }));
const post = vi.mocked(axios.post);
const source = "data:image/png;base64,dGVzdA==";
const creations = [
  { name: "VOD 生图", vod: true, run: () => createVodImageTask({ prompt: "test" }) },
  { name: "VOD 扩图", vod: true, run: () => createVodImageExpandTask({ imageUrl: "https://provider.test/source.png", right: 0.2 }) },
  { name: "PicWish 抠图", vod: false, run: () => removeImageBackground({ imageSrc: source }) },
  { name: "PicWish 高清", vod: false, run: () => enhanceImage({ imageSrc: source }) },
  { name: "PicWish 水印", vod: false, run: () => removeImageWatermark({ imageSrc: source }) },
  { name: "PicWish inpaint", vod: false, run: () => eraseImageObjects({ imageUrl: "https://provider.test/source.png", rectangles: [{ x: 0, y: 0, width: 10, height: 10 }] }) },
  { name: "PicWish 扩图", vod: false, run: () => expandImageWithPicWish({ imageUrl: "https://provider.test/source.png", right: 0.2 }) },
];

beforeEach(() => {
  __resetAiTaskTraceStoreForTests();
  post.mockReset();
  vi.stubEnv("TENCENT_VOD_SID", "test-id");
  vi.stubEnv("TENCENT_VOD_SKEY", "test-key");
  vi.stubEnv("TENCENT_VOD_SUB_APP_ID", "1");
  vi.stubEnv("PICWISH_API_KEY", "test-key");
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

async function persistedContext(): Promise<AiTaskTraceContext> {
  await beginAiTaskTrace({ taskId: "task", ownerUserId: "owner", route: "/api/images/tasks" });
  return {
    onProviderTrace: async (entry) => { await recordAiTaskProviderTrace("task", "owner", [entry]); },
    onProviderSubmission: async (entry) => { await recordAiTaskProviderSubmission("task", "owner", entry); },
  };
}

describe("逐次供应商创建提交状态", () => {
  it.each(creations)("$name unknown 写入阻塞期间零 POST，完成后才允许创建", async ({ run, vod }) => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const writing = new Promise<void>((resolve) => { started = resolve; });
    const error = new TypeError("创建响应丢失");
    const context: AiTaskTraceContext = { onProviderSubmission: async () => { started(); await gate; } };
    post.mockRejectedValue(error);
    const fetchMock = vi.fn().mockRejectedValue(error);
    vi.stubGlobal("fetch", fetchMock);
    const task = runWithAiTaskTrace(context, run);
    const rejected = expect(task).rejects.toBe(error);
    await writing;
    expect(post).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    release();
    await rejected;
    expect(post).toHaveBeenCalledTimes(vod ? 1 : 0);
    expect(fetchMock).toHaveBeenCalledTimes(vod ? 0 : 1);
    expect(getAiTaskTraceSnapshot(context).providerSubmissions).toEqual([expect.objectContaining({ state: "unknown" })]);
  });

  it.each(creations)("$name 响应即使报错，真实 TaskID 落盘后仍标 accepted 而非 rejected", async ({ run }) => {
    const context = await persistedContext();
    post.mockResolvedValueOnce({ data: { Response: { TaskId: "real-task", RequestId: "real-request", Error: { Code: "Failed", Message: "failed" } } }, headers: {} });
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ status: 500, message: "failed", data: { task_id: "real-task" } }), { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    await runWithAiTaskTrace(context, run).catch(() => {});
    expect(await getAiTaskTrace("task")).toMatchObject({ providerTaskIds: ["real-task"], providerSubmissions: [{ state: "accepted", providerTaskId: "real-task" }] });
    expect(post.mock.calls.length + fetchMock.mock.calls.length).toBe(1);
  });

  it.each(creations)("$name unknown 写入失败必须零 POST，后续创建仍被首错拦截", async ({ run }) => {
    const error = new Error("unknown 持久化失败");
    const persist = vi.fn().mockRejectedValue(error);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const context: AiTaskTraceContext = { onProviderSubmission: persist };
    await expect(runWithAiTaskTrace(context, run)).rejects.toBe(error);
    await expect(runWithAiTaskTrace(context, () => createVodImageTask({ prompt: "后续不得付费" }))).rejects.toBe(error);
    expect(post).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledOnce();
    expect(getAiTaskTraceSnapshot(context).providerSubmissions).toEqual([expect.objectContaining({ state: "unknown" })]);
    await expect(flushAiTaskTrace(context)).rejects.toBe(error);
  });

  it.each(creations)("$name 创建前可回读 unknown，明确拒绝无 taskid 落为 rejected", async ({ run, vod }) => {
    const context = await persistedContext();
    const assertUnknown = async () => {
      expect((await getAiTaskTrace("task"))?.providerSubmissions).toEqual([expect.objectContaining({ state: "unknown" })]);
    };
    post.mockImplementationOnce(async () => {
      await assertUnknown();
      return { data: { Response: { Error: { Code: "Denied", Message: "denied" }, RequestId: "rejected-request" } }, headers: {} };
    });
    const fetchMock = vi.fn().mockImplementationOnce(async () => {
      await assertUnknown();
      return new Response(JSON.stringify({ status: 400, message: "denied", request_id: "rejected-request" }), { status: 400 });
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(runWithAiTaskTrace(context, run)).rejects.toThrow();
    await finishAiTaskTrace("task", "owner", { status: "failed", providerStarted: true });
    expect(await getAiTaskTrace("task")).toMatchObject({
      phase: "failure", providerResponseStatus: "observed", providerTaskIds: [],
      providerSubmissions: [expect.objectContaining({ state: "rejected" })],
    });
    expect(post).toHaveBeenCalledTimes(vod ? 1 : 0);
    expect(fetchMock).toHaveBeenCalledTimes(vod ? 0 : 1);
  });

  it.each(["网络", "body", "协议"])("商品背景第一段 accepted、第二段%s响应丢失不能被旧 TaskID 掩盖", async (kind) => {
    const png = await sharp({ create: { width: 32, height: 32, channels: 4, background: { r: 100, g: 90, b: 80, alpha: 0.5 } } }).png().toBuffer();
    const context = await persistedContext();
    const error = new TypeError("第二段响应丢失");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 200, data: { task_id: "cutout-real-task", image: "https://provider.test/cutout.png" } })))
      .mockResolvedValueOnce(new Response(png))
      .mockImplementationOnce(async () => {
        expect((await getAiTaskTrace("task"))?.providerSubmissions).toMatchObject([
          { state: "accepted", providerTaskId: "cutout-real-task" }, { state: "unknown" },
        ]);
        if (kind === "网络") throw error;
        const response = new Response(kind === "协议" ? JSON.stringify({ status: 200, data: {} }) : null);
        if (kind === "body") vi.spyOn(response, "text").mockRejectedValue(error);
        return response;
      });
    vi.stubGlobal("fetch", fetchMock);
    const task = runWithAiTaskTrace(context, () => createProductBackground({ imageSrc: `data:image/png;base64,${png.toString("base64")}`, prompt: "纯色背景", count: 1 }));
    if (kind === "协议") await expect(task).rejects.toThrow("协议异常");
    else await expect(task).rejects.toBe(error);
    await finishAiTaskTrace("task", "owner", { status: "failed", providerStarted: true });
    const stored = await getAiTaskTrace("task");
    expect(stored).toMatchObject({
      phase: "unknown", providerResponseStatus: "unknown", providerTaskIds: ["cutout-real-task"],
      providerSubmissions: [{ state: "accepted", providerTaskId: "cutout-real-task" }, { state: "unknown" }],
    });
    expect(stored?.providerSubmissions?.[0].attemptId).not.toBe(stored?.providerSubmissions?.[1].attemptId);
    for (const submission of stored!.providerSubmissions!) expect((await listAiTaskTraces(submission.attemptId))[0].taskId).toBe("task");
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);
    expect(post).not.toHaveBeenCalled();
  });

  it("VOD 在途请求返回错误时即使已有写入失败也完整捕获并尝试保存新编号", async () => {
    const context = await persistedContext();
    const persist = context.onProviderTrace!;
    const writeError = new Error("先前证据写失败");
    const providerError = Object.assign(new TypeError("在途 HTTP 失败"), {
      response: { data: { Response: { TaskId: "late-real-task", RequestId: "late-real-request" } }, headers: {} },
    });
    context.onProviderTrace = async (entry) => {
      if (entry.providerRequestId === "earlier-request") throw writeError;
      await persist(entry);
    };
    post.mockImplementationOnce(async () => {
      await recordProviderTrace({ provider: "tencent-vod", providerRequestId: "earlier-request" }).catch(() => {});
      throw providerError;
    });
    await expect(runWithAiTaskTrace(context, () => createVodImageTask({ prompt: "test" }))).rejects.toBe(providerError);
    expect(await getAiTaskTrace("task")).toMatchObject({ providerTaskIds: ["late-real-task"], providerRequestIds: ["late-real-request"] });
    expect(getAiTaskTraceSnapshot(context)).toMatchObject({ providerTaskIds: ["late-real-task"], providerRequestIds: ["earlier-request", "late-real-request"] });
    await expect(flushAiTaskTrace(context)).rejects.toBe(writeError);
    expect(post).toHaveBeenCalledOnce();
  });

  it("accepted 状态写失败仍保留已落盘 taskid，unknown 屏障阻止后续付费", async () => {
    const context = await persistedContext();
    const persist = context.onProviderSubmission!;
    const error = new Error("accepted 写失败");
    context.onProviderSubmission = async (entry) => { if (entry.state === "accepted") throw error; await persist(entry); };
    post.mockResolvedValueOnce({ data: { Response: { TaskId: "accepted-real-task", RequestId: "accepted-request" } }, headers: {} });
    await expect(runWithAiTaskTrace(context, () => createVodImageTask({ prompt: "test" }))).rejects.toBe(error);
    await expect(runWithAiTaskTrace(context, () => createVodImageTask({ prompt: "不得再次创建" }))).rejects.toBe(error);
    await finishAiTaskTrace("task", "owner", { status: "failed", providerStarted: true });
    expect(await getAiTaskTrace("task")).toMatchObject({ phase: "unknown", providerTaskIds: ["accepted-real-task"], providerSubmissions: [{ state: "unknown" }] });
    expect(post).toHaveBeenCalledOnce();
  });

  it("重启保留未决 attempt，终态重复 unknown 不覆盖 accepted 编号，快照隔离", async () => {
    const context = await persistedContext();
    await runWithAiTaskTrace(context, async () => {
      const first = await beginProviderSubmission("picwish", "segmentation");
      await recordAiTaskProviderSubmission("task", "owner", { ...first, state: "accepted", providerTaskId: "kept-task" });
      await recordAiTaskProviderSubmission("task", "owner", first);
      await beginProviderSubmission("picwish", "r-background");
    });
    const snapshot = getAiTaskTraceSnapshot(context);
    snapshot.providerSubmissions[0].state = "rejected";
    expect(getAiTaskTraceSnapshot(context).providerSubmissions[0].state).toBe("unknown");
    expect(await failInterruptedAiTaskTraces()).toBe(1);
    expect(await getAiTaskTrace("task")).toMatchObject({ phase: "unknown", providerSubmissions: [{ state: "accepted", providerTaskId: "kept-task" }, { state: "unknown" }] });
  });
});
