import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import axios from "axios";
import { prepareImageReferences } from "./image-reference-input";
import { createVodImageTask } from "./tencent-vod-aigc";
import * as vod from "./tencent-vod-aigc";
import { generateImages, editImageWithPrompt } from "./image-generation";

vi.mock("axios", () => ({ default: { post: vi.fn() } }));

// 供应商桩只验证传输与失败屏障，不代表真实模型看图或视觉验收。
describe("严格图片引用离线行为", () => {
  let root: string;
  let dataUrl: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "artx-strict-reference-"));
    await fs.mkdir(path.join(root, "images"));
    const bytes = await sharp({ create: { width: 2, height: 2, channels: 4, background: "red" } }).png().toBuffer();
    dataUrl = `data:image/png;base64,${bytes.toString("base64")}`;
    await fs.writeFile(path.join(root, "images", "source.png"), bytes);
    vi.stubEnv("ARTX_UPLOADS_DIR", root);
    vi.stubEnv("TENCENT_VOD_SID", "offline-test");
    vi.stubEnv("TENCENT_VOD_SKEY", "offline-test");
    vi.stubEnv("TENCENT_VOD_SUB_APP_ID", "1");
    vi.mocked(axios.post).mockReset();
    vi.mocked(axios.post).mockResolvedValue({ data: { Response: { TaskId: "offline-task", RequestId: "offline-request" } }, headers: {} });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each(["", "blob:https://www.artxsd.com/a", "/unknown/image.png", "http://localhost/image.png", "http://127.0.0.1/image.png", "http://[::1]/image.png", "data:image/png;base64,broken"])("无效引用 %s 不得创建付费任务", async src => {
    await expect(createVodImageTask({ prompt: "仅改颜色", model: "vod-gg36", imageUrls: [src] })).rejects.toThrow();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it("可信本地原字节和显式蒙版完整有序进入供应商请求", async () => {
    await createVodImageTask({ prompt: "用户原话", model: "vod-og", imageUrls: ["/uploads/images/source.png", "https://external.example/ref.png"], maskDataUrl: dataUrl });
    const payload = JSON.parse(vi.mocked(axios.post).mock.calls[0][1] as string);
    expect(payload.Prompt).toBe("用户原话");
    expect(payload.EnhancePrompt).toBe("Disabled");
    expect(payload.FileInfos).toEqual([
      { Type: "Base64", Base64: dataUrl.split(",")[1] },
      { Type: "Url", Url: "https://external.example/ref.png" },
      { Type: "Base64", Base64: dataUrl.split(",")[1], ReferenceType: "mask" },
    ]);
  });

  it("超限引用直接拒绝，不取前14张", async () => {
    await expect(createVodImageTask({ prompt: "所有引用都要使用", model: "vod-gg36", imageUrls: Array.from({ length: 15 }, (_, i) => `https://example.com/${i}.png`) })).rejects.toThrow("超过上限 14");
    expect(axios.post).not.toHaveBeenCalled();
  });

  it("14张引用不被文本附件的12张上限误拦", async () => {
    await createVodImageTask({ prompt: "全部引用", model: "vod-gg36", imageUrls: Array.from({ length: 14 }, (_, i) => `https://example.com/${i}.png`) });
    expect(JSON.parse(vi.mocked(axios.post).mock.calls[0][1] as string).FileInfos).toHaveLength(14);
  });

  it("缺失本地原图和无原图蒙版均失败关闭", async () => {
    await expect(prepareImageReferences([{ src: "/uploads/images/missing.png" }])).rejects.toThrow("本地视觉图片准备失败");
    await expect(createVodImageTask({ prompt: "编辑", maskDataUrl: dataUrl })).rejects.toThrow("缺少原图");
    expect(axios.post).not.toHaveBeenCalled();
  });

  it("普通生成只传本次内容，标题 annotation mask 仍是普通引用", async () => {
    const supplier = vi.spyOn(vod, "generateImageWithVod").mockResolvedValue({ images: [{ src: dataUrl, width: 2, height: 2 }], model: "vod-og", taskId: "offline-task" });
    await generateImages({ prompt: "只画红色方块", userMemory: "额外加上LOGO和人物", model: "vod-og", images: [{ src: "/uploads/images/source.png", title: "annotation mask" }] });
    expect(supplier).toHaveBeenCalledTimes(1);
    expect(supplier.mock.calls[0][0]).toMatchObject({ prompt: "只画红色方块", enhancePrompt: false, imageUrls: [dataUrl] });
    expect(supplier.mock.calls[0][0].maskDataUrl).toBeUndefined();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it("显式蒙版进入真实生成函数，缺失或损坏蒙版不能被忽略", async () => {
    const supplier = vi.spyOn(vod, "generateImageWithVod").mockResolvedValue({ images: [{ src: dataUrl, width: 2, height: 2 }], model: "vod-og", taskId: "offline-task" });
    await generateImages({ prompt: "仅改选区", model: "vod-og", images: [{ src: dataUrl }], maskDataUrl: dataUrl });
    expect(supplier.mock.calls[0][0].maskDataUrl).toBe(dataUrl);
    supplier.mockClear();
    await expect(generateImages({ prompt: "仅改选区", model: "vod-og", images: [{ src: dataUrl }], maskDataUrl: "" })).rejects.toThrow();
    expect(supplier).not.toHaveBeenCalled();
  });

  it("白兔分图尺寸在服务端生成真实1920×1080像素，原引用字节与原文不改写", async () => {
    const upstream = await sharp({ create: { width: 160, height: 90, channels: 4, background: "#ffffff" } }).png().toBuffer();
    const supplier = vi.spyOn(vod, "generateImageWithVod").mockResolvedValue({
      images: [{ src: `data:image/png;base64,${upstream.toString("base64")}`, width: 160, height: 90 }],
      model: "vod-og", taskId: "offline-pixel-task",
    });
    const prompt = "根据这张参考图片，生成9个方案，分三张图呈现的每张图三个方案。每一张分辨率为1920*1080";
    const result = await generateImages({ prompt, model: "vod-og", count: 1, ratio: "16:9", targetWidth: 1920, targetHeight: 1080, images: [{ src: dataUrl }] });
    expect(supplier).toHaveBeenCalledTimes(1);
    expect(supplier.mock.calls[0][0]).toMatchObject({ prompt, count: 1, enhancePrompt: false, imageUrls: [dataUrl] });
    expect(result.images).toHaveLength(1);
    expect(result.images[0]).toMatchObject({ width: 1920, height: 1080 });
    expect(await sharp(Buffer.from(result.images[0].src.split(",")[1], "base64")).metadata()).toMatchObject({ width: 1920, height: 1080, format: "png" });
    expect(axios.post).not.toHaveBeenCalled();
  });

  it("普通生成遇到不完整引用，不过滤后无图生成", async () => {
    const supplier = vi.spyOn(vod, "generateImageWithVod");
    await expect(generateImages({ prompt: "按图改", model: "vod-og", images: [{ src: "" }] })).rejects.toThrow("引用图片不完整");
    expect(supplier).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it("编辑遇到丢失引用，在联网读取或创建前拒绝", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(editImageWithPrompt({ imageSrc: dataUrl, prompt: "按引用修改", model: "vod-og", images: [{ src: "blob:missing" }] })).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

});
