import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { buildFrameGenerationPrompt, normalizeFrameGenerationTarget, resolveFrameGenerationRatio } from "../shared/canvas-frame-generation";
import { generateImages } from "./image-generation";
import * as vod from "./tencent-vod-aigc";

const target = { frameId: "frame-1", width: 100, height: 50 };

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("测试禁止访问真实上游")));
  vi.spyOn(vod, "isVodAigcConfigured").mockReturnValue(true);
  vi.spyOn(vod, "generateImageWithVod").mockRejectedValue(new Error("测试未设置 VOD 响应"));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("frame 共享合同", () => {
  it("缺省不启用，合法尺寸整数化且不修改输入", () => {
    expect(normalizeFrameGenerationTarget(undefined)).toBeUndefined();
    const input = { frameId: " frame-1 ", width: 99.6, height: 50.4 };
    expect(normalizeFrameGenerationTarget(input)).toEqual(target);
    expect(input.width).toBe(99.6);
    expect(normalizeFrameGenerationTarget({ ...target, width: 8192, height: 4096 })).toEqual({ ...target, width: 8192, height: 4096 });
  });
  it.each([null, false, [], "", {}, { ...target, frameId: " " }, { ...target, width: "100" },
    { ...target, width: NaN }, { ...target, height: Infinity }, { ...target, width: 0 },
    { ...target, width: -1 }, { ...target, width: 0.1 }, { ...target, width: 8193 },
    { ...target, width: 8192, height: 4097 }])("非法有值必须抛错而非回退或缩放：%j", value => {
    expect(() => normalizeFrameGenerationTarget(value)).toThrow(/frameTarget/);
  });
  it("比例取最近合法档位，横竖对称且不改 frame 精确尺寸", () => {
    expect(resolveFrameGenerationRatio({ ...target, width: 1000, height: 1000 })).toBe("1:1");
    expect(resolveFrameGenerationRatio({ ...target, width: 1237, height: 1653 })).toBe("3:4");
    expect(resolveFrameGenerationRatio({ ...target, width: 1653, height: 1237 })).toBe("4:3");
    expect(resolveFrameGenerationRatio({ ...target, width: 8000, height: 100 })).toBe("21:9");
  });
  it("提示词保留原文并在最后明确快照尺寸优先、完整构图和安全边距", () => {
    const prompt = buildFrameGenerationPrompt("画海报，4K、9:16", target);
    expect(prompt).toContain("画海报，4K、9:16");
    expect(prompt).toContain("宽 100 像素，高 50 像素");
    expect(prompt).toContain("此尺寸优先");
    expect(prompt).toContain("全部主体、标题、文字和标识");
    expect(prompt).toContain("安全边距");
    expect(prompt).toContain("禁止铺满裁切");
  });
});

async function coloredEdges() {
  const raw = Buffer.alloc(40 * 40 * 3, 100);
  for (let y = 0; y < 40; y++) {
    for (let x = 0; x < 40; x++) {
      if (x < 4 || x >= 36 || y < 4 || y >= 36) {
        const offset = (y * 40 + x) * 3;
        raw[offset] = 255; raw[offset + 1] = 0; raw[offset + 2] = 0;
      }
    }
  }
  return sharp(raw, { raw: { width: 40, height: 40, channels: 3 } }).png().toBuffer();
}

async function expectContained(src: string, width = 100, height = 50) {
  const buffer = Buffer.from(src.split(",")[1], "base64");
  expect(await sharp(buffer).metadata()).toMatchObject({ width, height, format: "png" });
  if (width !== 100 || height !== 50) return;
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const pixel = (x: number, y: number) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)];
  expect(pixel(0, 25)[3]).toBe(0);
  expect(pixel(99, 25)[3]).toBe(0);
  for (const [x, y] of [[25, 25], [74, 25], [50, 0], [50, 49]]) {
    const [r, g, b, a] = pixel(x, y);
    expect(r).toBeGreaterThan(240);
    expect(g).toBeLessThan(15);
    expect(b).toBeLessThan(15);
    expect(a).toBe(255);
  }
}

describe("frame 后端真实像素输出（上游全部 mock）", () => {
  it("VOD 出口 frame 优先于提示词尺寸、ratio、画幅锁和高清最小边，完整保留四边", async () => {
    const png = await coloredEdges();
    vi.mocked(vod.generateImageWithVod).mockResolvedValue({ taskId: "vod-frame", images: [{ src: `data:image/png;base64,${png.toString("base64")}`, width: 999, height: 999 }] });
    const input = { prompt: "海报 4K 9:16", model: "vod-og26-medium", frameTarget: target, ratio: "9:16", targetWidth: 4096, targetHeight: 4096, aspectLockWidth: 1, aspectLockHeight: 9 };
    const out = await generateImages(input);
    expect(out.providerTaskId).toBe("vod-frame");
    expect(out.images[0]).toMatchObject({ width: 100, height: 50 });
    await expectContained(out.images[0].src);
    expect(vod.generateImageWithVod).toHaveBeenCalledWith(expect.objectContaining({ aspectRatio: "16:9", resolution: "1K", enhancePrompt: false, prompt: expect.stringContaining("宽 100 像素，高 50 像素") }));
    expect(input.targetWidth).toBe(4096);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("auto 上游失败必须原样失败关闭，不重复创建 frame 图片", async () => {
    vi.mocked(vod.generateImageWithVod).mockRejectedValueOnce(new Error("mock gateway failure"));
    await expect(generateImages({ prompt: "完整构图", model: "auto", frameTarget: target }))
      .rejects.toThrow("mock gateway failure");
    expect(vod.generateImageWithVod).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("中转出口及缺图补张同样 contain，补张不丢 frameTarget", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "mock-key");
    const png = await coloredEdges();
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }), { headers: { "content-type": "application/json" } }));
    const out = await generateImages({ prompt: "完整海报", model: "frame-test-image", count: 2, frameTarget: target });
    expect(out.images).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const image of out.images) await expectContained(image.src);
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string);
    expect(body.prompt).toContain("宽 100 像素，高 50 像素");
    expect(body.size).toBe("1536x1024");
  });
  it("大 frame 按精确快照选择上游分辨率而非高清最小边放大", async () => {
    const png = await coloredEdges();
    vi.mocked(vod.generateImageWithVod).mockResolvedValue({ images: [{ src: `data:image/png;base64,${png.toString("base64")}` }] });
    const out = await generateImages({ prompt: "海报", model: "vod-og26-medium", frameTarget: { ...target, width: 2200, height: 2200 } });
    await expectContained(out.images[0].src, 2200, 2200);
    expect(vod.generateImageWithVod).toHaveBeenCalledWith(expect.objectContaining({ resolution: "4K" }));
  });
  it.each(["svg", "gif"] as const)("frame 显式 %s 请求在调用上游前拒绝", async deliverable => {
    await expect(generateImages({ prompt: "海报", frameTarget: target, deliverable })).rejects.toThrow("不支持 SVG/GIF");
    expect(vod.generateImageWithVod).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(["导出 SVG", "生成 GIF"])("frame 提示词交付物意图 %s 在调用上游前拒绝", async prompt => {
    await expect(generateImages({ prompt, frameTarget: target })).rejects.toThrow("不支持 SVG/GIF");
    expect(vod.generateImageWithVod).not.toHaveBeenCalled();
  });
  it.each(["svg", "gif"])("上游意外返回 %s 不得被静默栅格化或压成单帧", async format => {
    const buffer = format === "svg" ? Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="red"/></svg>') : await sharp(await coloredEdges()).gif().toBuffer();
    vi.mocked(vod.generateImageWithVod).mockResolvedValue({ images: [{ src: `data:image/${format};base64,${buffer.toString("base64")}` }] });
    await expect(generateImages({ prompt: "海报", model: "vod-og26-medium", frameTarget: target })).rejects.toThrow("不支持 SVG/GIF");
  });
  it("直接后端调用不能绕过非法 frameTarget 校验", async () => {
    await expect(generateImages({ prompt: "海报", frameTarget: { ...target, width: 9000 } })).rejects.toThrow("尺寸超限");
    expect(vod.generateImageWithVod).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    [undefined, undefined, false],
    [false, undefined, false],
    [true, undefined, true],
    [true, target, false],
  ] as const)("增强请求 %s、frame %j 实际为 %s", async (enhancePrompt, frameTarget, expected) => {
    const src = `data:image/png;base64,${(await coloredEdges()).toString("base64")}`;
    vi.mocked(vod.generateImageWithVod).mockResolvedValue({ images: [{ src, width: 40, height: 40 }] });
    await generateImages({ prompt: "海报", model: "vod-og26-medium", enhancePrompt, frameTarget });
    expect(vod.generateImageWithVod).toHaveBeenCalledWith(expect.objectContaining({ enhancePrompt: expected }));
    expect(fetch).not.toHaveBeenCalled();
  });
  it("普通生成不重编码、不改变上游尺寸或提示词增强默认值", async () => {
    const src = `data:image/png;base64,${(await coloredEdges()).toString("base64")}`;
    vi.mocked(vod.generateImageWithVod).mockResolvedValue({ images: [{ src, width: 40, height: 40 }] });
    const out = await generateImages({ prompt: "海报", model: "vod-og26-medium", ratio: "3:4" });
    expect(out.images).toEqual([{ src, width: 40, height: 40 }]);
    expect(vod.generateImageWithVod).toHaveBeenCalledWith(expect.objectContaining({ aspectRatio: "3:4", resolution: "1K", enhancePrompt: false, prompt: "海报" }));
  });
});
