import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import sharp from "sharp";
import { AIOrchestrator } from "./ai-orchestrator";
import { routePricing } from "./ai-route-pricing";
import { quoteAiUsage } from "../shared/ai-credit-policy";
import * as text from "./text-replace-precise";
import { createProductBackground, editImageWithPrompt, generateImages } from "./image-generation";
import { getImageModelFallbackAttempts } from "../shared/image-models";

vi.mock("axios", () => ({ default: { post: vi.fn() } }));
const post = vi.mocked(axios.post);
const forged = {
  imageBilling: { model: "fake", referenceImageCount: 99, resolutionTier: "8k", deliverable: "gif", eraseStages: [{ model: "fake", referenceImageCount: 99 }] },
  eraseStages: [{ model: "fake", referenceImageCount: 99 }],
  referenceImageCount: 99, upstreamResolutionTier: "8k",
};
const png = (size: number, background = "red") => sharp({ create: { width: size, height: size, channels: 4, background } }).png().toBuffer();
const dataUrl = (bytes: Buffer) => `data:image/png;base64,${bytes.toString("base64")}`;
const submitted = () => JSON.parse(String(post.mock.calls[0][1]));

function vodOutput(...shortSides: (number | undefined)[]) {
  const FileInfos = shortSides.map((side, index) => ({
    FileUrl: `https://provider.test/${index}.png`,
    MetaData: side ? { Width: side * 2, Height: side } : undefined,
  }));
  post.mockResolvedValueOnce({ data: { Response: { TaskId: "task-1", RequestId: "created" } }, headers: {} })
    .mockResolvedValueOnce({ data: { Response: {
      Status: "FINISH", RequestId: "polled", TaskId: "task-1",
      AigcImageTask: { Status: "FINISH", ErrCode: 0, Output: { FileInfos } },
    } }, headers: {} });
}

beforeEach(() => {
  post.mockReset();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("离线测试禁止网络请求")));
  vi.stubEnv("TENCENT_VOD_SID", "offline");
  vi.stubEnv("TENCENT_VOD_SKEY", "offline");
  vi.stubEnv("TENCENT_VOD_SUB_APP_ID", "1");
  vi.stubEnv("AI_IMAGE_API_KEY", "offline");
  vi.stubEnv("PICWISH_API_KEY", "offline");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("图片执行回执", () => {
  it("一次创建、多图输出只计普通输入，不按标题排除图片或采信客户端回执", async () => {
    vodOutput(1024, 1088, 1024);
    const src = dataUrl(await png(32));
    const result = await generateImages({ ...forged, prompt: "编辑", model: "vod-og", count: 3,
      images: [{ src, title: "annotation mask" }, { src }], maskDataUrl: src });
    expect(post).toHaveBeenCalledTimes(2);
    expect(submitted()).toMatchObject({ ModelName: "OG", OutputConfig: { OutputImageCount: 3 } });
    expect(submitted().FileInfos.map((file: { ReferenceType?: string }) => file.ReferenceType)).toEqual([undefined, undefined, "mask"]);
    expect(JSON.parse(String(post.mock.calls[1][1])).TaskId).toBe("task-1");
    expect(result.images).toHaveLength(3);
    expect(result.imageBilling).toEqual({ model: "vod-og", referenceImageCount: 2, resolutionTier: "1k" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["vod-og25-sunburst-medium", 1088, "1k"], ["vod-og-image2-high", 1088, "1k"], ["vod-og", 1089, "2k"],
    ["vod-gem", 1024, "1k"], ["vod-gem", 1025, "2k"], ["vod-jimeng", 2048, "2k"],
    ["vod-gg36", 2049, "4k"], ["vod-gem", 5000, "4k"],
  ] as const)("%s 原生短边 %i 对应 %s", async (model, size, resolutionTier) => {
    vodOutput(size);
    const result = await generateImages({ model, prompt: "原生尺寸" });
    expect(result.imageBilling).toEqual({ model, referenceImageCount: 0, resolutionTier });
  });

  it("未知 VOD 标识实际落到 GEM/3.1，不沿用请求中的模型", async () => {
    vodOutput(1080);
    const result = await generateImages({ model: "vod-unlisted", prompt: "生成" });
    expect(submitted()).toMatchObject({ ModelName: "GEM", ModelVersion: "3.1" });
    expect(result.imageBilling).toEqual({ model: "vod-gem", referenceImageCount: 0, resolutionTier: "2k" });
  });

  it("自动选择用真实执行型号，异构同批取最高原生档", async () => {
    vodOutput(1024, 2050);
    const result = await generateImages({ model: "auto", prompt: "生成", count: 2 });
    expect(result.imageBilling).toEqual({ model: getImageModelFallbackAttempts("auto")[0], referenceImageCount: 0, resolutionTier: "4k" });
  });

  it.each(["svg", "gif"] as const)("编排保留实际 %s 输出和任务号，不触发本地缩放", async deliverable => {
    vodOutput(undefined);
    const model = "vod-og26-sunburst-medium";
    const result = await new AIOrchestrator().run({ ...forged, capability: "text_to_image", prompt: "图形", model,
      deliverable, count: 4, targetWidth: 3500, targetHeight: 3500 });
    expect(submitted()).toMatchObject({ ExtInfo: expect.any(String), OutputConfig: { Resolution: "1K", OutputImageCount: 1 } });
    expect(result.providerTaskId).toBe("task-1");
    expect(result.imageBilling).toEqual({ model, deliverable, referenceImageCount: 0, resolutionTier: "1k" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([["vod-og25-sunburst-medium", "1K"], ["vod-gg36", "2K"]])(
    "%s 短边 1080 的真实提交档是 %s", async (model, resolution) => {
      vodOutput(1080);
      vi.mocked(fetch).mockResolvedValueOnce(new Response(await png(1080)));
      await generateImages({ model, prompt: "海报", targetWidth: 1080, targetHeight: 1920 });
      expect(submitted().OutputConfig.Resolution).toBe(resolution);
    },
  );

  it("缺失 VOD 元数据时复用缩放前原图，不把 1024 占位或交付尺寸当原生尺寸", async () => {
    vodOutput(undefined);
    vi.mocked(fetch).mockResolvedValueOnce(new Response(await png(1100)));
    const result = await generateImages({ model: "vod-gem", prompt: "海报", targetWidth: 2100, targetHeight: 2100 });
    expect(submitted().OutputConfig.Resolution).toBe("4K");
    expect(result.images[0].width).toBe(2100);
    expect(result.imageBilling?.resolutionTier).toBe("2k");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("智能注释经过编排后用即梦和两张普通输入，不沿用路由型号", async () => {
    vodOutput(1024);
    vi.mocked(fetch).mockResolvedValueOnce(new Response(await png(1080, "blue")));
    const result = await new AIOrchestrator().run({ ...forged, capability: "image_edit", operation: "annotation_edit",
      model: "vod-gem", imageSrc: dataUrl(await png(80)), maskSrc: dataUrl(await png(80, "transparent")), prompt: "换成蓝色" });
    expect(submitted().ModelName).toBe("Jimeng");
    expect(submitted().FileInfos).toHaveLength(3);
    expect(result.providerTaskIds).toEqual(["task-1"]);
    expect(result.imageBilling).toEqual({ model: "vod-jimeng", referenceImageCount: 2, resolutionTier: "2k" });
  });

  it("普通视角编辑使用实际自动型号和额外引用，按原图像素而非贴回尺寸落档", async () => {
    vodOutput(1024);
    vi.mocked(fetch).mockResolvedValueOnce(new Response(await png(1050)));
    const src = dataUrl(await png(64));
    const result = await editImageWithPrompt({ ...forged, operation: "camera_view", model: "camera-view-auto", prompt: "俯视", imageSrc: src, images: [{ src }] });
    expect(submitted().ModelName).toBe("GEM");
    expect(submitted().FileInfos).toHaveLength(2);
    expect(result.images[0].width).toBe(64);
    expect(result.imageBilling).toEqual({ model: "vod-gem", referenceImageCount: 2, resolutionTier: "2k" });
  });

  it("中转站首批出两张、补一张，只累计两次真实上传", async () => {
    const src = dataUrl(await png(16));
    const photo = { b64_json: (await png(32)).toString("base64") };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: [photo, photo] }))
      .mockResolvedValueOnce(Response.json({ data: [{ b64_json: (await png(1100)).toString("base64") }] }));
    const result = await generateImages({ ...forged, model: "gpt-image-2", prompt: "静物", ratio: "16:9", count: 3,
      images: [{ src }, { src }], preferImageApiForReferences: true });
    expect(vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)).images.length)).toEqual([2, 2]);
    expect(result.imageBilling).toEqual({ model: "gpt-image-2", referenceImageCount: 4, resolutionTier: "2k" });
  });

  it("中转站编辑按 multipart 普通图计数，独立蒙版排除", async () => {
    const src = dataUrl(await png(64));
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: [{ b64_json: (await png(1100)).toString("base64") }] }));
    const result = await editImageWithPrompt({ ...forged, model: "gpt-image-2", prompt: "替换背景", imageSrc: src,
      maskSrc: dataUrl(await png(64, "transparent")), images: [{ src }, { src }] });
    const body = vi.mocked(fetch).mock.calls[0][1]?.body as FormData;
    expect(body.getAll("image")).toHaveLength(3);
    expect(body.getAll("mask")).toHaveLength(1);
    expect(result.imageBilling).toEqual({ model: body.get("model"), referenceImageCount: 3, resolutionTier: "2k" });
  });

  it.each([false, true])("本地改字只记录成功执行的辅助修复，启用 PicWish：%s", async enabled => {
    vi.stubEnv("TEXT_EDIT_DEBUG_DIR", "");
    vi.stubEnv("PICWISH_API_KEY", enabled ? "offline" : "");
    vi.stubEnv("AOS_API_KEY", "");
    const source = await png(128);
    const mask = await png(128, "transparent");
    // 固定绘字输出，避免依赖系统字体；全透明蒙版无周边采样，走复杂背景分支。
    vi.spyOn(text, "drawTextReplacement").mockResolvedValue(await png(128, "blue"));
    vi.spyOn(text, "verifyDrawnTextQuality").mockResolvedValue({ ok: true });
    if (enabled) {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ status: 200, data: { task_id: "erase", image: "https://provider.test/clean.png" } }))
        .mockResolvedValueOnce(new Response(source));
    }
    const result = await editImageWithPrompt({ ...forged, model: "vod-og", operation: "text_edit", prompt: "改字", imageSrc: dataUrl(source),
      maskSrc: dataUrl(mask), textRegions: [{ text: "SALE", x: 0.1, y: 0.3, width: 0.6, height: 0.2 }], editedText: "NEW" });
    expect(post).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(enabled ? 2 : 0);
    expect(result.imageBilling).toEqual({
      model: "local-text-edit", referenceImageCount: Number(enabled),
      ...(enabled ? { eraseStages: [{ model: "picwish-inpaint", referenceImageCount: 1, resolutionTier: "1k" }] } : {}),
    });
    if (enabled) expect(result.providerTaskIds).toContain("erase");
  });

  it("扩图经过编排仍按 Kling 固定计价并记录真实原生档位", async () => {
    vodOutput(1100);
    vi.mocked(fetch).mockResolvedValueOnce(new Response(await png(1100)));
    const input = { ...forged, capability: "image_expansion" as const, imageSrc: dataUrl(await png(128)), top: 0.2, model: "vod-og" };
    const tracking = { capabilityKey: "image_expansion", model: input.model } as const;
    expect(routePricing(tracking, input).referenceImageCount).toBeUndefined();
    const result = await new AIOrchestrator().run(input);
    expect(result.providerTaskIds).toEqual(["task-1"]);
    const pricing = routePricing(tracking, input, result);
    expect(pricing).toMatchObject({ model: "vod-kling-image-expand", referenceImageCount: 1, upstreamResolutionTier: "2k" });
    expect(quoteAiUsage(pricing)).toMatchObject({ estimatedCost: 0.2, chargedCredits: 200 });
  });

  it("商品图按一次抠图加两次独立背景生成统计，不受模型和伪造计费字段影响", async () => {
    const bytes = await png(32);
    for (const id of ["cutout", "background1", "background2"]) {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ status: 200, data: {
        task_id: id, image: `https://provider.test/${id}.png`, image_width: 3000, image_height: 3000,
      } })).mockResolvedValueOnce(new Response(bytes));
    }
    const result = await createProductBackground({ ...forged, model: "vod-og", imageSrc: dataUrl(bytes), count: 2, prompt: "浅色背景" });
    const uploads = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST");
    expect(uploads.map(([url]) => String(url).split("/").pop())).toEqual(["segmentation", "r-background", "r-background"]);
    expect(uploads.map(([, init]) => (init?.body as FormData).getAll("image_file").length)).toEqual([1, 1, 1]);
    expect(result.providerTaskIds).toEqual(["cutout", "background1", "background2"]);
    expect(result.imageBilling).toEqual({ model: "picwish-r-background", referenceImageCount: 3, resolutionTier: "1k" });
    const pricing = routePricing({ capabilityKey: "smart_background", model: "vod-og" }, { ...forged, count: 4 }, result);
    expect(pricing).toMatchObject({ model: "picwish-r-background", outputCount: 2, referenceImageCount: 3, upstreamResolutionTier: "1k" });
    expect(quoteAiUsage(pricing)).toMatchObject({ estimatedCost: 0.33, chargedCredits: 480 });
    expect(post).not.toHaveBeenCalled();
  });
});
