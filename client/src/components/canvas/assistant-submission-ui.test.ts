import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { Node } from "@xyflow/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveOutputSizeFromPromptAndSelector } from "@shared/prompt-size-intent";
import { resolveImageRatio } from "@shared/image-ratios";
import { buildAssistantImagePrompt, buildAssistantImageSlotPrompt, prepareAssistantCategoryPrompts, shouldEditAssistantReferences, assistantBatchRequirement, prepareAssistantBatchPlan, buildAssistantTextBoundary } from "@/lib/assistant-image-request";
import {
  ASSISTANT_PREPARATION_EVENT, beginAssistantPreparation, updateAssistantPreparationNodes,
  resolveAssistantPreparation, planAssistantPreparationOutputs, resolveAssistantConversationExecution,
  buildAssistantVisualRequirementContext, mergeAssistantPreparationNodes, type AssistantPreparationEvent,
} from "./assistant-submission-ui";

// 所有外部请求均由 harness 注入；意外联网必须立即失败。
beforeEach(() => vi.stubGlobal("fetch", vi.fn(() => { throw new Error("离线测试禁止联网"); })));
afterEach(() => vi.unstubAllGlobals());

const preparation = { projectId: "p1", requestId: "request-1", size: { w: 400, h: 300 } };
const center = { x: 500, y: 400 };
const canvasPath = fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url));
const groupedPrompt = "生成9个方案分三张每张三个1920*1080";
const batchRequirement = { totalVariants: 9, slots: [[1, 2, 3], [4, 5, 6], [7, 8, 9]] };
const isAiAbortError = (error: unknown) => error instanceof Error && error.name === "AbortError";
const preparationInput = {
  projectId: "p1", requestId: "r1", prompt: groupedPrompt, selectorCount: 4,
  selectorRatio: "9:16", explicitImage: false, allowLocalIntent: true,
  displaySizeForRatio: (ratio: string) => ratio === "16:9" ? { w: 320, h: 180 } : { w: 180, h: 320 },
};
function completeBatchDecision() {
  return { mode: "image", modelImagePromptValidated: true, imagePrompt: "不可信自由改写，不得进入图片请求", batchPlan: {
    variants: ["单结垂左", "双结垂右", "蝴蝶结", "环绕结", "交叉结", "平结", "领带结", "侧结", "松结"].map((knot, index) => ({
      variantId: index + 1,
      designDescription: `【槽位描述哨兵-${index + 1}】同一白兔正面居中构图、同场景同风格，蓝围巾使用${knot}，保留RABBIT。`,
      distinction: `【槽位差异哨兵-${index + 1}】仅采用${knot}，其他构图、主体、颜色与文字不变。`,
    })),
  } };
}
function assertBatchSlots(tasks: Array<{ prompt: string }>) {
  expect(tasks).toHaveLength(3);
  tasks.forEach((task, index) => {
    for (let id = 1; id <= 9; id += 1) {
      for (const marker of [`【槽位描述哨兵-${id}】`, `【槽位差异哨兵-${id}】`]) {
        if (batchRequirement.slots[index].includes(id)) expect(task.prompt).toContain(marker);
        else expect(task.prompt).not.toContain(marker);
      }
    }
    expect(task.prompt).toContain(buildAssistantTextBoundary());
    expect(task.prompt).not.toContain("不可信自由改写");
  });
}

function submissionHarness(prompt = groupedPrompt, source = readFileSync(canvasPath, "utf8")) {
  const ast = ts.createSourceFile("canvas.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const matches: ts.FunctionDeclaration[] = [];
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "handleSubmit" && node.modifiers?.some(mod => mod.kind === ts.SyntaxKind.AsyncKeyword)) matches.push(node);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  expect(matches).toHaveLength(1);
  const helperNames = ["requireValidatedImageReferences", "planSkillImageReferences", "generatePlannedPromptImages", "getValidGeneratedImages", "buildSkillAppliedImagePrompt"];
  const helperCode = helperNames.map(name => {
    const helpers = ast.statements.filter((statement): statement is ts.FunctionDeclaration => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
    expect(helpers, `真实 helper ${name} 必须唯一`).toHaveLength(1);
    return helpers[0].getText(ast);
  }).join("\n");
  const code = ts.transpileModule(`${helperCode}\n${matches[0].getText(ast)}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const planning = new Promise((yes, no) => { resolve = yes; reject = no; });
  let previews: Node[] = [];
  const actual: Node[] = [];
  const events: AssistantPreparationEvent[] = [];
  const emit = vi.fn((event: { detail: AssistantPreparationEvent }) => {
    events.push(event.detail);
    previews = updateAssistantPreparationNodes(previews, event.detail, "p1", center);
    return true;
  });
  const controllerRef: { current: AbortController | null } = { current: null };
  const scope: Record<string, any> = {
    referenceSubmitLockRef: { current: false }, isAuthenticated: true,
    promptDocuments: { assertReady: () => [] }, hasPrompt: true, hasContext: false, hasActiveSkill: false,
    assistantModelOptions: [{ disabled: false }], composerSegments: [{ type: "text", text: prompt }],
    composerPrompt: prompt, composerText: prompt, composerImages: [], composerAnnotations: [],
    activeSkill: null, contextLabel: "", assistantModelPanelCategory: "text", assistantAutoMode: true,
    assistantModelTab: "image", assistantImageModel: { id: "model" }, assistantTextModel: { id: "text" },
    availableAssistantImageModels: [{}], referenceSubmissionEpochRef: { current: 0 },
    formatDocumentsForPrompt: () => "", getExplicitReferenceSearchDecision: () => null,
    getAssistantComposerVisualReferences: () => [], syncedReferenceIdsRef: { current: new Set() },
    syncedAnnotationIdsRef: { current: new Set() }, createAssistantTextSegment: () => ({}),
    assistantAbortRef: controllerRef, projectId: "p1", assistantImageCount: 4,
    assistantImageRatio: "9:16", memorySources: [], messages: [], hasAnnotationReferences: false,
    resolveAssistantPreparation, beginAssistantPreparation, ASSISTANT_PREPARATION_EVENT,
    getImageDisplaySizeForRatio: preparationInput.displaySizeForRatio,
    window: { dispatchEvent: emit }, CustomEvent: class { constructor(public type: string, public detail: unknown) { Object.assign(this, detail); } },
    resolveAssistantImageContext: () => ({ references: [], historyMessages: [], needsHistory: false, missingContext: false }),
    isSupportedImageModelId: () => false, isSameStyleGeneration: () => false,
    sameStyleReferenceIdsRef: { current: new Set() }, buildAssistantContext: () => [], requestedImageCategories: () => [],
    routeCreativeIntent: vi.fn(() => planning), callLLM: vi.fn(async () => ({ text: "回复" })),
    generateAiImages: vi.fn(), editImageWithPrompt: vi.fn(), dispatchImageGenerationTask: vi.fn(),
    ensureBackgroundImageGeneration: vi.fn(), persistImageGenerationTask: vi.fn(), isAiAbortError,
    planAssistantImageOutputs: planAssistantPreparationOutputs, resolveAssistantConversationExecution, buildAssistantVisualRequirementContext, buildAssistantImagePrompt,
    assistantBatchRequirement, prepareAssistantBatchPlan, buildAssistantTextBoundary,
    buildAssistantImageSlotPrompt, prepareAssistantCategoryPrompts, shouldEditAssistantReferences,
    activeSkillContext: "只提供矢量方法，不更换白兔主题", isAutoRatio: (ratio: string) => ratio === "auto",
    getSkillPreferredRatio: () => "16:9", DEFAULT_AUTO_RATIO: "9:16",
    buildReferenceEditGuidance: () => "", resolveEditAspectLock: () => ({}),
    DEFAULT_IMAGE_AI_MODEL_ID: "image", resolveOutputSizeFromPromptAndSelector, resolveImageRatio,
    formatImageGeneratedStatus: () => "已生成", notifyAiFailure: vi.fn(), isAiCreditBlockedMessage: () => false,
    setMessages: vi.fn(), setComposerSegments: vi.fn(), onMergeReferences: vi.fn(),
    setSubmittingKind: vi.fn(), setIsSubmitting: vi.fn(),
  };
  const environment = new Proxy(scope, {
    has: (_target, key) => key !== "handleSubmit" && key !== Symbol.unscopables,
    get: (target, key) => {
      if (key === Symbol.unscopables) return undefined;
      if (key in target) return target[key as string];
      if (key in globalThis) return (globalThis as Record<string, unknown>)[key as string];
      throw new Error(`真实提交测试缺少依赖：${String(key)}`);
    },
  });
  const handlers = new Function("scope", `with (scope) { ${code}; return { submit: handleSubmit, planSkillImageReferences }; }`)(environment);
  return { ...handlers, scope, controllerRef, resolve, reject, previews: () => previews, actual, events };
}
function enableSkill(h: ReturnType<typeof submissionHarness>) {
  const references = [{ id: "rabbit", title: "白兔原图", src: "/rabbit-reference.png" }];
  h.scope.activeSkill = { id: "vector", name: "矢量方法", capability: "image_generation" };
  h.scope.hasActiveSkill = true;
  h.scope.composerImages = references;
  h.scope.getAssistantComposerVisualReferences = () => references;
  h.scope.resolveAssistantImageContext = () => ({ references, historyMessages: [], needsHistory: false, missingContext: false });
  return references;
}
function recordPending(h: ReturnType<typeof submissionHarness>) {
  const frameCounts: number[] = [];
  const payloads: Record<string, any>[] = [];
  h.scope.dispatchImageGenerationTask = vi.fn((payload: Record<string, any>) => {
    payloads.push(payload);
    if (payload.status === "pending") {
      h.actual.push({ id: `generated-${payload.generationId}-0`, position: center, data: { generationId: payload.generationId, generationIndex: 0 } });
      frameCounts.push(mergeAssistantPreparationNodes(h.actual, h.previews(), "p1").length);
    }
  });
  return { frameCounts, payloads };
}

describe("相关对话的执行数量和尺寸继承", () => {
  const historyMessages = [
    { role: "user" as const, content: "画小白兔，保留RABBIT文字，生成9个方案，1920×1080" },
    { role: "assistant" as const, content: "错误建议：改成红猫，生成8张4K图" },
    { role: "user" as const, content: "围巾改成蓝色，其他不变" },
  ];
  const execute = (prompt: string) => resolveAssistantConversationExecution({ prompt, historyMessages, selectorCount: 1, selectorRatio: "9:16" });
  it("长链相关用户原话不被聊天窗口截掉，助手改写不进入规划上下文", () => {
    const context = buildAssistantVisualRequirementContext([...historyMessages, ...Array.from({ length: 12 }, (_, i) => ({ role: "user" as const, content: `补充约束${i}` }))]);
    expect(context).toHaveLength(1);
    expect(context[0].content).toContain("画小白兔，保留RABBIT文字");
    expect(context[0].content).toContain("补充约束11");
    expect(context[0].content).not.toContain("红猫");
  });
  it("省略追问分三张继承九方案和1920×1080，不消费助手改写", () => {
    const result = execute("按刚才要求分三张");
    expect(result.outputPlan).toMatchObject({ count: 3, totalVariants: 9, variantsPerImage: 3 });
    expect(result.outputPlan.slots).toEqual([{ variantIds: [1, 2, 3] }, { variantIds: [4, 5, 6] }, { variantIds: [7, 8, 9] }]);
    expect(result.sizeDecision).toMatchObject({ width: 1920, height: 1080, ratio: "16:9" });
  });
  it("最新用户尺寸和数量覆盖旧要求且重新分配方案", () => {
    const result = execute("改为生成6个方案分两张图，1280×720");
    expect(result.outputPlan).toMatchObject({ count: 2, totalVariants: 6, variantsPerImage: 3 });
    expect(result.sizeDecision).toMatchObject({ width: 1280, height: 720 });
  });
  it("当前一共两张覆盖历史生成三张", () => {
    expect(resolveAssistantConversationExecution({ prompt: "一共2张图", historyMessages: [{ role: "user", content: "生成3张图" }], selectorCount: 1, selectorRatio: "1:1" }).outputPlan.count).toBe(2);
  });
  it("编号延伸不把旧的九个新方案重当本次编号类别", () => {
    const result = execute("围绕方案1、2、3分别延伸，分开生成3张图");
    expect(result.outputPlan.slots).toEqual([{ category: "1" }, { category: "2" }, { category: "3" }]);
    expect(result.outputPlan.totalVariants).toBeUndefined();
  });
  it("没有相关历史时不主动继承旧主题参数", () => {
    const result = resolveAssistantConversationExecution({ prompt: "画蓝色杯子", selectorCount: 1, selectorRatio: "1:1" });
    expect(result.outputPlan).toMatchObject({ count: 1, slots: null });
    expect(result.sizeDecision.width).toBeUndefined();
  });
  it("历史分组与当前张数不能整除时停止，不静默丢方案", () => expect(() => execute("按刚才要求分两张")).toThrow("不一致"));
  it("当前改尺寸时历史非法数量已被纠正不会再次执行", () => {
    expect(resolveAssistantConversationExecution({ prompt: "按刚才要求分三张", historyMessages: [
      { role: "user", content: "生成零个方案" }, { role: "user", content: "更正，生成9个方案，1920×1080" },
    ], selectorCount: 1, selectorRatio: "1:1" }).outputPlan).toMatchObject({ count: 3, totalVariants: 9, variantsPerImage: 3 });
  });
  it("当前非法数量不能被有效历史掩盖", () => expect(() => execute("按刚才要求分零张")).toThrow("无效"));
});

describe("助手即时预览业务行为", () => {
  it("省略名词的九方案严格分三张，每张三个而不是九张", () => {
    expect(planAssistantPreparationOutputs({ prompt: groupedPrompt, selectorCount: 4 })).toMatchObject({ count: 3, totalVariants: 9, variantsPerImage: 3 });
    const resolved = resolveAssistantPreparation(preparationInput)!;
    expect(resolved).toMatchObject({ count: 3, size: { w: 320, h: 180 } });
    const nodes = updateAssistantPreparationNodes([], { ...resolved, active: true }, "p1", center);
    expect(nodes).toHaveLength(3);
    expect(new Set(nodes.map(node => node.id)).size).toBe(3);
    expect(nodes.map(node => node.position.x)).toEqual([340, 680, 1020]);
    expect(nodes.every(node => Number(node.style?.width) / Number(node.style?.height) === 16 / 9)).toBe(true);
  });
  it("精确像素形状优先于冲突选择器和白名单近似比例", () => {
    const result = resolveAssistantPreparation({ ...preparationInput, prompt: "生成海报 1000*700", explicitImage: true })!;
    expect(result.size.w / result.size.h).toBeCloseTo(10 / 7);
    expect(resolveAssistantPreparation({ ...preparationInput, prompt: "生成海报", explicitImage: true })?.size).toEqual({ w: 180, h: 320 });
  });
  it.each(["你好", "解释一下图片生成的原理", "生成图片如何收费？", "不要生成图片", "搜索天空参考图", "给我解释天空图片", "根据这张参考图片，不要生成9个方案，分三张图每张三个方案", "解释生成9个方案分三张图每张三个方案如何收费"])("auto 对纯聊天/搜索/否定不建预览：%s", prompt => {
    expect(resolveAssistantPreparation({ ...preparationInput, prompt })).toBeNull();
  });
  it.each(["一只橘猫坐在窗台上，窗外是蓝色海湾，暖色阳光，水彩插画风格", "一只戴礼帽的橘猫", "生成一张海报，背景是蓝色，标题为春天", "画一幅雪山，日出，电影感", "根据参考图，做一张红色海报", "A cat by the window, watercolor illustration"])("Auto 提交画面描述先预览，不等待规划：%s", prompt => {
    expect(resolveAssistantPreparation({ ...preparationInput, selectorCount: 1, prompt })?.count).toBe(1);
  });
  it.each(["帮我写一段水彩插画的提示词", "解释一下这张海报，是什么风格？", "这张插画，怎么画出来", "不要生成图片，只分析这张海报", "请帮我搜一些海报参考图", "一个星期有几天"])("Auto 视觉相关咨询不占位：%s", prompt => {
    expect(resolveAssistantPreparation({ ...preparationInput, prompt })).toBeNull();
  });
  it.each(["解释一下这张海报", "不要生成图片，只分析这张海报", "你好"])("Auto 不把历史出图要求强加给当前聊天：%s", prompt => {
    expect(resolveAssistantPreparation({ ...preparationInput, prompt, historyMessages: [{ role: "user", content: "画一张海报" }] })).toBeNull();
  });
  it("手动文字模式不借明确图句预建，非法分组不猜张数", () => {
    expect(resolveAssistantPreparation({ ...preparationInput, allowLocalIntent: false })).toBeNull();
    expect(resolveAssistantPreparation({ ...preparationInput, prompt: "生成9个方案分成2张图每张三个方案" })).toBeNull();
  });
  it.each([groupedPrompt, "根据这张参考图片，生成9个方案，分三张图呈现的每张图三个方案。每一张分辨率为1920*1080"])("真实提交在 deferred 规划前同步三格且无图片请求：%s", async prompt => {
    const h = submissionHarness(prompt);
    const pending = h.submit();
    expect(h.scope.routeCreativeIntent).toHaveBeenCalledOnce();
    expect(h.previews()).toHaveLength(3);
    expect(h.previews()[0].style).toEqual({ width: 320, height: 180 });
    for (const name of ["generateAiImages", "editImageWithPrompt", "dispatchImageGenerationTask", "ensureBackgroundImageGeneration", "persistImageGenerationTask"]) expect(h.scope[name]).not.toHaveBeenCalled();
    expect(h.actual).toEqual([]);
    h.resolve({ mode: "text", reply: "回复" });
    await pending;
    expect(h.previews()).toEqual([]);
    expect(h.scope.notifyAiFailure).not.toHaveBeenCalled();
  });
  it("真实普通分图逐张接管，所有 pending 帧始终三格而非双占位", async () => {
    const h = submissionHarness();
    const { frameCounts, payloads } = recordPending(h);
    h.scope.generateAiImages = vi.fn(async () => ({ images: [{ src: "/fake.png", width: 1920, height: 1080 }] }));
    const pending = h.submit();
    expect(h.previews()).toHaveLength(3);
    expect(h.scope.generateAiImages).not.toHaveBeenCalled();
    h.resolve(completeBatchDecision());
    await pending;
    expect(h.scope.notifyAiFailure).not.toHaveBeenCalled();
    expect(h.scope.generateAiImages).toHaveBeenCalledTimes(3);
    expect(h.scope.routeCreativeIntent).toHaveBeenCalledOnce();
    expect(h.scope.routeCreativeIntent).toHaveBeenCalledWith(expect.objectContaining({ batchRequirement }));
    const posts = h.scope.generateAiImages.mock.calls.map(([task]: any[]) => task);
    assertBatchSlots(posts);
    expect(frameCounts).toEqual([3, 3, 3]);
    const tasks = payloads.filter(payload => payload.status === "pending");
    expect(tasks.map(payload => [payload.count, payload.ratio, payload.targetWidth, payload.targetHeight])).toEqual([[1, "16:9", 1920, 1080], [1, "16:9", 1920, 1080], [1, "16:9", 1920, 1080]]);
    expect(new Set(tasks.map(payload => payload.generationId)).size).toBe(3);
    expect(tasks.map(task => task.prompt)).toEqual(posts.map((task: any) => task.prompt));
    expect(h.previews()).toEqual([]);
    expect(h.scope.ensureBackgroundImageGeneration).not.toHaveBeenCalled();
  });
  it.each(["普通生成", "生成Skill"])("%s 缺第9项、重复ID或缺batchPlan：图片请求与pending始终为零", async entry => {
    for (const defect of ["缺第9项", "重复ID", "缺batchPlan"]) {
      const h = submissionHarness();
      if (entry === "生成Skill") enableSkill(h);
      const pending = h.submit();
      expect(h.previews()).toHaveLength(3);
      const decision: { batchPlan?: ReturnType<typeof completeBatchDecision>["batchPlan"] } = completeBatchDecision();
      if (defect === "缺第9项") decision.batchPlan!.variants.pop();
      if (defect === "重复ID") decision.batchPlan!.variants[8].variantId = 1;
      if (defect === "缺batchPlan") delete decision.batchPlan;
      h.resolve(decision);
      await pending;
      expect(h.scope.notifyAiFailure).toHaveBeenCalledWith("AI 助手请求失败", expect.stringMatching(/整批方案.*(?:不完整|重复)/));
      for (const name of ["generateAiImages", "editImageWithPrompt", "dispatchImageGenerationTask", "ensureBackgroundImageGeneration", "persistImageGenerationTask"]) expect(h.scope[name]).not.toHaveBeenCalled();
      expect(h.previews()).toEqual([]);
      expect(h.actual).toEqual([]);
    }
  });
  it("Skill真实分图一次九项规划后只发各自三项的三次图片请求", async () => {
    const h = submissionHarness();
    const references = enableSkill(h);
    h.scope.generateAiImages = vi.fn(async () => ({ images: [{ src: "/fake.png", width: 1920, height: 1080 }] }));
    const pending = h.submit();
    expect(h.previews()).toHaveLength(3);
    expect(h.scope.generateAiImages).not.toHaveBeenCalled();
    expect(h.scope.dispatchImageGenerationTask).not.toHaveBeenCalled();
    expect(h.scope.routeCreativeIntent).toHaveBeenCalledWith(expect.objectContaining({ module: "right-skill-reference-router", batchRequirement, referencedAssets: references, forceModelDecision: true }));
    const signal = h.controllerRef.current!.signal;
    h.resolve(completeBatchDecision());
    await pending;
    expect(h.scope.notifyAiFailure).not.toHaveBeenCalled();
    expect(h.scope.routeCreativeIntent).toHaveBeenCalledOnce();
    const posts = h.scope.generateAiImages.mock.calls.map(([task]: any[]) => task);
    assertBatchSlots(posts);
    const tasks = h.scope.dispatchImageGenerationTask.mock.calls.map(([task]: any[]) => task).filter((task: any) => task.status === "pending");
    expect(tasks).toHaveLength(3);
    posts.forEach((task: any, index: number) => {
      expect(task).toMatchObject({ count: 1, skillId: "vector", referencedAssets: references, targetWidth: 1920, targetHeight: 1080 });
      expect(task.prompt).toContain(groupedPrompt);
      expect(task.prompt).toContain("只提供矢量方法，不更换白兔主题");
      expect(task.signal).toBe(signal);
      expect(tasks[index].signal).toBeUndefined();
      expect(tasks[index].prompt).toBe(task.prompt);
    });
    expect(h.scope.editImageWithPrompt).not.toHaveBeenCalled();
    expect(h.previews()).toEqual([]);
  });
  it("Skill真实消费者逐张pending必须接管同号预览，不能把父ID绑定到子任务占位", async () => {
    const h = submissionHarness();
    enableSkill(h);
    const { frameCounts, payloads } = recordPending(h);
    const bindingsAtPending: unknown[][] = [];
    const dispatch = h.scope.dispatchImageGenerationTask;
    h.scope.dispatchImageGenerationTask = vi.fn((payload: Record<string, any>) => {
      dispatch(payload);
      if (payload.status === "pending") bindingsAtPending.push(h.previews().map(node => [node.data.assistantPreparationGenerationId, node.data.assistantPreparationGenerationIndex]));
    });
    h.scope.generateAiImages = vi.fn(async () => ({ images: [{ src: "/fake.png", width: 1920, height: 1080 }] }));
    const pending = h.submit();
    expect(h.previews()).toHaveLength(3);
    h.resolve(completeBatchDecision());
    await pending;
    expect(h.scope.notifyAiFailure).not.toHaveBeenCalled();
    const tasks = payloads.filter(payload => payload.status === "pending");
    expect(tasks).toHaveLength(3);
    tasks.forEach((task, index) => expect(task.generationId).toBe(`${task.parentTaskId}-part-${index + 1}`));
    const takeovers = h.events.flatMap(event => event.takeover ? [event.takeover] : []);
    // 捕获真实 consumer 的事件、当帧绑定和合并结果，而非检查源码包含某个字符串。
    expect.soft(takeovers, "接管必须在每个真实子任务派发前，以子ID和对应槽位发出").toEqual(tasks.map((task, offset) => ({ generationId: task.generationId, offset, count: 1 })));
    expect.soft(bindingsAtPending.map((bindings, index) => bindings[index]), "每个pending对应的预览必须绑定该子任务的第0张").toEqual(tasks.map(task => [task.generationId, 0]));
    expect.soft(frameCounts, "Skill三个pending帧应保持三格，不能膨胀为4/5/6格").toEqual([3, 3, 3]);
    expect(h.previews()).toEqual([]);
    expect(h.actual).toHaveLength(3);
  });
  it.each([
    ["AbortError", "前台停止等待", false], ["Error", "timeout：服务端受理状态未知", false],
    ["Error", "Failed to fetch", false], ["Error", "服务端任务明确失败：内容校验拒绝", true],
  ] as const)("Skill首任务%s/%s：不启动后续，明确失败=%s", async (name, message, definiteFailure) => {
    const h = submissionHarness();
    enableSkill(h);
    h.scope.generateAiImages = vi.fn().mockRejectedValueOnce(Object.assign(new Error(message), { name })).mockResolvedValue({ images: [{ src: "/must-not-start.png" }] });
    const pending = h.submit();
    expect(h.previews()).toHaveLength(3);
    const signal = h.controllerRef.current!.signal;
    h.resolve(completeBatchDecision());
    await pending;
    expect(h.scope.generateAiImages).toHaveBeenCalledOnce();
    const request = h.scope.generateAiImages.mock.calls[0][0];
    expect(request.signal).toBe(signal);
    expect(signal.aborted).toBe(false);
    expect(request.prompt).toContain("【槽位描述哨兵-1】");
    expect(request.prompt).not.toContain("【槽位描述哨兵-4】");
    const events = h.scope.dispatchImageGenerationTask.mock.calls.map(([task]: any[]) => task);
    expect(events.map((task: any) => task.status)).toEqual(definiteFailure ? ["pending", "failed"] : ["pending"]);
    expect(events[0].generationId).toMatch(/-part-1$/);
    expect(events.every((task: any) => task.generationId === request.generationId)).toBe(true);
    if (definiteFailure) expect(events[1]).toMatchObject({ error: message, prompt: request.prompt });
    if (name === "AbortError") expect(h.scope.notifyAiFailure).not.toHaveBeenCalled();
    else expect(h.scope.notifyAiFailure).toHaveBeenCalledWith("AI 助手请求失败", message);
    expect(h.scope.ensureBackgroundImageGeneration).not.toHaveBeenCalled();
    expect(h.scope.persistImageGenerationTask).not.toHaveBeenCalled();
    expect(h.previews()).toEqual([]);
  });
  it("真实分图第二张失败不提交第三张，清理剩余UI-only格且保留真实节点", async () => {
    const h = submissionHarness();
    recordPending(h);
    h.scope.generateAiImages = vi.fn().mockResolvedValueOnce({ images: [{ src: "/first.png", width: 1920, height: 1080 }] }).mockRejectedValueOnce(new Error("服务端任务明确失败：内容校验拒绝"));
    const pending = h.submit();
    h.resolve(completeBatchDecision());
    await pending;
    expect(h.scope.generateAiImages).toHaveBeenCalledTimes(2);
    expect(h.previews()).toEqual([]);
    expect(h.actual).toHaveLength(2);
    expect(h.scope.notifyAiFailure).toHaveBeenCalledWith("AI 助手请求失败", expect.stringContaining("已完成 1/3 张"));
  });
  it("真实提交规划失败清理三格且无图片提交", async () => {
    const h = submissionHarness();
    const pending = h.submit();
    expect(h.previews()).toHaveLength(3);
    h.reject(new Error("规划失败"));
    await pending;
    expect(h.previews()).toEqual([]);
    expect(h.scope.notifyAiFailure).toHaveBeenCalledWith("AI 助手请求失败", "规划失败");
    expect(h.scope.generateAiImages).not.toHaveBeenCalled();
    expect(h.scope.dispatchImageGenerationTask).not.toHaveBeenCalled();
  });
  it("真实提交规划未完成时abort立即清理，晚到规划不提交", async () => {
    const h = submissionHarness();
    const pending = h.submit();
    expect(h.previews()).toHaveLength(3);
    h.controllerRef.current!.abort();
    expect(h.previews()).toEqual([]);
    h.resolve(completeBatchDecision());
    await pending;
    expect(h.scope.generateAiImages).not.toHaveBeenCalled();
    expect(h.scope.dispatchImageGenerationTask).not.toHaveBeenCalled();
    expect(h.scope.notifyAiFailure).not.toHaveBeenCalled();
  });
  it.each(["你好", "生成图片如何收费？", "搜索天空参考图"])("真实提交等待规划时没有幽灵框：%s", async prompt => {
    const h = submissionHarness(prompt);
    const pending = h.submit();
    expect(h.scope.routeCreativeIntent).toHaveBeenCalledOnce();
    expect(h.previews()).toEqual([]);
    h.resolve({ mode: "text" });
    await pending;
    expect(h.scope.generateAiImages).not.toHaveBeenCalled();
  });
  it("历史原话进入真实生成载荷，助手改写和路由自由改写均不得进入", async () => {
    const h = submissionHarness("再暗一点，生成1张图");
    h.scope.resolveAssistantImageContext = () => ({ references: [], needsHistory: true, missingContext: false, historyMessages: [
      { role: "user", content: "蓝色兔子海报，文字必须为HELLO" }, { role: "assistant", content: "无关的助手改写内容" },
    ] });
    h.scope.generateAiImages = vi.fn(async () => ({ images: [{ src: "/result.png" }] }));
    const pending = h.submit();
    h.resolve({ mode: "image", imagePrompt: "红色汽车海报，文字改为BYE" });
    await pending;
    expect(h.scope.notifyAiFailure).not.toHaveBeenCalled();
    expect(h.scope.generateAiImages).toHaveBeenCalledOnce();
    const payload = h.scope.generateAiImages.mock.calls[0][0];
    expect(payload.prompt).toContain("再暗一点，生成1张图");
    expect(payload.prompt).toContain("蓝色兔子海报，文字必须为HELLO");
    for (const text of ["无关的助手改写内容", "红色汽车", "BYE"]) expect(payload.prompt).not.toContain(text);
  });
});

describe("即时规划占位生命周期和项目隔离", () => {
  it("执行真实预览effect：切项目清空、撤销监听，旧项目事件不能污染新画布", () => {
    const source = readFileSync(canvasPath, "utf8");
    const ast = ts.createSourceFile("canvas.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const effects: ts.CallExpression[] = [];
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect" && node.arguments[0]?.getText(ast).includes("const handlePreparation =")) effects.push(node);
      ts.forEachChild(node, visit);
    }
    visit(ast);
    expect(effects).toHaveLength(1);
    const expression = ts.transpileModule(`const effect = ${effects[0].arguments[0].getText(ast)};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    let previews: Node[] = [];
    const listeners = new Set<(event: unknown) => void>();
    const window = { addEventListener: (_: string, listener: (event: unknown) => void) => listeners.add(listener), removeEventListener: (_: string, listener: (event: unknown) => void) => listeners.delete(listener) };
    const effectFor = (projectId: string) => new Function("setAssistantPreparationNodes", "containerRef", "screenToFlowPosition", "window", "projectId", "ASSISTANT_PREPARATION_EVENT", "updateAssistantPreparationNodes", `${expression}; return effect;`)(
      (value: Node[] | ((nodes: Node[]) => Node[])) => { previews = typeof value === "function" ? value(previews) : value; },
      { current: null }, (point: unknown) => point, window, projectId, ASSISTANT_PREPARATION_EVENT, updateAssistantPreparationNodes,
    );
    const cleanup1 = effectFor("p1")();
    const send = (projectId: string) => listeners.forEach(listener => listener({ detail: { ...preparation, projectId, count: 3, active: true } }));
    send("p1");
    expect(previews).toHaveLength(3);
    cleanup1();
    expect(listeners.size).toBe(0);
    const cleanup2 = effectFor("p2")();
    expect(previews).toEqual([]);
    send("p1");
    expect(previews).toEqual([]);
    send("p2");
    expect(previews).toHaveLength(3);
    cleanup2();
    expect(listeners.size).toBe(0);
  });
  it("逐张pending原子替换对应格，其余格仍可见，跨项目当次渲染即隔离", () => {
    let previews: Node[] = [];
    const finish = beginAssistantPreparation({ ...preparation, count: 3 }, new AbortController().signal, event => { previews = updateAssistantPreparationNodes(previews, event, "p1", center); });
    const ids = previews.map(node => node.id);
    finish.takeover("part-1", 0, 1);
    expect(mergeAssistantPreparationNodes([], previews, "p1").map(node => node.id)).toEqual(ids);
    const actual: Node[] = [{ id: "generated-part-1-0", position: center, data: { generationId: "part-1", generationIndex: 0 } }];
    expect(mergeAssistantPreparationNodes(actual, previews, "p1").map(node => node.id)).toEqual(["generated-part-1-0", ...ids.slice(1)]);
    finish.takeover("part-2", 1, 1);
    actual.push({ id: "generated-part-2-0", position: center, data: { generationId: "part-2", generationIndex: 0 } });
    expect(mergeAssistantPreparationNodes(actual, previews, "p1")).toHaveLength(3);
    expect(mergeAssistantPreparationNodes([], previews, "p2")).toEqual([]);
    finish();
    expect(previews).toEqual([]);
    expect(mergeAssistantPreparationNodes(actual, previews, "p1")).toEqual(actual);
  });
  it("同步出现、结束幂等且解除中止监听", () => {
    const controller = new AbortController();
    const events: AssistantPreparationEvent[] = [];
    const finish = beginAssistantPreparation(preparation, controller.signal, event => events.push(event));
    expect(events.map(event => event.active)).toEqual([true]);
    finish(); finish(); controller.abort();
    expect(events.map(event => event.active)).toEqual([true, false]);
  });
  it("中止立即撤回占位，已中止的请求从不出现占位", () => {
    const controller = new AbortController();
    const emit = vi.fn();
    const finish = beginAssistantPreparation(preparation, controller.signal, emit);
    controller.abort(); finish();
    expect(emit.mock.calls.map(([event]) => event.active)).toEqual([true, false]);
    emit.mockClear();
    beginAssistantPreparation(preparation, controller.signal, emit)();
    expect(emit).not.toHaveBeenCalled();
  });
  it("规划节点不具备真实任务号，只派生渲染数据", () => {
    const nodes = updateAssistantPreparationNodes([], { ...preparation, active: true }, "p1", center);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ type: "asset", position: { x: 300, y: 250 }, selectable: false, draggable: false, data: { assistantPreparation: true, isGeneratingImage: true, processingTitle: "正在理解需求" } });
    for (const key of ["generationId", "backgroundStartedAt", "localSrc"]) expect(nodes[0].data[key]).toBeUndefined();
  });
  it("撤回规划只认精确标记，绝不删除同名真实图片", () => {
    const real: Node = { id: "assistant-preparation-request-1", type: "asset", position: center, data: { localSrc: "data:image/png;base64,AA==", generationId: "real-task" } };
    expect(updateAssistantPreparationNodes([real], { ...preparation, active: false }, "p1", center)).toEqual([real]);
  });
  it("跨项目事件无效，重复开始不叠加，旧请求结束不撤销新请求", () => {
    const event = { ...preparation, active: true };
    const first = updateAssistantPreparationNodes([], event, "p1", center);
    expect(updateAssistantPreparationNodes(first, event, "other", center)).toBe(first);
    expect(updateAssistantPreparationNodes(first, event, "p1", center)).toHaveLength(1);
    const second = updateAssistantPreparationNodes(first, { ...event, requestId: "request-2" }, "p1", center);
    expect(updateAssistantPreparationNodes(second, { ...event, active: false }, "p1", center).map(node => node.id)).toEqual(["assistant-preparation-request-2"]);
  });
  it("真实生成结果与原状态独立，移除规划不改变真实图片", () => {
    const real: Node = { id: "generated-real-task-0", position: center, data: { localSrc: "/uploads/result.png", generationId: "real-task" } };
    const actual = [real];
    let previews: Node[] = [];
    const finish = beginAssistantPreparation(preparation, new AbortController().signal, event => { previews = updateAssistantPreparationNodes(previews, event, "p1", center); });
    expect([...actual, ...previews]).toHaveLength(2);
    finish();
    expect(previews).toEqual([]);
    expect(actual).toEqual([real]);
    expect(actual[0].data.localSrc).toBe("/uploads/result.png");
  });
});
