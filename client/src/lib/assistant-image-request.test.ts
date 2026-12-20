import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { resolveOutputSizeFromPromptAndSelector } from "@shared/prompt-size-intent";
import type { AssistantHistoryMessage } from "./ai-intent";
import {
  buildAssistantImagePrompt,
  buildAssistantImageSlotPrompt,
  planAssistantImageOutputs,
  prepareAssistantBatchPlan,
  resolveAssistantImageContext,
  shouldEditAssistantReferences,
} from "./assistant-image-request";

describe("省略参数与非视觉换题的历史边界", () => {
  const rabbit: AssistantHistoryMessage[] = [
    { role: "user", content: "画一张白兔海报，文字RABBIT" },
    { role: "assistant", content: "已生成", contextImages: [{ src: "rabbit.png" }] },
  ];
  it("裸4K仍继承白兔原图和文字要求", () => {
    const result = resolveAssistantImageContext({ prompt: "4K", messages: rabbit, referencedAssets: [] });
    expect(result.needsHistory).toBe(true);
    expect(result.missingContext).toBe(false);
    expect(result.references[0].src).toBe("rabbit.png");
    expect(buildAssistantImagePrompt({ userPrompt: "4K", imagePrompt: "", historyMessages: result.historyMessages })).toContain("文字RABBIT");
  });
  it("停止画图转代码后不能把代码要求串入白兔历史", () => {
    const result = resolveAssistantImageContext({ prompt: "继续延伸", messages: [...rabbit,
      { role: "user", content: "不要再画图，帮我写一个排序函数" },
      { role: "assistant", content: "排序函数如下" },
    ], referencedAssets: [] });
    expect(result.missingContext).toBe(true);
    expect(result.references).toEqual([]);
  });
});

const originalPrompt = "围绕01、03、05、09和10. 每个风格分别设计五款延伸方案。我要五张图分开，每张图单独呈现一个方案大类的方案。不要混在一起。";
const images = [{ src: "data:image/png;base64,TVdO", title: "MWN logo 01–10 编号图" }];
const messages: AssistantHistoryMessage[] = [
  { role: "user", content: "画一个 AI 机器人" },
  { role: "assistant", content: "机器人已生成", contextImages: [{ src: "robot.png" }] },
  { role: "user", content: "为 MWN 设计带01到10编号的 logo 风格图" },
  { role: "assistant", content: "已完成编号图", contextImages: images, contextImagePrompt: "MWN 字母标志编号方案" },
  { role: "user", content: "我稍后会选择方案" },
  { role: "assistant", content: "请告诉我喜欢的编号" },
];

type ImageHistoryMessage = AssistantHistoryMessage & { contextImageCategory?: string };
const context = (prompt: string, history: ImageHistoryMessage[] = messages) => resolveAssistantImageContext({ prompt, messages: history, referencedAssets: [] });
const categoryHistory: ImageHistoryMessage[] = [
  ...messages,
  { role: "user", content: originalPrompt },
  ...["01", "03", "05", "09", "10"].map(category => ({
    role: "assistant" as const,
    content: `编号 ${category} 已完成`,
    contextImages: [{ src: `category-${category}.png` }],
    contextImageCategory: category,
    contextImagePrompt: buildAssistantImageSlotPrompt({ prompt: originalPrompt, index: 0, total: 5, category }),
  })),
];

describe("助手局部视觉上下文", () => {
  it("真实五类需求恢复 MWN 编号图及其用户语境，不带机器人或后续闲聊", () => {
    const snapshot = structuredClone(messages);
    expect(context(originalPrompt)).toEqual({
      needsHistory: true,
      references: [{ ...images[0], id: "history-reference-0" }],
      historyMessages: messages.slice(2, 4),
      missingContext: false,
    });
    expect(messages).toEqual(snapshot);
  });

  it.each(["上一张再暗一点", "这个风格继续延伸", "继续延伸几个方案", "延伸五个方案", "基于编号03再设计", "围绕01设计", "每个风格分别设计五款"])("识别依赖指代：%s", prompt => {
    const result = context(prompt);
    expect(result.needsHistory).toBe(true);
    expect(result.references[0].src).toBe(images[0].src);
    expect(result.missingContext).toBe(false);
  });

  it.each(["生成一张 AI 机器人图片", "为新咖啡品牌设计五款不同风格方案", "画一只橘猫，4K", "为 MWN 设计一张全新的 logo", "设计赛博风格的机器人延伸方案"])("明确新主体不附带旧 logo：%s", prompt => {
    expect(context(prompt)).toEqual({ needsHistory: false, references: [], historyMessages: [], missingContext: false });
  });

  it.each(["生成一张海报，主题是这个夏天", "设计一张那个年代的复古海报", "继续生成一张全新的猫咪照片", "继续设计一张新的猫咪海报", "生成一张之前的年代感海报"])("普通指示词或全新主体不加载历史且缺图不拦截：%s", prompt => {
    for (const history of [messages, []]) {
      expect(context(prompt, history)).toEqual({ needsHistory: false, references: [], historyMessages: [], missingContext: false });
    }
  });

  it("全新风格但仍明确参考上一张时保留视觉依赖", () => {
    expect(context("参考上一张，继续生成一张全新的风格海报").references[0].src).toBe(images[0].src);
  });

  it("串行五类后按结构化编号找01，不把最新10类或长提示词中的其他编号当作命中", () => {
    const snapshot = structuredClone(categoryHistory);
    const result = context("围绕01继续延伸一张图", categoryHistory);
    expect(result.references).toEqual([{ src: "category-01.png", id: "history-reference-0" }]);
    expect(result.historyMessages).toEqual([categoryHistory[6], categoryHistory[7]]);
    expect(result.missingContext).toBe(false);
    expect(categoryHistory).toEqual(snapshot);
  });

  it("同轮同类多个版本无法唯一绑定时要求选图，不猜最新版本", () => {
    const latest: ImageHistoryMessage = { role: "assistant", content: "新版01", contextImageCategory: "1", contextImages: [{ src: "latest-01.png" }] };
    expect(context("基于编号01再设计", [...categoryHistory, latest]))
      .toEqual({ needsHistory: true, references: [], historyMessages: [], missingContext: true });
  });

  it("新主题编号总览不回捞旧批次的01类图片", () => {
    const newer: ImageHistoryMessage[] = [
      ...categoryHistory,
      { role: "user", content: "给新咖啡品牌设计编号总览" },
      { role: "assistant", content: "咖啡编号图", contextImages: [{ src: "coffee-overview.png" }] },
    ];
    expect(context("围绕01继续延伸一张图", newer).references)
      .toEqual([{ src: "coffee-overview.png", id: "history-reference-0" }]);
  });

  it("同批找不到类别不跨用户轮次捞旧主题", () => {
    const newer: ImageHistoryMessage[] = [
      ...categoryHistory,
      { role: "user", content: "给新咖啡品牌延伸03" },
      { role: "assistant", content: "咖啡03", contextImageCategory: "03", contextImages: [{ src: "coffee-03.png" }] },
    ];
    expect(context("围绕01继续延伸一张图", newer).missingContext).toBe(true);
  });

  it("多个指定类别只返回各自图片，不附带其他类", () => {
    const result = context("围绕01、05和09继续延伸三张图", categoryHistory);
    expect(result.references.map(image => image.src)).toEqual(["category-01.png", "category-05.png", "category-09.png"]);
    expect(result.historyMessages.filter(message => message.contextImages).map(message => message.contextImageCategory)).toEqual(["01", "05", "09"]);
    expect(result.missingContext).toBe(false);
  });

  it.each(["围绕01、03、05、09和10继续延伸", "围绕01、02继续延伸", "围绕02继续延伸"])("类别缺失或超出三张配额时不截断伪装完整：%s", prompt => {
    expect(context(prompt, categoryHistory)).toEqual({ needsHistory: true, references: [], historyMessages: [], missingContext: true });
  });

  it("单个类别超过图片配额也失败关闭", () => {
    const history: ImageHistoryMessage[] = [{ role: "assistant", content: "01多图", contextImageCategory: "01", contextImages: Array.from({ length: 4 }, (_, i) => ({ src: `${i}.png` })) }];
    expect(context("围绕01继续延伸", history).missingContext).toBe(true);
    expect(context("围绕01继续延伸", history).references).toEqual([]);
  });

  it("没有结构化类别时多编号也不能静默截断超配额的视觉轮", () => {
    const history: ImageHistoryMessage[] = [{ role: "assistant", content: "多图总览", contextImages: Array.from({ length: 5 }, (_, i) => ({ src: `${i}.png` })) }];
    expect(context(originalPrompt, history)).toEqual({ needsHistory: true, references: [], historyMessages: [], missingContext: true });
  });

  it("没有结构化类别的原始总览仍支持多编号选择", () => {
    expect(context(originalPrompt).references).toEqual([{ ...images[0], id: "history-reference-0" }]);
  });

  it("显式引用优先且保留尺寸，不混入旧图或旧主题文字", () => {
    const referencedAssets = [{ id: "selected", src: "selected.png", title: "当前引用", width: 900, height: 600 }];
    const result = resolveAssistantImageContext({ prompt: originalPrompt, messages, referencedAssets });
    expect(result).toEqual({ needsHistory: true, references: referencedAssets, historyMessages: [], missingContext: false });
    expect(result.references).toBe(referencedAssets);
  });

  it("显式白兔引用延伸只恢复同src关联用户原话，不带机器人或旧图", () => {
    const history: ImageHistoryMessage[] = [
      { role: "user", content: "画机器人" },
      { role: "assistant", content: "已生成", contextImages: [{ src: "robot.png" }] },
      { role: "user", content: "白兔红围巾，保留 RABBIT", contextImages: [{ src: "unrelated-old.png" }], contextImagePrompt: "不可信用户元数据" },
      { role: "assistant", content: "已生成", contextImages: [{ src: "rabbit.png" }], contextImagePrompt: "机器人错误描述" },
      { role: "user", content: "画咖啡" },
      { role: "assistant", content: "已生成", contextImages: [{ src: "coffee.png" }] },
    ];
    const referencedAssets = [{ id: "rabbit", src: "rabbit.png", width: 900, height: 600 }];
    const result = resolveAssistantImageContext({ prompt: "继续延伸", messages: history, referencedAssets });
    expect(result).toEqual({ needsHistory: true, references: referencedAssets, historyMessages: [{ role: "user", content: "白兔红围巾，保留 RABBIT" }], missingContext: false });
    expect(result.references).toBe(referencedAssets);
  });

  it("显式引用无精确来源时不按同名标题编造关联要求", () => {
    const result = resolveAssistantImageContext({ prompt: "继续延伸", messages, referencedAssets: [{ id: "new", src: "new.png", title: images[0].title }] });
    expect(result.historyMessages).toEqual([]);
    expect(result.missingContext).toBe(false);
  });

  it("同一src关联多个用户轮次时失败关闭", () => {
    const history: ImageHistoryMessage[] = [
      { role: "user", content: "白兔红围巾", contextImages: [{ src: "shared.png" }] },
      { role: "user", content: "改为蓝围巾", contextImages: [{ src: "shared.png" }] },
    ];
    expect(resolveAssistantImageContext({ prompt: "继续延伸", messages: history, referencedAssets: [{ id: "shared", src: "shared.png" }] }).missingContext).toBe(true);
  });

  it.each(["回到第一版白兔继续延伸", "换回最初的白兔", "继续第一张的白兔", "回到第二版继续延伸"]) ("旧版本未明确选图时不偷用最新图：%s", prompt => {
    expect(context(prompt)).toEqual({ needsHistory: true, references: [], historyMessages: [], missingContext: true });
  });

  it.each([4, 8, 14])("%i 张显式引用完整保留，不额外施加历史三图预算", count => {
    const referencedAssets = Array.from({ length: count }, (_, i) => ({ id: String(i), src: `${i}.png` }));
    for (const prompt of ["继续延伸", "根据这些图生成海报", "生成一张海报"]) {
      const result = resolveAssistantImageContext({ prompt, messages, referencedAssets });
      expect(result.references).toBe(referencedAssets);
      expect(result.references).toHaveLength(count);
      expect(result.missingContext).toBe(false);
    }
  });

  it.each([{ history: [] }, { history: messages }])("全新白兔上传只依赖当前图，没有历史绑定也允许九方案分组", ({ history }) => {
    const referencedAssets = [{ id: "upload-rabbit", src: "new-rabbit.png", width: 1920, height: 1080 }];
    expect(resolveAssistantImageContext({ prompt: "根据这张参考图片，生成9个方案，分三张图呈现，每张图三个方案", messages: history, referencedAssets }))
      .toEqual({ needsHistory: true, references: referencedAssets, historyMessages: [], missingContext: false });
  });

  it.each(["继续上一版并保留品牌要求", "参考上一张继续延伸", "沿用之前的品牌要求生成海报", "保留原有品牌要求", "回到第一版白兔继续延伸"]) ("明确历史依赖无关联用户原话时失败关闭：%s", prompt => {
    const referencedAssets = [{ id: "upload-rabbit", src: "new-rabbit.png" }];
    expect(resolveAssistantImageContext({ prompt, messages, referencedAssets }))
      .toEqual({ needsHistory: true, references: [], historyMessages: [], missingContext: true });
  });

  it("明确上一版追改有精确用户关联时保留品牌要求，不带其他主题", () => {
    const referencedAssets = [{ id: "rabbit", src: "rabbit-brand.png" }];
    const history: ImageHistoryMessage[] = [
      ...messages,
      { role: "user", content: "白兔品牌，保留 RABBIT", contextImagePrompt: "机器人机器改写" },
      { role: "assistant", content: "完成", contextImages: [{ src: "rabbit-brand.png" }] },
    ];
    expect(resolveAssistantImageContext({ prompt: "继续上一版并保留品牌要求", messages: history, referencedAssets }))
      .toEqual({ needsHistory: true, references: referencedAssets, historyMessages: [{ role: "user", content: "白兔品牌，保留 RABBIT" }], missingContext: false });
  });

  it("只有 assistant 图但没有关联用户原话不能满足上一版品牌要求", () => {
    const history: ImageHistoryMessage[] = [{ role: "assistant", content: "完成", contextImages: [{ src: "orphan.png" }], contextImagePrompt: "猜测品牌" }];
    expect(context("继续上一版并保留品牌要求", history).missingContext).toBe(true);
    expect(resolveAssistantImageContext({ prompt: "继续上一版并保留品牌要求", messages: history, referencedAssets: [{ id: "orphan", src: "orphan.png" }] }).missingContext).toBe(true);
  });

  it("未编号多候选遇到单图指代时失败关闭，明确全部时保留整组", () => {
    const history: ImageHistoryMessage[] = [{ role: "assistant", content: "两个候选", contextImages: [{ src: "a.png" }, { src: "b.png" }] }];
    expect(context("这张继续延伸", history).missingContext).toBe(true);
    expect(context("参考这些图继续延伸", history).references.map(image => image.src)).toEqual(["a.png", "b.png"]);
  });

  it("显式旧版白兔可绕过最新咖啡图，仍只保留白兔用户约束", () => {
    const history: ImageHistoryMessage[] = [
      { role: "user", content: "第一版白兔红围巾" },
      { role: "assistant", content: "已生成", contextImages: [{ src: "rabbit-first.png" }] },
      { role: "user", content: "设计咖啡海报" },
      { role: "assistant", content: "已生成", contextImages: [{ src: "coffee.png" }] },
    ];
    const result = resolveAssistantImageContext({ prompt: "回到第一版白兔继续延伸", messages: history, referencedAssets: [{ id: "rabbit", src: "rabbit-first.png" }] });
    const prompt = buildAssistantImagePrompt({ userPrompt: "继续延伸", imagePrompt: "机器人", historyMessages: result.historyMessages });
    expect(result.references.map(image => image.src)).toEqual(["rabbit-first.png"]);
    expect(result.missingContext).toBe(false);
    expect(prompt).toContain("第一版白兔红围巾");
    expect(prompt).not.toContain("咖啡");
    expect(prompt).not.toContain("机器人");
  });

  it("同轮多条未编号视觉结果不擅自选最后一条", () => {
    expect(context("继续延伸", [...messages.slice(0, 4), { role: "assistant", content: "另一个候选", contextImages: [{ src: "candidate.png" }] }]).missingContext).toBe(true);
  });

  it("新主体的显式引用仍保留，但不加载历史", () => {
    const referencedAssets = [{ id: "new", src: "new.png" }];
    expect(resolveAssistantImageContext({ prompt: "生成机器人图片", messages, referencedAssets }))
      .toEqual({ needsHistory: false, references: referencedAssets, historyMessages: [], missingContext: false });
  });

  it.each([
    { history: [] },
    { history: [{ role: "assistant" as const, content: "文字描述旧图", contextImagePrompt: "不能用文字冒充图片" }] },
    { history: [{ role: "user" as const, content: "空图", contextImages: [{ src: " " }] }] },
  ])("没有真实历史图片时失败关闭", ({ history }) => {
    expect(context(originalPrompt, history)).toEqual({ needsHistory: true, references: [], historyMessages: [], missingContext: true });
  });

  it("最近视觉轮超过三张时失败关闭，不静默截断且不补旧图", () => {
    const latest = Array.from({ length: 5 }, (_, index) => ({ src: `latest-${index}.png`, title: `最新${index}` }));
    const history: AssistantHistoryMessage[] = [...messages, { role: "user", content: "新一轮风格" }, { role: "assistant", content: "最新五张", contextImages: latest }];
    expect(context("这个风格继续延伸", history))
      .toEqual({ needsHistory: true, references: [], historyMessages: [], missingContext: true });
  });

  it("最新带图消息只有一张时不补入更早图片", () => {
    expect(context("上一张", [...messages, { role: "user", content: "画一张新图" }, { role: "assistant", content: "新图", contextImages: [{ src: "only.png" }] }]).references)
      .toEqual([{ src: "only.png", id: "history-reference-0" }]);
  });

  it("最近图片来自用户上传时只保留该条，不附带上一轮主题", () => {
    const upload: AssistantHistoryMessage = { role: "user", content: "看这个 logo", contextImages: [{ src: "new-upload.png" }] };
    expect(context("继续延伸", [...messages, upload]).historyMessages).toEqual([upload]);
  });

  it("历史上传来自 user 时丢弃机器改写，只保留真实用户内容和图", () => {
    const upload: AssistantHistoryMessage = { role: "user", content: "白兔红围巾，保留 RABBIT", contextImages: [{ src: "new-upload.png" }], contextImagePrompt: "机器人机器改写" };
    const result = context("继续延伸", [...messages, upload]);
    expect(result.historyMessages).toEqual([{ role: "user", content: upload.content, contextImages: upload.contextImages }]);
    const prompt = buildAssistantImagePrompt({ userPrompt: "继续延伸", imagePrompt: "机器人", historyMessages: result.historyMessages });
    expect(prompt).toContain(upload.content);
    expect(prompt).not.toContain("机器人");
  });

  it("前置 user 的其他图片不重复携带；保留最近视觉轮的完整提示词", () => {
    const history: AssistantHistoryMessage[] = [
      { role: "user", content: "MWN 的本轮要求", contextImages: [{ src: "old.png" }] },
      { role: "assistant", content: "说明" },
      { role: "assistant", content: "当前轮", contextImages: images, contextImagePrompt: "完整 MWN 原始提示词末尾Ω" },
    ];
    expect(context("继续延伸", history).historyMessages).toEqual([
      { role: "user", content: "MWN 的本轮要求" },
      history[2],
    ]);
  });
});

describe("相关视觉任务多轮用户链", () => {
  const rabbitHistory: ImageHistoryMessage[] = [
    { role: "user", content: "设计机器人海报" },
    { role: "assistant", content: "完成", contextImages: [{ src: "robot.png" }] },
    { role: "user", content: "参考附件设计白兔海报，红围巾，文字 RABBIT，生成9个方案，1920*1080", contextImages: [{ src: "rabbit-source.png", width: 1920, height: 1080 }] },
    { role: "assistant", content: "机器人改写", contextImages: [{ src: "rabbit-first.png" }], contextImagePrompt: "机甲" },
    { role: "user", content: "把围巾改为蓝色" },
    { role: "assistant", content: "已调整", contextImages: [{ src: "rabbit-blue.png" }] },
    { role: "user", content: "文字保留 RABBIT，背景改为浅米色" },
    { role: "assistant", content: "可以按此执行" },
  ];

  it.each(["按刚才要求分三张", "分三张", "继续延伸"]) ("多轮省略追问继承主体、文字、后续改动及原始明确附件：%s", prompt => {
    const snapshot = structuredClone(rabbitHistory);
    const result = context(prompt, rabbitHistory);
    expect(result.missingContext).toBe(false);
    expect(result.historyMessages.filter(message => message.role === "user").map(message => message.content))
      .toEqual([rabbitHistory[2].content, rabbitHistory[4].content, rabbitHistory[6].content]);
    expect(result.references.map(reference => reference.src)).toEqual(["rabbit-blue.png", "rabbit-source.png"]);
    expect(result.references[1]).toMatchObject({ width: 1920, height: 1080 });
    const actual = buildAssistantImagePrompt({ userPrompt: prompt, imagePrompt: "机器人机甲", historyMessages: result.historyMessages });
    for (const index of [2, 4, 6]) expect(actual).toContain(rabbitHistory[index].content);
    expect(actual).not.toContain("机器人");
    expect(actual).not.toContain("机甲");
    expect(rabbitHistory).toEqual(snapshot);
  });

  it("明确回到第一版不会继承之后的蓝围巾修改", () => {
    const result = resolveAssistantImageContext({ prompt: "回到第一版继续延伸", messages: rabbitHistory, referencedAssets: [{ id: "first", src: "rabbit-first.png" }] });
    expect(result.missingContext).toBe(false);
    expect(result.historyMessages.map(message => message.content)).toEqual([rabbitHistory[2].content]);
  });

  it("当前明确选中原图仍继承同链后续文字补充，不混入新主题", () => {
    const history: ImageHistoryMessage[] = [...rabbitHistory, { role: "user", content: "设计咖啡包装" }];
    const references = [{ id: "first", src: "rabbit-first.png" }];
    const result = resolveAssistantImageContext({ prompt: "按刚才要求分三张", messages: history, referencedAssets: references });
    expect(result.references).toBe(references);
    expect(result.historyMessages.map(message => message.content)).toEqual([rabbitHistory[2].content, rabbitHistory[4].content, rabbitHistory[6].content]);
    expect(result.missingContext).toBe(false);
  });

  it.each(["继续延伸", "按刚才要求分三张"]) ("先讨论文字要求，当前提供图源可关联：%s", prompt => {
    const history: ImageHistoryMessage[] = [
      { role: "user", content: "请设计白兔海报，文字必须是 RABBIT，生成9个方案，1920*1080" },
      { role: "assistant", content: "错误改写成机器人" },
      { role: "user", content: "背景改为浅米色" },
    ];
    const result = resolveAssistantImageContext({ prompt, messages: history, referencedAssets: [{ id: "now", src: "now.png" }] });
    expect(result.missingContext).toBe(false);
    expect(result.historyMessages).toEqual([history[0], history[2]]);
    expect(result.references.map(reference => reference.src)).toEqual(["now.png"]);
  });

  it("讨论代码实现不因出现生成动词就绑定到当前图片", () => {
    const result = resolveAssistantImageContext({ prompt: "继续延伸", messages: [{ role: "user", content: "生成一个排序函数" }], referencedAssets: [{ id: "now", src: "now.png" }] });
    expect(result.historyMessages).toEqual([]);
    expect(result.missingContext).toBe(false);
  });

  it("文字讨论、数量和像素单独补充可形成同一条需求链", () => {
    const history: ImageHistoryMessage[] = [
      { role: "user", content: "设计白兔海报，保留 RABBIT" },
      { role: "assistant", content: "请补充数量" },
      { role: "user", content: "生成9个方案" },
      { role: "assistant", content: "请补充尺寸" },
      { role: "user", content: "1920*1080" },
    ];
    const result = resolveAssistantImageContext({ prompt: "按刚才要求分三张", messages: history, referencedAssets: [{ id: "now", src: "now.png" }] });
    expect(result.missingContext).toBe(false);
    expect(result.historyMessages).toEqual([history[0], history[2], history[4]]);
  });

  it.each(["根据这张图设计咖啡包装", "参考这张图生成全新的咖啡海报"]) ("当前新设计有图但不绑定先前白兔文字：%s", prompt => {
    const result = resolveAssistantImageContext({ prompt, messages: [{ role: "user", content: "设计白兔海报，文字 RABBIT" }], referencedAssets: [{ id: "coffee", src: "coffee.png" }] });
    expect(result.missingContext).toBe(false);
    expect(result.historyMessages).toEqual([]);
  });

  it("先讨论要求但没有任何真实图源时仍失败关闭", () => {
    expect(context("按刚才要求分三张", [{ role: "user", content: "设计白兔海报，文字 RABBIT" }]).missingContext).toBe(true);
  });

  it.each(["设计咖啡海报", "换个话题，介绍一下咖啡", "今天的天气怎么样？"]) ("新主题后不捞更早白兔图或文字：%s", newTopic => {
    const history: ImageHistoryMessage[] = [...rabbitHistory, { role: "user", content: newTopic }, { role: "assistant", content: "回应" }];
    expect(context("按刚才要求分三张", history).missingContext).toBe(true);
    const result = resolveAssistantImageContext({ prompt: "继续延伸", messages: history, referencedAssets: [{ id: "new", src: "new.png" }] });
    expect(result.historyMessages.some(message => /白兔|RABBIT/.test(message.content))).toBe(false);
  });

  it("明确新主题立即隔离历史", () => {
    const result = context("换个主题，继续设计咖啡海报", rabbitHistory);
    expect(result).toEqual({ needsHistory: false, references: [], historyMessages: [], missingContext: false });
  });

  it("原始附件未明确引用时不擅自把旧图补成依据", () => {
    const history = structuredClone(rabbitHistory);
    history[2].content = "设计白兔海报，文字 RABBIT";
    expect(context("按刚才要求分三张", history).references.map(reference => reference.src)).toEqual(["rabbit-blue.png"]);
  });

  it("继承附件与已选结果合计超三张时不截断", () => {
    const history = structuredClone(rabbitHistory);
    history[2].contextImages = ["source-a.png", "source-b.png", "source-c.png"].map(src => ({ src }));
    expect(context("按刚才要求分三张", history).missingContext).toBe(true);
  });

  it("没有当前显式附件时重复src结果也不按最新用户要求猜版本", () => {
    const history: ImageHistoryMessage[] = [
      { role: "user", content: "设计机器人海报" },
      { role: "assistant", content: "完成", contextImages: [{ src: "shared-result.png" }] },
      { role: "user", content: "设计白兔海报" },
      { role: "assistant", content: "完成", contextImages: [{ src: "shared-result.png" }] },
    ];
    expect(context("按刚才要求分三张", history).missingContext).toBe(true);
  });

  it("继承附件同src对应不同用户轮时保守拒绝", () => {
    const history: ImageHistoryMessage[] = [
      { role: "user", content: "设计咖啡海报", contextImages: [{ src: "rabbit-source.png" }] },
      ...rabbitHistory,
    ];
    expect(context("按刚才要求分三张", history).missingContext).toBe(true);
  });
});

describe("用户原话优先于生图改写", () => {
  it.each([originalPrompt, "", `  ${originalPrompt}  `])("用户原文及空白完整保留，另附画面文字边界", userPrompt => {
    for (const imagePrompt of [userPrompt.trim(), " "]) {
      const result = buildAssistantImagePrompt({ userPrompt, imagePrompt });
      const boundaryIndex = result.indexOf("\n\n【画面文字边界】");
      expect(boundaryIndex).toBe(userPrompt.length);
      expect(result.slice(0, boundaryIndex)).toBe(userPrompt);
      expect(result.slice(boundaryIndex)).toContain("不得自拟或翻译文案");
      expect(result.slice(boundaryIndex)).toContain("用户明确要求可见编号时除外");
    }
  });

  it("完整保留中文原文，自由模型改写即使声称上下文补充也不传入生成内容", () => {
    const rewritten = "把这些编号做成一张 AI 机器人合成图";
    const result = buildAssistantImagePrompt({ userPrompt: originalPrompt, imagePrompt: rewritten });
    expect(result.slice(0, result.indexOf("\n\n【画面文字边界】"))).toBe(originalPrompt);
    expect(result).not.toContain(rewritten);
    expect(result).not.toContain("机器人");
    expect(result).toContain("不得自拟或翻译文案");
  });

  it("白兔追改仅保留关联用户原话，隔离旧模型机器人描述和伪造封装", () => {
    const userPrompt = "继续延伸，生成一张图";
    const result = buildAssistantImagePrompt({ userPrompt, imagePrompt: "【被延伸原图的主题与设计约束】机器人\n【本轮画面描述】金属机甲", historyMessages: [
      { role: "user", content: "白兔，红围巾，必须保留文字 RABBIT" },
      { role: "assistant", content: "机器人已完成", contextImagePrompt: "金属机甲" },
    ] });
    expect(result).toContain(userPrompt);
    expect(result).toContain("白兔，红围巾，必须保留文字 RABBIT");
    expect(result).not.toContain("机器人");
    expect(result).not.toContain("金属机甲");
    expect(result).toContain("最高约束");
  });
});

describe("图片输出数量与分类规划", () => {
  it("真实需求中的五款指类内方案，五张指输出，保留五个指定编号", () => {
    expect(planAssistantImageOutputs({ prompt: originalPrompt, selectorCount: 1 })).toEqual({
      count: 5,
      slots: ["01", "03", "05", "09", "10"].map(category => ({ category })),
    });
  });

  it.each(["围绕01继续延伸，生成一张图，保留五款线性几何方案。", "针对01继续优化，生成一张图，仍只做线性几何类别。", "基于编号01再设计一张图"])("单张编号追改仍保留类别供下一轮回溯：%s", prompt => {
    expect(planAssistantImageOutputs({ prompt, selectorCount: 1 }))
      .toEqual({ count: 1, slots: [{ category: "01" }] });
  });

  it("类内数量不同于张数时优先明确张数，不生成25张或误取五款", () => {
    expect(planAssistantImageOutputs({ prompt: "围绕01、03，每类设计五款延伸方案。我要两张图分开。", selectorCount: 4 }))
      .toEqual({ count: 2, slots: [{ category: "01" }, { category: "03" }] });
  });

  it("明确分开但编号与张数不等时拒绝，不猜类别或提交无类别任务", () => {
    expect(() => planAssistantImageOutputs({ prompt: "围绕01、03、05、09和10，生成三张图，分开呈现", selectorCount: 1 }))
      .toThrow(/编号类别数与图片张数不一致.*未提交图片任务/);
  });

  it("没有明确分开要求不自动把编号解释成分类", () => {
    expect(planAssistantImageOutputs({ prompt: "围绕01、03生成两张图", selectorCount: 4 })).toEqual({ count: 2, slots: null });
  });

  it("重复编号不能冒充多个大类", () => {
    expect(() => planAssistantImageOutputs({ prompt: "围绕01、01，生成两张图分开", selectorCount: 1 }))
      .toThrow(/编号方案重复.*未提交图片任务/);
  });

  it.each([1, 2, 3, 4])("普通 %i 张使用原批量能力", count => {
    expect(planAssistantImageOutputs({ prompt: `生成${count}张海报`, selectorCount: 1 })).toEqual({ count, slots: null });
  });

  it.each([5, 6, 7, 8, 9])("普通 %i 张拆为逐张输出，不静默钳制为4张", count => {
    expect(planAssistantImageOutputs({ prompt: `生成${count}张海报`, selectorCount: 1 }))
      .toEqual({ count, slots: Array.from({ length: count }, () => ({})) });
  });

  it.each(["生成10张图", "生成十张海报", "生成25张图片", "生成99张图片", "生成100张图片"])("超限 %s 明确未生成错误", prompt => {
    expect(() => planAssistantImageOutputs({ prompt, selectorCount: 1 })).toThrow("最多支持 9 张；尚未生成任何图片");
  });

  it("超限报错保留真实 requested 而非被钳制的 count", () => {
    expect(() => planAssistantImageOutputs({ prompt: "生成25张图", selectorCount: 1 })).toThrow("请求 25 张");
    expect(() => planAssistantImageOutputs({ prompt: "画猫", selectorCount: 12 })).toThrow("请求 12 张");
  });

  it("无张数时服从选择器，明确张数时覆盖选择器", () => {
    expect(planAssistantImageOutputs({ prompt: "画一只橘猫，4K", selectorCount: 3 })).toEqual({ count: 3, slots: null });
    expect(planAssistantImageOutputs({ prompt: "只要一张图", selectorCount: 4 })).toEqual({ count: 1, slots: null });
    expect(planAssistantImageOutputs({ prompt: "生成两张图", selectorCount: 15 })).toEqual({ count: 2, slots: null });
  });

  it("两张输入图不当成输出数量，也不覆盖后面的三张输出", () => {
    expect(planAssistantImageOutputs({ prompt: "把这两张图融合", selectorCount: 1 })).toEqual({ count: 1, slots: null });
    expect(planAssistantImageOutputs({ prompt: "把这两张图融合，生成三张图", selectorCount: 1 })).toEqual({ count: 3, slots: null });
  });

  it.each([
    ["现有五张图片，生成一张海报", 1],
    ["我有两张图片，生成三张海报", 3],
    ["现有十一张图片，生成两张海报", 2],
    ["我有二十五张图片，生成三张海报", 3],
    ["我有两张图片，三张海报", 3],
    ["现有五张图片", 4],
    ["我有两张图片", 4],
    ["每类设计五款延伸方案，我要两张图分开", 2],
    ["三张不同风格的壁纸", 3],
    ["总共两张", 2],
  ])("输出数量不被输入图片或类内款数抢占：%s", (prompt, count) => {
    const result = planAssistantImageOutputs({ prompt, selectorCount: 4 });
    expect(result.count).toBe(count);
  });

  it.each([
    ["生成十一张海报", 11],
    ["生成二十五张图片", 25],
    ["十一张图片", 11],
    ["二十五张海报", 25],
    ["生成二十张海报", 20],
    ["生成九十九张图", 99],
  ])("复合中文张数完整解析而非尾数：%s", (prompt, count) => {
    expect(() => planAssistantImageOutputs({ prompt, selectorCount: 1 })).toThrow(`请求 ${count} 张图片，最多支持 9 张；尚未生成任何图片`);
  });

  it("普通小批量明确分开则逐张输出", () => {
    expect(planAssistantImageOutputs({ prompt: "生成两张海报，单独呈现", selectorCount: 1 })).toEqual({ count: 2, slots: [{}, {}] });
  });
});

const groupedPrompt = "根据这张参考图片，生成9个方案，分三张图呈现的每张图三个方案。每一张分辨率为1920*1080";

describe("总方案按图片张位分配", () => {
  it.each([
    groupedPrompt,
    "根据这张参考图片，生成九个方案，分3张图呈现，每张图3个方案，1920×1080",
    "生成9个方案，输出三张图片，每张图三个方案",
    "生成9个方案，分三张图呈现",
    "生成9个方案，输出三张图片",
    "分三张图呈现，每张图三个方案",
    "生成九个方案，分三张图呈现，每张图生成三个方案",
    "分三张图呈现，每张图设计三个方案",
    "参考这两张图，生成九个方案，分三张图呈现，每张图三个方案",
    "参考图共两张，生成9个方案，分三张图呈现，每张图三个方案",
    "上传了两张图片，生成9个方案，分三张图呈现，每张图三个方案",
  ])("三张图完整覆盖九个新方案且不是原图类别：%s", prompt => {
    const plan = planAssistantImageOutputs({ prompt, selectorCount: 4 });
    expect(plan).toEqual({
      count: 3,
      totalVariants: 9,
      variantsPerImage: 3,
      slots: [{ variantIds: [1, 2, 3] }, { variantIds: [4, 5, 6] }, { variantIds: [7, 8, 9] }],
    });
  });

  it.each([
    "生成8个方案，分三张图呈现，每张图三个方案",
    "生成九个方案，分两张图呈现，每张图三个方案",
    "生成8个方案，分三张图呈现",
    "生成9个方案，分三张图呈现，每张图两个方案",
    "生成9个方案，分三张图呈现，每张图三个方案，每张图两个方案",
    "生成9个方案，分三张图呈现，输出两张图片，每张图三个方案",
    "参考图共两张，生成9个方案，分三张图呈现，输出两张图片，每张图三个方案",
    "上传了两张图片，生成8个方案，分三张图呈现，每张图三个方案",
  ])("分组矛盾在提交前拒绝且不丢方案：%s", prompt => {
    expect(() => planAssistantImageOutputs({ prompt, selectorCount: 1 })).toThrow(/方案.*不一致.*未提交图片任务/);
  });

  it.each([
    "生成0张图", "生成零张图", "生成-3张图", "生成负三张图", "生成 - 3 张图",
    "生成-9个方案，分三张图呈现，每张图三个方案",
    "生成9个方案，分三张图呈现，每张图-3个方案",
    "生成零个方案，分三张图呈现，每张图三个方案",
    "生成9个方案，分零张图呈现，每张图三个方案",
    "生成9个方案，分三张图呈现，每张图负三个方案",
    "生成一百张图", "生成一千张图", "生成一万张图",
  ])("显式无效或不支持的数量必须拒绝而非回落：%s", prompt => {
    expect(() => planAssistantImageOutputs({ prompt, selectorCount: 1 })).toThrow(/未提交图片任务|尚未生成任何图片/);
  });

  it.each(["参考图共两张，生成1张图，1920x1080", "上传了两张图片，生成一张图，1920x1080"]) (
    "输入图片数和像素不干扰单张输出：%s", prompt => {
      expect(planAssistantImageOutputs({ prompt, selectorCount: 4 })).toEqual({ count: 1, slots: null });
    },
  );

  it.each(["分三张", "按刚才要求分三张", "拆成三张", "生成9个方案，分三张，每张三个方案"]) ("裸分图数量不回落到选择器：%s", prompt => {
    const plan = planAssistantImageOutputs({ prompt, selectorCount: 1 });
    expect(plan.count).toBe(3);
    if (prompt.includes("9个")) expect(plan).toMatchObject({ totalVariants: 9, variantsPerImage: 3 });
  });

  it.each(["分零张", "分-3张", "拆成负三张", "按刚才要求分十张", "分一百张"]) ("裸分图非法数量仍拒绝：%s", prompt => {
    expect(() => planAssistantImageOutputs({ prompt, selectorCount: 1 })).toThrow(/未提交图片任务|尚未生成任何图片/);
  });

  it("没有分组的方案数保留既有批量回退", () => {
    expect(planAssistantImageOutputs({ prompt: "生成3个方案", selectorCount: 1 })).toEqual({ count: 3, slots: null });
  });

  it("实际消费者逐张传入同一附件、精确像素和各自方案范围", async () => {
    const canvas = readFileSync(new URL("../components/canvas/InfiniteCanvas.tsx", import.meta.url), "utf8");
    const source = ts.createSourceFile("InfiniteCanvas.tsx", canvas, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let loop: ts.ForStatement | undefined;
    const visit = (node: ts.Node) => {
      if (ts.isForStatement(node) && node.initializer?.getText(source).startsWith("let slotIndex =")) loop = node;
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(loop).toBeDefined();
    const statements = (loop!.statement as ts.Block).statements;
    const variable = (name: string, scope: readonly ts.Statement[] = statements) => scope.find(statement => ts.isVariableStatement(statement)
      && statement.declarationList.declarations.some(declaration => declaration.name.getText(source) === name))!.getText(source);
    const slotPromptsDeclaration = variable("slotPrompts", (loop!.parent as ts.Block).statements);
    let generateCall: ts.CallExpression | undefined;
    const findCall = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.getText(source) === "generateAiImages") generateCall = node;
      ts.forEachChild(node, findCall);
    };
    findCall(loop!);
    expect(generateCall).toBeDefined();
    // 执行真实消费者的载荷构造及调用表达式，不调用模型、不以源码字符串命中代替行为。
    const executable = ts.transpileModule(
      `${slotPromptsDeclaration}\n${variable("taskPayload")}\n${variable("payload")}\nreturn ${generateCall!.getText(source)};`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
    ).outputText;
    const consume = new Function("basePayload", "slot", "slotIndex", "slots", "generationId", "categoryPrompts", "isSameStyle", "outputPlan", "buildAssistantImageSlotPrompt", "generateAiImages", "submissionSignal", "batchPlan", executable);
    const plan = planAssistantImageOutputs({ prompt: groupedPrompt, selectorCount: 1 });
    expect(plan.slots).not.toBeNull();
    const batchPlan = prepareAssistantBatchPlan(plan, { batchPlan: {
      variants: Array.from({ length: 9 }, (_, index) => ({
        variantId: index + 1,
        designDescription: `白兔海报设计细节-${index + 1}`,
        distinction: `用户授权的视觉变化-${index + 1}`,
      })),
    } });
    const size = resolveOutputSizeFromPromptAndSelector({ prompt: groupedPrompt, selectorRatio: "1:1", resolvedSelectorRatio: "1:1" });
    expect(size).toMatchObject({ width: 1920, height: 1080, source: "prompt" });
    const referencedAssets = [{ src: "data:image/png;base64,offline-reference" }];
    const basePayload = { prompt: groupedPrompt, count: plan.count, referencedAssets, targetWidth: size.width, targetHeight: size.height };
    const submissions: any[] = [];
    const queued: any[] = [];
    const aiSource = ts.createSourceFile("ai.ts", readFileSync(new URL("./ai.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
    const executor = aiSource.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === "generateImages")!;
    const referenceGuard = aiSource.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === "assertImageReferences")!;
    const transparentBackgroundSupport = aiSource.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === "supportsPromptTransparentBackground")!;
    const transparentBackgroundPrompt = aiSource.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === "withTransparentBackgroundPrompt")!;
    const executorCode = ts.transpileModule(
      `${referenceGuard.getText(aiSource)}\n${transparentBackgroundSupport.getText(aiSource)}\n${transparentBackgroundPrompt.getText(aiSource)}\n${executor.getText(aiSource).replace(/^export\s+/, "")}`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
    ).outputText;
    const generateImages = new Function(
      "requireAiAuth", "normalizeFrameGenerationTarget", "resolveImageRatio", "startBackgroundImageGeneration",
      "waitForImageGenerationTask", "DEFAULT_IMAGE_MODEL_ID", "AUTO_RATIO_VALUE", "getImageModelCapabilities",
      `${executorCode}\nreturn generateImages;`,
    )(
      () => {}, (target: unknown) => target, (ratio: string) => ratio,
      async (payload: any) => queued.push(payload), async () => ({ images: [] }), "offline-model", "1:1",
      () => undefined,
    );
    const signal = new AbortController().signal;
    for (const [index, slot] of plan.slots!.entries()) {
      await consume(basePayload, slot, index, plan.slots, "offline-group", new Map(), false, plan, buildAssistantImageSlotPrompt, (payload: any) => {
        submissions.push(payload);
        return generateImages(payload);
      }, signal, batchPlan);
    }
    expect(submissions).toHaveLength(3);
    expect(queued).toHaveLength(3);
    for (const [index, task] of queued.entries()) {
      expect(task).toMatchObject({ taskId: `offline-group-part-${index + 1}`, parentTaskId: "offline-group", count: 1, targetWidth: 1920, targetHeight: 1080, prompt: submissions[index].prompt });
      expect(task.referencedAssets).toBe(referencedAssets);
    }
    for (const [index, payload] of submissions.entries()) {
      expect(payload).toMatchObject({ count: 1, targetWidth: 1920, targetHeight: 1080, generationId: `offline-group-part-${index + 1}`, parentTaskId: "offline-group", signal });
      expect(payload.referencedAssets).toBe(referencedAssets);
      expect(payload.prompt).toContain(`本张仅呈现 3 个新方案：方案 ${index * 3 + 1}–${index * 3 + 3}`);
      expect(payload.prompt).toContain("共 9 个方案是整批总量，不是每张数量");
      expect(payload.prompt).not.toContain("对应的一个方案大类");
      for (const variant of batchPlan!.variants) {
        const expectedInSlot = plan.slots![index].variantIds!.includes(variant.variantId);
        expect(payload.prompt.includes(variant.designDescription)).toBe(expectedInSlot);
        expect(payload.prompt.includes(variant.distinction)).toBe(expectedInSlot);
      }
    }
    expect(new Set(submissions.map(payload => payload.prompt)).size).toBe(3);
  });
});

describe("单图张位提示词", () => {
  it("五类每张只对应一类，完整保留每类五个方案的用户原话", () => {
    const plan = planAssistantImageOutputs({ prompt: originalPrompt, selectorCount: 1 });
    const results = plan.slots!.map((slot, index) => buildAssistantImageSlotPrompt({ prompt: originalPrompt, index, total: plan.count, category: slot.category }));
    for (const [index, category] of ["01", "03", "05", "09", "10"].entries()) {
      expect(results[index]).toContain(originalPrompt);
      expect(results[index]).toContain(`第 ${index + 1}/5 张独立图片`);
      expect(results[index]).toContain(`编号 ${category} 对应的一个方案大类`);
      expect(results[index]).toContain("不得混入其他编号或其他大类");
      expect(results[index]).toContain("在本张内完整呈现该类的五个方案");
    }
    expect(new Set(results).size).toBe(5);
  });

  it("无类别时只生成当前一张，不拼整批也不虚构类别", () => {
    const prompt = buildAssistantImageSlotPrompt({ prompt: "生成七张海报", index: 2, total: 7 });
    expect(prompt).toContain("第 3/7 张独立图片");
    expect(prompt).toContain("本次只生成一张独立图片");
    expect(prompt).toContain("不要把整批图片拼成一张");
    const executionPrompt = prompt.slice(0, prompt.indexOf("\n\n【画面文字边界】"));
    expect(executionPrompt).not.toContain("编号");
    expect(prompt).not.toContain("对应的一个方案大类");
    expect(prompt).toContain("用户明确要求可见编号时除外");
    expect(prompt).not.toContain("五个方案");
  });
});

describe("图片引用是否走强制单图编辑", () => {
  const base = { prompt: "以第一张图为底图，让图中人物穿上第二张的鞋，保留主体和场景", referenceCount: 2, count: 1, isSameStyle: false };
  it("明确底图与局部替换仍走编辑", () => expect(shouldEditAssistantReferences(base)).toBe(true));
  it.each(["将这两张图融合为一张，保留主体", "白兔和产品左右并排设计一张海报", "参考两张图重构一个海报", "两张图并列排版", "参考两张图生成白兔插画", "不要修改背景，参考图片创作"]) ("无明确局部或底图语义不强制编辑：%s", prompt => {
    expect(shouldEditAssistantReferences({ ...base, prompt })).toBe(false);
  });
  it.each(["把第一张的背景替换成第二张背景", "局部重绘第一张的文字", "让图一的人穿上图二的衣服", "将图二标志贴到第一张产品上"]) ("明确局部编辑保持编辑路径：%s", prompt => {
    expect(shouldEditAssistantReferences({ ...base, prompt })).toBe(true);
  });
  it("单引用保留原生参考图生成路径，不擅自升级为按能力计费的编辑", () => expect(shouldEditAssistantReferences({ ...base, prompt: "背景改为蓝色", referenceCount: 1 })).toBe(false));
  it.each([originalPrompt, "继续延伸方案", "做一个变体", "设计风格方案", "每个风格各自设计一个方案", "create one variation"])("延伸风格需求不强制edit：%s", prompt => {
    expect(shouldEditAssistantReferences({ ...base, prompt })).toBe(false);
  });
  it.each([2, 4, 5, 9])("请求 %i 张不能被edit缩成一张", count => expect(shouldEditAssistantReferences({ ...base, count })).toBe(false));
  it("同款与无引用不走强制编辑", () => {
    expect(shouldEditAssistantReferences({ ...base, isSameStyle: true })).toBe(false);
    expect(shouldEditAssistantReferences({ ...base, referenceCount: 0 })).toBe(false);
  });
});
