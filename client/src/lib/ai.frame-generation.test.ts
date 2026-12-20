import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateImages, isDefinitiveImageTaskStartError, startBackgroundImageGeneration, startImageGenerationTask } from "./ai";

const fetchMock = vi.fn<typeof fetch>();
const frameTarget = { frameId: "frame-1", width: 100.2, height: 50.1 };
const expectedFrame = { frameId: "frame-1", width: 100, height: 50 };
function respond(body: unknown) {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }));
}
function sentBody(index = 0) { return JSON.parse(fetchMock.mock.calls[index][1]!.body as string); }

beforeEach(() => {
  vi.stubEnv("VITE_AI_API_BASE_URL", "https://frame-api.example.test");
  vi.stubGlobal("window", {
    location: new URL("https://frame-app.example.test/"),
    localStorage: { getItem: (key: string) => key === "artx-auth-session" ? JSON.stringify({ token: "mock-token", user: { id: "u1", username: "tester" } }) : null },
    dispatchEvent: vi.fn(),
  });
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error("测试禁止访问真实上游"));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("客户端 frame 同步与后台接线", () => {
  it("同步 API 带 frameTarget，宽高快照覆盖 prompt 尺寸，ratio 使用合法最近值", async () => {
    respond({ images: [] });
    await generateImages({ prompt: "4K 海报", frameTarget, ratio: "9:16", targetWidth: 4096, targetHeight: 4096 });
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/api\/ai\/orchestrate$/);
    expect(sentBody()).toMatchObject({ frameTarget: expectedFrame, targetWidth: 100, targetHeight: 50, ratio: "16:9" });
    expect(frameTarget.width).toBe(100.2);
  });
  it("generationId 出口保留 frameTarget 并正常轮询", async () => {
    respond({ taskId: "g1", status: "pending" });
    respond({ taskId: "g1", status: "completed", images: [] });
    await generateImages({ prompt: "海报", frameTarget, generationId: "g1", targetWidth: 4096, targetHeight: 4096 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/api\/images\/tasks$/);
    expect(sentBody()).toMatchObject({ taskId: "g1", frameTarget: expectedFrame, targetWidth: 100, targetHeight: 50, ratio: "16:9" });
  });
  it("直接后台 API 也不会丢 frameTarget", async () => {
    respond({ taskId: "g2", status: "pending" });
    await startBackgroundImageGeneration({ taskId: "g2", prompt: "海报", frameTarget, ratio: "9:16", targetWidth: 4096 });
    expect(sentBody()).toMatchObject({ frameTarget: expectedFrame, targetWidth: 100, targetHeight: 50, ratio: "16:9" });
  });
  it("通用任务 API 同样使用 frame 尺寸，原始输入不被修改", async () => {
    respond({ taskId: "g3", status: "pending" });
    const input = { taskId: "g3", prompt: "海报", frameTarget, targetWidth: 4000 };
    await startImageGenerationTask(input);
    expect(sentBody()).toMatchObject({ frameTarget: expectedFrame, targetWidth: 100, targetHeight: 50 });
    expect(input.targetWidth).toBe(4000);
  });
  it("客户端非法尺寸不会发请求，但服务端仍须独立验证", async () => {
    await expect(generateImages({ prompt: "海报", frameTarget: { ...frameTarget, width: 9000 } })).rejects.toThrow("尺寸超限");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("普通生成不增加 frame 约束或改变已有 target 字段", async () => {
    respond({ images: [] });
    await generateImages({ prompt: "海报", ratio: "3:4", targetWidth: 2000, targetHeight: 3000 });
    expect(sentBody()).toMatchObject({ ratio: "3:4", targetWidth: 2000, targetHeight: 3000, prompt: "海报" });
    expect(sentBody()).not.toHaveProperty("frameTarget");
  });
});

describe("透明背景尝试参数接线", () => {
  it("仅目标模型勾选时，同步编排携带字段并追加 PNG 透明背景提示", async () => {
    respond({ images: [] });
    await generateImages({
      prompt: "一只白兔",
      model: "vod-nano-banana-3",
      transparentBackground: true,
    });
    expect(sentBody()).toMatchObject({
      model: "vod-nano-banana-3",
      transparentBackground: true,
    });
    expect(sentBody().prompt).toContain("透明背景尝试");
    expect(sentBody().prompt).toContain("PNG");
  });

  it("后台任务携带字段并保留提示，其他模型不发送透明背景字段", async () => {
    respond({ taskId: "transparent-task", status: "pending" });
    respond({ taskId: "transparent-task", status: "completed", images: [] });
    await generateImages({
      prompt: "一只白兔",
      model: "vod-nano-banana-3",
      transparentBackground: true,
      generationId: "transparent-task",
    });
    expect(sentBody(0)).toMatchObject({
      model: "vod-nano-banana-3",
      transparentBackground: true,
    });
    expect(sentBody(0).prompt).toContain("透明背景尝试");

    fetchMock.mockReset();
    respond({ images: [] });
    await generateImages({
      prompt: "一只白兔",
      model: "offline-model",
      transparentBackground: true,
    });
    expect(sentBody()).not.toHaveProperty("transparentBackground");
    expect(sentBody().prompt).toBe("一只白兔");
  });
});

describe("后台任务启动失败分类与重试", () => {
  it.each([400, 401, 403, 422])("HTTP %i 保留 status 并立即拒绝，不因启动失败文案重试", async status => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const message = "后台图像生成启动失败：请求被拒绝";
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: message }), {
      status, headers: { "content-type": "application/json" },
    }));
    const outcome = startImageGenerationTask({ taskId: `rejected-${status}`, prompt: "海报", frameTarget })
      .then(() => { throw new Error("确定失败不应成功"); }, error => error);

    await vi.runAllTimersAsync();
    const error = await outcome;
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ status, message });
    expect(isDefinitiveImageTaskStartError(error)).toBe(true);
    expect(fetchMock.mock.calls.filter(([url]) => !String(url).endsWith("/api/ai/task-events"))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/ai/task-events"))).toHaveLength(1);
    expect(Date.now()).toBe(startedAt);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([408, 429, 500])("HTTP %i 不属于确定失败，仍按原 taskId 重试", async status => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(isDefinitiveImageTaskStartError(Object.assign(new Error("后台图像生成启动失败"), { status }))).toBe(false);
    fetchMock.mockResolvedValueOnce(new Response("{}", {
      status, headers: { "content-type": "application/json" },
    }));
    const taskId = `retry-${status}`;
    respond({ taskId, status: "pending" });
    const outcome = startImageGenerationTask({ taskId, prompt: "海报", frameTarget });

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(outcome).resolves.toMatchObject({ taskId, status: "pending" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const index of [0, 1]) {
      expect(sentBody(index)).toMatchObject({ taskId, frameTarget: expectedFrame, targetWidth: 100, targetHeight: 50, ratio: "16:9" });
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("TypeError 网络失败不是确定失败，五次同 taskId 重试耗尽后保留原错误", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = new TypeError("Failed to fetch");
    expect(isDefinitiveImageTaskStartError(error)).toBe(false);
    fetchMock.mockRejectedValue(error);
    const outcome = expect(startImageGenerationTask({ taskId: "network-retry", prompt: "海报", frameTarget })).rejects.toBe(error);

    await vi.runAllTimersAsync();
    await outcome;
    expect(fetchMock.mock.calls.filter(([url]) => !String(url).endsWith("/api/ai/task-events"))).toHaveLength(5);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/ai/task-events"))).toHaveLength(1);
    for (let index = 0; index < 5; index += 1) {
      expect(sentBody(index)).toMatchObject({ taskId: "network-retry", frameTarget: expectedFrame, targetWidth: 100, targetHeight: 50 });
    }
    expect(error).not.toHaveProperty("status");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("启动响应丢失后沿原 taskId 重试并继续轮询，frameTarget 与尺寸快照不丢失", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    respond({ taskId: "lost-response", status: "pending" });
    respond({ taskId: "lost-response", status: "completed", images: [] });
    const outcome = generateImages({
      prompt: "4K 海报", generationId: "lost-response", frameTarget,
      ratio: "9:16", targetWidth: 4096, targetHeight: 4096,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(outcome).resolves.toEqual({ images: [] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const index of [0, 1]) {
      expect(fetchMock.mock.calls[index][0]).toMatch(/\/api\/images\/tasks$/);
      expect(fetchMock.mock.calls[index][1]?.method).toBe("POST");
      expect(sentBody(index)).toMatchObject({
        taskId: "lost-response", frameTarget: expectedFrame, targetWidth: 100, targetHeight: 50, ratio: "16:9",
      });
    }
    expect(sentBody(1)).toEqual(sentBody(0));
    expect(fetchMock.mock.calls[2][0]).toMatch(/\/api\/images\/tasks\/lost-response$/);
    expect(fetchMock.mock.calls[2][1]?.method).toBe("GET");
    expect(frameTarget).toEqual({ frameId: "frame-1", width: 100.2, height: 50.1 });
    expect(vi.getTimerCount()).toBe(0);
  });
});
