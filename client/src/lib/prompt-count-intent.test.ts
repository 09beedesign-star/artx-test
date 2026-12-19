import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import * as promptCountIntent from "@shared/prompt-count-intent";
import { assertStripKeptSource, stripSourceComments } from "@shared/strip-source-comments";
import { planAssistantImageOutputs } from "./assistant-image-request";
import {
  parsePromptImageCount,
  resolveImageCountFromPromptAndSelector,
} from "@shared/prompt-count-intent";

describe("parsePromptImageCount — 提示词里的出图张数", () => {
  it.each([
    ["生成4张猫咪海报", 4],
    ["帮我出3张不同风格的封面", 3],
    ["画两张赛博朋克城市", 2],
    ["来三张产品主图", 3],
    ["做2幅水彩插画", 2],
    ["给我出 4 个版本", 4],
    ["一共3张，竖版", 3],
    ["三张图，分别是春夏秋", 3],
    ["generate 4 images of a red car", 4],
    ["two posters for a coffee shop", 2],
    ["根据这张参考图片，生成9个方案，分三张图呈现的每张图三个方案。每一张分辨率为1920*1080", 3],
    ["生成九个方案，分3张图呈现，每张图3个方案", 3],
    ["生成9个方案，输出三张图片，每张图三个方案", 3],
    ["生成9个方案", 4],
  ])("%s → %d", (prompt, expected) => {
    expect(parsePromptImageCount(prompt)?.count).toBe(expected);
  });

  it.each([
    "把这两张图融合成一张",
    "参考这三张图的配色",
    "基于上传的两张照片换背景",
    "你能生成几张图？",
    "一次最多能出多少张",
    "一只坐在窗边的橘猫",
    "4K 海报，16:9",
    "",
  ])("不应识别为张数：%s", prompt => {
    expect(parsePromptImageCount(prompt)).toBeNull();
  });

  it("超过选择器上限时钳到 4，但保留用户原话的数字", () => {
    const intent = parsePromptImageCount("生成10张头像");
    expect(intent?.requested).toBe(10);
    expect(intent?.count).toBe(4);
  });

  it("融合句里同时有出图张数：以「动词+张数」为准", () => {
    expect(parsePromptImageCount("参考这两张图，生成一张新海报")?.count).toBe(1);
  });
});

describe("resolveImageCountFromPromptAndSelector — 提示词优先，其次选择器", () => {
  it("提示词写了张数 → 盖过选择器", () => {
    expect(
      resolveImageCountFromPromptAndSelector({ prompt: "生成3张海报", selectorCount: 1 })
    ).toMatchObject({ count: 3, source: "prompt" });
  });

  it("提示词写 1 张也要盖过选择器的 4 张（MJ 默认 4 张时省积分）", () => {
    expect(
      resolveImageCountFromPromptAndSelector({ prompt: "只要一张图", selectorCount: 4 })
    ).toMatchObject({ count: 1, source: "prompt" });
  });

  it("提示词没提张数 → 用选择器", () => {
    expect(
      resolveImageCountFromPromptAndSelector({ prompt: "一只橘猫，4K", selectorCount: 2 })
    ).toEqual({ count: 2, source: "selector" });
  });
});

const rawCanvas = readFileSync(fileURLToPath(new URL("../components/canvas/InfiniteCanvas.tsx", import.meta.url)), "utf8");
const canvas = stripSourceComments(rawCanvas);
assertStripKeptSource(rawCanvas, canvas);

function sourceBlock(startMarker: string, endMarker: string, source = canvas) {
  expect(source.split(startMarker).length - 1, `起点必须唯一：${startMarker}`).toBe(1);
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  expect(end, `终点不存在：${endMarker}`).toBeGreaterThan(start);
  const block = source.slice(start, end);
  expect(block.length).toBeGreaterThan(80);
  return block;
}

const assistantInputMarker = "const conversationExecution =";
const assistantMarker = "const { outputPlan, sizeDecision: promptSizeDecision } =";
const skillMarker = "const { outputPlan: skillOutputPlan, sizeDecision: promptSizeDecision } =";
const quickEditMarker = "const { sizeDecision } =";
const quickPlanMarker = "let outputPlan: ReturnType<typeof planAssistantImageOutputs>;";
const bottomMarker = "const bottomOutputPlan =";
const assistantEnd = "const taskExpectedCount = payload.count || 1;";
const quickEditEnd = '} catch (error) {\n          notifyAiFailure("快捷编辑失败"';
const assistantOutput = (source = canvas) => sourceBlock(assistantMarker, assistantEnd, source);

function assertResolverConsumers(source: string) {
  expect(source.match(/resolveImageCountFromPromptAndSelector\(\{/g)?.length).toBe(2);
  expect(source.match(/resolveAssistantConversationExecution\(\{/g)?.length).toBe(3);
}

function assertConversationInput(source: string, marker: string, prompt: string, selector: string) {
  const block = sourceBlock(marker, "});", source);
  expect(block).toContain("= resolveAssistantConversationExecution({");
  expect(block).toContain(`prompt: ${prompt},`);
  expect(block).toContain("historyMessages: imageContext.historyMessages,");
  expect(block).toContain(`selectorCount: ${selector},`);
}

function assertBottomOutput(source: string) {
  const block = sourceBlock(bottomMarker, 'style: "智能判断",', source);
  expect(block.length).toBeLessThan(20000);
  expect(block).toMatch(/const bottomOutputPlan = planAssistantImageOutputs\(\{\s*prompt: visiblePrompt,\s*selectorCount: count\s*\}\);/);
  expect(block).toContain("const bottomPromptCount = bottomOutputPlan.count;");
  expect(block).toContain("count: bottomPromptCount,");
}

function assertSkillOutput(source: string) {
  assertConversationInput(source, skillMarker, "rawSubmittedComposerPrompt", "assistantImageCount");
  const block = sourceBlock(skillMarker, "style: activeSkill.name,", source);
  expect(block.length).toBeLessThan(15000);
  expect(block).toMatch(/const requestedImageCount = shouldEditTargetReference\s*\? 1\s*: skillOutputPlan\.count;/);
  expect(block).toContain("count: requestedImageCount,");
}

function assertAssistantAlias(source: string) {
  const block = assistantOutput(source);
  expect(block).toContain(`${assistantMarker} conversationExecution;`);
  const payload = sourceBlock("const basePayload: ImageGeneratorPayload = {", "const slots =", block);
  expect(payload).toContain("promptSizeDecision.ratio,");
  expect(payload).toContain(": promptSizeDecision.width,");
  expect(payload).toContain(": promptSizeDecision.height,");
}

function assertAssistantBatch(source: string) {
  const input = sourceBlock(assistantInputMarker, "if (submissionSignal.aborted", source);
  expect(input).toContain("const batchRequirement = assistantBatchRequirement(conversationExecution.outputPlan);");
  const router = sourceBlock("const routedDecision = shouldRouteIntent", ": null;", input);
  expect(router).toMatch(/requiredImageCategories: requestedImageCategories\(rawSubmittedComposerPrompt\),\s*batchRequirement,/);
  const output = assistantOutput(source);
  expect(output).toContain("const batchPlan = prepareAssistantBatchPlan(outputPlan, decision);");
  const slots = sourceBlock("const slotPrompts = slots.map(", "plannedSplitImages =", output);
  expect(slots).toContain("variantsPerImage: outputPlan.variantsPerImage, batchPlan,");
  const task = sourceBlock("const taskPayload: ImageGeneratorPayload =", "const payload: ImageGeneratorPayload =", output);
  expect(task).toContain("prompt: slotPrompts[slotIndex],");
}

function assertSkillBatch(source: string) {
  const block = sourceBlock(skillMarker, "setMessages(prev => [...prev, {", source);
  const router = sourceBlock("const skillReferenceDecision = await planSkillImageReferences({", "});", block);
  expect(router, "技能规划必须消费批次需求").toContain("batchRequirement: assistantBatchRequirement(skillOutputPlan),");
  expect(block, "技能批次必须经过校验").toContain("const skillBatchPlan = prepareAssistantBatchPlan(skillOutputPlan, skillReferenceDecision);");
  expect(block, "技能生成必须消费真实类别提示词、校验批次计划及取消信号").toContain("await generatePlannedPromptImages(payload, skillOutputPlan, skillCategoryPrompts, skillBatchPlan, submissionSignal, finishPreparation.takeover);");
}

function assertQuickEditBatch(source: string) {
  const block = sourceBlock(quickEditMarker, quickEditEnd, source);
  const skillRouter = sourceBlock("? await planSkillImageReferences({", "})", block);
  expect(skillRouter).toContain("batchRequirement: assistantBatchRequirement(outputPlan),");
  const router = sourceBlock(": await routeCreativeIntent({", "});", block);
  expect(router).toContain("batchRequirement: assistantBatchRequirement(outputPlan),");
  expect(block).toContain("const batchPlan = prepareAssistantBatchPlan(outputPlan, decision);");
  expect(block).toContain("}, outputPlan, categoryPrompts, batchPlan, preparation.signal, finishPreview.takeover);");
}

function assertPlannedBatchConsumer(source: string) {
  const block = sourceBlock("async function generatePlannedPromptImages(", "for (let index = 0; index < slots.length;", source);
  expect(block).toContain("const validatedBatch = prepareAssistantBatchPlan(outputPlan, { batchPlan });");
  const slotPrompt = sourceBlock("const slotPrompts = slots.map((slot, index) => slot ? buildAssistantImageSlotPrompt({", "}) : payload.prompt);", block);
  expect(slotPrompt).toContain("batchPlan: validatedBatch,");
  const task = sourceBlock("const taskPayload = slot ? {", "dispatchImageGenerationTask({ ...taskPayload, status:", sourceBlock("async function generatePlannedPromptImages(", "return { images };", source));
  expect(task).toContain("prompt: slotPrompts[index],");
}

function assertAssistantCount(source: string) {
  const block = assistantOutput(source);
  expect(block).toMatch(/const requestedImageCount = shouldEditTargetReference\s*\? 1\s*: outputPlan\.count;/);
  const payload = sourceBlock("const basePayload: ImageGeneratorPayload = {", "const slots =", block);
  expect(payload.length).toBeGreaterThan(500);
  expect(payload).toContain("count: requestedImageCount,");
}

function assertAssistantSlots(source: string) {
  const block = assistantOutput(source);
  expect(block).toContain("const slots = shouldEditTargetReference ? [null] : outputPlan.slots ?? [null];");
  expect(block).toContain("slotIndex < slots.length;");
  expect(block).toContain("const slot = slots[slotIndex];");
  expect(block).toMatch(/const taskPayload: ImageGeneratorPayload = slot \? \{\s*\.\.\.basePayload,[\s\S]*?count: 1,[\s\S]*?\} : basePayload;/);
  expect(block).toMatch(/const payload: ImageGeneratorPayload = \{\s*\.\.\.taskPayload,\s*backgroundStartedAt: Date\.now\(\)\s*\};/);
}

function assertQuickEditOutput(source: string) {
  const plan = sourceBlock(quickPlanMarker, "const finishPreview =", source);
  expect(plan).toContain("outputPlan = planAssistantImageOutputs({ prompt: payload.prompt, selectorCount: payload.count });");
  expect(plan).toContain(": outputPlan.count;");
  assertConversationInput(source, quickEditMarker, "payload.prompt", "payload.count");
  const block = sourceBlock(quickEditMarker, quickEditEnd, source);
  expect(block.length).toBeLessThan(15000);
  expect(block).toContain("await generatePlannedPromptImages({");
  expect(block).toContain('count: outputPlan.count, style: payload.skill?.name || "快捷编辑结果",');
  expect(block).toContain("}, outputPlan, categoryPrompts, batchPlan, preparation.signal, finishPreview.takeover);");
}

describe("接线：全站提示词出口都要过张数裁决", () => {
  it("两个直接出口与三个会话出口仍使用共享张数裁决", () => {
    assertResolverConsumers(canvas);
  });

  it.each([
    ["草稿节点", "const draftCount =", "prompt: trimmed", "imageCount", "draftCount", 'style: activeSkill?.name || "图像生成器",'],
    ["图片编辑面板", "const submittedImageCount =", "prompt,", "imageCount", "submittedImageCount", "region: regionRef?.region ?? null,"],
  ])("%s 直接出口传入原提示词及选择器并消费裁决", (_name, marker, prompt, selector, result, consumerEnd) => {
    const block = sourceBlock(marker, "}).count;");
    expect(block).toContain("resolveImageCountFromPromptAndSelector({");
    expect(block).toContain(prompt);
    expect(block).toContain(`selectorCount: ${selector},`);
    const consumer = sourceBlock(marker, consumerEnd);
    expect(consumer.length).toBeLessThan(15000);
    expect(consumer).toContain(`count: ${result},`);
  });

  it("底部输入框传入原提示词及选择器并消费 plan.count", () => {
    assertBottomOutput(canvas);
  });

  it("右助手技能传入原提示词、历史及选择器并消费会话裁决", () => {
    assertSkillOutput(canvas);
  });

  it("右助手普通出图把用户原话、历史和选择器交给真实会话 helper", () => {
    assertConversationInput(canvas, assistantInputMarker, "rawSubmittedComposerPrompt", "assistantImageCount");
  });

  it("右助手普通出图消费 plan.count 而非原选择器", () => {
    assertAssistantCount(canvas);
  });

  it("右助手普通出图消费 plan.slots 并逐张下发", () => {
    assertAssistantSlots(canvas);
  });

  it("快捷编辑传入原提示词、历史及选择器并消费会话裁决", () => {
    assertQuickEditOutput(canvas);
  });

  it.each([
    ["普通助手确实消费提前会话裁决的别名和尺寸", assertAssistantAlias],
    ["普通助手批次需求进入路由且校验计划进入逐张提示词", assertAssistantBatch],
    ["技能批次需求进入规划且校验计划传给生成消费者", assertSkillBatch],
    ["快捷编辑两个规划分支都传批次需求并消费校验计划", assertQuickEditBatch],
    ["共享生成消费者重新校验批次计划并传给张位提示词", assertPlannedBatchConsumer],
  ] as const)("%s", (_name, check) => check(canvas));

  it("选择器原值不能绕过张数裁决进入 payload", () => {
    expect(canvas).not.toMatch(/^\s*count: imageCount,$/m);
    expect(canvas).not.toMatch(/^\s*: assistantImageCount;$/m);
  });
});

// 每个样本只改被断言的内存切片，不写回产品源码；复用正常接线断言以免自证测错对象。
describe("接线重锚的内存反向变异自证", () => {
  const ordinaryInput = (source: string) => assertConversationInput(source, assistantInputMarker, "rawSubmittedComposerPrompt", "assistantImageCount");
  const cases = [
    { name: "直接出口绕过共享 resolver", start: "const draftCount =", end: "}).count;", before: "resolveImageCountFromPromptAndSelector({", after: "legacyImageCount({", check: assertResolverConsumers },
    { name: "会话出口绕过真实 helper", start: assistantInputMarker, end: "});", before: "resolveAssistantConversationExecution({", after: "planAssistantImageOutputs({", check: assertResolverConsumers },
    ...[
      ["底部原提示词被替换", "planAssistantImageOutputs({ prompt: visiblePrompt,", 'planAssistantImageOutputs({ prompt: "替换后的提示词",'],
      ["底部选择器被写死", "selectorCount: count });", "selectorCount: 1 });"],
      ["底部裁决退回选择器", "const bottomPromptCount = bottomOutputPlan.count;", "const bottomPromptCount = count;"],
      ["底部 payload 绕过裁决", "count: bottomPromptCount,", "count: count,"],
    ].map(([name, before, after]) => ({ name, start: bottomMarker, end: 'style: "智能判断",', before, after, check: assertBottomOutput })),
    ...[
      ["技能绕过会话 helper", "resolveAssistantConversationExecution({", "planAssistantImageOutputs({"],
      ["技能原提示词被替换", "resolveAssistantConversationExecution({\n          prompt: rawSubmittedComposerPrompt,", 'resolveAssistantConversationExecution({\n          prompt: "替换后的提示词",'],
      ["技能丢失历史", "historyMessages: imageContext.historyMessages,", "historyMessages: [],"],
      ["技能选择器被写死", "selectorCount: assistantImageCount,", "selectorCount: 1,"],
    ].map(([name, before, after]) => ({ name, start: skillMarker, end: "});", before, after, check: assertSkillOutput })),
    ...[
      ["技能裁决退回选择器", ": skillOutputPlan.count;", ": assistantImageCount;"],
      ["技能 payload 绕过裁决", "count: requestedImageCount,", "count: assistantImageCount,"],
    ].map(([name, before, after]) => ({ name, start: skillMarker, end: "style: activeSkill.name,", before, after, check: assertSkillOutput })),
    ...[
      ["普通助手绕过会话 helper", "resolveAssistantConversationExecution({", "planAssistantImageOutputs({"],
      ["普通助手原提示词被替换", "prompt: rawSubmittedComposerPrompt,", 'prompt: "替换后的提示词",'],
      ["普通助手丢失历史", "historyMessages: imageContext.historyMessages,", "historyMessages: [],"],
      ["普通助手选择器被写死", "selectorCount: assistantImageCount,", "selectorCount: 1,"],
    ].map(([name, before, after]) => ({ name, start: assistantInputMarker, end: "});", before, after, check: ordinaryInput })),
    { name: "普通助手裁决退回选择器", start: assistantMarker, end: assistantEnd, before: ": outputPlan.count;", after: ": assistantImageCount;", check: assertAssistantCount },
    { name: "普通助手 payload 绕过裁决", start: assistantMarker, end: assistantEnd, before: "count: requestedImageCount,", after: "count: assistantImageCount,", check: assertAssistantCount },
    { name: "普通助手丢失分图张位", start: assistantMarker, end: assistantEnd, before: "const slots = shouldEditTargetReference ? [null] : outputPlan.slots ?? [null];", after: "const slots = [null];", check: assertAssistantSlots },
    { name: "普通助手分图重复整批数量", start: assistantMarker, end: assistantEnd, before: "count: 1,", after: "count: requestedImageCount,", check: assertAssistantSlots },
    ...[
      ["快捷编辑张数绕过当前提示词", "planAssistantImageOutputs({ prompt: payload.prompt,", "planAssistantImageOutputs({ prompt: previousPrompt,"],
      ["快捷编辑当前张数被写死", "selectorCount: payload.count });", "selectorCount: 1 });"],
      ["快捷编辑预览丢失裁决张数", ": outputPlan.count;", ": payload.count;"],
    ].map(([name, before, after]) => ({ name, start: quickPlanMarker, end: "const finishPreview =", before, after, check: assertQuickEditOutput })),
    ...[
      ["快捷编辑绕过会话 helper", "resolveAssistantConversationExecution({", "planAssistantImageOutputs({"],
      ["快捷编辑原提示词被替换", "prompt: payload.prompt, historyMessages: imageContext.historyMessages,", 'prompt: "替换后的提示词", historyMessages: imageContext.historyMessages,'],
      ["快捷编辑丢失历史", "prompt: payload.prompt, historyMessages: imageContext.historyMessages,", "prompt: payload.prompt, historyMessages: [],"],
      ["快捷编辑选择器被写死", "selectorCount: payload.count,", "selectorCount: 1,"],
      ["快捷编辑 payload 绕过裁决", 'count: outputPlan.count, style: payload.skill?.name || "快捷编辑结果",', 'count: payload.count, style: payload.skill?.name || "快捷编辑结果",'],
      ["快捷编辑丢失分图计划", "}, outputPlan, categoryPrompts, batchPlan,", "}, { count: payload.count, slots: null }, categoryPrompts, batchPlan,"],
      ["快捷编辑丢失预览接管", "preparation.signal, finishPreview.takeover);", "preparation.signal, undefined);"],
    ].map(([name, before, after]) => ({ name, start: quickEditMarker, end: quickEditEnd, before, after, check: assertQuickEditOutput })),
    ...[
      ["普通助手丢失真实裁决别名", `${assistantMarker} conversationExecution;`, `${assistantMarker} otherConversationExecution;`],
      ["普通助手尺寸比例别名未消费", "sameStyleAspectLock?.ratio ?? promptSizeDecision.ratio,", "sameStyleAspectLock?.ratio ?? assistantImageRatio,"],
      ["普通助手尺寸宽度别名未消费", ": promptSizeDecision.width,", ": undefined,"],
      ["普通助手尺寸高度别名未消费", ": promptSizeDecision.height,", ": undefined,"],
    ].map(([name, before, after]) => ({ name, start: assistantMarker, end: assistantEnd, before, after, check: assertAssistantAlias })),
    ...[
      ["普通助手批次需求脱离提前裁决", "const batchRequirement = assistantBatchRequirement(conversationExecution.outputPlan);", "const batchRequirement = undefined;"],
      ["普通助手路由丢失批次输入", "            batchRequirement,", "            batchRequirement: undefined,"],
    ].map(([name, before, after]) => ({ name, start: assistantInputMarker, end: "if (submissionSignal.aborted", before, after, check: assertAssistantBatch })),
    ...[
      ["普通助手绕过批次校验", "const batchPlan = prepareAssistantBatchPlan(outputPlan, decision);", "const batchPlan = decision?.batchPlan;"],
      ["普通助手张位未消费批次计划", "variantsPerImage: outputPlan.variantsPerImage, batchPlan,", "variantsPerImage: outputPlan.variantsPerImage, batchPlan: undefined,"],
      ["普通助手实际任务绕过张位提示词", "prompt: slotPrompts[slotIndex],", "prompt: basePayload.prompt,"],
    ].map(([name, before, after]) => ({ name, start: assistantMarker, end: assistantEnd, before, after, check: assertAssistantBatch })),
    ...[
      ["技能规划丢失批次输入", "batchRequirement: assistantBatchRequirement(skillOutputPlan),", "batchRequirement: undefined,", "技能规划必须消费批次需求"],
      ["技能绕过批次校验", "const skillBatchPlan = prepareAssistantBatchPlan(skillOutputPlan, skillReferenceDecision);", "const skillBatchPlan = skillReferenceDecision?.batchPlan;", "技能批次必须经过校验"],
      ["技能生成未消费批次计划", "await generatePlannedPromptImages(payload, skillOutputPlan, skillCategoryPrompts, skillBatchPlan, submissionSignal, finishPreparation.takeover);", "await generatePlannedPromptImages(payload, skillOutputPlan, skillCategoryPrompts, undefined, submissionSignal, finishPreparation.takeover);", "技能生成必须消费真实类别提示词、校验批次计划及取消信号"],
      ["技能生成类别提示词退回空 Map", "await generatePlannedPromptImages(payload, skillOutputPlan, skillCategoryPrompts, skillBatchPlan, submissionSignal, finishPreparation.takeover);", "await generatePlannedPromptImages(payload, skillOutputPlan, new Map(), skillBatchPlan, submissionSignal, finishPreparation.takeover);", "技能生成必须消费真实类别提示词、校验批次计划及取消信号"],
      ["技能生成丢失取消信号", "await generatePlannedPromptImages(payload, skillOutputPlan, skillCategoryPrompts, skillBatchPlan, submissionSignal, finishPreparation.takeover);", "await generatePlannedPromptImages(payload, skillOutputPlan, skillCategoryPrompts, skillBatchPlan);", "技能生成必须消费真实类别提示词、校验批次计划及取消信号"],
    ].map(([name, before, after, expectedFailure]) => ({ name, start: skillMarker, end: "setMessages(prev => [...prev, {", before, after, check: assertSkillBatch, expectedFailure })),
    ...[
      ["快捷技能规划丢失批次输入", "? await planSkillImageReferences({", "})"],
      ["快捷普通规划丢失批次输入", ": await routeCreativeIntent({", "});"],
    ].map(([name, start, end]) => ({ name, start: quickEditMarker, end: quickEditEnd,
      before: sourceBlock(start, end, sourceBlock(quickEditMarker, quickEditEnd)),
      after: sourceBlock(start, end, sourceBlock(quickEditMarker, quickEditEnd)).replace("batchRequirement: assistantBatchRequirement(outputPlan),", "batchRequirement: undefined,"),
      check: assertQuickEditBatch })),
    ...[
      ["快捷编辑绕过批次校验", "const batchPlan = prepareAssistantBatchPlan(outputPlan, decision);", "const batchPlan = decision?.batchPlan;"],
      ["快捷生成丢失第四参数批次计划", "}, outputPlan, categoryPrompts, batchPlan,", "}, outputPlan, categoryPrompts, undefined,"],
    ].map(([name, before, after]) => ({ name, start: quickEditMarker, end: quickEditEnd, before, after, check: assertQuickEditBatch })),
    ...[
      ["共享生成绕过批次再校验", "const validatedBatch = prepareAssistantBatchPlan(outputPlan, { batchPlan });", "const validatedBatch = batchPlan;"],
      ["共享张位提示词丢失校验计划", "batchPlan: validatedBatch,", "batchPlan: undefined,"],
    ].map(([name, before, after]) => ({ name, start: "async function generatePlannedPromptImages(", end: "for (let index = 0; index < slots.length;", before, after, check: assertPlannedBatchConsumer })),
    { name: "共享实际任务绕过批次张位提示词", start: "async function generatePlannedPromptImages(", end: "return { images };", before: "prompt: slotPrompts[index],", after: "prompt: payload.prompt,", check: assertPlannedBatchConsumer },
  ];

  it.each(cases)("$name 必须使对应接线断言抓红", testCase => {
    const { start, end, before, after, check } = testCase;
    const expectedFailure = "expectedFailure" in testCase ? testCase.expectedFailure : undefined;
    check(canvas);
    const block = sourceBlock(start, end);
    expect(block.split(before).length - 1, `变异锚点必须唯一：${before}`).toBe(1);
    const mutatedBlock = block.replace(before, after);
    expect(mutatedBlock).not.toBe(block);
    expect(canvas.split(block).length - 1, "变异切片必须全文唯一").toBe(1);
    const mutated = canvas.replace(block, mutatedBlock);
    expect(() => check(mutated), "对应接线断言必须抓红真实倒退").toThrow(expectedFailure);
    const commentDecoy = before.split("\n").map(line => `// ${line}`).join("\n");
    const withDecoy = canvas.replace(block, `${mutatedBlock}\n${commentDecoy}\n`);
    const codeOnly = stripSourceComments(withDecoy);
    assertStripKeptSource(withDecoy, codeOnly);
    expect(() => check(codeOnly), "把正确锚点留在注释中也不能蒙混过关").toThrow(expectedFailure);
  });
});

describe("右助手 plan 的真实共享张数裁决", () => {
  it("调用真实 shared resolver、透传 max 99 并消费其裁决", () => {
    const resolver = vi.spyOn(promptCountIntent, "resolveImageCountFromPromptAndSelector");
    try {
      const input = { prompt: "生成6张海报", selectorCount: 1 };
      expect(planAssistantImageOutputs(input)).toEqual({ count: 6, slots: Array.from({ length: 6 }, () => ({})) });
      expect(resolver).toHaveBeenCalledWith({ prompt: expect.any(String), selectorCount: input.selectorCount, max: 99 });
      const finalCall = resolver.mock.calls.length - 1;
      expect(resolver.mock.results[finalCall].value).toMatchObject({ count: 6, source: "prompt" });
      expect(planAssistantImageOutputs({ prompt: "生成一张海报", selectorCount: 4 })).toEqual({ count: 1, slots: null });
      expect(planAssistantImageOutputs({ prompt: "一只橘猫", selectorCount: 3 })).toEqual({ count: 3, slots: null });
      expect(() => planAssistantImageOutputs({ prompt: "生成10张海报", selectorCount: 1 })).toThrow(/最多支持 9 张/);
    } finally {
      resolver.mockRestore();
    }
  });
});
