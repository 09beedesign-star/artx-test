import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import axios from "axios";

vi.mock("axios", () => ({ default: { post: vi.fn() } }));
import { AIOrchestrator } from "./ai-orchestrator";
import * as images from "./image-generation";
import * as skills from "./skill-registry";
import * as text from "./text-generation";
import { inferCreativeIntentDecision } from "../client/src/lib/ai-intent";
import { prepareAssistantBatchPlan } from "../client/src/lib/assistant-image-request";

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

describe("视觉规划JSON输出契约（真实编排和文本实现）", () => {
  const operations = [
    "right-ai-assistant", "bottom-global-prompt-router", "home-prompt-canvas-router",
    "image-quick-edit-prompt", "quick-edit-reference-router",
    "right-skill-reference-router", "bottom-skill-reference-router",
  ];
  const valid = JSON.stringify({ mode: "image", reply: '保留文字"白兔"与蓝围巾', batchPlan: {
    variants: Array.from({ length: 9 }, (_, index) => ({ variantId: index + 1,
      designDescription: `白兔蓝围巾方案${index + 1}`, distinction: `方案${index + 1}` })),
  } });
  // 来自 rabbit-repaired-real-once.json 的 text.provider.response.choices[0].message.content，完整保留错误正文。
  const realFailureBytes = readFileSync(new URL("./rabbit-invalid-planning.fixture.json", import.meta.url));
  const realFailure = realFailureBytes.toString("utf8");
  let calls: Array<Record<string, any>>;
  let responses: Array<Record<string, any>>;
  function supplier(content: unknown, options: { finishReason?: string | null } = { finishReason: "stop" }) {
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)));
      const body = JSON.stringify({ choices: [{ message: { content: calls.length === 1 ? content : valid },
        ...(options.finishReason === undefined ? {} : { finish_reason: options.finishReason }) }] });
      responses.push(JSON.parse(body));
      return new Response(body, { status: 200 });
    }));
  }
  beforeEach(() => {
    calls = [];
    responses = [];
    vi.stubEnv("AI_TEXT_API_KEY_OVERRIDE", "offline-test");
    vi.stubEnv("AI_TEXT_API_KEY", "offline-test");
    vi.stubEnv("AI_DEEPSEEK_API_KEY", "offline-test-ds");
    vi.stubEnv("AI_TEXT_BASE_URL", "https://provider.example");
    vi.spyOn(skills, "matchSkill").mockResolvedValue(undefined);
    vi.mocked(axios.post).mockClear();
    supplier(valid);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it.each(operations.flatMap(operation => ["operation", "intent", "module"].map(key => ({ [key]: operation }))))("规划入口精确接线：%j", async entry => {
    const result = await new AIOrchestrator().run({ capability: "chat", ...entry, prompt: "按刚才要求分三张" });
    expect(result.text).toBe(valid);
    expect(calls).toHaveLength(1);
    expect(calls[0].temperature).toBe(0);
    expect(calls[0].messages.some((message: any) => message.role === "system" && message.content.includes("严格JSON对象") && message.content.includes('\\"'))).toBe(true);
    expect(calls[0]).not.toHaveProperty("response_format");
    expect(calls[0]).not.toHaveProperty("outputContract");
  });

  it.each(operations)("%s真实编排规划超时仅一次文本、零图片调用", async operation => {
    vi.useFakeTimers();
    try {
      vi.stubEnv("AI_TEXT_CANDIDATE_TIMEOUT_MS", "40");
      const generate = vi.spyOn(images, "generateImages");
      const edit = vi.spyOn(images, "editImageWithPrompt");
      const signals: Array<AbortSignal | null | undefined> = [];
      vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
        calls.push(JSON.parse(String(init?.body)));
        signals.push(init?.signal);
        return new Promise<Response>(() => {});
      }));
      const pending = new AIOrchestrator().run({ capability: "chat", operation, prompt: "根据参考图规划" }).catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(40);
      expect(String(await pending)).toContain("视觉理解/规划等待超时");
      expect(calls).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(500_000);
      expect(calls).toHaveLength(1);
      expect(generate).not.toHaveBeenCalled();
      expect(edit).not.toHaveBeenCalled();
      expect(axios.post).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([realFailure, "```json\n{}\n```", '说明：{"mode":"image"}', '[]', 'null', '"正文"', '1', '{} trailing', '', '   ', { mode: "image" }])("非法规划停止且不fallback：%j", async content => {
    supplier(content);
    const generate = vi.spyOn(images, "generateImages");
    const edit = vi.spyOn(images, "editImageWithPrompt");
    await expect(new AIOrchestrator().run({ capability: "chat", operation: "right-ai-assistant", prompt: "按刚才要求分三张" })).rejects.toThrow("视觉规划未返回完整有效的JSON对象");
    expect(calls).toHaveLength(1);
    expect(generate).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  it.each(["length", "content_filter", "tool_calls", "unknown-reason"]) ("非正常完成%s即使JSON合法也停止", async reason => {
    supplier(valid, { finishReason: reason });
    await expect(new AIOrchestrator().run({ capability: "chat", operation: "right-ai-assistant", prompt: "按刚才要求" })).rejects.toThrow("视觉规划未返回完整有效的JSON对象");
    expect(calls).toHaveLength(1);
  });

  it.each([
    { choices: [{ message: { content: "" }, finish_reason: "stop" }], output_text: valid },
    { choices: [{ message: { content: false }, finish_reason: "stop" }], output_text: valid },
    { choices: [{ message: { content: 0 }, finish_reason: "stop" }], output_text: valid },
    { choices: [], output_text: valid },
    { choices: [{ message: {} }], output_text: valid },
    { error: { message: "provider failure" }, output_text: valid },
    { error: { message: "provider failure" }, choices: [{ message: { content: valid } }] },
  ])("异常响应信封不得被output_text掩盖：%j", async envelope => {
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(envelope), { status: 200 });
    }));
    await expect(new AIOrchestrator().run({ capability: "chat", operation: "right-ai-assistant", prompt: "规划" })).rejects.toThrow("视觉规划未返回完整有效的JSON对象");
    expect(calls).toHaveLength(1);
  });

  it("仅无choices协议时兼容output_text合法对象", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ output_text: valid }), { status: 200 });
    }));
    await expect(new AIOrchestrator().run({ capability: "chat", operation: "right-ai-assistant", prompt: "规划" })).resolves.toMatchObject({ text: valid });
    expect(calls).toHaveLength(1);
  });

  it("缺少finish_reason时兼容合法对象，不自行伪造成功原因", async () => {
    supplier(valid, {});
    await expect(new AIOrchestrator().run({ capability: "chat", operation: "right-ai-assistant", prompt: "规划" })).resolves.toMatchObject({ text: valid });
    expect(calls).toHaveLength(1);
    expect(responses[0].choices[0]).not.toHaveProperty("finish_reason");
  });

  it("finish_reason为null时兼容合法对象，不替换为stop", async () => {
    supplier(valid, { finishReason: null });
    await expect(new AIOrchestrator().run({ capability: "chat", operation: "right-ai-assistant", prompt: "规划" })).resolves.toMatchObject({ text: valid });
    expect(calls).toHaveLength(1);
    expect(responses[0].choices[0]).toHaveProperty("finish_reason", null);
  });

  it("完整真实失败夹具的SHA256与源证据正文一致，且未修补非法JSON", () => {
    // 固定摘要来自源证据中该正文的UTF-8字节，测试不依赖仓库外证据文件。
    expect(realFailureBytes).toHaveLength(4230);
    expect(createHash("sha256").update(realFailureBytes).digest("hex")).toBe("af4cfde5ef48d5702abe7d908b40be099ae3b2771e23cda479987071a5e845fb");
    expect(() => JSON.parse(realFailure)).toThrow(SyntaxError);
  });

  it("合法转义九方案原样返回，现有客户端解析和整批校验可直接消费", async () => {
    const variants = ["纯白", "粉色渐变", "深蓝", "草地", "雪景", "木质室内", "水彩", "霓虹夜景", "水墨"].map((background, index) => ({
      variantId: index + 1,
      designDescription: `${background}背景，白兔佩戴蓝围巾，保留文字"白兔"\n路径C:\\rabbit\\design`,
      distinction: `${background}背景与对应画面表现`,
    }));
    const planning = {
      mode: "image", reply: '保留文字"白兔"\n九方案分三张',
      imagePrompt: '白兔佩戴蓝围巾，保留文字"白兔"\n路径C:\\rabbit\\design',
      batchPlan: { variants },
    };
    const content = JSON.stringify(planning, null, 2);
    supplier(content);
    const result = await new AIOrchestrator().run({ capability: "chat", operation: "right-ai-assistant", prompt: "按刚才要求分三张" });
    expect(result.text).toBe(content);
    expect(Buffer.from(result.text!, "utf8")).toEqual(Buffer.from(content, "utf8"));
    expect(JSON.parse(result.text!)).toEqual(planning);
    const slots = [[1, 2, 3], [4, 5, 6], [7, 8, 9]];
    const decision = inferCreativeIntentDecision(result.text!, "按刚才要求分三张", {
      requireModelImagePrompt: true, batchRequirement: { totalVariants: 9, slots },
    });
    expect(decision.mode).toBe("image");
    expect(decision.modelImagePromptValidated).toBe(true);
    expect(decision.imagePrompt).toBe(planning.imagePrompt);
    expect(decision.batchPlan).toEqual(planning.batchPlan);
    expect(prepareAssistantBatchPlan({ totalVariants: 9, slots: slots.map(variantIds => ({ variantIds })) }, decision)).toEqual(planning.batchPlan);
    expect(calls).toHaveLength(1);
    expect(axios.post).not.toHaveBeenCalled();
  });

  it("格式失败错误不泄漏供应商原始正文或其片段", async () => {
    supplier(realFailure);
    const error = await new AIOrchestrator().run({ capability: "chat", operation: "right-ai-assistant", prompt: "按刚才要求分三张" }).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("视觉规划未返回完整有效的JSON对象，已停止；未自动修补或重试，请重新发起。");
    const exposed = [String(error), error.stack, JSON.stringify(error)].join("\n");
    expect(exposed).not.toContain(realFailure);
    expect(exposed).not.toContain("正在生成9个方案");
    expect(exposed).not.toContain("Three design panels");
    expect(exposed).not.toContain("白兔");
    expect(error).not.toHaveProperty("cause");
    expect(calls).toHaveLength(1);
    expect(axios.post).not.toHaveBeenCalled();
  });

  it("历史messages存在时独立格式约束仍下发，原话及图字节不变", async () => {
    const bytes = await sharp({ create: { width: 3, height: 2, channels: 3, background: "white" } }).jpeg().toBuffer();
    const src = `data:image/jpeg;base64,${bytes.toString("base64")}`;
    const messages = [{ role: "user" as const, content: '保留白兔主体和文字“白兔”，9方案分3张1920×1080', images: [{ src }] },
      { role: "user" as const, content: "加上蓝围巾，其他不变" }, { role: "user" as const, content: "按刚才要求分三张" }];
    const snapshot = structuredClone(messages);
    await new AIOrchestrator().run({ capability: "chat", operation: "right-ai-assistant", prompt: "输出规划", messages, images: [{ src }] });
    const sent = calls[0].messages;
    expect(sent.some((message: any) => message.role === "system" && message.content.includes("严格JSON对象"))).toBe(true);
    expect(sent.slice(-2)).toEqual(messages.slice(-2));
    const parts = sent.flatMap((message: any) => Array.isArray(message.content) ? message.content : []);
    expect(parts.filter((part: any) => part.type === "image_url").map((part: any) => part.image_url.url)).toEqual([src, src]);
    expect(parts).toContainEqual({ type: "text", text: messages[0].content });
    expect(messages).toEqual(snapshot);
  });

  it.each(["right-ai-assistant-chat", "bottom-global-prompt-chat", "home-prompt-chat", "model3d-view-render-prompt", "unknown-router"])("普通文本入口%s不强制JSON", async operation => {
    supplier("普通文字，不是JSON");
    await expect(new AIOrchestrator().run({ capability: "chat", operation, prompt: "分析版式" })).resolves.toMatchObject({ text: "普通文字，不是JSON" });
    expect(calls).toHaveLength(1);
    expect(calls[0].temperature).toBe(0.7);
    expect(calls[0].messages.some((message: any) => message.role === "system" && message.content.includes("严格JSON对象"))).toBe(false);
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
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '{"mode":"text","reply":"离线规划"}' } }] }), { status: 200 })));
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
    expect(result.text).toBe('{"mode":"text","reply":"离线规划"}');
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
