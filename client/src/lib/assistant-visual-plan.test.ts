import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildAssistantContext, inferCreativeIntentDecision, routeCreativeIntent } from "./ai-intent";
import { buildAssistantBatchPlanInstruction, buildAssistantVisualPlanInstruction, validateAssistantBatchPlan, validateAssistantVisualPlans, type AssistantBatchRequirement } from "./assistant-visual-plan";
import { buildAssistantCombinedCategoryPrompt, buildAssistantTextBoundary, planAssistantImageOutputs, prepareAssistantCategoryPrompts, resolveAssistantImageContext } from "./assistant-image-request";

const { callLLM } = vi.hoisted(() => ({ callLLM: vi.fn() }));
vi.mock("@/lib/ai", () => ({ callLLM, generateImages: vi.fn() }));
const prompt = "围绕01、03、05、09和10. 每个风格分别设计五款延伸方案。我要五张图分开，每张图单独呈现一个方案大类的方案。不要混在一起。";
const categories = ["01", "03", "05", "09", "10"];
// 2026-12-07唯一一次真实调用返回的正文夹具，未经补齐类别；不是伪造的成功响应。
const realFailedResponse = { mode: "image", reply: "针对01、03、05、09、10五个风格分别生成五张独立图，每张展示该风格下的5款延伸方案，共5张图依次输出。", imagePrompt: "MWN motorcycle brand logo design sheet — Style 01 extended series: 5 logo variations on a single canvas, arranged in a clean grid. All variations are based on the same visual language as Style 01 from the original MWN set — geometric letterform fusion, international high-end motorsport identity. Each variant subtly evolves the composition: adjust stroke weight, negative space, symmetry axis, or emblem framing. Black and silver on white background. Labels: 01-A, 01-B, 01-C, 01-D, 01-E. High contrast, vector-clean rendering, premium automotive brand aesthetic referencing Audi, BMW, Ducati.", searchQuery: "", followUp: "", reason: "用户明确要求产出5张独立图，每张呈现一个风格大类的5款延伸方案，属于明确的批量生图指令。", confidence: "high" };
// 下面只用于验证协议和类别隔离，不是模型真实读图结果或语义验收。
const plans = () => categories.map((category, i) => ({ category, sourceImageIndex: 1, visualDescription: `fixture-shape-${i}`, imagePrompt: `fixture-only-category-${i}: five variations of the same brand` }));
const options = { requireModelImagePrompt: true, requiredImageCategories: categories, referenceCount: 1 };
const parse = (value: unknown) => inferCreativeIntentDecision(JSON.stringify(value), prompt, options);

beforeEach(() => callLLM.mockReset());

const batchRequirement: AssistantBatchRequirement = { totalVariants: 9, slots: [[1, 2, 3], [4, 5, 6], [7, 8, 9]] };
const batchColors = ["红", "橙", "黄", "绿", "青", "蓝", "紫", "粉", "灰"];
const batchPlan = () => ({ variants: batchColors.map((color, i) => ({
  variantId: i + 1,
  designDescription: `保持原主体、同构图和同场景，仅将用户允许调整的服饰颜色设为${color}色`,
  distinction: `服饰采用${color}色，其余构图和场景保持不变`,
})) });

describe("整批方案协议的运行时校验", () => {
  it("批次文案边界与最终执行同口径，仅在明确授权范围内创作并允许明确保留原图文字", () => {
    const instruction = buildAssistantBatchPlanInstruction(batchRequirement);
    expect(instruction).toContain(buildAssistantTextBoundary());
    expect(instruction).toContain("用户明确要求创作文案时才可在该授权范围内创作");
    expect(instruction).toContain("或明确要求保留的原图可见文字");
    expect(instruction).toContain("历史冲突以较晚要求为准，当前要求优先");
    expect(instruction).toContain("不得自拟或翻译文案");
    expect(instruction).not.toContain("仅用户明确要求的文字可以画入图片");
  });

  it("九项完整且乱序时按ID返回，同构图同场景只改允许颜色仍兼容", () => {
    expect(validateAssistantBatchPlan({ variants: batchPlan().variants.reverse() }, batchRequirement)).toEqual(batchPlan());
  });

  it.each([
    ["缺第九项", () => ({ variants: batchPlan().variants.slice(0, 8) })],
    ["额外第十项", () => ({ variants: [...batchPlan().variants, { ...batchPlan().variants[0], variantId: 10 }] })],
    ["重复ID", () => ({ variants: batchPlan().variants.map((item, i) => i === 8 ? { ...item, variantId: 1 } : item) })],
    ["未知ID", () => ({ variants: batchPlan().variants.map((item, i) => i === 8 ? { ...item, variantId: 10 } : item) })],
    ["仅改ID但复制描述", () => ({ variants: batchPlan().variants.map(item => ({ ...item, designDescription: "完全相同的主体描述" })) })],
    ["重复差异", () => ({ variants: batchPlan().variants.map(item => ({ ...item, distinction: "完全相同的差异" })) })],
    ["空描述", () => ({ variants: batchPlan().variants.map((item, i) => i === 8 ? { ...item, designDescription: "  " } : item) })],
    ["空差异", () => ({ variants: batchPlan().variants.map((item, i) => i === 8 ? { ...item, distinction: "" } : item) })],
    ["仅标点描述", () => ({ variants: batchPlan().variants.map((item, i) => i === 8 ? { ...item, designDescription: "，！ " } : item) })],
  ] as const)("拒绝%s", (_name, create) => {
    expect(() => validateAssistantBatchPlan(create(), batchRequirement)).toThrow(/整批方案/);
  });

  it.each(["designDescription", "distinction"] as const)("%s 去空白标点大小写后重复也拒绝", field => {
    const value = batchPlan();
    value.variants[0][field] = "Blue, Coat!";
    value.variants[1][field] = "  BLUE coat。 ";
    expect(() => validateAssistantBatchPlan(value, batchRequirement)).toThrow(/整批方案/);
  });

  it.each([
    { totalVariants: 9, slots: [[1, 2, 3], [4, 5, 6], [7, 8]] },
    { totalVariants: 9, slots: [[1, 2, 3], [4, 5, 6], [7, 8, 8]] },
    { totalVariants: 9, slots: [[1, 2, 3], [4, 5, 6], [7, 8, 10]] },
    { totalVariants: 9, slots: [[1, 2, 3, 4, 5, 6, 7, 8, 9], []] },
    { totalVariants: 1.5, slots: [[1]] },
    { totalVariants: 0, slots: [] },
  ])("非法执行分组不可被合法计划绕过：%j", requirement => {
    expect(() => validateAssistantBatchPlan(batchPlan(), requirement)).toThrow(/整批方案/);
    expect(() => buildAssistantBatchPlanInstruction(requirement)).toThrow(/整批方案/);
  });

  it("未请求批次的单图仍使用现有协议，不保留未经要求校验的batchPlan", () => {
    const decision = inferCreativeIntentDecision(JSON.stringify({ mode: "image", imagePrompt: "单图画面", batchPlan: { variants: [] } }), "画只猫");
    expect(decision).toMatchObject({ mode: "image", imagePrompt: "单图画面" });
    expect(decision.batchPlan).toBeUndefined();
    expect(buildAssistantBatchPlanInstruction()).toBe("");
  });
});

describe("编号延伸规划的失败关闭", () => {
  it("真实失败正文虽非空且confidence high，仍因五类缺失被拒绝", () => {
    expect(() => parse(realFailedResponse)).toThrow(/编号方案/);
  });
  it.each([undefined, "", "   ", 42, null, prompt])("原始画面描述无效时不能兜底原句：%s", imagePrompt => {
    expect(() => parse({ mode: "image", imagePrompt, imagePlans: plans() })).toThrow(/有效画面描述/);
  });
  it.each(["garbled", "{}", '{"mode":"bad"}'])("非结构响应不放行：%s", raw => {
    expect(() => inferCreativeIntentDecision(raw, prompt, options)).toThrow(/格式无效/);
  });
  it("严格读图时模型切换话术不能改成原句生图", () => {
    expect(parse({ mode: "text", reply: "请切换到图片模型" }).mode).toBe("text");
  });
  it("纯文本入口仍保留原既有兜底，不误改其他入口", () => {
    expect(inferCreativeIntentDecision('{"mode":"image"}', "画只猫")).toMatchObject({ mode: "image", imagePrompt: "画只猫" });
  });
  it.each([
    ["少一类", () => plans().slice(0, 4)],
    ["多一类", () => [...plans(), { ...plans()[0], category: "08" }]],
    ["重复编号", () => plans().map((p, i) => i === 1 ? { ...p, category: "1" } : p)],
    ["未知编号", () => plans().map((p, i) => i === 1 ? { ...p, category: "88" } : p)],
    ["缺视觉描述", () => plans().map((p, i) => i === 1 ? { ...p, visualDescription: "" } : p)],
    ["缺独立提示词", () => plans().map((p, i) => i === 1 ? { ...p, imagePrompt: "" } : p)],
    ["引用越界", () => plans().map((p, i) => i === 1 ? { ...p, sourceImageIndex: 2 } : p)],
    ["非整数引用", () => plans().map((p, i) => i === 1 ? { ...p, sourceImageIndex: 1.5 } : p)],
    ["重复描述", () => plans().map(p => ({ ...p, visualDescription: "same" }))],
    ["重复提示词", () => plans().map(p => ({ ...p, imagePrompt: "same" }))],
  ] as const)("拒绝%s", (_name, fixture) => {
    expect(() => validateAssistantVisualPlans(fixture(), categories, 1)).toThrow();
  });
  it("无前导零编号可归一化，按请求顺序输出完整五类", () => {
    const value = plans().reverse().map(p => ({ ...p, category: String(Number(p.category)) }));
    expect(validateAssistantVisualPlans(value, categories, 1)).toEqual(plans());
  });
  it("结构合格的五类只消费自身描述，不混入顶层01专属prompt", () => {
    const decision = parse({ ...realFailedResponse, imagePlans: plans() });
    const output = planAssistantImageOutputs({ prompt, selectorCount: 1 });
    const categoryPrompts = prepareAssistantCategoryPrompts({ categories: output.slots!.map(s => s.category!), decision, referenceCount: 1, userPrompt: prompt, sourcePrompt: "untrusted-legacy-source", sourceMessages: [{ role: "user", content: "MWN motorcycle brand" }] });
    for (let i = 0; i < categories.length; i += 1) {
      const actual = categoryPrompts.get(categories[i])!;
      expect(actual).toContain(prompt);
      expect(actual).toContain("MWN motorcycle brand");
      expect(actual).toContain(`fixture-only-category-${i}`);
      expect(actual).not.toContain("Style 01 extended series");
      expect(actual).not.toContain("untrusted-legacy-source");
      for (let j = 0; j < categories.length; j += 1) if (j !== i) expect(actual).not.toContain(`fixture-only-category-${j}`);
    }
  });
  it("创建前二次校验整批，缺最后一类也不返回部分prompt", () => {
    expect(() => prepareAssistantCategoryPrompts({ categories, decision: { mode: "image", modelImagePromptValidated: true, imagePlans: plans().slice(0, 4) }, referenceCount: 1, userPrompt: prompt, sourcePrompt: "" })).toThrow();
  });
  it.each(["沿用01、03、05、09和10", "按照01、03、05、09和10", "编号01、03、05、09和10"])("不同编号表达仍建立五类隔离张位：%s", prefix => {
    expect(planAssistantImageOutputs({ prompt: `${prefix}，各五款延伸，五张图分开`, selectorCount: 1 }).slots?.map(s => s.category)).toEqual(categories);
  });
  it("类别与张数不一致时拒绝，不能绕过逐类校验", () => {
    expect(() => planAssistantImageOutputs({ prompt: "沿用01、03、05，生成五张图分开", selectorCount: 1 })).toThrow(/不一致/);
  });
  it("同类多张仍要求一份该类规划，所有张位保留类别", () => {
    const output = planAssistantImageOutputs({ prompt: "围绕01继续延伸，生成三张图", selectorCount: 1 });
    expect(output.slots).toEqual([{ category: "01" }, { category: "01" }, { category: "01" }]);
    const decision = inferCreativeIntentDecision(JSON.stringify({ mode: "image", imagePrompt: "shared", imagePlans: plans().slice(0, 1) }), prompt, { requireModelImagePrompt: true, requiredImageCategories: ["01"], referenceCount: 1 });
    expect(prepareAssistantCategoryPrompts({ categories: output.slots!.map(s => s.category!), decision, referenceCount: 1, userPrompt: prompt, sourcePrompt: "" }).size).toBe(1);
  });
  it("跨类别历史提示词不会灌入其他类别", () => {
    const decision = parse({ ...realFailedResponse, imagePlans: plans() });
    const categoryPrompts = prepareAssistantCategoryPrompts({ categories, decision, referenceCount: 1, userPrompt: prompt, sourcePrompt: "contaminated-all-categories", sourceMessages: [
      { role: "user", content: "MWN brand" },
      { role: "assistant", content: "", contextImageCategory: "01", contextImagePrompt: "private-style-01" },
      { role: "assistant", content: "", contextImageCategory: "03", contextImagePrompt: "private-style-03" },
    ] });
    expect(categoryPrompts.get("01")).toContain("MWN brand");
    expect(categoryPrompts.get("01")).not.toContain("private-style-01");
    expect(categoryPrompts.get("01")).not.toContain("private-style-03");
    expect(categoryPrompts.get("03")).not.toContain("private-style-01");
    expect(categoryPrompts.get("03")).not.toContain("contaminated-all-categories");
  });
  it.each(["围绕01、03融合成一张图", "围绕01、03生成两张图", "围绕01、03融合设计五张图"]) ("未要求逐类拆分时仍消费所有类别而非顶层01：%s", userPrompt => {
    const output = planAssistantImageOutputs({ prompt: userPrompt, selectorCount: 1 });
    expect(output.slots?.every(slot => !slot.category) ?? true).toBe(true);
    const decision = inferCreativeIntentDecision(JSON.stringify({ ...realFailedResponse, imagePlans: plans().slice(0, 2) }), userPrompt, { requireModelImagePrompt: true, requiredImageCategories: categories.slice(0, 2), referenceCount: 1 });
    const combined = buildAssistantCombinedCategoryPrompt(prepareAssistantCategoryPrompts({ categories: categories.slice(0, 2), decision, referenceCount: 1, userPrompt, sourcePrompt: "MWN brand" }));
    expect(combined).toContain(userPrompt);
    expect(combined).toContain("fixture-only-category-0");
    expect(combined).toContain("fixture-only-category-1");
    expect(combined).not.toContain("Style 01 extended series");
    expect(combined).not.toContain("不得混入其他编号");
  });
  it.each(["不分开", "无需单独呈现", "do not separate"]) ("否定拆分不会被当作正向分图：%s", ending => {
    expect(planAssistantImageOutputs({ prompt: `围绕01、03融合成一张图，${ending}`, selectorCount: 1 })).toEqual({ count: 1, slots: null });
  });
  it("融合历史不得把其他类别描述重新注入单类", () => {
    const decision = parse({ ...realFailedResponse, imagePlans: plans() });
    const combined = buildAssistantCombinedCategoryPrompt(prepareAssistantCategoryPrompts({ categories, decision, referenceCount: 1, userPrompt: prompt, sourcePrompt: "old-merged-private" }));
    const next = prepareAssistantCategoryPrompts({ categories, decision, referenceCount: 1, userPrompt: prompt, sourcePrompt: "", sourceMessages: [{ role: "user", content: "MWN brand" }, { role: "assistant", content: "", contextImagePrompt: combined }] });
    expect(next.get("01")).toContain("MWN brand");
    expect(next.get("01")).not.toContain("fixture-only-category-1");
    expect(next.get("01")).not.toContain("old-merged-private");
  });
  it("无类别旧模型描述不进入任一类，用户原始品牌约束仍保留", () => {
    const decision = parse({ ...realFailedResponse, imagePlans: plans() });
    const output = prepareAssistantCategoryPrompts({ categories, decision, referenceCount: 1, userPrompt: prompt, sourcePrompt: "unused-fallback", sourceMessages: [
      { role: "user", content: "MWN motorcycle brand, preserve the three letters", contextImagePrompt: "stale-user-metadata-not-authority" },
      { role: "assistant", content: "已生成", contextImagePrompt: "obsolete-untyped-shape-sentinel" },
      { role: "assistant", content: "已生成", contextImageCategory: "01", contextImagePrompt: "typed-old-intent" },
    ] });
    for (const value of output.values()) {
      expect(value).toContain("MWN motorcycle brand, preserve the three letters");
      expect(value).not.toContain("obsolete-untyped-shape-sentinel");
      expect(value).not.toContain("stale-user-metadata-not-authority");
      expect(value).not.toContain("unused-fallback");
    }
    expect(output.get("01")).toContain("结构化编号规划，仅用于定位附件中的类别和提供构图指导");
    expect(output.get("01")).toContain("不得覆盖用户指定的主体、文字、颜色、数量或排布");
    expect(output.get("01")).not.toContain("typed-old-intent");
    expect(output.get("03")).not.toContain("typed-old-intent");
  });
  it("编辑底图重排后视觉依据附件编号同步映射", () => {
    const decision = { mode: "image" as const, modelImagePromptValidated: true, imagePlans: plans().slice(0, 2).map((p, i) => ({ ...p, sourceImageIndex: i + 1 })) };
    const mapped = prepareAssistantCategoryPrompts({ categories: categories.slice(0, 2), decision, referenceCount: 2, referenceOrder: [2, 1], userPrompt: "融合", sourcePrompt: "" });
    expect(mapped.get("01")).toContain("来自原图附件 2");
    expect(mapped.get("03")).toContain("来自原图附件 1");
    expect(() => prepareAssistantCategoryPrompts({ categories: categories.slice(0, 2), decision, referenceCount: 2, referenceOrder: [1, 1], userPrompt: "融合", sourcePrompt: "" })).toThrow(/附件顺序映射无效/);
  });
  it("全新主题不继承省略追改上下文", () => {
    const context = resolveAssistantImageContext({ prompt: "设计全新的猫咪海报，背景改成蓝色", referencedAssets: [], messages: [{ role: "assistant", content: "MWN", contextImages: [{ src: "source.png" }] }] });
    expect(context.needsHistory).toBe(false);
    expect(context.references).toEqual([]);
  });
  it("未验证的决策即使字段看似齐全也拒绝编号创建", () => {
    expect(() => prepareAssistantCategoryPrompts({ categories, decision: { mode: "image", imagePlans: plans() }, referenceCount: 1, userPrompt: prompt, sourcePrompt: "" })).toThrow();
  });
});

describe("真实路由函数的隔离集成（仅本地模拟，不证明视觉语义）", () => {
  it("真实失败响应走完整路由仍拒绝，不自动再问模型", async () => {
    callLLM.mockResolvedValue({ text: JSON.stringify(realFailedResponse) });
    await expect(routeCreativeIntent({ module: "right-ai-assistant", prompt, referencedAssets: [{ src: "source.png" }], forceModelDecision: true, requiredImageCategories: categories })).rejects.toThrow(/编号方案/);
    expect(callLLM).toHaveBeenCalledTimes(1);
    const request = callLLM.mock.calls[0][0];
    expect(request.images).toEqual([{ src: "source.png", title: undefined }]);
    expect(request.prompt).toContain(buildAssistantVisualPlanInstruction(categories));
    expect(request.prompt).not.toContain("飞翼");
  });
  it("原图走顶层附件，历史不得再声称它未回传", async () => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt: "shared brand", imagePlans: plans() }) });
    const refs = [{ src: "source.png" }];
    const recentMessages = buildAssistantContext([{ role: "assistant", content: "已生成图片", contextImages: refs }], { maxImages: 0, attachedImageSources: refs.map(r => r.src) });
    const decision = await routeCreativeIntent({ module: "right-ai-assistant", prompt, referencedAssets: refs, recentMessages, forceModelDecision: true, requiredImageCategories: categories });
    expect(callLLM.mock.calls[0][0].images).toHaveLength(1);
    expect(callLLM.mock.calls[0][0].prompt).not.toContain("未随上下文回传");
    expect(decision.imagePlans).toEqual(plans());
  });
  it("编号读图保留已预算的摘要和八条上下文，不再二次截成六条", async () => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt: "shared brand", imagePlans: plans() }) });
    const recentMessages = buildAssistantContext([
      { role: "user", content: "earlier-brand-sentinel" },
      ...Array.from({ length: 8 }, (_, i) => ({ role: "user" as const, content: `window-sentinel-${i}` })),
    ]);
    expect(recentMessages).toHaveLength(9);
    await routeCreativeIntent({ module: "right-ai-assistant", prompt, referencedAssets: [{ src: "source.png" }], recentMessages, forceModelDecision: true, requiredImageCategories: categories });
    const input = callLLM.mock.calls[0][0];
    expect(input.prompt).toContain("earlier-brand-sentinel");
    for (let i = 0; i < 8; i++) expect(input.prompt).toContain(`window-sentinel-${i}`);
  });
  it("编号读图将旧提示限定为意图而非像素证据，不再命令照旧描述增量改写", async () => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt: "shared brand", imagePlans: plans() }) });
    const recentMessages = buildAssistantContext([{ role: "assistant", content: "已生成图片", contextImages: [{ src: "old.png" }], contextImagePrompt: "obsolete-shape-sentinel" }]);
    await routeCreativeIntent({ module: "right-ai-assistant", prompt, referencedAssets: [{ src: "source.png" }], recentMessages, forceModelDecision: true, requiredImageCategories: categories });
    const input = callLLM.mock.calls[0][0];
    expect(input.prompt).toContain("不是原图实际像素的证明");
    expect(input.prompt).toContain("旧生图提示词、助手回复、品牌类比与用户期待均不是像素证据");
    expect(input.prompt).not.toContain("在**上一版提示词的基础上做增量修改**");
    expect(input.images.map((image: { src: string }) => image.src)).toEqual(["source.png", "old.png"]);
  });
  it.each(["再暗一点", "背景改成蓝色", "分析配色"])("省略指代仍恢复最近视觉轮：%s", followup => {
    const context = resolveAssistantImageContext({ prompt: followup, referencedAssets: [], messages: [{ role: "user", content: "MWN brand" }, { role: "assistant", content: "已生成", contextImages: [{ src: "source.png" }] }] });
    expect(context.needsHistory).toBe(true);
    expect(context.references[0].src).toBe("source.png");
  });
  it("依赖图片但非编号追改也拒绝空描述兜底", async () => {
    callLLM.mockResolvedValue({ text: '{"mode":"image"}' });
    await expect(routeCreativeIntent({ module: "right-ai-assistant", prompt: "上一张再暗一点", referencedAssets: [{ src: "source.png" }], forceModelDecision: true })).rejects.toThrow(/有效画面描述/);
  });
});
