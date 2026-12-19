import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_AUTO_RATIO, resolveImageRatio } from "@shared/image-ratios";
import { isSupportedImageModelId } from "@shared/image-models";
import { resolveOutputSizeFromPromptAndSelector } from "@shared/prompt-size-intent";
import { getExplicitReferenceSearchDecision } from "@/lib/ai-intent";
import { buildReferenceSearchState, getReferenceSearchLimit } from "@/lib/reference-search-state";
import * as imageRequest from "@/lib/assistant-image-request";
import {
  ASSISTANT_PREPARATION_EVENT, beginAssistantPreparation, resolveAssistantPreparation,
  planAssistantPreparationOutputs, type AssistantPreparationEvent,
} from "./assistant-submission-ui";

beforeEach(() => vi.stubGlobal("fetch", vi.fn(() => { throw new Error("禁止联网"); })));
afterEach(() => vi.unstubAllGlobals());

// 执行真实提交闭包及逐槽派发，只有接口、定时器和组件状态由测试提供。
const ast = ts.createSourceFile("InfiniteCanvas.tsx", readFileSync(new URL("./InfiniteCanvas.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function declaration(name: string) {
  const matches = ast.statements.filter((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name);
  if (matches.length !== 1 || !matches[0].body) throw new Error(`缺少唯一声明 ${name}`);
  return matches[0];
}
function statement(component: string, marker: string) {
  const matches = declaration(component).body!.statements.filter(s => s.getText(ast).includes(marker));
  if (matches.length !== 1) throw new Error(`缺少唯一语句 ${marker}`);
  return matches[0].getText(ast);
}
const helpers = ["generatePlannedPromptImages", "getValidGeneratedImages", "requireValidatedImageReferences", "getImageDisplaySizeForRatio", "buildSkillAppliedImagePrompt", "buildReferenceOrderMapping"].map(name => declaration(name).getText(ast));
const code = ts.transpileModule([
  ...helpers,
  statement("BottomPromptBar", "const bottomSubmissionRef ="),
  statement("BottomPromptBar", "canvas-reference-search-reset"),
  statement("BottomPromptBar", "const handleSend ="),
  `const runHome = () => { ${statement("CanvasAssistantPanel", "if (pendingHomePromptHandledRef.current || collapsed)")} };`,
  "return { handleSend, runHome };",
].join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
const image = { mode: "image", modelImagePromptValidated: true, imagePrompt: "生成一张海报" };
const reference = { title: "参考", src: "ref.png" };
function harness(options: { prompt?: string; model?: string; skill?: string; refs?: boolean } = {}) {
  const { prompt = "生成两张海报", model = "auto", skill, refs = false } = options;
  const events: AssistantPreparationEvent[] = [];
  const order: string[] = [];
  let timer!: () => Promise<void>;
  const window = Object.assign(new EventTarget(), { setTimeout: (run: () => Promise<void>) => { timer = run; } });
  window.addEventListener(ASSISTANT_PREPARATION_EVENT, event => {
    const detail = (event as CustomEvent<AssistantPreparationEvent>).detail;
    events.push(detail);
    order.push(detail.takeover ? "takeover" : detail.active ? "start" : "finish");
  });
  const referencedAssets = refs ? [reference] : [];
  const scope = {
    ...imageRequest, planAssistantImageOutputs: planAssistantPreparationOutputs,
    beginAssistantPreparation, resolveAssistantPreparation, ASSISTANT_PREPARATION_EVENT,
    getExplicitReferenceSearchDecision, buildReferenceSearchState, getReferenceSearchLimit,
    DEFAULT_AUTO_RATIO, isSupportedImageModelId, resolveImageRatio, resolveOutputSizeFromPromptAndSelector,
    window, projectId: "p", model, prompt, ratio: "1:1", count: 1, referencedAssets, hasRefs: refs,
    activeSkill: skill ? { id: "s", name: "创作", capability: skill } : null, skillContext: "创作",
    DEFAULT_TEXT_MODEL: "text", DEFAULT_IMAGE_AI_MODEL_ID: "vod-mj", AUTO_AI_MODEL: { id: "auto" }, TEXT_AI_MODELS: [{ id: "text" }],
    useEffect: (run: () => void) => run(), useRef: (current: unknown) => ({ current }),
    bottomReferenceLockRef: { current: false }, bottomReferenceEpochRef: { current: 0 }, autoRunModelRef: { current: null },
    isSending: false, detectMemoryDownloadIntent: () => false, requestAiAuth: () => true,
    setModel: vi.fn(), setIsSending: vi.fn(), setRows: vi.fn(), setPrompt: vi.fn(), onClearAllReferences: vi.fn(), resizePromptTextarea: vi.fn(), textareaRef: {},
    pendingHomePromptHandledRef: { current: false }, collapsed: false, isAuthenticated: true,
    peekHomePromptHandoff: () => ({ model, prompt, shouldAutoRun: true }), clearHomePromptHandoff: vi.fn(), readHandoffReferences: () => referencedAssets,
    assistantAbortRef: { current: null as AbortController | null }, referenceSubmissionEpochRef: { current: 0 }, referenceSubmitLockRef: { current: false },
    assistantImageModel: { id: "vod-mj" }, assistantTextModel: { id: "text" }, syncedReferenceIdsRef: { current: new Set() },
    setMessages: vi.fn(), setComposerSegments: vi.fn(), createAssistantTextSegment: vi.fn(), setSubmittingKind: vi.fn(), setIsSubmitting: vi.fn(),
    applyInspirationSameStyleModel: vi.fn(), focusComposerSegment: vi.fn(), onLoginRequest: vi.fn(), onMergeReferences: vi.fn(),
    setAssistantAutoMode: vi.fn(), setAssistantModelPanelCategory: vi.fn(), setAssistantTextModelId: vi.fn(), setAssistantModelTab: vi.fn(),
    onImportHomeReferences: vi.fn(async () => { order.push("import"); return referencedAssets; }),
    getSkillPreferredRatio: () => "1:1", resolveTargetReferenceIndex: () => 0, resolveEditAspectLock: () => ({ ratio: "1:1" }),
    getImageNaturalSize: vi.fn(async () => ({ width: 100, height: 100 })), formatImageGeneratedStatus: vi.fn(),
    routeCreativeIntent: vi.fn(async () => { order.push("route"); return image; }),
    callLLM: vi.fn(async () => ({ text: "回复" })), searchReferenceImages: vi.fn(async () => ({ images: [] })),
    dispatchImageGenerationTask: vi.fn(({ status }: { status: string; generationId: string }) => { order.push(status); }),
    generateAiImages: vi.fn(async () => ({ images: [{ src: "generated.png" }] })), editImageWithPrompt: vi.fn(async () => ({ images: [{ src: "edited.png" }] })),
    notifyAiFailure: vi.fn(), isAiAbortError: () => false,
  };
  const { handleSend, runHome } = new Function(...Object.keys(scope), code)(...Object.values(scope));
  const reset = () => {
    scope.referenceSubmissionEpochRef.current++;
    window.dispatchEvent(new Event("canvas-reference-search-reset"));
  };
  return { scope, events, order, reset, bottom: handleSend, home: async () => { runHome(); await Promise.resolve(); return timer(); } };
}

describe.each(["home", "bottom"] as const)("%s 的准备占位", entry => {
  it.each(["auto", "vod-mj"])("%s 读图和路由前仅展示占位；两次真实派发分别接管原槽", async model => {
    const h = harness({ refs: true, model, prompt: "生成两张海报，分开输出" });
    const gate = deferred<typeof image>();
    h.scope.routeCreativeIntent.mockImplementation(() => { h.order.push("route"); return gate.promise; });
    const pending = h[entry]();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.order).toEqual(entry === "home" ? ["start", "import", "route"] : ["start", "route"]);
    expect(h.events[0]).toMatchObject({ count: 2, active: true });
    expect(h.scope.dispatchImageGenerationTask).not.toHaveBeenCalled();
    expect(h.scope.generateAiImages).not.toHaveBeenCalled();
    gate.resolve(image);
    await pending;
    expect(h.scope.notifyAiFailure).not.toHaveBeenCalled();
    const tasks = h.scope.dispatchImageGenerationTask.mock.calls.map(([task]) => task).filter(task => task.status === "pending");
    expect(tasks).toHaveLength(2);
    expect(h.events.slice(1, -1).map(e => e.takeover)).toEqual(tasks.map(({ generationId }, offset) => ({ generationId, offset, count: 1 })));
    expect(h.order.slice(-7)).toEqual(["takeover", "pending", "completed", "takeover", "pending", "completed", "finish"]);
  });
  it("自动模型普通两张图只提交一个任务，一次接管两个槽", async () => {
    const h = harness({ refs: true });
    await h[entry]();
    expect(h.scope.notifyAiFailure).not.toHaveBeenCalled();
    expect(h.scope.generateAiImages).toHaveBeenCalledOnce();
    expect(h.order).toEqual(["start", ...(entry === "home" ? ["import"] : []), "route", "takeover", "pending", "completed", "finish"]);
    expect(h.events[1].takeover).toEqual({ generationId: h.scope.dispatchImageGenerationTask.mock.calls[0][0].generationId, offset: 0, count: 2 });
  });
  it("切会话立即撤下占位，晚到的规划不能派发", async () => {
    const h = harness();
    const gate = deferred<typeof image>();
    h.scope.routeCreativeIntent.mockReturnValue(gate.promise);
    const pending = h[entry]();
    await Promise.resolve();
    expect(h.scope.routeCreativeIntent).toHaveBeenCalledOnce();
    h.reset();
    h.scope.setComposerSegments.mockClear();
    h.scope.onMergeReferences.mockClear();
    expect(h.order).toEqual(["start", "finish"]);
    gate.resolve(image);
    await pending;
    expect(h.scope.dispatchImageGenerationTask).not.toHaveBeenCalled();
    expect(h.scope.notifyAiFailure).not.toHaveBeenCalled();
    expect(h.scope.setComposerSegments).not.toHaveBeenCalled();
    expect(h.scope.onMergeReferences).not.toHaveBeenCalled();
  });
  it("读图校验失败时不派发、不残留", async () => {
    const h = harness({ refs: true });
    h.scope.routeCreativeIntent.mockResolvedValue({ ...image, modelImagePromptValidated: false });
    await h[entry]();
    expect(h.events.map(e => e.active)).toEqual([true, false]);
    expect(h.scope.notifyAiFailure).toHaveBeenCalledOnce();
    expect(h.scope.dispatchImageGenerationTask).not.toHaveBeenCalled();
  });
  it.each(["text", "auto", "search"])("%s 不预占也不启动图片任务", async mode => {
    const h = harness(mode === "search" ? { model: "vod-mj", prompt: "帮我找几张极简海报参考图" } : { model: mode, prompt: "你好，介绍一下自己" });
    h.scope.routeCreativeIntent.mockResolvedValue({ ...image, mode: "text" });
    await h[entry]();
    expect(h.scope.notifyAiFailure).not.toHaveBeenCalled();
    expect(mode === "search" ? h.scope.searchReferenceImages : h.scope.callLLM).toHaveBeenCalledOnce();
    expect(h.events).toEqual([]);
    expect(h.scope.dispatchImageGenerationTask).not.toHaveBeenCalled();
  });
});

it("底部编辑技能等待读取原图期间只占一个槽，重复提交不会启动第二次规划", async () => {
  const h = harness({ refs: true, skill: "image_edit" });
  const gate = deferred<{ width: number; height: number }>();
  h.scope.getImageNaturalSize.mockReturnValue(gate.promise);
  const pending = h.bottom();
  await h.bottom();
  expect(h.scope.routeCreativeIntent).toHaveBeenCalledOnce();
  expect(h.scope.getImageNaturalSize).toHaveBeenCalledOnce();
  expect(h.events[0]).toMatchObject({ active: true, count: 1 });
  expect(h.scope.dispatchImageGenerationTask).not.toHaveBeenCalled();
  gate.resolve({ width: 100, height: 100 });
  await pending;
  expect(h.order).toEqual(["start", "route", "takeover", "pending", "completed", "finish"]);
  expect(h.scope.editImageWithPrompt).toHaveBeenCalledOnce();
});

it("首页停止发生在导入期间，撤下占位且不再启动路由", async () => {
  const h = harness({ refs: true, model: "vod-mj", prompt: "一只猫" });
  const gate = deferred<typeof reference[]>();
  h.scope.onImportHomeReferences.mockReturnValue(gate.promise);
  const pending = h.home();
  await Promise.resolve();
  expect(h.scope.onImportHomeReferences).toHaveBeenCalledOnce();
  h.scope.referenceSubmissionEpochRef.current++;
  h.scope.assistantAbortRef.current!.abort();
  expect(h.order).toEqual(["start", "finish"]);
  gate.resolve([reference]);
  await pending;
  expect(h.scope.routeCreativeIntent).not.toHaveBeenCalled();
  expect(h.scope.dispatchImageGenerationTask).not.toHaveBeenCalled();
});
