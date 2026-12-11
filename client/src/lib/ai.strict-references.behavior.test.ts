import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateImages, startBackgroundImageGeneration } from "./ai";

vi.mock("./ai-payload-image", () => ({ compressAiRequestBody: async (body: unknown) => body }));
vi.mock("./image-task-tracking", () => ({ prepareImageTaskRequest: (_endpoint: string, body: unknown) => body, reportImageRequestFailure: vi.fn() }));

describe("生成前严格引用屏障", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {
      localStorage: { getItem: () => JSON.stringify({ token: "offline", user: { id: "test", username: "test" } }) },
      location: { hostname: "example.com", origin: "https://example.com", search: "" },
      dispatchEvent: vi.fn(),
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ images: [{ src: "https://example.com/result.png", width: 2, height: 2 }] }), { headers: { "content-type": "application/json" } })));
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([undefined, "offline-task"])("同步/后台入口启用引用但无图均不发请求：%s", async generationId => {
    await expect(generateImages({ prompt: "按参考图生成", referencesEnabled: true, generationId })).rejects.toThrow("没有可用图片");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("直接后台入口也不能无引用降级", async () => {
    await expect(startBackgroundImageGeneration({ taskId: "offline", prompt: "按参考图", referencesEnabled: true })).rejects.toThrow("没有可用图片");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("多张中任一引用缺src都失败，不丢弃后继续", async () => {
    await expect(generateImages({ prompt: "按参考图", referencedAssets: [{ src: "https://example.com/ref.png" }, { src: "" }] })).rejects.toThrow("引用图片不完整");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("原prompt和显式素材原样进入请求，不扩展成当前画布", async () => {
    const assets = [{ src: "https://example.com/ref.png", title: "明确引用" }];
    await generateImages({ prompt: "只画这只猫", style: "水彩", referencesEnabled: true, referencedAssets: assets });
    const payload = JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string);
    expect(payload.prompt).toBe("只画这只猫");
    expect(payload.style).toBe("水彩");
    expect(payload.images).toEqual(assets);
  });
});
