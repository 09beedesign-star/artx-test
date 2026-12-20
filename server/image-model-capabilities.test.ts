import { describe, expect, it } from "vitest";
import {
  getImageModelCapabilities,
  isCapabilityAvailable,
  listImageModelCapabilities,
  summarizeImageModelCapabilities,
} from "../shared/image-model-capabilities";

describe("NanoBanana 3.0 capability contract", () => {
  it("exposes one registered capability record with the verified VOD boundary", () => {
    const capabilities = getImageModelCapabilities("vod-nano-banana-3");

    expect(capabilities).toBeDefined();
    expect(listImageModelCapabilities()).toEqual([capabilities]);
    expect(capabilities).toMatchObject({
      modelId: "vod-nano-banana-3",
      displayName: "NanoBanana 3.0",
      maxReferenceImages: 14,
      nativeResolutions: ["1K", "2K", "4K"],
    });
    expect(capabilities?.textToImage.support).toBe("native");
    expect(capabilities?.imageToImage.support).toBe("native");
    expect(capabilities?.referenceImages.support).toBe("native");
    expect(capabilities?.maskEdit.support).toBe("app-composed");
    expect(capabilities?.backgroundRemoval.support).toBe("app-composed");
    expect(capabilities?.transparentBackground.support).toBe("prompt-only");
    expect(capabilities?.layeredSvg.support).toBe("unsupported");
    expect(capabilities?.realtimeAdjustments.support).toBe("unsupported");
  });

  it("treats only executable, prompt-assisted, or ArtX-composed capabilities as available", () => {
    const capabilities = getImageModelCapabilities("vod-nano-banana-3")!;

    expect(isCapabilityAvailable(capabilities.textToImage)).toBe(true);
    expect(isCapabilityAvailable(capabilities.maskEdit)).toBe(true);
    expect(isCapabilityAvailable(capabilities.transparentBackground)).toBe(true);
    expect(isCapabilityAvailable(capabilities.occlusionCompletion)).toBe(false);
    expect(isCapabilityAvailable(capabilities.layeredSvg)).toBe(false);
    expect(isCapabilityAvailable(capabilities.realtimeAdjustments)).toBe(false);
  });

  it("summarizes all relevant capability classes without hiding unsupported boundaries", () => {
    const summary = summarizeImageModelCapabilities(
      getImageModelCapabilities("vod-nano-banana-3")!,
    );

    expect(summary).toContain("已验证：文生图/图生图/多参考图");
    expect(summary).toContain("组合：蒙版局部编辑/对象级编辑/抠图");
    expect(summary).toContain("尝试：透明背景尝试");
    expect(summary).toContain("不可用：分层 SVG/实时图片调整");
  });
});
