import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getExplicitReferenceSearchDecision } from "@/lib/ai-intent";
import { assistantBatchRequirement, buildAssistantTextBoundary, buildAssistantImagePrompt, resolveAssistantImageContext, requestedImageCategories, prepareAssistantBatchPlan, prepareAssistantCategoryPrompts, shouldEditAssistantReferences } from "@/lib/assistant-image-request";
import { planAssistantPreparationOutputs, resolveAssistantConversationExecution, buildAssistantVisualRequirementContext, beginAssistantPreparation, ASSISTANT_PREPARATION_EVENT, updateAssistantPreparationNodes, mergeAssistantPreparationNodes, type AssistantPreparationEvent } from "./assistant-submission-ui";
import { resolveEditAspectLock } from "@shared/edit-aspect-lock";
import type { Node } from "@xyflow/react";
import { VIEWPOINT_LOCK_PROMPT_ZH } from "@shared/viewpoint-lock";
import { buildRegionEditPromptPrefix, createLassoRegion, isUsableRegionSelection, type RegionSelection } from "./region-select-mask";

// 间接导入的意图解析模块也不能触达付费接口。
vi.mock("@/lib/ai", () => ({
  callLLM: vi.fn(() => { throw new Error("行为测试禁止真实模型调用"); }),
  generateImages: vi.fn(() => { throw new Error("行为测试禁止真实模型调用"); }),
}));

const source = readFileSync(join(__dirname, "InfiniteCanvas.tsx"), "utf8");
const ast = ts.createSourceFile("InfiniteCanvas.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const owners = ast.statements.filter((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === "InnerCanvas");
expect(owners, "InnerCanvas 必须唯一").toHaveLength(1);
const declarations = owners[0].body!.statements.flatMap(statement =>
  ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : []);
const submissions = declarations.filter(node => ts.isIdentifier(node.name) && node.name.text === "handleAssetEditSubmit");
expect(submissions, "真实提交闭包必须唯一").toHaveLength(1);
const initializer = submissions[0].initializer!;
if (!ts.isCallExpression(initializer) || initializer.expression.getText(ast) !== "useCallback") {
  throw new Error("真实提交闭包不再由 useCallback 定义");
}
const submitSource = initializer.arguments[0].getText(ast);

function evaluate(text: string, context: Record<string, unknown>) {
  const { outputText } = ts.transpileModule(text, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None },
  });
  return new Function(...Object.keys(context), outputText)(...Object.values(context));
}
const skillPromptFunctions = ast.statements.filter((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === "buildSkillAppliedImagePrompt");
expect(skillPromptFunctions).toHaveLength(1);
const buildSkillAppliedImagePrompt = evaluate(
  `${skillPromptFunctions[0].getText(ast)}; return buildSkillAppliedImagePrompt;`,
  { buildAssistantTextBoundary }
);

const MASK_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const LATEST_SOURCE = "data:image/png;base64,bGF0ZXN0LXZpc2libGU=";
const STALE_SOURCE = "data:image/png;base64,c3RhbGUtcGFuZWw=";
const lasso = createLassoRegion([
  { x: 0.1, y: 0.1 }, { x: 0.8, y: 0.1 }, { x: 0.8, y: 0.3 },
  { x: 0.3, y: 0.3 }, { x: 0.3, y: 0.8 }, { x: 0.1, y: 0.8 },
])!;
expect(lasso?.kind).toBe("lasso");
const target = { nodeId: "region-source", title: "当前图片", src: STALE_SOURCE };
const payload = (count = 1) => ({
  prompt: "把套索区域改成蓝色，保留其他内容", model: "vod-jimeng", references: [] as Array<{ id: string; title: string; src: string }>,
  ratio: "auto", count, skill: null, region: structuredClone(lasso),
});
type DerivedInput = {
  backgroundTaskInput?: Record<string, unknown>;
  run: () => Promise<{ images: unknown[]; providerTaskIds: string[] }>;
  [key: string]: unknown;
};

/**
 * 执行完整 InnerCanvas.handleAssetEditSubmit（不是手写局部块）。
 * 不挂载 React、不执行 useCallback 依赖数组或真实任务恢复守护器；任务容器只记录参数，
 * 按测试场景执行生产 run 回调。几何验证、规划及提示词使用真实实现；蒙版返回固定 PNG，
 * 像素正确性由 region-select-mask.behavior.test.ts 负责。所有模型入口均为本地 mock。
 */
function harness(options: { foreground?: boolean; visibleSource?: string; submitText?: string } = {}) {
  const modelApis = {
    editImageWithPrompt: vi.fn(async (_input: Record<string, unknown>) => ({
      images: [{ src: "data:image/png;base64,bW9ja2VkLXJlc3VsdA==" }], providerTaskIds: ["mock-provider-task"],
    })),
    callLLM: vi.fn(), searchReferenceImages: vi.fn(), routeCreativeIntent: vi.fn(),
    planSkillImageReferences: vi.fn(), generatePlannedPromptImages: vi.fn(), generateAiImages: vi.fn(),
  };
  let previews: Node[] = [];
  const validation = ast.statements.filter((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "requireValidatedImageReferences");
  expect(validation).toHaveLength(1);
  let result: Awaited<ReturnType<DerivedInput["run"]>> | undefined;
  const context = {
    ...modelApis, editAsset: target, projectId: "region-behavior-project",
    resolveAssistantImageContext, buildAssistantImagePrompt, prepareAssistantBatchPlan, prepareAssistantCategoryPrompts,
    resolveAssistantConversationExecution, requestedImageCategories, buildAssistantVisualRequirementContext,
    shouldEditAssistantReferences, resolveEditAspectLock, beginAssistantPreparation, ASSISTANT_PREPARATION_EVENT,
    requireValidatedImageReferences: evaluate(`${validation[0].getText(ast)}; return requireValidatedImageReferences;`, {}),
    getLatestAssetImageSource: vi.fn((_id: string) => LATEST_SOURCE as string),
    assetPreparationRef: { current: new Map<string, AbortController>() },
    getImageNaturalSize: vi.fn(async () => ({ width: 800, height: 600 })),
    assistantConversationSnapshotRef: { current: { projectId: "region-behavior-project", messages: [] as unknown[] } },
    AUTO_AI_MODEL: { id: "auto" }, DEFAULT_TEXT_MODEL: "mock-text",
    window: { dispatchEvent(event: CustomEvent<AssistantPreparationEvent>) {
      if (event.type === ASSISTANT_PREPARATION_EVENT) previews = updateAssistantPreparationNodes(previews, event.detail, "region-behavior-project", { x: 0, y: 0 });
    } },
    requireAiAccess: vi.fn(() => true),
    nodesRef: { current: [{ id: target.nodeId, type: "asset", data: { localSrc: LATEST_SOURCE }, position: { x: 20, y: 40 } }] },
    assetReferenceEpochRef: { current: 0 }, assetEditInFlightRef: { current: new Set<string>() },
    assetReferenceInFlightRef: { current: new Set<string>() },
    isUsableRegionSelection, getExplicitReferenceSearchDecision, TEXT_AI_MODELS: [{ id: "manual-text" }],
    getAssetBusyState: vi.fn(() => ({ busy: false })), toast: vi.fn(), notifyAiFailure: vi.fn(),
    getVisibleAssetImageSource: vi.fn(async () => options.visibleSource ?? LATEST_SOURCE),
    getCanvasNodeSize: vi.fn(() => ({ width: 800, height: 600 })),
    createRegionSelectMask: vi.fn(async (_src: string, _region: RegionSelection) => ({ maskSrc: MASK_PNG, width: 800, height: 600 })),
    planAssistantImageOutputs: planAssistantPreparationOutputs, assistantBatchRequirement,
    getSkillPreferredRatio: vi.fn(() => ""), inferImageRatio: vi.fn(() => "4:3"),
    VIEWPOINT_LOCK_PROMPT_ZH, buildRegionEditPromptPrefix, buildSkillAppliedImagePrompt,
    buildSkillPromptContext: vi.fn(), DEFAULT_IMAGE_AI_MODEL_ID: "unused-default-image",
    getDerivedImagePlacement: vi.fn(() => ({ x: 900, y: 40 })), dispatchImageGenerationTask: vi.fn(),
    runDerivedImageGeneration: vi.fn(async (input: DerivedInput) => {
      if (options.foreground || !input.backgroundTaskInput) result = await input.run();
    }),
  };
  const submit = evaluate(`return (${options.submitText ?? submitSource});`, context) as (input: Omit<ReturnType<typeof payload>, "region"> & { region?: RegionSelection | null }) => Promise<unknown>;
  const display = () => mergeAssistantPreparationNodes(context.nodesRef.current, previews, context.projectId);
  return { context, modelApis, submit, display, get result() { return result; } };
}

function expectRegionInput(input: unknown, imageSrc = LATEST_SOURCE) {
  expect(input).toMatchObject({ imageSrc, maskSrc: MASK_PNG, operation: "annotation_edit", preserveSource: true, regionSelectEdit: true });
}

async function expectSuccess(count: number, foreground: boolean, submitText = submitSource, visibleSource = LATEST_SOURCE) {
  const h = harness({ foreground, submitText, visibleSource });
  const input = payload(count);
  const expectedImageSrc = visibleSource || STALE_SOURCE;
  await h.submit(input);
  expect(h.context.notifyAiFailure).not.toHaveBeenCalled();
  expect(h.context.createRegionSelectMask).toHaveBeenCalledOnce();
  expect(h.context.createRegionSelectMask).toHaveBeenCalledWith(expectedImageSrc, input.region);
  const geometry = h.context.createRegionSelectMask.mock.calls[0][1];
  expect(geometry).toEqual(lasso);
  expect(geometry.kind).toBe("lasso");
  expect(h.context.dispatchImageGenerationTask).toHaveBeenCalledOnce();
  const [placeholder, projectId] = h.context.dispatchImageGenerationTask.mock.calls[0];
  expect(projectId).toBe(h.context.projectId);
  expect(placeholder).toMatchObject({ status: "pending", count, editMode: true, sourceImageSrc: expectedImageSrc, sourceBackgroundSrc: expectedImageSrc });
  expect(h.context.runDerivedImageGeneration).toHaveBeenCalledOnce();
  const derived = h.context.runDerivedImageGeneration.mock.calls[0][0];
  expect(derived).toMatchObject({ resultCount: count, localRepaint: true, generationId: placeholder.generationId });
  expect(placeholder.prompt).toBe(`${VIEWPOINT_LOCK_PROMPT_ZH}\n${buildRegionEditPromptPrefix(input.region)}\n${buildSkillAppliedImagePrompt({ activeSkill: null, skillContext: "", userPrompt: input.prompt, imagePrompt: "" })}`);
  expect(derived.prompt).toBe(placeholder.prompt);
  if (count === 1) {
    expectRegionInput(placeholder.backgroundTaskInput, expectedImageSrc);
    expectRegionInput(derived.backgroundTaskInput, expectedImageSrc);
    expect(placeholder.backgroundTaskInput).toMatchObject({ capability: "image_edit", taskId: placeholder.generationId, prompt: placeholder.prompt, model: input.model, images: [], targetWidth: 800, targetHeight: 600 });
    expect(derived.backgroundTaskInput).toEqual({ ...placeholder.backgroundTaskInput, taskId: undefined });
    expect(derived.inPlaceRepaintNodeId).toBe(target.nodeId);
    expect(placeholder.inPlaceRepaintNodeId).toBe(target.nodeId);
  } else {
    expect(placeholder.backgroundTaskInput).toBeUndefined();
    expect(derived.backgroundTaskInput).toBeUndefined();
    expect(derived.inPlaceRepaintNodeId).toBeUndefined();
    expect(placeholder.inPlaceRepaintNodeId).toBeUndefined();
  }
  const directCalls = foreground || count > 1 ? count : 0;
  expect(h.modelApis.editImageWithPrompt).toHaveBeenCalledTimes(directCalls);
  h.modelApis.editImageWithPrompt.mock.calls.forEach(([call], index) => {
    expectRegionInput(call, expectedImageSrc);
    expect(call).toMatchObject({ generationId: `${placeholder.generationId}-img${index}`, parentTaskId: placeholder.generationId, prompt: placeholder.prompt, model: input.model, referencedAssets: [], targetWidth: 800, targetHeight: 600 });
  });
  if (directCalls) {
    expect(h.result?.images).toHaveLength(count);
    expect(h.result?.providerTaskIds).toHaveLength(count);
  }
  Object.entries(h.modelApis).filter(([name]) => name !== "editImageWithPrompt").forEach(([, api]) => expect(api).not.toHaveBeenCalled());
  expect(h.context.assetEditInFlightRef.current.size).toBe(0);
  return h;
}

function expectZeroApi(h: ReturnType<typeof harness>) {
  Object.values(h.modelApis).forEach(api => expect(api).not.toHaveBeenCalled());
  expect(h.context.dispatchImageGenerationTask).not.toHaveBeenCalled();
  expect(h.context.runDerivedImageGeneration).not.toHaveBeenCalled();
  expect(h.context.assetEditInFlightRef.current.size).toBe(0);
}

describe("悬浮编辑：实际提交和画布展示", () => {
  const decision = { mode: "image", modelImagePromptValidated: true };
  it.each(["天空调暖一点", "海报上的猫变成橘色", "对比度降低一点", "再亮一点", "不要新建节点，把天空调暖一点"])("单图不靠关键词，且不沿用旧对话的批量张数：%s", async prompt => {
    const h = harness();
    h.context.assistantConversationSnapshotRef.current.messages.push({ role: "user", content: "生成三张海报", contextImages: [{ src: LATEST_SOURCE }] });
    h.modelApis.routeCreativeIntent.mockResolvedValue(decision);
    await h.submit({ ...payload(), region: null, prompt });
    expect(h.context.notifyAiFailure).not.toHaveBeenCalled();
    expect(h.modelApis.generatePlannedPromptImages).not.toHaveBeenCalled();
    expect(h.context.runDerivedImageGeneration).toHaveBeenCalledWith(expect.objectContaining({
      inPlaceRepaintNodeId: target.nodeId, resultCount: 1,
      backgroundTaskInput: expect.objectContaining({ capability: "image_edit", imageSrc: LATEST_SOURCE, prompt: expect.stringContaining(prompt) }),
    }));
  });
  it.each([null, lasso])("读图期间替换或删除目标，旧编辑不能再派发", async region => {
    const h = harness();
    h.modelApis.routeCreativeIntent.mockResolvedValue(decision);
    const pending = h.submit({ ...payload(), region, prompt: "天空调暖一点" });
    h.context.getLatestAssetImageSource.mockReturnValue(region ? "" : "changed.png");
    await pending;
    expect(h.context.runDerivedImageGeneration).not.toHaveBeenCalled();
    expect(h.context.dispatchImageGenerationTask).not.toHaveBeenCalled();
    expect(h.display()).toEqual(h.context.nodesRef.current);
    expect(h.context.assetEditInFlightRef.current.size).toBe(0);
  });
  it("撤销准备立即清除预览，旧回调不能释放新提交的锁", async () => {
    const h = harness();
    h.modelApis.routeCreativeIntent.mockResolvedValue(decision);
    const pending = h.submit({ ...payload(), region: null, prompt: "天空调暖一点" });
    h.context.assetPreparationRef.current.get(target.nodeId)!.abort();
    expect(h.display()).toEqual(h.context.nodesRef.current);
    expect(h.context.assetEditInFlightRef.current.size).toBe(0);
    h.context.assetEditInFlightRef.current.add(target.nodeId);
    await pending;
    expect(h.context.assetEditInFlightRef.current.has(target.nodeId)).toBe(true);
    expect(h.modelApis.routeCreativeIntent).not.toHaveBeenCalled();
    expect(h.context.runDerivedImageGeneration).not.toHaveBeenCalled();
  });
  it.each([null, lasso])("原图在第一次异步读取前就忙碌，准备失败清除展示且不派发任务", async region => {
    const h = harness();
    h.modelApis.routeCreativeIntent.mockRejectedValue(new Error("规划失败"));
    h.context.createRegionSelectMask.mockRejectedValue(new Error("蒙版失败"));
    const pending = h.submit({ ...payload(), region, prompt: "天空调暖一点" });
    const during = h.display();
    await pending;
    expect(during).toHaveLength(1);
    expect(during[0]).toMatchObject({ id: target.nodeId, data: { inPlaceRepainting: true, isGeneratingImage: true, localSrc: LATEST_SOURCE } });
    expect(h.display()).toEqual(h.context.nodesRef.current);
    expect(h.display()[0].data.isGeneratingImage).toBeUndefined();
    expect(h.context.runDerivedImageGeneration).not.toHaveBeenCalled();
    expect(h.context.dispatchImageGenerationTask).not.toHaveBeenCalled();
  });
  it.each([[2, "生成两张海报"], [1, "保留原图，另外生成一张海报"]] as const)("新图 %i：立即展示，验证后才交给真实任务", async (count, prompt) => {
    const h = harness();
    h.modelApis.routeCreativeIntent.mockResolvedValue(decision);
    const pending = h.submit({ ...payload(count), region: null, prompt });
    const during = h.display();
    expect(h.modelApis.generatePlannedPromptImages).not.toHaveBeenCalled();
    await pending;
    expect(during).toHaveLength(count + 1);
    expect(during[0]).toEqual(h.context.nodesRef.current[0]);
    expect(h.context.runDerivedImageGeneration).not.toHaveBeenCalled();
    expect(h.modelApis.generatePlannedPromptImages).toHaveBeenCalledOnce();
    expect(h.display()).toHaveLength(1);
  });
});

describe("套索提交：执行完整真实生产闭包", () => {
  it("单图后台出口：占位及真实 backgroundTaskInput 保留蒙版与原图，容器不额外直调模型", async () => {
    await expectSuccess(1, false);
  });
  it("单图 run 回调：连同两个后台出口逐一保留四个局部编辑字段", async () => {
    await expectSuccess(1, true);
  });
  it("多结果逐张执行真实 runSingleEdit 并合并，禁用单图后台恢复及原地覆盖", async () => {
    await expectSuccess(3, true);
  });
  it("最新可见图为空时，蒙版与三个出口统一回落同一份 target.src", async () => {
    await expectSuccess(1, true, submitSource, "");
  });
  it("蒙版失败显式报错并释放锁，零模型/占位请求，同一闭包随后可重试", async () => {
    const h = harness({ foreground: true });
    h.context.createRegionSelectMask.mockRejectedValueOnce(new Error("蒙版像素读取失败"));
    await h.submit(payload());
    expect(h.context.notifyAiFailure).toHaveBeenCalledWith("局部重绘失败", "蒙版像素读取失败");
    expectZeroApi(h);
    await h.submit(payload());
    expect(h.modelApis.editImageWithPrompt).toHaveBeenCalledOnce();
    expect(h.context.assetEditInFlightRef.current.size).toBe(0);
  });
  it.each([
    ["不足三个顶点", { ...lasso, points: lasso.kind === "lasso" ? lasso.points.slice(0, 2) : [] }],
    ["包围盒与轮廓不一致", { ...lasso, w: lasso.w - 0.1 }],
    ["非有限坐标", { ...lasso, x: NaN }],
    ["退化零面积", { kind: "lasso", x: 0.1, y: 0.1, w: 0.7, h: 0.7, points: [{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.4 }, { x: 0.8, y: 0.8 }] }],
  ])("无效套索（%s）在读取图像及生成蒙版前拒绝，零 API", async (_label, region) => {
    const h = harness();
    await h.submit({ ...payload(), region: region as RegionSelection });
    expect(h.context.notifyAiFailure).toHaveBeenCalledWith("局部重绘未提交", expect.any(String));
    expect(h.context.getVisibleAssetImageSource).not.toHaveBeenCalled();
    expect(h.context.createRegionSelectMask).not.toHaveBeenCalled();
    expectZeroApi(h);
  });
  it("读取可见原图失败释放提交锁，可重试且不创建模型任务", async () => {
    const h = harness();
    h.context.getVisibleAssetImageSource.mockRejectedValueOnce(new Error("读取图片失败"));
    await h.submit(payload());
    expect(h.context.notifyAiFailure).toHaveBeenCalledWith("局部重绘未提交", "读取图片失败");
    expect(h.context.assetEditInFlightRef.current.size).toBe(0);
    expect(h.context.createRegionSelectMask).not.toHaveBeenCalled();
    expectZeroApi(h);
    await h.submit(payload());
    expect(h.context.createRegionSelectMask).toHaveBeenCalledTimes(1);
  });
  it("有效套索带额外参考图时拒绝，不能降级为整图编辑", async () => {
    const h = harness();
    await h.submit({ ...payload(), references: [{ id: "extra", title: "额外参考", src: MASK_PNG }] });
    expect(h.context.notifyAiFailure).toHaveBeenCalledWith("局部重绘未提交", expect.any(String));
    expect(h.context.getVisibleAssetImageSource).not.toHaveBeenCalled();
    expect(h.context.createRegionSelectMask).not.toHaveBeenCalled();
    expectZeroApi(h);
  });
});

// 只在内存内改写闭包副本，每个出口各删一个字段，确保行为断言不是被兄弟出口骗绿。
describe("三个出口的字段丢失：内存变异自证", () => {
  const fields = ["maskSrc", "operation", "preserveSource", "regionSelectEdit"];
  const closureAst = ts.createSourceFile("submit.ts", `const submit = ${submitSource};`, ts.ScriptTarget.Latest, true);
  const fieldNodes: Record<string, ts.PropertyAssignment[]> = {};
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) && fields.includes(node.name.getText(closureAst))) {
      const field = node.name.getText(closureAst);
      if (field !== "operation" || node.initializer.getText(closureAst).includes("annotation_edit")) {
        (fieldNodes[field] ??= []).push(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(closureAst);
  it.each(fields.flatMap(field => [0, 1, 2].map(exit => ({ field, exit }))))("出口 $exit 丢失 $field 必须被真实行为抓红", async ({ field, exit }) => {
    expect(fieldNodes[field], `${field} 的生产出口数应为三个`).toHaveLength(3);
    const node = fieldNodes[field][exit];
    const offset = "const submit = ".length;
    // 改成无意义的字段名，保持合法语法，但目标出口不再有该字段。
    const start = node.name.getStart(closureAst) - offset;
    const end = node.name.end - offset;
    const mutated = submitSource.slice(0, start) + `lost_${field}` + submitSource.slice(end);
    await expect(expectSuccess(1, true, mutated)).rejects.toThrow(/expected/);
  });
});
