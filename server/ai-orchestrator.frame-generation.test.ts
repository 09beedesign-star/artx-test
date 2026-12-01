import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AIOrchestrator } from "./ai-orchestrator";
import * as imageGeneration from "./image-generation";
import * as skills from "./skill-registry";

beforeEach(() => {
  vi.spyOn(skills, "matchSkill").mockResolvedValue(undefined);
  vi.spyOn(imageGeneration, "generateImages").mockResolvedValue({ images: [], providerTaskId: "frame-provider" });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("测试禁止调用真实上游")));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("orchestrator frameTarget 透传", () => {
  it("frame 快照覆盖外部 target 和 ratio，并保留 providerTaskId", async () => {
    const frameTarget = { frameId: "f1", width: 100.2, height: 50.1 };
    const result = await new AIOrchestrator().run({ capability: "text_to_image", prompt: "海报 4K", ratio: "9:16", targetWidth: 4096, targetHeight: 4096, frameTarget });
    expect(imageGeneration.generateImages).toHaveBeenCalledWith(expect.objectContaining({ frameTarget: { frameId: "f1", width: 100, height: 50 }, ratio: "16:9", targetWidth: 100, targetHeight: 50 }));
    expect(result.providerTaskId).toBe("frame-provider");
    expect(frameTarget.width).toBe(100.2);
  });
  it("交付物字段不能在 orchestrator 丢失，留给后端显式拒绝 frame SVG/GIF", async () => {
    await new AIOrchestrator().run({ capability: "text_to_image", prompt: "海报", frameTarget: { frameId: "f1", width: 100, height: 50 }, deliverable: "gif" });
    expect(imageGeneration.generateImages).toHaveBeenCalledWith(expect.objectContaining({ deliverable: "gif" }));
  });
  it("非法目标在任何生成前拒绝", async () => {
    await expect(new AIOrchestrator().run({ capability: "text_to_image", prompt: "海报", frameTarget: { frameId: "f", width: 9000, height: 100 } })).rejects.toThrow("尺寸超限");
    expect(imageGeneration.generateImages).not.toHaveBeenCalled();
  });
  it("不支持的 capability 不能静默丢掉 frameTarget", async () => {
    await expect(new AIOrchestrator().run({ capability: "image_edit", prompt: "改图", frameTarget: { frameId: "f", width: 100, height: 100 } })).rejects.toThrow("仅支持普通生图");
    expect(imageGeneration.generateImages).not.toHaveBeenCalled();
  });
  it("普通生成尺寸和比例保持原样", async () => {
    await new AIOrchestrator().run({ capability: "text_to_image", prompt: "海报", ratio: "3:4", targetWidth: 2000, targetHeight: 3000 });
    expect(imageGeneration.generateImages).toHaveBeenCalledWith(expect.objectContaining({ frameTarget: undefined, ratio: "3:4", targetWidth: 2000, targetHeight: 3000 }));
  });
});
