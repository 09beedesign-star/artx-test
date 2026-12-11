import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import axios from "axios";

vi.mock("axios", () => ({ default: { post: vi.fn() } }));
import { AIOrchestrator } from "./ai-orchestrator";
import * as images from "./image-generation";
import * as skills from "./skill-registry";
import * as text from "./text-generation";

describe("图片编排内容来源", () => {
  afterEach(() => vi.restoreAllMocks());

  it("普通生图不自动匹配技能，也不拼账号记忆", async () => {
    const supplier = vi.spyOn(images, "generateImages").mockResolvedValue({ images: [] });
    const match = vi.spyOn(skills, "matchSkill").mockResolvedValue({ id: "auto-skill", prompt: "添加未请求的文字" } as any);
    await new AIOrchestrator().run({ capability: "text_to_image", prompt: "只画一只猫", userMemory: "添加品牌LOGO" });
    expect(match).not.toHaveBeenCalled();
    expect(supplier.mock.calls[0][0].prompt).toBe("只画一只猫");
  });

  it("服务端启用引用却无图及空提示词均拒绝，不调用生成函数", async () => {
    const supplier = vi.spyOn(images, "generateImages");
    await expect(new AIOrchestrator().run({ capability: "text_to_image", prompt: "按引用生成", referencesEnabled: true })).rejects.toThrow("没有可用图片");
    await expect(new AIOrchestrator().run({ capability: "text_to_image", prompt: " " })).rejects.toThrow("需要本次提示词");
    expect(supplier).not.toHaveBeenCalled();
  });

  it("用户显式技能保留，但记忆仍不注入图片", async () => {
    const supplier = vi.spyOn(images, "generateImages").mockResolvedValue({ images: [] });
    vi.spyOn(skills, "getSkill").mockResolvedValue({ id: "explicit", prompt: "用户选择的技能约束" } as any);
    await new AIOrchestrator().run({ capability: "text_to_image", prompt: "画猫", userMemory: "添加LOGO", skillId: "explicit" });
    expect(supplier.mock.calls[0][0].prompt).toBe("能力说明：\n用户选择的技能约束\n\n画猫");
  });

  it("普通编辑也不注入记忆或自动技能", async () => {
    const supplier = vi.spyOn(images, "editImageWithPrompt").mockResolvedValue({ images: [] });
    const match = vi.spyOn(skills, "matchSkill");
    await new AIOrchestrator().run({ capability: "image_edit", imageSrc: "https://example.com/ref.png", prompt: "只改颜色", userMemory: "添加人物" });
    expect(match).not.toHaveBeenCalled();
    expect(supplier.mock.calls[0][0].prompt).toBe("只改颜色");
  });

  it.each([
    "right-ai-assistant", "bottom-global-prompt-router", "home-prompt-canvas-router",
    "image-quick-edit-prompt", "quick-edit-reference-router",
  ].flatMap(entry => [{ operation: entry }, { intent: entry }, { module: entry }]))("视觉文本规划不自动匹配技能或拼接记忆：%j", async entry => {
    const supplier = vi.spyOn(text, "generateText").mockResolvedValue({ text: "离线", model: "test" });
    const match = vi.spyOn(skills, "matchSkill").mockResolvedValue({ id: "auto", prompt: "添加未请求的标题" } as any);
    const get = vi.spyOn(skills, "getSkill");
    await new AIOrchestrator().run({ ...entry, capability: "chat", prompt: "仅按本次要求规划", userMemory: "添加品牌LOGO" });
    expect(match).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(supplier.mock.calls[0][0].prompt).toBe("仅按本次要求规划");
  });

  it.each([
    "right-ai-assistant", "bottom-global-prompt-router", "home-prompt-canvas-router",
    "image-quick-edit-prompt", "quick-edit-reference-router",
  ].flatMap(entry => [{ operation: entry }, { intent: entry }, { module: entry }]))("视觉规划保留显式技能，但不拼接记忆：%j", async entry => {
    const supplier = vi.spyOn(text, "generateText").mockResolvedValue({ text: "离线", model: "test" });
    const match = vi.spyOn(skills, "matchSkill");
    const get = vi.spyOn(skills, "getSkill").mockResolvedValue({ id: "explicit", prompt: "用户选择的技能约束" } as any);
    await new AIOrchestrator().run({ ...entry, capability: "chat", prompt: "画猫", skillId: "explicit", userMemory: "添加LOGO" });
    expect(get).toHaveBeenCalledWith("explicit");
    expect(match).not.toHaveBeenCalled();
    expect(supplier.mock.calls[0][0].prompt).toBe("能力说明：\n用户选择的技能约束\n\n画猫");
  });

  it("文本对话仍保留既有自动技能与记忆行为", async () => {
    const supplier = vi.spyOn(text, "generateText").mockResolvedValue({ text: "离线", model: "test" });
    const match = vi.spyOn(skills, "matchSkill").mockResolvedValue({ id: "auto", prompt: "文本技能" } as any);
    await new AIOrchestrator().run({ capability: "chat", prompt: "分析设计", userMemory: "文本记忆" });
    expect(match).toHaveBeenCalledTimes(1);
    expect(supplier.mock.calls[0][0].prompt).toContain("文本记忆");
  });
});

const invalidSources = [
  "blob:https://www.artxsd.com/unavailable",
  "images/reference.jpg",
  "/unknown/reference.jpg",
  "data:image/jpeg;base64,broken",
  `data:image/jpeg;base64,${Buffer.from("不是图片").toString("base64")}`,
  "http://127.0.0.1/reference.jpg",
];
const referenceLocations = ["images", "message-images", "image_url", "imageSrc", "legacy-image_url"] as const;
function referenceInput(src: string, location: typeof referenceLocations[number]) {
  if (location === "images") return { images: [{ src, title: "当前引用" }] };
  if (location === "message-images") return { messages: [{ role: "user" as const, content: "历史原话", images: [{ src, title: "消息引用" }] }] };
  if (location === "image_url") return { messages: [{ role: "user" as const, content: [
    { type: "text" as const, text: "历史原话" },
    { type: "image_url" as const, image_url: { url: src } },
  ] }] };
  if (location === "imageSrc") return { imageSrc: src };
  return { image_url: src };
}

describe("严格视觉规划的计费前引用屏障", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: "离线规划" } }] }), { status: 200 })));
    vi.stubEnv("AI_TEXT_API_KEY_OVERRIDE", "offline-test");
    vi.stubEnv("AI_TEXT_API_KEY", "offline-test");
    vi.stubEnv("AI_TEXT_BASE_URL", "https://provider.example");
    vi.mocked(axios.post).mockClear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each(invalidSources.flatMap(src => referenceLocations.map(location => ({ src, location }))))("快捷引用坏图在 generateText 前失败，不降级生图：%j", async ({ src, location }) => {
    const textSupplier = vi.spyOn(text, "generateText").mockResolvedValue({ text: "不能到这里", model: "test" });
    const generate = vi.spyOn(images, "generateImages").mockResolvedValue({ images: [] });
    const edit = vi.spyOn(images, "editImageWithPrompt").mockResolvedValue({ images: [] });
    await expect(new AIOrchestrator().run({
      capability: "chat", operation: "quick-edit-reference-router", prompt: "仅按这张引用修改",
      ...referenceInput(src, location),
    })).rejects.toThrow();
    expect(textSupplier).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it.each(invalidSources.slice(0, 4).flatMap(src => referenceLocations.slice(0, 3).map(location => ({ src, location }))))("真实文本实现同样没有供应商调用：%j", async ({ src, location }) => {
    const generateText = vi.spyOn(text, "generateText");
    await expect(new AIOrchestrator().run({
      capability: "chat", module: "quick-edit-reference-router", prompt: "仅按引用规划",
      ...referenceInput(src, location),
    } as Parameters<AIOrchestrator["run"]>[0])).rejects.toThrow();
    expect(generateText).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it("有效JPEG全部位置原字节进入真实文本供应商，外站不提前下载", async () => {
    const bytes = await sharp({ create: { width: 3, height: 2, channels: 3, background: "red" } }).jpeg().toBuffer();
    const src = `data:image/jpeg;base64,${bytes.toString("base64")}`;
    const external = "https://external.example/original.jpg?token=unchanged";
    const generateText = vi.spyOn(text, "generateText");
    const generate = vi.spyOn(images, "generateImages").mockResolvedValue({ images: [] });
    const result = await new AIOrchestrator().run({
      capability: "chat", operation: "quick-edit-reference-router", prompt: "本次要求保持原样",
      images: [{ src, title: "顶层原图" }, { src: external }],
      messages: [{ role: "user", content: [{ type: "text", text: "消息原话" }, { type: "image_url", image_url: { url: src } }], images: [{ src, title: "历史原图" }] }],
    });
    expect(result.text).toBe("离线规划");
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(generateText.mock.calls[0][0].images).toEqual([{ src, title: "顶层原图" }, { src: external }]);
    expect(generateText.mock.calls[0][0].messages?.[0]).toEqual({ role: "user", content: [{ type: "text", text: "消息原话" }, { type: "image_url", image_url: { url: src } }], images: [{ src, title: "历史原图" }] });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe("https://provider.example/v1/chat/completions");
    const body = JSON.parse(String(init?.body));
    const transmitted = body.messages.flatMap((message: { content: unknown }) => Array.isArray(message.content) ? message.content : []).filter((part: { type: string }) => part.type === "image_url").map((part: { image_url: { url: string } }) => part.image_url.url);
    expect(transmitted.filter((value: string) => value === src)).toHaveLength(3);
    expect(transmitted).toContain(external);
    for (const value of transmitted.filter((value: string) => value.startsWith("data:"))) expect(Buffer.from(value.split(",")[1], "base64")).toEqual(bytes);
    expect(generate).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it("可信本地JPEG一次读取准备后原字节传入文本函数", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "artx-visual-planning-"));
    try {
      await fs.mkdir(path.join(root, "images"));
      const bytes = await sharp({ create: { width: 3, height: 2, channels: 3, background: "blue" } }).jpeg().toBuffer();
      await fs.writeFile(path.join(root, "images", "source.jpg"), bytes);
      vi.stubEnv("ARTX_UPLOADS_DIR", root);
      const supplier = vi.spyOn(text, "generateText").mockResolvedValue({ text: "离线", model: "test" });
      await new AIOrchestrator().run({ capability: "chat", operation: "quick-edit-reference-router", prompt: "保留原图", images: [{ src: "/uploads/images/source.jpg" }] });
      expect(supplier.mock.calls[0][0].images?.[0].src).toBe(`data:image/jpeg;base64,${bytes.toString("base64")}`);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("有效引用之后出现坏消息引用时整批失败，不发送已准备的子集", async () => {
    const supplier = vi.spyOn(text, "generateText").mockResolvedValue({ text: "不能到这里", model: "test" });
    await expect(new AIOrchestrator().run({ capability: "chat", operation: "quick-edit-reference-router", prompt: "全部引用", images: [{ src: "https://external.example/valid.jpg" }], messages: [{ role: "user", content: "历史原话", images: [{ src: "blob:missing" }] }] })).rejects.toThrow();
    expect(supplier).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("普通文本不启用严格屏障，保留既有附件和隐式上下文兼容", async () => {
    const supplier = vi.spyOn(text, "generateText").mockResolvedValue({ text: "离线", model: "test" });
    const match = vi.spyOn(skills, "matchSkill").mockResolvedValue({ id: "auto", prompt: "普通文本技能" } as any);
    await new AIOrchestrator().run({ capability: "chat", prompt: "普通对话", userMemory: "普通文本记忆", images: [{ src: "blob:legacy" }] });
    expect(match).toHaveBeenCalledTimes(1);
    expect(supplier.mock.calls[0][0].images).toEqual([{ src: "blob:legacy" }]);
    expect(supplier.mock.calls[0][0].prompt).toContain("普通文本记忆");
    expect(fetch).not.toHaveBeenCalled();
  });
});
