import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import {
  createProductBackground, editImageWithPrompt, enhanceImageToHd, eraseImageObjects,
  expandImageWithMask, generateImages, removeImageBackground, removeImageWatermark,
  runImageGenerationTask, startImageGenerationTask, waitForImageGenerationTask,
} from "./ai";
import { orchestrateAi, expandImage } from "./ai-client";
import { prepareImageTaskRequest } from "./image-task-tracking";
import { createImageRegenerationTaskInput } from "./image-regeneration";

const fetchMock = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST" && !String(init && JSON.parse(String(init.body)).phase).includes("request_failed"));
const sent = () => posts().map(([, init]) => JSON.parse(String(init!.body)));
const events = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/ai/task-events"));

beforeEach(() => {
  vi.stubEnv("VITE_AI_API_BASE_URL", "https://tracking.test");
  vi.stubEnv("VITE_API_BASE_URL", "https://tracking.test");
  vi.stubGlobal("window", {
    location: new URL("https://app.test"),
    localStorage: { getItem: () => JSON.stringify({ token: "test-token", user: { id: "u", username: "test" } }) },
    dispatchEvent: vi.fn(),
  });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url, init) => {
    if (init?.method === "GET") return json({ status: "completed", images: [{ src: "https://image.test/result.png", width: 100, height: 100 }] });
    if (String(url).endsWith("/api/ai/task-events")) return json({ ok: true });
    return json({ status: "pending", images: [], providerTaskId: "real-provider-id" });
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("图片请求执行链路追踪", () => {
  it("无显式 ID 的普通生成和两套客户端图片入口均创建独立 ID，聊天不受影响", async () => {
    await generateImages({ prompt: "海报" });
    await orchestrateAi({ capability: "image_edit", prompt: "编辑" });
    await expandImage({ imageSrc: "https://image.test/a.png" });
    await orchestrateAi({ capability: "chat", prompt: "问答" });
    const bodies = sent();
    expect(new Set(bodies.slice(0, 3).map(body => body.taskId)).size).toBe(3);
    for (const body of bodies.slice(0, 3)) {
      expect(body.taskId).toMatch(/^image-/);
      expect(body.generationId).toBe(body.taskId);
      expect(body.source).toBeTruthy();
      expect(body).not.toHaveProperty("providerTaskId");
    }
    expect(bodies[3]).not.toHaveProperty("taskId");
  });

  it("左侧与节点图片工具的全部同步出口带追踪 ID，不冒充供应商 ID", async () => {
    const imageSrc = "https://image.test/a.png";
    await removeImageBackground({ imageSrc });
    await enhanceImageToHd({ imageSrc });
    await removeImageWatermark({ imageSrc });
    await eraseImageObjects({ imageSrc, maskSrc: imageSrc });
    await expandImageWithMask({ imageSrc });
    await createProductBackground({ imageSrc });
    await editImageWithPrompt({ imageSrc, prompt: "修改" });
    expect(sent()).toHaveLength(7);
    for (const body of sent()) {
      expect(body.taskId).toBe(body.generationId);
      expect(body.taskId).toMatch(/^image-/);
      expect(body).not.toHaveProperty("providerTaskId");
    }
  });

  it("电商产品与逐张带货任务保留独立 ID、批次父 ID 与 source，恢复只查询原 ID", async () => {
    await createProductBackground({ imageSrc: "https://image.test/a.png", generationId: "ec-product", source: "ecommerce:product" });
    await Promise.all([0, 1].map(index => editImageWithPrompt({
      imageSrc: "https://image.test/a.png", prompt: "分镜", generationId: `ec-post-img${index}`,
      parentTaskId: "ec-post", source: "ecommerce:post",
    })));
    expect(sent()).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: "ec-product", generationId: "ec-product", source: "ecommerce:product" }),
      ...[0, 1].map(index => expect.objectContaining({ taskId: `ec-post-img${index}`, generationId: `ec-post-img${index}`, parentTaskId: "ec-post", source: "ecommerce:post" })),
    ]));
    const before = posts().length;
    await waitForImageGenerationTask("ec-post-img0");
    expect(posts()).toHaveLength(before);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("https://tracking.test/api/images/tasks/ec-post-img0");
  });

  it.each([false, true])("普通/编辑再次生成均实际提交统一后台任务，不再仅派发 pending：编辑=%s", async editMode => {
    const input = createImageRegenerationTaskInput({
      generationId: "original", prompt: "原提示", model: "model", ratio: "1:1", style: "原风格",
      editMode, imageSrc: "https://image.test/a.png", displaySize: { w: 200, h: 300 },
      targetWidth: 2048, targetHeight: 2048, deliverable: "svg",
    }, "new-regenerate");
    await runImageGenerationTask(input);
    expect(sent()[0]).toMatchObject({
      taskId: "new-regenerate", generationId: "new-regenerate", parentTaskId: "original", source: "canvas:regenerate",
      capability: editMode ? "image_edit" : "text_to_image", deliverable: "svg", count: 1,
    });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("https://tracking.test/api/images/tasks/new-regenerate");
  });

  it.each(["completed", "failed"])("执行真实事件处理器：普通图片再次生成（%s）必须提交后台且父 ID 正确", async status => {
    const source = readFileSync(new URL("../components/canvas/InfiniteCanvas.tsx", import.meta.url), "utf8");
    const file = ts.createSourceFile("InfiniteCanvas.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let initializer: ts.Expression | undefined;
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(file) === "handleAssetRegenerateRequest") initializer = node.initializer;
      ts.forEachChild(node, visit);
    };
    visit(file);
    expect(initializer).toBeDefined();
    const code = ts.transpileModule(`return (${initializer!.getText(file)});`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
    let submitted: Promise<unknown> | undefined;
    const ensure = vi.fn(task => { submitted = runImageGenerationTask(task.backgroundTaskInput); });
    const dispatch = vi.fn();
    const handler = new Function(
      "createImageRegenerationTaskInput", "ensureBackgroundImageGeneration", "dispatchImageGenerationTask", "projectId", "nodesRef", "setNodes", "getCanvasNodeSize", "runImageGenerationTask", "notifyAiFailure", "AI_GENERATION_NETWORK_ERROR_MESSAGE", code,
    )(createImageRegenerationTaskInput, ensure, dispatch, "project", { current: [] }, vi.fn(), vi.fn(), runImageGenerationTask, vi.fn(), "网络失败");
    handler({ detail: { nodeId: "asset", status, generationId: "original", prompt: "原提示", model: "model", ratio: "1:1", style: "样式", referencesEnabled: false, displaySize: { w: 200, h: 200 } } });
    expect(ensure).toHaveBeenCalledTimes(1);
    await submitted;
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ parentTaskId: "original", source: "canvas:regenerate", capability: "text_to_image" });
    expect(sent()[0].taskId).not.toBe("original");
    expect(sent()[0].taskId).toBe(sent()[0].generationId);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(`https://tracking.test/api/images/tasks/${sent()[0].taskId}`);
  });

  it("再次生成恢复参数不变更业务能力，覆盖旧 taskId/generationId 并保留真实供应商参数", () => {
    expect(createImageRegenerationTaskInput({
      generationId: "old", prompt: "p", model: "m", ratio: "1:1", displaySize: { w: 1, h: 1 },
      backgroundTaskInput: { taskId: "old", generationId: "old", capability: "smart_background", imageSrc: "source", sceneType: 7 },
    }, "new")).toMatchObject({ taskId: "new", generationId: "new", parentTaskId: "old", capability: "smart_background", imageSrc: "source", sceneType: 7 });
  });

  it("同步请求网络失败时同 ID 鉴权上报，上报失败不覆盖原始错误", async () => {
    const error = new TypeError("网络中断");
    fetchMock.mockRejectedValue(error);
    await expect(generateImages({ prompt: "海报" })).rejects.toBe(error);
    expect(events()).toHaveLength(1);
    const [url, init] = events()[0];
    expect(url).toBe("https://tracking.test/api/ai/task-events");
    expect(init?.headers).toMatchObject({ Authorization: "Bearer test-token" });
    expect(JSON.parse(String(init?.body))).toMatchObject({ taskId: sent()[0].taskId, generationId: sent()[0].generationId, phase: "request_failed", status: "failed", error: "网络中断" });
  });

  it("ai-client 请求失败也报告同 ID，不吞原错误", async () => {
    const error = new Error("供应商请求失败");
    fetchMock.mockRejectedValue(error);
    await expect(orchestrateAi({ capability: "text_to_image", parentTaskId: "batch", source: "test:source" })).rejects.toBe(error);
    expect(JSON.parse(String(events()[0][1]?.body))).toMatchObject({ taskId: sent()[0].taskId, parentTaskId: "batch", source: "test:source", phase: "request_failed" });
  });

  it.each([402, 413])("HTTP %s 拒绝仍报告同一任务 ID，不能出现伪造的供应商 ID", async status => {
    fetchMock.mockImplementation(async url => String(url).endsWith("/api/ai/task-events")
      ? json({ ok: true }) : json({ error: "请求被拒绝" }, status));
    await expect(generateImages({ prompt: "海报" })).rejects.toMatchObject({ status, message: "请求被拒绝" });
    expect(events()).toHaveLength(1);
    const event = JSON.parse(String(events()[0][1]?.body));
    expect(event.taskId).toBe(sent()[0].taskId);
    expect(event).not.toHaveProperty("providerTaskId");
  });

  it.each([false, true])("同步和后台轮询均保留所有真实上游任务号与请求号：后台=%s", async background => {
    const ids = {
      providerTaskId: "upstream-task-1", providerTaskIds: ["upstream-task-1", "upstream-task-2"],
      providerRequestId: "upstream-request-1", providerRequestIds: ["upstream-request-1", "upstream-request-2"],
    };
    fetchMock.mockResolvedValue(json({ status: "completed", images: [{ src: "/uploads/result.png", width: 100, height: 100 }], ...ids }));
    const result = background
      ? await waitForImageGenerationTask("existing")
      : await generateImages({ prompt: "海报" });
    expect(result).toMatchObject(ids);
    expect(result.images[0].src).toBe("https://tracking.test/uploads/result.png");
  });

  it("中止轮询不启动新请求，也不伪报供应商失败", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(waitForImageGenerationTask("existing", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("后台启动响应丢失后同 ID 重试，成功不产生虚假失败事件", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const result = startImageGenerationTask({ taskId: "retry", parentTaskId: "batch", source: "ecommerce:post" });
    await vi.runAllTimersAsync();
    await result;
    expect(sent()).toHaveLength(2);
    expect(sent()[0]).toEqual(sent()[1]);
    expect(events()).toHaveLength(0);
  });

  it("启动重试耗尽只报告一次，保留原始错误及原 taskId", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = new TypeError("Failed to fetch");
    fetchMock.mockRejectedValue(error);
    const outcome = expect(startImageGenerationTask({ taskId: "exhausted" })).rejects.toBe(error);
    await vi.runAllTimersAsync();
    await outcome;
    expect(posts()).toHaveLength(5);
    expect(events()).toHaveLength(1);
    expect(sent().every(body => body.taskId === "exhausted" && body.generationId === "exhausted")).toBe(true);
  });

  it.each(["network", "html", "non-json"])("本地图片请求受理未知时两套客户端均不跨后端重发：%s", async failure => {
    vi.stubEnv("VITE_AI_API_BASE_URL", "");
    vi.stubEnv("VITE_API_BASE_URL", "");
    vi.stubGlobal("window", { ...window, location: new URL("http://localhost:3000") });
    const originalError = new TypeError("Failed to fetch");
    fetchMock.mockImplementation(async url => {
      if (String(url).endsWith("/api/ai/task-events")) return json({ ok: true });
      if (failure === "network") throw originalError;
      return new Response(failure === "html" ? "<html>网关响应丢失</html>" : "upstream disconnected");
    });
    const imageSrc = "https://image.test/a.png";
    const requests = [
      () => generateImages({ prompt: "海报" }),
      () => editImageWithPrompt({ imageSrc, prompt: "编辑" }),
      () => removeImageBackground({ imageSrc }),
      () => enhanceImageToHd({ imageSrc }),
      () => removeImageWatermark({ imageSrc }),
      () => eraseImageObjects({ imageSrc, maskSrc: imageSrc }),
      () => expandImageWithMask({ imageSrc }),
      () => createProductBackground({ imageSrc }),
      () => orchestrateAi({ capability: "image_edit", taskId: "existing-edit" }),
      () => orchestrateAi({ intent: "text_to_image" }),
      () => orchestrateAi({ operation: "expand" }),
      () => expandImage({ imageSrc }),
    ];
    for (const request of requests) {
      const before = posts().length;
      if (failure === "network") await expect(request()).rejects.toBe(originalError);
      else await expect(request()).rejects.toThrow(/网页内容|non-JSON response/);
      expect(posts()).toHaveLength(before + 1);
      expect(events()).toHaveLength(before + 1);
      const body = sent().at(-1)!;
      expect(body.taskId).toBe(body.generationId);
      expect(JSON.parse(String(events().at(-1)![1]!.body))).toMatchObject({ taskId: body.taskId, generationId: body.taskId });
    }
    expect(fetchMock.mock.calls.every(([url]) => String(url).startsWith("/api/"))).toBe(true);
    expect(sent()[8].taskId).toBe("existing-edit");
  });

  it.each(["ai", "ai-client"])("图片请求失败后用户显式再次生成仍创建新 ID：%s", async client => {
    vi.stubEnv("VITE_AI_API_BASE_URL", "");
    vi.stubEnv("VITE_API_BASE_URL", "");
    vi.stubGlobal("window", { ...window, location: new URL("http://localhost:3000") });
    const error = new TypeError("Failed to fetch");
    let failed = false;
    fetchMock.mockImplementation(async url => {
      if (String(url).endsWith("/api/ai/task-events")) return json({ ok: true });
      if (!failed) { failed = true; throw error; }
      return json({ images: [] });
    });
    const request = () => client === "ai" ? generateImages({ prompt: "海报" }) : orchestrateAi({ capability: "text_to_image" });
    await expect(request()).rejects.toBe(error);
    await request();
    expect(posts()).toHaveLength(2);
    expect(sent()[1].taskId).not.toBe(sent()[0].taskId);
    expect(posts().every(([url]) => String(url) === "/api/ai/orchestrate")).toBe(true);
  });

  it.each(["ai", "ai-client"])("文本请求保留本地失败后跨后端 fallback，即使带附件或追踪 ID：%s", async client => {
    vi.resetModules();
    vi.stubEnv("VITE_AI_API_BASE_URL", "");
    vi.stubEnv("VITE_API_BASE_URL", "");
    vi.stubGlobal("window", { ...window, location: new URL("http://localhost:3000") });
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    fetchMock.mockResolvedValueOnce(json({ text: "文本结果", model: "text-model" }));
    const images = [{ src: "https://image.test/a.png" }];
    const result = client === "ai"
      ? await (await import("./ai")).callLLM({ prompt: "描述图片", module: "chat", images })
      : await (await import("./ai-client")).orchestrateAi({ capability: "chat", images, taskId: "text-task", generationId: "text-task" });
    expect(result.text).toBe("文本结果");
    expect(posts()).toHaveLength(2);
    expect(posts()[0][0]).toBe("/api/ai/orchestrate");
    expect(posts()[1][0]).toBe("https://backstage.artxsd.com/api/ai/orchestrate");
    expect(sent()[1]).toEqual(sent()[0]);
  });

  it("后台启动响应持续丢失仅同后端同 ID 有限重试，不转同步重发", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("VITE_AI_API_BASE_URL", "");
    vi.stubEnv("VITE_API_BASE_URL", "");
    vi.stubGlobal("window", { ...window, location: new URL("http://localhost:3000") });
    const error = new TypeError("Failed to fetch");
    fetchMock.mockImplementation(async url => {
      if (String(url).endsWith("/api/ai/task-events")) return json({ ok: true });
      throw error;
    });
    const result = expect(generateImages({ prompt: "海报", generationId: "lost-local-response" })).rejects.toBe(error);
    await vi.runAllTimersAsync();
    await result;
    expect(posts()).toHaveLength(5);
    expect(posts().every(([url]) => String(url) === "/api/images/tasks")).toBe(true);
    expect(sent().every(body => body.taskId === "lost-local-response" && body.generationId === "lost-local-response")).toBe(true);
    expect(events()).toHaveLength(1);
  });

  it("后台明确失败即使包含连接错误文案也不转同步重发", async () => {
    fetchMock.mockImplementation(async (url, init) => {
      if (init?.method === "GET") return json({ status: "failed", error: "后台图像生成启动失败：任务已失败" });
      return json({ status: "pending", taskId: "failed-background" });
    });
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = expect(generateImages({ prompt: "海报", generationId: "failed-background" })).rejects.toThrow();
    await vi.runAllTimersAsync();
    await result;
    expect(posts()).toHaveLength(1);
    expect(posts()[0][0]).toBe("https://tracking.test/api/images/tasks");
  });

  it("共用封装不修改输入对象，已有 ID/source 不会在重试时漂移", () => {
    const original = { generationId: "existing", parentTaskId: "parent", source: "canvas:tool:erase" };
    const prepared = prepareImageTaskRequest("/api/images/erase", original);
    expect(prepared).toEqual({ ...original, taskId: "existing" });
    expect(original).not.toHaveProperty("taskId");
    expect(prepareImageTaskRequest("/api/images/erase", prepared)).toEqual(prepared);
  });
});
