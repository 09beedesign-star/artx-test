import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { buildAssistantImageSlotPrompt, buildAssistantTextBoundary, prepareAssistantBatchPlan, resolveAssistantImageContext } from "@/lib/assistant-image-request";
import type { AssistantBatchPlan } from "@/lib/assistant-visual-plan";
import { isAiAbortError } from "@/lib/ai";
import { getExplicitReferenceSearchDecision } from "@/lib/ai-intent";
import { formatDocumentsForPrompt } from "@/lib/prompt-documents";
import { INSPIRATION_SAME_STYLE_MODEL_ID } from "@shared/image-models";
import { planAssistantPreparationOutputs, quoteAssistantImages } from "./assistant-submission-ui";
import { isSameStyleGeneration } from "@/lib/same-style-generation";
import { resolveImageRatio } from "@shared/image-ratios";
import { quoteAiUsage } from "@shared/ai-credit-policy";
import { resolveOutputSizeFromPromptAndSelector } from "@shared/prompt-size-intent";

const source = readFileSync(fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)), "utf8");
const ast = ts.createSourceFile("canvas.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function loadFunctions(names: string[], dependencies: Record<string, unknown> = {}) {
  const nodes = ast.statements.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text || ""));
  expect(nodes).toHaveLength(names.length);
  const code = ts.transpileModule(nodes.map(node => node.getText(ast)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  return new Function(...Object.keys(dependencies), `${code}; return { ${names.join(",")} };`)(...Object.values(dependencies));
}

function loadExpression(name: string, dependencies: Record<string, unknown>, includes = "") {
  const matches: ts.VariableDeclaration[] = [];
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name && node.initializer?.getText(ast).includes(includes)) matches.push(node);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  expect(matches).toHaveLength(1);
  const code = ts.transpileModule(`const result = ${matches[0].initializer!.getText(ast)};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(dependencies), `${code}; return result;`)(...Object.values(dependencies));
}

const rabbitBatchPlan: AssistantBatchPlan = {
  variants: [
    { variantId: 1, designDescription: "白兔双耳竖直，正面抱住一颗胡萝卜，身体为圆润梨形", distinction: "以双爪环抱胡萝卜和梨形身体形成稳定的居中轮廓" },
    { variantId: 2, designDescription: "白兔单耳向左折下，侧身抬起右爪，短尾露在右后方", distinction: "用单侧折耳和抬爪问候形成不对称剪影" },
    { variantId: 3, designDescription: "白兔双耳向外张开，蜷腿坐下，前爪平放在膝盖上", distinction: "通过外张双耳与蜷坐姿态形成低重心扇形轮廓" },
    { variantId: 4, designDescription: "白兔两耳向后倾斜，身体前冲，后腿蹬地跃起", distinction: "以后倾耳朵和腾空后腿表现向前跳跃的动势" },
    { variantId: 5, designDescription: "白兔一耳竖起一耳弯成弧，双爪托腮，椭圆脸略向右偏", distinction: "用高低耳与托腮动作突出安静思考的表情" },
    { variantId: 6, designDescription: "白兔双耳并拢垂向背部，侧卧伸展前腿，圆尾贴近后腿", distinction: "以贴背长耳和侧卧伸腿形成细长水平轮廓" },
    { variantId: 7, designDescription: "白兔双耳交叉成窄弧，踮脚举起双爪，腹部保持小圆形", distinction: "用交叉耳和高举前爪构成纵向拉长的欢呼姿态" },
    { variantId: 8, designDescription: "白兔双耳自然下垂，背朝观众回头，圆尾位于身体下方中央", distinction: "通过背身回望与居中的圆尾呈现背面识别特征" },
    { variantId: 9, designDescription: "白兔双耳分别向前弯曲，双腿盘坐，一只前爪轻触鼻尖", distinction: "以前弯双耳和触鼻动作形成紧凑的盘坐轮廓" },
  ],
};

const rabbitBatchPrompt = "参考附件白兔设计，保留白色主体和简洁矢量风格，不添加文字；允许变化耳形、姿态、表情和手持道具，生成9个方案分三张每张三个1920*1080";

describe("画布生成原始输入与实际附件", () => {
  it("首页与底部真实 payload 消费规划张数、像素与完整引用", () => {
    const prompt = "生成9个方案分三张每张三个1920*1080";
    const plan = planAssistantPreparationOutputs({ prompt, selectorCount: 1 });
    const size = resolveOutputSizeFromPromptAndSelector({ prompt, selectorRatio: "auto", resolvedSelectorRatio: "9:16" });
    const refs = [{ id: "a", src: "a.png", title: "图1" }];
    const homePayload = loadExpression("imagePayload", {
      projectId: "p", imagePrompt: prompt, payload: { model: "manual" }, AUTO_AI_MODEL: { id: "auto" },
      homeSelectedImageModel: "manual", assistantImageModel: { id: "fallback" }, homeSizeDecision: size,
      outputPlan: plan, hasImportedReferences: true, importedReferences: refs, generationId: "home",
    }, 'style: "首页创作"');
    const bottomPayload = loadExpression("payload", {
      projectId: "p", finalImagePrompt: prompt, selectedGenerationModel: "manual", bottomSizeDecision: size,
      bottomPromptCount: plan.count, submittedRefs: refs, generationId: "bottom", targetDisplaySize: undefined,
      getImageDisplaySizeForRatio: () => ({ w: 320, h: 180 }),
    }, 'style: "智能判断"');
    for (const payload of [homePayload, bottomPayload]) expect(payload).toMatchObject({
      count: 3, targetWidth: 1920, targetHeight: 1080, referencesEnabled: true, referencedAssets: refs, model: "manual",
    });
  });

  it("首页参考图部分或全部导入失败时执行真实守卫停止，完整导入才继续", () => {
    const matches: ts.IfStatement[] = [];
    function visit(node: ts.Node) {
      if (ts.isIfStatement(node) && node.expression.getText(ast) === "importedReferences.length !== handoffReferences.length") matches.push(node);
      ts.forEachChild(node, visit);
    }
    visit(ast);
    expect(matches).toHaveLength(1);
    const code = ts.transpileModule(matches[0].getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const validate = new Function("importedReferences", "handoffReferences", code);
    expect(() => validate([], [1, 2])).toThrow("未完整载入");
    expect(() => validate([1], [1, 2])).toThrow("未完整载入");
    expect(() => validate([1, 2], [1, 2])).not.toThrow();
    expect(() => validate([], [])).not.toThrow();
  });

  it("真实编辑模型表达式保留手选模型，不被默认模型覆盖", () => {
    const dependencies = { preferGemForComposedReferences: false, assistantAutoMode: false,
      assistantImageModel: { id: "manual-model" }, COMPOSED_REFERENCE_IMAGE_MODEL_ID: "gem", DEFAULT_IMAGE_AI_MODEL_ID: "default" };
    expect(loadExpression("referenceEditModelId", dependencies)).toBe("manual-model");
    expect(loadExpression("referenceEditModelId", { ...dependencies, assistantAutoMode: true })).toBe("default");
    expect(loadExpression("referenceEditModelId", { ...dependencies, preferGemForComposedReferences: true })).toBe("gem");
  });
  it("无 Skill 时只使用用户原始内容，有 Skill 时用户约束优先且不混入模型自由改写", () => {
    const { buildSkillAppliedImagePrompt } = loadFunctions(["buildSkillAppliedImagePrompt"], { buildAssistantTextBoundary });
    const input = { activeSkill: null, skillContext: "", userPrompt: "只画蓝色杯子 1920*1080", imagePrompt: "画一只红色猫" };
    const plainPrompt = buildSkillAppliedImagePrompt(input);
    expect(plainPrompt).toBe(`${input.userPrompt}\n\n${buildAssistantTextBoundary()}`);
    expect(plainPrompt).not.toContain(input.imagePrompt);
    const skillPrompt = buildSkillAppliedImagePrompt({ ...input, activeSkill: { id: "s" }, skillContext: "使用矢量方法" });
    expect(skillPrompt).toContain(`用户原始提示（生成内容的最高约束）：${input.userPrompt}`);
    expect(skillPrompt).toContain("Skill 仅提供执行方法；不得覆盖用户指定的主体、文字、数量、尺寸或引用关系。");
    expect(skillPrompt).toContain("使用矢量方法");
    expect(skillPrompt).toContain(buildAssistantTextBoundary());
    expect(skillPrompt).not.toContain(input.imagePrompt);
  });

  it("交错注释、图片与重复引用使用唯一真实附件序号", () => {
    const { getAssistantComposerPrompt, getAssistantComposerVisualReferences } = loadFunctions([
      "getAssistantComposerPrompt", "getAssistantComposerVisualReferences",
    ]);
    const image = (id: string, src: string) => ({ id: `seg-${id}`, type: "image", asset: { id, src, title: id } });
    const annotation = { id: "ann", type: "annotation", annotation: { id: "same", src: "ann.png", title: "局部", text: "改颜色", x: 10, y: 20 } };
    const segments = [annotation, image("same", "image.png"), image("empty", " "), image("same", "image.png"), { type: "text", text: "保留图2" }];
    const refs = getAssistantComposerVisualReferences(segments);
    expect(refs.map((ref: { src: string }) => ref.src)).toEqual(["ann.png", "image.png"]);
    const prompt = getAssistantComposerPrompt(segments);
    expect(prompt).toContain("引用图 1（注释）");
    expect(prompt.match(/引用图 2：same/g)).toHaveLength(2);
    expect(prompt).not.toContain("引用图 3");
    expect(prompt).not.toContain("empty");
  });

  it("实际悬停入口去重图和注释，自动模式仅直接挂图时优先 gem", () => {
    const helpers = loadFunctions(["getAssistantComposerVisualReferences", "getAssistantComposerImages"]);
    const asset = { id: "same", src: "a.png", title: "主体" };
    const image = { type: "image", asset };
    const annotation = { type: "annotation", annotation: { ...asset, src: "b.png" } };
    const composerSegments = [image, image, annotation, { type: "image", asset: { ...asset, id: "empty", src: " " } }];
    const dependencies = {
      ...helpers, quoteAssistantImages, resolveAssistantImageContext, isSameStyleGeneration, resolveImageRatio,
      assistantModelPanelCategory: "image", assistantModelTab: "image", assistantAutoMode: true,
      assistantImageModel: { id: "vod-mj" }, COMPOSED_REFERENCE_IMAGE_MODEL_ID: "vod-gem",
      availableAssistantImageModels: [{ id: "vod-gem" }], activeSkill: null, assistantImageRatio: "1:1",
      composerSegments, composerImages: helpers.getAssistantComposerImages(composerSegments),
      composerText: "画风景", composerPrompt: "画风景", promptDocuments: { documents: [] },
      messages: [], memorySources: [], sameStyleReferenceIdsRef: { current: new Set() },
      getExplicitReferenceSearchDecision, formatDocumentsForPrompt, contextLabel: "",
    };
    const credits = (model: string, referenceImageCount: number) => quoteAiUsage({ capability: "text_to_image", model, referenceImageCount }).chargedCredits;
    expect(loadExpression("quoteAssistantCount", dependencies)(1).credits).toBe(credits("vod-gem", 2));
    expect(loadExpression("quoteAssistantCount", { ...dependencies, availableAssistantImageModels: [] })(1).credits).toBe(credits("auto", 2));
    expect(loadExpression("quoteAssistantCount", { ...dependencies, composerSegments: [annotation], composerImages: [] })(1).credits).toBe(credits("auto", 1));
    const history = { ...dependencies, composerSegments: [], composerImages: [],
      messages: [{ role: "user", content: "画风景" }, { role: "assistant", content: "", contextImages: [{ src: "result.png" }] }],
    };
    expect(loadExpression("quoteAssistantCount", { ...history, composerPrompt: "继续画上一张图" })(1).credits).toBe(credits("auto", 1));
    expect(loadExpression("quoteAssistantCount", { ...history, composerPrompt: "" })(1).credits).toBe(credits("auto", 0));
    expect(loadExpression("quoteAssistantCount", { ...history, composerSegments: [{ type: "text", text: "帮我找一些风景参考图" }] })(1)).toBeUndefined();
    const model = INSPIRATION_SAME_STYLE_MODEL_ID;
    const sameStyle = { ...dependencies, assistantAutoMode: false, assistantImageModel: { id: model },
      composerSegments: [image], sameStyleReferenceIdsRef: { current: new Set([asset.id]) },
      memorySources: [{ layer: "project", text: "输出尺寸 2048×2048" }],
    };
    expect(loadExpression("quoteAssistantCount", sameStyle)(1).credits).toBe(credits(model, 1));
    expect(loadExpression("quoteAssistantCount", { ...sameStyle, sameStyleReferenceIdsRef: { current: new Set() } })(1).credits)
      .toBe(quoteAiUsage({ capability: "text_to_image", model, referenceImageCount: 1, resolutionTier: "2k" }).chargedCredits);
  });

  it("多图缺失或越界底图必须失败关闭，单图可唯一定位", () => {
    const { resolveTargetReferenceIndex } = loadFunctions(["resolveTargetReferenceIndex"]);
    expect(resolveTargetReferenceIndex(1)).toBe(0);
    expect(resolveTargetReferenceIndex(3, 2)).toBe(1);
    for (const index of [undefined, 0, 4, 1.2, NaN]) expect(() => resolveTargetReferenceIndex(3, index)).toThrow("未能确认");
    expect(() => resolveTargetReferenceIndex(0)).toThrow();
  });

  it("任何生成入口引用图理解未验证、text 或缺失决定都不得生成", () => {
    const { requireValidatedImageReferences } = loadFunctions(["requireValidatedImageReferences"]);
    for (const decision of [null, { mode: "text", modelImagePromptValidated: true }, { mode: "image" }]) {
      expect(() => requireValidatedImageReferences(1, decision)).toThrow("未提交图片任务");
    }
    expect(() => requireValidatedImageReferences(1, { mode: "image", modelImagePromptValidated: true })).not.toThrow();
    expect(() => requireValidatedImageReferences(0, null)).not.toThrow();
  });

  it("编辑底图前置会明确传递原文编号到实际附件映射", () => {
    const { buildReferenceOrderMapping } = loadFunctions(["buildReferenceOrderMapping"]);
    const mapping = buildReferenceOrderMapping(3, 1);
    expect(mapping).toContain("原文引用图 2 → 实际附件 1（编辑底图）");
    expect(mapping).toContain("原文引用图 1 → 实际附件 2（参考素材）");
    expect(mapping).toContain("原文引用图 3 → 实际附件 3（参考素材）");
  });

  it("九方案三图每图仅消费自己的三项规划，以三次1920x1080模拟请求透传引用图", async () => {
    const generateAiImages = vi.fn(async () => ({ images: [{ src: "result.png", width: 1920, height: 1080 }] }));
    const dispatchImageGenerationTask = vi.fn();
    const { generatePlannedPromptImages } = loadFunctions(["generatePlannedPromptImages", "getValidGeneratedImages"], {
      generateAiImages, dispatchImageGenerationTask, buildAssistantImageSlotPrompt, prepareAssistantBatchPlan, isAiAbortError,
    });
    const prompt = rabbitBatchPrompt;
    const outputPlan = planAssistantPreparationOutputs({ prompt, selectorCount: 1 });
    expect(outputPlan).toMatchObject({ count: 3, totalVariants: 9, variantsPerImage: 3, slots: [
      { variantIds: [1, 2, 3] }, { variantIds: [4, 5, 6] }, { variantIds: [7, 8, 9] },
    ] });
    const size = resolveOutputSizeFromPromptAndSelector({ prompt, selectorRatio: "auto", resolvedSelectorRatio: "9:16" });
    const references = [{ src: "reference.png", title: "用户参考" }];
    const result = await generatePlannedPromptImages({
      projectId: "p", generationId: "home-1", prompt, model: "selected-model", count: outputPlan.count,
      ratio: size.ratio, targetWidth: size.width, targetHeight: size.height, referencedAssets: references, referencesEnabled: true,
    }, outputPlan, new Map(), rabbitBatchPlan);
    expect(result.images).toHaveLength(3);
    expect(generateAiImages).toHaveBeenCalledTimes(3);
    generateAiImages.mock.calls.forEach((args, index) => {
      const payload = (args as unknown as [Record<string, unknown>])[0];
      expect(payload).toMatchObject({ count: 1, model: "selected-model", targetWidth: 1920, targetHeight: 1080, referencedAssets: references, parentTaskId: "home-1", generationId: `home-1-part-${index + 1}` });
      const slotPrompt = payload.prompt as string;
      const assignedIds = [index * 3 + 1, index * 3 + 2, index * 3 + 3];
      expect(slotPrompt).toContain(prompt);
      expect(slotPrompt).toContain(`当前仅执行第 ${index + 1}/3 张独立图片`);
      expect(slotPrompt).toContain(`本张仅呈现 3 个新方案：方案 ${assignedIds[0]}–${assignedIds[2]}（${assignedIds.join("、")}）`);
      expect(Array.from(slotPrompt.matchAll(/内部方案 (\d+)：/g), match => Number(match[1]))).toEqual(assignedIds);
      for (const variant of rabbitBatchPlan.variants) {
        if (assignedIds.includes(variant.variantId)) {
          expect(slotPrompt).toContain(variant.designDescription);
          expect(slotPrompt).toContain(variant.distinction);
        } else {
          expect(slotPrompt).not.toContain(variant.designDescription);
          expect(slotPrompt).not.toContain(variant.distinction);
        }
      }
      expect(slotPrompt).toContain(buildAssistantTextBoundary());
      expect(payload.backgroundStartedAt).toEqual(expect.any(Number));
    });
    expect(dispatchImageGenerationTask).toHaveBeenCalledTimes(6);
    expect(dispatchImageGenerationTask.mock.calls.map(([task]) => [task.generationId, task.status])).toEqual([
      ["home-1-part-1", "pending"], ["home-1-part-1", "completed"],
      ["home-1-part-2", "pending"], ["home-1-part-2", "completed"],
      ["home-1-part-3", "pending"], ["home-1-part-3", "completed"],
    ]);
  });

  it.each([undefined, 1, 2, 3, 4, 5, 6, 7, 8, 9])("整批规划未传或缺少方案 %s 时在任何 API 与 pending 前失败关闭", async missingId => {
    const generateAiImages = vi.fn();
    const dispatchImageGenerationTask = vi.fn();
    const { generatePlannedPromptImages } = loadFunctions(["generatePlannedPromptImages", "getValidGeneratedImages"], {
      generateAiImages, dispatchImageGenerationTask, buildAssistantImageSlotPrompt, prepareAssistantBatchPlan, isAiAbortError,
    });
    const outputPlan = planAssistantPreparationOutputs({ prompt: rabbitBatchPrompt, selectorCount: 1 });
    const incompletePlan = missingId === undefined ? undefined : {
      variants: rabbitBatchPlan.variants.filter(variant => variant.variantId !== missingId),
    };
    await expect(generatePlannedPromptImages({ generationId: "g", prompt: rabbitBatchPrompt, count: 3 }, outputPlan, new Map(), incompletePlan))
      .rejects.toThrow("整批方案规划不完整或重复，本次未提交图片任务。");
    expect(generateAiImages).not.toHaveBeenCalled();
    expect(dispatchImageGenerationTask).not.toHaveBeenCalled();
  });

  it("技能引用图同样强制读图，未验证规划停止生成", async () => {
    const routeCreativeIntent = vi.fn().mockResolvedValueOnce({ mode: "text" }).mockResolvedValueOnce({ mode: "image", modelImagePromptValidated: true, targetImageIndex: 2 });
    const { planSkillImageReferences } = loadFunctions(["planSkillImageReferences", "requireValidatedImageReferences"], { routeCreativeIntent });
    const input = { module: "skill", model: "text", prompt: "以图2为底图", referencedAssets: [{ id: "a", src: "a.png" }, { id: "b", src: "b.png" }] };
    await expect(planSkillImageReferences(input)).rejects.toThrow("未提交图片任务");
    await expect(planSkillImageReferences(input)).resolves.toMatchObject({ targetImageIndex: 2 });
    expect(routeCreativeIntent).toHaveBeenLastCalledWith({ ...input, forceModelDecision: true, preferImageWhenReferences: true });
  });

  it("缺少类别规划时分图器在任何请求之前停止", async () => {
    const generateAiImages = vi.fn();
    const dispatchImageGenerationTask = vi.fn();
    const { generatePlannedPromptImages } = loadFunctions(["generatePlannedPromptImages", "getValidGeneratedImages"], {
      generateAiImages, dispatchImageGenerationTask, buildAssistantImageSlotPrompt, prepareAssistantBatchPlan, isAiAbortError,
    });
    await expect(generatePlannedPromptImages({ generationId: "g", prompt: "延伸方案1", count: 1 }, { count: 1, slots: [{ category: "1" }] })).rejects.toThrow("编号延伸缺少有效读图规划，本次未提交图片任务。");
    expect(generateAiImages).not.toHaveBeenCalled();
    expect(dispatchImageGenerationTask).not.toHaveBeenCalled();
  });

  it("第二张失败时不补发、不覆盖第一张已完成结果", async () => {
    const generateAiImages = vi.fn().mockResolvedValueOnce({ images: [{ src: "first.png" }] }).mockRejectedValueOnce(new Error("第二张失败"));
    const dispatchImageGenerationTask = vi.fn();
    const { generatePlannedPromptImages } = loadFunctions(["generatePlannedPromptImages", "getValidGeneratedImages"], { generateAiImages, dispatchImageGenerationTask, buildAssistantImageSlotPrompt, prepareAssistantBatchPlan, isAiAbortError });
    await expect(generatePlannedPromptImages({ generationId: "g", prompt: "生成3张图", count: 3 }, { count: 3, slots: [{}, {}, {}] })).rejects.toThrow("第二张失败");
    expect(generateAiImages).toHaveBeenCalledTimes(2);
    expect(dispatchImageGenerationTask.mock.calls.map(([task]) => [task.generationId, task.status])).toEqual([
      ["g-part-1", "pending"], ["g-part-1", "completed"], ["g-part-2", "pending"], ["g-part-2", "failed"],
    ]);
  });
});
