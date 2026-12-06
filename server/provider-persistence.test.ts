import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import { getAiTaskTraceSnapshot, runWithAiTaskTrace, type AiTaskTraceContext, type ProviderTrace } from "./ai-task-context";
import { generateHunyuan3DWithVod, generateImageWithVod, pollVodHunyuan3DTask, pollVodTask } from "./tencent-vod-aigc";
import { editImageWithPrompt, enhanceImage, eraseImageObjects, expandImageWithPicWish, generateImages, removeImageBackground, removeImageWatermark } from "./image-generation";
import sharp from "sharp";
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

const sourceImage = "data:image/png;base64,dGVzdA==";
const picwishCapabilities = [
  { name: "抠图", run: () => removeImageBackground({ imageSrc: sourceImage }) },
  { name: "高清", run: () => enhanceImage({ imageSrc: sourceImage }) },
  { name: "水印", run: () => removeImageWatermark({ imageSrc: sourceImage }) },
  { name: "inpaint", run: () => eraseImageObjects({ imageUrl: "https://provider.test/source.png", rectangles: [{ x: 0, y: 0, width: 10, height: 10 }] }) },
  { name: "旧扩图", run: () => expandImageWithPicWish({ imageUrl: "https://provider.test/source.png", right: 0.2 }) },
];

describe("真实供应商函数的落盘屏障", () => {
  it.each(picwishCapabilities)("PicWish $name 头写失败仍读取 body 并捕获所有编号，禁止轮询下载", async ({ run }) => {
    const body = deferred<string>();
    const response = new Response(null, { headers: { "x-request-id": "header-request", "x-trace-id": "header-trace" } });
    const readBody = vi.spyOn(response, "text").mockReturnValue(body.promise);
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetchMock);
    const error = new Error("头证据写失败");
    const started = deferred<void>();
    const writes = vi.fn().mockImplementationOnce(() => { started.resolve(); throw error; }).mockResolvedValue(undefined);
    const context: AiTaskTraceContext = { onProviderTrace: writes };
    const task = runWithAiTaskTrace(context, run);
    const rejected = expect(task).rejects.toBe(error);
    await started.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(readBody).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    body.resolve(JSON.stringify({ status: 200, task_id: "top-task", request_id: "body-request", data: {
      task_id: "body-task", taskId: "body-task-alias", requestId: "nested-request", image: "https://provider.test/result.png",
    } }));
    await rejected;
    expect(getAiTaskTraceSnapshot(context)).toMatchObject({
      providerTaskIds: ["top-task", "body-task", "body-task-alias"],
      providerRequestIds: ["header-request", "header-trace", "body-request", "nested-request"],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("PicWish body 读取失败保留头证据并传播原始错误，即使头写入也失败", async () => {
    const response = new Response(null, { headers: { "x-request-id": "header-before-body-failure" } });
    const error = new TypeError("body 连接中断");
    vi.spyOn(response, "text").mockRejectedValue(error);
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetchMock);
    const context: AiTaskTraceContext = { onProviderTrace: vi.fn().mockRejectedValue(new Error("头写失败")) };
    await expect(runWithAiTaskTrace(context, picwishCapabilities[0].run)).rejects.toBe(error);
    expect(getAiTaskTraceSnapshot(context).providerRequestIds).toEqual(["header-before-body-failure"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(picwishCapabilities)("PicWish $name 创建失败响应仍保留真实编号", async ({ run }) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      status: 500, message: "供应商创建失败", request_id: "failed-body-request", data: { task_id: "failed-real-task" },
    }), { status: 500, headers: { "x-request-id": "failed-header-request" } }));
    vi.stubGlobal("fetch", fetchMock);
    const context: AiTaskTraceContext = { onProviderTrace: vi.fn().mockResolvedValue(undefined) };
    await expect(runWithAiTaskTrace(context, run)).rejects.toThrow("供应商创建失败");
    expect(getAiTaskTraceSnapshot(context)).toMatchObject({ providerTaskIds: ["failed-real-task"], providerRequestIds: ["failed-header-request", "failed-body-request"] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(picwishCapabilities)("PicWish $name 即时成功缺少真实 task_id 必须报协议异常，不下载", async ({ run }) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 200, data: { task_id: "  ", image: "https://provider.test/result.png" } })));
    vi.stubGlobal("fetch", fetchMock);
    const context: AiTaskTraceContext = {};
    await expect(runWithAiTaskTrace(context, run)).rejects.toThrow("协议异常：创建成功但未返回真实 task_id");
    expect(getAiTaskTraceSnapshot(context).providerTaskIds).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["网络失败", "结果无变化"])("真实纹理擦字 VOD %s后停止，不 POST PicWish 或继续叠字", async (kind) => {
    vi.stubEnv("TEXT_ENGINE_BASE_URL", "");
    const width = 128;
    const height = 128;
    const pixels = Buffer.alloc(width * height * 4);
    const maskPixels = Buffer.alloc(width * height * 4, 255);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const offset = (y * width + x) * 4;
        const value = (Math.floor(x / 4) + Math.floor(y / 4)) % 2 ? 220 : 30;
        pixels.set([value, value, value, 255], offset);
        if (x >= 40 && x < 88 && y >= 48 && y < 72) maskPixels[offset + 3] = 0;
      }
    }
    const png = await sharp(pixels, { raw: { width, height, channels: 4 } }).png().toBuffer();
    const mask = await sharp(maskPixels, { raw: { width, height, channels: 4 } }).png().toBuffer();
    const error = new TypeError("VOD 创建响应丢失，受理未知");
    if (kind === "网络失败") post.mockRejectedValue(error);
    else post.mockResolvedValueOnce(vodResponse()).mockResolvedValueOnce({ data: { Response: {
      TaskId: "real-vod-task", RequestId: "erase-poll-request", Status: "FINISH",
      AigcImageTask: { Status: "FINISH", Output: { FileInfos: [{ FileUrl: "https://provider.test/result.png" }] } },
    } }, headers: {} });
    const fetchMock = vi.fn().mockImplementation((_url, init) => {
      if (init?.method === "POST") throw new Error("不允许新建 PicWish 或叠字任务");
      return Promise.resolve(new Response(png));
    });
    vi.stubGlobal("fetch", fetchMock);
    const context: AiTaskTraceContext = {};
    const task = runWithAiTaskTrace(context, () => editImageWithPrompt({
      imageSrc: `data:image/png;base64,${png.toString("base64")}`,
      maskSrc: `data:image/png;base64,${mask.toString("base64")}`,
      prompt: "替换文字", model: "vod-jimeng", operation: "text_edit", textApplyMode: "ai",
      editedText: "新文字", textRegions: [{ x: 40, y: 48, width: 48, height: 24, text: "旧文字" }],
    }));
    if (kind === "网络失败") await expect(task).rejects.toBe(error);
    else await expect(task).rejects.toThrow("完成但 mask 区域无明显变化");
    expect(post.mock.calls.filter(([, , config]) => config?.headers?.["X-TC-Action"] === "CreateAigcImageTask")).toHaveLength(1);
    expect(post).toHaveBeenCalledTimes(kind === "网络失败" ? 1 : 2);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(kind === "网络失败" ? 0 : 1);
    if (kind !== "网络失败") expect(getAiTaskTraceSnapshot(context).providerTaskIds).toEqual(["real-vod-task"]);
  });

  it.each([false, true])("纯 PicWish 创建超过120秒仍由原任务交付同一编号，POST 一次，即时结果=%s", async (immediate) => {
    const png = await sharp({ create: { width: 32, height: 32, channels: 4, background: { r: 120, g: 80, b: 40, alpha: 0.5 } } }).png().toBuffer();
    const creation = deferred<Response>();
    const started = deferred<void>();
    const fetchMock = vi.fn().mockImplementationOnce(() => { started.resolve(); return creation.promise; });
    if (!immediate) fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      status: 200, data: { task_id: "real-picwish-task", state: 1, image: "https://provider.test/result.png" },
    })));
    fetchMock.mockResolvedValueOnce(new Response(png));
    vi.stubGlobal("fetch", fetchMock);
    const writes = vi.fn().mockResolvedValue(undefined);
    const context: AiTaskTraceContext = { onProviderTrace: writes };
    let settled = false;
    const task = runWithAiTaskTrace(context, () => removeImageBackground({ imageSrc: sourceImage }));
    void task.then(() => { settled = true; }, () => { settled = true; });
    const delivered = expect(task).resolves.toMatchObject({
      providerTaskId: "real-picwish-task", providerTaskIds: ["real-picwish-task"],
      images: [{ src: expect.stringMatching(/^data:image\/png;base64,/), width: 32, height: 32 }],
    });
    await started.promise;
    await vi.advanceTimersByTimeAsync(120001);
    expect(settled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    creation.resolve(new Response(JSON.stringify(picwishBody(immediate))));
    await vi.advanceTimersByTimeAsync(1000);
    await delivered;
    expect(settled).toBe(true);
    expect(writes).toHaveBeenCalledWith(expect.objectContaining({ provider: "picwish", providerTaskId: "real-picwish-task" }));
    expect(getAiTaskTraceSnapshot(context).providerTaskIds).toEqual(["real-picwish-task"]);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(immediate ? 2 : 3);
    if (!immediate) expect(fetchMock.mock.calls[1]).toEqual([
      expect.stringMatching(/\/real-picwish-task$/), expect.objectContaining({ method: "GET" }),
    ]);
    expect(post).not.toHaveBeenCalled();
  });

  it("VOD auto 网络丢响应只调用一次 POST，原样抛出网络异常", async () => {
    const error = new TypeError("响应丢失，受理未知");
    post.mockRejectedValue(error);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(runWithAiTaskTrace({}, () => generateImages({ prompt: "物体", model: "auto" }))).rejects.toBe(error);
    expect(post).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("VOD auto 已有 taskId 轮询超时保留原号，不再创建其他模型任务", async () => {
    post.mockResolvedValueOnce(vodResponse()).mockResolvedValue({ data: { Response: { TaskId: "real-vod-task", Status: "PROCESSING" } }, headers: {} });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const context: AiTaskTraceContext = {};
    const task = runWithAiTaskTrace(context, () => generateImages({ prompt: "物体", model: "auto" }));
    const rejected = expect(task).rejects.toThrow("Polling timeout");
    await vi.advanceTimersByTimeAsync(365000);
    await rejected;
    expect(post.mock.calls.filter(([, , config]) => config?.headers?.["X-TC-Action"] === "CreateAigcImageTask")).toHaveLength(1);
    expect(post).toHaveBeenCalledTimes(121);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getAiTaskTraceSnapshot(context).providerTaskIds).toEqual(["real-vod-task"]);
  });

  it.each(["网络", "5xx", "不兼容", "chat 网络", "chat 5xx"])("图片中转创建%s失败不重试、不改参数或改走 chat", async (kind) => {
    const error = new TypeError("fetch failed");
    const fetchMock = kind.includes("网络") ? vi.fn().mockRejectedValue(error) : vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify({
      error: { message: "images api is not supported; response_format; no available channel" }, task_id: "failed-relay-task",
    }), { status: kind.includes("5xx") ? 503 : 400 })));
    vi.stubGlobal("fetch", fetchMock);
    const context: AiTaskTraceContext = {};
    const task = runWithAiTaskTrace(context, () => generateImages({ prompt: "物体", model: "test-relay-model", images: [{ src: sourceImage }], preferImageApiForReferences: !kind.startsWith("chat") }));
    if (kind.includes("网络")) await expect(task).rejects.toBe(error);
    else await expect(task).rejects.toThrow("images api is not supported");
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "POST" });
    if (!kind.includes("网络")) expect(getAiTaskTraceSnapshot(context).providerTaskIds).toEqual(["failed-relay-task"]);
  });

  it("已有中转 taskId 轮询到超时保留原号，GET 继续但不重新 POST", async () => {
    const fetchMock = vi.fn().mockImplementation((_url, init) => Promise.resolve(new Response(JSON.stringify(
      init?.method === "POST" ? { task_id: "accepted-relay-task" } : { status: "processing" },
    ))));
    vi.stubGlobal("fetch", fetchMock);
    const context: AiTaskTraceContext = {};
    const task = runWithAiTaskTrace(context, () => generateImages({ prompt: "物体", model: "test-relay-model" }));
    const rejected = expect(task).rejects.toThrow("Image generation timed out");
    await vi.advanceTimersByTimeAsync(310000);
    await rejected;
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "GET")).toHaveLength(150);
    expect(getAiTaskTraceSnapshot(context).providerTaskIds).toEqual(["accepted-relay-task"]);
  });

  it.each(["VOD 智能注释", "中转智能注释", "中转普通编辑"])("%s 创建网络失败不得 fallback 重开", async (kind) => {
    const png = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 120, g: 80, b: 40, alpha: 1 } } }).png().toBuffer();
    const imageSrc = `data:image/png;base64,${png.toString("base64")}`;
    const mask = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
    const maskSrc = `data:image/png;base64,${mask.toString("base64")}`;
    const error = new TypeError("fetch failed; images/edits; response_format");
    post.mockRejectedValue(error);
    const fetchMock = vi.fn().mockRejectedValue(error);
    vi.stubGlobal("fetch", fetchMock);
    await expect(runWithAiTaskTrace({}, () => editImageWithPrompt({
      imageSrc, maskSrc, prompt: "添加帽子", model: kind.startsWith("VOD") ? "vod-jimeng" : "test-relay-model",
      operation: kind.includes("智能注释") ? "annotation_edit" : "edit",
    }))).rejects.toBe(error);
    expect(post).toHaveBeenCalledTimes(kind.startsWith("VOD") ? 1 : 0);
    expect(fetchMock).toHaveBeenCalledTimes(kind.startsWith("VOD") ? 0 : 1);
  });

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
