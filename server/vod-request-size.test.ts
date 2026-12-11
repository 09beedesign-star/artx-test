import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import axios from "axios";
import {
  __testValidateFileInfosToLimit,
  __testVodRequestLimits,
  createVodImageTask,
  createVodImageExpandTask,
} from "./tencent-vod-aigc";

vi.mock("axios", () => ({ default: { post: vi.fn() } }));

async function transparentPngBase64() {
  return (await sharp({
    create: { width: 2, height: 2, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.25 } },
  }).png().toBuffer()).toString("base64");
}

// PNG 的辅助文本块使字节量越过阈值；图像本身仍可完整解码，避免昂贵的噪声大图夹具。
async function oversizedPngDataUrl() {
  const bytes = await sharp({
    create: { width: 2, height: 2, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.25 } },
  }).withMetadata({ exif: { IFD0: { ImageDescription: "x".repeat(7 * 1024 * 1024) } } }).png().toBuffer();
  const dataUrl = `data:image/png;base64,${bytes.toString("base64")}`;
  expect(dataUrl.length).toBeGreaterThan(__testVodRequestLimits.targetBytes);
  return dataUrl;
}

describe("VOD 原始参考图请求体上限", () => {
  beforeEach(() => {
    vi.stubEnv("TENCENT_VOD_SID", "offline-test");
    vi.stubEnv("TENCENT_VOD_SKEY", "offline-test");
    vi.stubEnv("TENCENT_VOD_SUB_APP_ID", "1");
    vi.mocked(axios.post).mockReset();
    vi.mocked(axios.post).mockResolvedValue({ data: { Response: { TaskId: "offline-task" } }, headers: {} });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("原图和蒙版保持同一份引用及原始透明字节", async () => {
    const base64 = await transparentPngBase64();
    const list = [
      { Type: "Base64" as const, Base64: base64 },
      { Type: "Base64" as const, Base64: base64, ReferenceType: "mask" },
      { Type: "Url" as const, Url: "https://example.com/a.png" },
    ];
    const out = __testValidateFileInfosToLimit(list);
    expect(out).toBe(list);
    expect(out[0].Base64).toBe(base64);
    expect(out[1].Base64).toBe(base64);
    expect((await sharp(Buffer.from(out[0].Base64!, "base64")).metadata()).hasAlpha).toBe(true);
  });

  it("恰好达到参考图预算时仍原样返回", () => {
    const list = [{ Type: "Base64" as const, Base64: "A".repeat(__testVodRequestLimits.targetBytes) }];
    expect(__testValidateFileInfosToLimit(list)).toBe(list);
  });

  it("超过预算直接拒绝，不压缩也不修改输入", () => {
    const original = "A".repeat(__testVodRequestLimits.targetBytes + 1);
    const list = [{ Type: "Base64" as const, Base64: original }];
    expect(() => __testValidateFileInfosToLimit(list)).toThrow("不会自动压缩");
    expect(list[0].Base64).toBe(original);
  });

  it("累加所有参考图和蒙版体积，不逐张单独放行", () => {
    const base64 = "A".repeat(Math.floor(__testVodRequestLimits.targetBytes / 2) + 1);
    expect(() => __testValidateFileInfosToLimit([
      { Type: "Base64", Base64: base64 },
      { Type: "Base64", Base64: base64, ReferenceType: "mask" },
    ])).toThrow("超过可用请求体上限");
  });

  it("普通生成超限在创建付费任务前拒绝", async () => {
    const imageUrl = await oversizedPngDataUrl();
    await expect(createVodImageTask({ prompt: "保留原始引用", model: "vod-og", imageUrl })).rejects.toThrow("不会自动压缩");
    expect(axios.post).not.toHaveBeenCalled();
  });

  it("扩图超限也在创建付费任务前拒绝", async () => {
    const imageUrl = await oversizedPngDataUrl();
    await expect(createVodImageExpandTask({ prompt: "扩展背景", imageUrl, up: 0.1, down: 0.1, left: 0.1, right: 0.1 })).rejects.toThrow("不会自动压缩");
    expect(axios.post).not.toHaveBeenCalled();
  });

  it("扩图请求仍保留原始透明PNG字节", async () => {
    const base64 = await transparentPngBase64();
    await createVodImageExpandTask({ prompt: "扩展背景", imageUrl: `data:image/png;base64,${base64}`, up: 0.1, down: 0.1, left: 0.1, right: 0.1 });
    const payload = JSON.parse(vi.mocked(axios.post).mock.calls[0][1] as string);
    expect(payload.FileInfos).toEqual([{ Type: "Base64", Base64: base64 }]);
  });
});
