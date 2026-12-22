import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import * as vod from "./tencent-vod-aigc";
import { __testCreateOgdEditMaskDataUrl, editImageWithPrompt } from "./image-generation";

const width = 80;
const height = 64;
const dataUrl = (buffer: Buffer) => `data:image/png;base64,${buffer.toString("base64")}`;
const decode = (src: string) => Buffer.from(src.split(",")[1], "base64");
const pixels = (buffer: Buffer) => sharp(buffer).ensureAlpha().raw().toBuffer();
const png = (buffer: Buffer) => sharp(buffer, { raw: { width, height, channels: 4 } }).png().toBuffer();

async function fixture() {
  const sourcePixels = Buffer.alloc(width * height * 4);
  const editedPixels = Buffer.alloc(width * height * 4);
  const maskPixels = Buffer.alloc(width * height * 4, 255);
  // 凹 L 形多边形：(12,10)-(60,10)-(60,26)-(30,26)-(30,50)-(12,50)。
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      sourcePixels.set([20 + x, 30 + y, 40, 255], i);
      editedPixels.set([220, 210, 200, 255], i);
      if (x >= 12 && x < 60 && y >= 10 && y < 50 && (x < 30 || y < 26)) {
        maskPixels[i + 3] = 0;
      }
    }
  }
  // 保留极浅羽化，确保没有阈值化或额外模糊；RGB 故意与 alpha 无关。
  for (const [offset, alpha] of [1, 64, 127, 128, 192, 254].entries()) {
    maskPixels[(10 * width + 14 + offset) * 4 + 3] = alpha;
  }
  const [source, edited, mask] = await Promise.all([png(sourcePixels), png(editedPixels), png(maskPixels)]);
  return { source, edited, mask, sourcePixels, editedPixels, maskPixels };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
function request(f: Fixture, extra = {}) {
  return editImageWithPrompt({
    imageSrc: dataUrl(f.source),
    maskSrc: dataUrl(f.mask),
    prompt: "把帽子换成蓝色，并移除眼镜",
    operation: "annotation_edit",
    preserveSource: true,
    regionSelectEdit: true,
    ...extra,
  });
}

beforeEach(() => {
  vi.stubEnv("AI_IMAGE_API_KEY", "mock-only-no-network");
  vi.spyOn(vod, "isVodAigcConfigured").mockReturnValue(true);
  vi.spyOn(vod, "generateImageWithVod").mockRejectedValue(new Error("测试未配置 provider 返回值"));
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("测试禁止网络访问"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("服务端精确选区蒙版", () => {
  it("精确模式逐像素反相 alpha，保持凹轮廓和全部羽化权重", async () => {
    const f = await fixture();
    const mask = await __testCreateOgdEditMaskDataUrl(f.mask, width, height, "exact", "添加帽子");
    const actual = await pixels(decode(mask.dataUrl));
    for (let i = 0; i < actual.length; i += 4) {
      const expected = 255 - f.maskPixels[i + 3];
      expect([...actual.subarray(i, i + 4)]).toEqual([expected, expected, expected, 255]);
    }
    expect(mask.compositeMaskBuffer).toEqual(f.mask);
    expect(actual[(38 * width + 45) * 4]).toBe(0);
    expect(actual[(20 * width + 45) * 4]).toBe(255);
  });

  it("非 region 的新增物件模式仍扩展包围盒，不改旧智能注释行为", async () => {
    const f = await fixture();
    const mask = await __testCreateOgdEditMaskDataUrl(f.mask, width, height, "add", "添加帽子");
    const actual = await pixels(decode(mask.dataUrl));
    expect(actual[(38 * width + 45) * 4]).toBeGreaterThan(200);
    expect(mask.compositeMaskBuffer).not.toEqual(f.mask);
  });

  it("仅有极浅羽化 alpha 254 仍保留，不被二值化为空蒙版", async () => {
    const raw = Buffer.alloc(width * height * 4, 255);
    raw[(20 * width + 20) * 4 + 3] = 254;
    const mask = await __testCreateOgdEditMaskDataUrl(await png(raw), width, height, "exact");
    const actual = await pixels(decode(mask.dataUrl));
    expect(actual[(20 * width + 20) * 4]).toBe(1);
    expect(actual[(20 * width + 21) * 4]).toBe(0);
  });

  it.each([
    { prompt: "把帽子换成蓝色，并移除眼镜", promptKind: undefined },
    { prompt: "添加帽子和眼镜", promptKind: undefined },
    { prompt: "移除帽子和眼镜", promptKind: "edit" as const },
  ])("完整编辑链路传独立精确 mask、按凹轮廓及原羽化贴回：$prompt", async ({ prompt, promptKind }) => {
    const f = await fixture();
    const provider = vi.mocked(vod.generateImageWithVod).mockResolvedValue({ images: [{ src: dataUrl(f.edited) }] });
    const result = await request(f, { prompt, promptKind });
    expect(result.imageBilling).toEqual({ model: "vod-jimeng", referenceImageCount: 2, resolutionTier: "1k" });
    expect(provider).toHaveBeenCalledTimes(1);
    const input = provider.mock.calls[0][0];
    expect(input).toMatchObject({ model: "vod-jimeng", count: 1, resolution: "1K", enhancePrompt: false });
    expect(input.imageUrls).toHaveLength(2);
    expect(input.maskDataUrl).toBeTruthy();
    expect(input.imageUrls).not.toContain(input.maskDataUrl);
    const actualMask = await pixels(decode(input.maskDataUrl!));
    for (let i = 0; i < actualMask.length; i += 4) {
      expect([...actualMask.subarray(i, i + 4)]).toEqual(Array(3).fill(255 - f.maskPixels[i + 3]).concat(255));
    }
    expect(input.prompt).toContain("添加、删除、替换内容或改变属性");
    expect(input.prompt).toContain(prompt);
    expect(input.prompt).not.toMatch(/棒球帽|发际线|镜框左右对称|ONLY job is to ADD/);
    expect(input.negativePrompt).toBeUndefined();
    expect(result.images).toHaveLength(1);
    expect(result.images[0]).toMatchObject({ width, height });
    const actual = await pixels(decode(result.images[0].src));
    for (let i = 0; i < actual.length; i += 4) {
      const preserve = f.maskPixels[i + 3] / 255;
      for (let channel = 0; channel < 4; channel++) {
        expect(actual[i + channel]).toBe(Math.round(
          f.sourcePixels[i + channel] * preserve + f.editedPixels[i + channel] * (1 - preserve),
        ));
      }
    }
    const inside = (20 * width + 45) * 4;
    const notch = (38 * width + 45) * 4;
    expect(actual.subarray(inside, inside + 4)).toEqual(f.editedPixels.subarray(inside, inside + 4));
    expect(actual.subarray(notch, notch + 4)).toEqual(f.sourcePixels.subarray(notch, notch + 4));
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each([
    { model: "vod-gem", expected: "vod-gem" },
    { model: "vod-og", expected: "vod-og" },
    { model: "og", expected: "vod-og" },
    { model: "vod-og25-sunburst-medium", expected: "vod-og25-sunburst-medium" },
    { model: "", expected: "vod-jimeng" },
    { model: "auto", expected: "vod-jimeng" },
  ])("局部选区模型 $model 实际传给 provider 为 $expected", async ({ model, expected }) => {
    const f = await fixture();
    const provider = vi.mocked(vod.generateImageWithVod).mockResolvedValue({ images: [{ src: dataUrl(f.edited) }] });
    const result = await request(f, { model });
    expect(provider).toHaveBeenCalledTimes(1);
    const input = provider.mock.calls[0][0];
    expect(input).toMatchObject({ model: expected, count: 1, resolution: "1K", enhancePrompt: false });
    expect(input.imageUrls).toHaveLength(2);
    expect(input.imageUrls![0]).toBe(dataUrl(f.source));
    expect(input.maskDataUrl).toBeTruthy();
    expect(input.imageUrls).not.toContain(input.maskDataUrl);
    expect(input.negativePrompt).toBeUndefined();
    expect(input.prompt).toContain("添加、删除、替换内容或改变属性");
    const actualMask = await pixels(decode(input.maskDataUrl!));
    expect(actualMask[(38 * width + 45) * 4]).toBe(0);
    expect(actualMask[(20 * width + 45) * 4]).toBe(255);
    const actual = await pixels(decode(result.images[0].src));
    const notch = (38 * width + 45) * 4;
    expect(actual.subarray(notch, notch + 4)).toEqual(f.sourcePixels.subarray(notch, notch + 4));
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each(["gpt-5.5", "gpt-image-2", "vod-unknown", "unknown-model"])("局部选区不支持模型 %s 时明确拒绝，不静默换模型", async model => {
    const f = await fixture();
    await expect(request(f, { model })).rejects.toThrow("不支持局部选区蒙版编辑");
    expect(vod.generateImageWithVod).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("所选 VOD 模型未配置时明确拒绝，不回落其他 provider", async () => {
    const f = await fixture();
    vi.mocked(vod.isVodAigcConfigured).mockReturnValue(false);
    await expect(request(f, { model: "vod-gem" })).rejects.toThrow("局部选区编辑模型 vod-gem 未配置");
    expect(vod.generateImageWithVod).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each(["vod-gem", "vod-og"])("非 region 手选 %s 仍保持即梦首位，不改旧智能注释排序", async model => {
    const f = await fixture();
    const provider = vi.mocked(vod.generateImageWithVod).mockResolvedValue({ images: [{ src: dataUrl(f.edited) }] });
    await request(f, { regionSelectEdit: false, model });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider.mock.calls[0][0].model).toBe("vod-jimeng");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("非 region 的 VOD 智能注释仍直接返回生成图及配饰约束", async () => {
    const f = await fixture();
    const provider = vi.mocked(vod.generateImageWithVod).mockResolvedValue({ images: [{ src: dataUrl(f.edited) }] });
    const result = await request(f, { regionSelectEdit: false, prompt: "添加帽子和眼镜" });
    const input = provider.mock.calls[0][0];
    expect(input.prompt).toContain("棒球帽");
    expect(input.prompt).toContain("镜框左右对称");
    expect(input.negativePrompt).toContain("beanie");
    expect(await pixels(decode(result.images[0].src))).toEqual(f.editedPixels);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each([
    { model: undefined, regionSelectEdit: true, expected: "vod-jimeng" },
    { model: "vod-gem", regionSelectEdit: true, expected: "vod-gem" },
    { model: "vod-og", regionSelectEdit: true, expected: "vod-og" },
    { model: "vod-gem", regionSelectEdit: false, expected: "vod-jimeng" },
    { model: "vod-og", regionSelectEdit: false, expected: "vod-jimeng" },
  ])("provider 失败不切换候选、不补发：$model / region=$regionSelectEdit", async ({ model, regionSelectEdit, expected }) => {
    const f = await fixture();
    const provider = vi.mocked(vod.generateImageWithVod).mockRejectedValue(new Error("mock provider failure"));
    await expect(request(f, { model, regionSelectEdit })).rejects.toThrow("mock provider failure");
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider.mock.calls[0][0].model).toBe(expected);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each([undefined, "vod-gem", "vod-og"])("模型 %s 结果无变化时验收失败，不另起付费请求", async model => {
    const f = await fixture();
    const provider = vi.mocked(vod.generateImageWithVod).mockResolvedValue({ images: [{ src: dataUrl(f.source) }] });
    await expect(request(f, { model })).rejects.toThrow("没有在标记区域做出可见修改");
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider.mock.calls[0][0].model).toBe(model || "vod-jimeng");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("空选区在发 provider 请求之前拒绝", async () => {
    const f = await fixture();
    const empty = await png(Buffer.alloc(width * height * 4, 255));
    await expect(request(f, { maskSrc: dataUrl(empty) })).rejects.toThrow("蒙版没有任何可编辑区域");
    expect(vod.generateImageWithVod).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
