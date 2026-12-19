import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * auto 模式意图路由的回归测试。
 *
 * 【为什么有这个文件】
 * 用户反馈：「有的时候我只是提一个简单的问题，他也给我输出图片」。
 * 根因是 DIRECT_IMAGE_PATTERN 匹配的是**名词**（图片/海报/logo/banner），
 * 于是任何谈论视觉话题的句子都被判成要出图，而且生图分支排在文本分支前面，
 * 同时命中时先 return 生图 —— 大模型根本没机会读这句话。
 *
 * 实测 12 句普通提问有 10 句被误判成生图。下面把这批句子全部钉成用例。
 */

const callLLM = vi.fn();

vi.mock("@/lib/ai", () => ({
  callLLM: (...args: unknown[]) => callLLM(...args),
  generateImages: vi.fn(),
}));

const { routeCreativeIntent, inferCreativeIntentDecision, getExplicitReferenceSearchDecision } = await import("./ai-intent");

/** 走正则短路的场景不应该调用 LLM；这里统一给个安全兜底值。 */
const mockLLMText = () => {
  callLLM.mockResolvedValue({
    text: JSON.stringify({ mode: "text", reply: "ok", confidence: "high" }),
  });
};

const route = (prompt: string, extra: Record<string, unknown> = {}) =>
  routeCreativeIntent({ module: "test", prompt, referencedAssets: [], ...extra });

beforeEach(() => {
  callLLM.mockReset();
  mockLLMText();
});

describe("带数量的明确索图", () => {
  it.each(["给我3张天空图片", "发我十一张天空参考图", "给我二十张天空图片", "请给我三十张天空图片", "找十一张天空参考图"])("%s 保持搜索短路", async prompt => {
    expect(getExplicitReferenceSearchDecision(prompt)?.mode).toBe("reference_search");
    expect((await route(prompt, { allowReferenceSearch: true })).mode).toBe("reference_search");
    expect(callLLM).not.toHaveBeenCalled();
  });
});

describe("普通提问不得被误判为生图", () => {
  /**
   * 这 9 句在修复前**全部**被判成 image。
   * 它们的共同点：句子里出现了视觉名词，但用户的动作诉求是「问」而不是「画」。
   */
  const QUESTIONS = [
    "这张图片是什么意思",
    "什么是 logo 设计的基本原则",
    "banner 一般用什么尺寸",
    "图片模型怎么收费",
    "解释一下主视觉和辅助图形的区别",
    "详情页一般包含哪些模块",
    // 下面三句连视觉名词都没有，纯粹是被 SIMPLE_IMAGE_OBJECT_PATTERN
    // 的 `.{1,24}$` 无限制尾部吃掉的
    "一个星期有几天",
    "一张 A4 纸有多大",
    "一个人如何提高审美",
  ];

  it.each(QUESTIONS)("「%s」→ 文字回复", async (prompt) => {
    const decision = await route(prompt);
    expect(decision.mode).toBe("text");
  });

  it("纯提问不需要惊动大模型，正则直接裁决即可", async () => {
    await route("一个星期有几天");
    expect(callLLM).not.toHaveBeenCalled();
  });
});

describe("明确的生图诉求必须仍然出图（防止过度收紧）", () => {
  const IMAGE_REQUESTS = [
    "帮我画一张夏日促销海报",
    "生成一张产品主图",
    "做个618大促banner",
    "设计一个咖啡品牌logo",
    "画一只戴帽子的橘猫",
    "把这张图的背景换成海边",
    "帮我扩图",
    "抠图",
  ];

  it.each(IMAGE_REQUESTS)("「%s」→ 出图", async (prompt) => {
    const decision = await route(prompt);
    expect(decision.mode).toBe("image");
  });

  it("纯名词短语「一只戴礼帽的橘猫」仍视为生图，但置信度只给 medium", async () => {
    const decision = await route("一只戴礼帽的橘猫");
    expect(decision.mode).toBe("image");
    expect(decision.confidence).toBe("medium");
  });
});

describe("语义混合的句子必须交给大模型裁决", () => {
  it("「帮我分析一下这张海报有什么问题」两边都命中 → 走 LLM", async () => {
    // 「分析」是文本信号，「海报…设计」是生图信号。
    // 正则在这里已经无法可靠裁决，硬判必错一半，所以交给模型读全句。
    callLLM.mockResolvedValue({
      text: JSON.stringify({ mode: "text", reply: "这张海报的问题是…" }),
    });
    const decision = await route("帮我分析一下这张海报，然后帮我重新画一张");
    expect(callLLM).toHaveBeenCalledTimes(1);
    expect(decision.mode).toBe("text");
  });

  const REF = [{ title: "参考", src: "data:image/png;base64,AAAA" }];

  it("贴图提问「这是什么风格」→ 文字回复，且正则直接裁决无需调用大模型", async () => {
    // 【修复前】preferImageWhenReferences 直接 early return mode:"image"，
    // 用户贴张图提问也会被重画一张。
    // 现在文本信号优先级最高，连大模型都不用问就能判对，顺带省一次调用。
    const decision = await route("这是什么风格", {
      referencedAssets: REF,
      preferImageWhenReferences: true,
    });

    expect(decision.mode).toBe("text");
    expect(callLLM).not.toHaveBeenCalled();
  });

  it("有引用图且文案模糊（两边正则都不命中）时，交给大模型读图裁决", async () => {
    // 「按这个感觉来」既没有疑问词也没有创作动词，正则无从判断。
    // 这正是必须让大模型看图 + 看文案的场景。
    callLLM.mockResolvedValue({
      text: JSON.stringify({
        mode: "image",
        imagePrompt: "A poster in the same visual style",
      }),
    });
    const decision = await route("按这个感觉来", {
      referencedAssets: REF,
      preferImageWhenReferences: true,
    });

    expect(callLLM).toHaveBeenCalledTimes(1);
    // 图必须真的送进去，否则模型只能看见文字，谈不上「读图裁决」
    const payload = callLLM.mock.calls[0][0] as { images: unknown[] };
    expect(payload.images).toHaveLength(1);
    expect(decision.mode).toBe("image");
  });
});

describe("Auto 按动作分流，而不是按问句形式分流", () => {
  it.each([
    "你能给我一些天空的图片吗？",
    "能不能给我几张天空照片？",
    "请帮我找一些天空图片",
    "可以提供几张天空参考图吗？",
    "给我一些蓝天白云的图片",
    "帮我搜天空的照片",
  ])("「%s」→ 实际找参考图，不反问要不要生成", async prompt => {
    const decision = await route(prompt, { allowReferenceSearch: true });
    expect(decision.mode).toBe("reference_search");
    expect(decision.searchQuery).toContain(prompt.includes("蓝天") ? "蓝天" : "天空");
    expect(callLLM).not.toHaveBeenCalled();
  });

  it.each([
    "你能帮我生成一张天空图片吗？",
    "能不能画一张天空的图片？",
    "能不能画一只橘猫？",
    "可以帮我把这张图的背景换成海边吗？",
  ])("「%s」→ 生成或改图", async prompt => {
    expect((await route(prompt, { allowReferenceSearch: true })).mode).toBe("image");
  });

  it.each([
    "你能解释这张天空图片为什么偏蓝吗？",
    "能不能告诉我图片模型怎么收费？",
    "如何找天空图片？",
    "给我一些天空图片的拍摄建议",
    "不要给我图片，只解释天空为什么是蓝色",
    "解释一下‘给我一些天空图片’是什么意思",
    "我想知道你能不能生成图片，而不是现在生成",
    "分析这些参考图片，不要生成新图",
  ])("「%s」→ 文字，不误搜图或生图", async prompt => {
    expect((await route(prompt, { allowReferenceSearch: true })).mode).toBe("text");
  });

  it.each([
    "生成图片需要付费吗？",
    "生成一张图片要花积分吗？",
    "生成图片支持透明背景吗？",
    "可以不生成图片吗？",
    "给我解释一下这张图片",
    "给我分析一下这些天空图片",
    "给我总结一下这些照片",
    "请给我对比一下这两张图片",
  ])("反例「%s」→ 文字，不执行图片任务", async prompt => {
    const decision = await route(prompt, { allowReferenceSearch: true });
    expect(decision.mode).toBe("text");
  });

  it.each([
    "我需要一些天空参考图",
    "帮我找一些参考图片",
    "我需要一些天空照片素材",
    "我需要一些现成照片",
    "我在搜集天空主题的视觉参考，想看看现成照片，不要新画。",
    "不要生成，只想看看现成照片",
    "不要生成，只想看看现成的照片。",
  ])("明确素材诉求「%s」复用共享搜索决策且不调用模型", async prompt => {
    const sharedDecision = getExplicitReferenceSearchDecision(prompt);
    expect(sharedDecision).toMatchObject({ mode: "reference_search", confidence: "high" });
    expect(sharedDecision?.searchQuery).toBeTruthy();
    expect(sharedDecision?.followUp).toBe(`我先帮你从网上抓取一组「${sharedDecision?.searchQuery}」参考图，你先选几张最接近你想法的方向，我再继续追问或直接帮你生成。`);
    expect(await route(prompt, { allowReferenceSearch: true })).toEqual(sharedDecision);
    expect(callLLM).not.toHaveBeenCalled();
  });

  it.each([
    "我需要几张森林参考图",
    "我想要几张森林参考图",
    "看看几张现成的照片",
  ])("数量索图「%s」共享决策与真实 Auto 路由均直接搜图", async prompt => {
    const decision = getExplicitReferenceSearchDecision(prompt);
    expect(decision).toMatchObject({ mode: "reference_search", confidence: "high" });
    for (const forceModelDecision of [false, true]) {
      expect(await route(prompt, { allowReferenceSearch: true, forceModelDecision })).toEqual(decision);
    }
    expect(callLLM).not.toHaveBeenCalled();
  });

  it.each([
    "我不需要几张森林参考图",
    "我不想要几张森林参考图",
    "不要看看几张现成的照片",
    "我需要几张森林参考图，但不要搜索",
    "我需要几张森林参考图的分析",
    "我想要几张森林参考图如何授权？",
    "看看几张现成的照片要收费吗？",
    "森林参考图有几张",
    "我需要几张森林参考图，然后生成新图",
    "帮我画几张森林参考图",
  ])("数量索图保护边界「%s」不得触发共享搜索", prompt => {
    expect(getExplicitReferenceSearchDecision(prompt)).toBeNull();
    expect(callLLM).not.toHaveBeenCalled();
  });

  it.each([
    "帮我去找一些天空参考图",
    "帮我找一些天空参考图吧",
    "我想找一些天空参考图",
    "我需要一些天空的图片素材",
    "帮我搜集一些天空照片素材",
  ])("明确同义索图「%s」共享决策和 Auto 均直接搜图", async prompt => {
    const decision = getExplicitReferenceSearchDecision(prompt);
    expect(decision).toMatchObject({ mode: "reference_search", confidence: "high" });
    expect(decision?.searchQuery).toContain("天空");
    for (const forceModelDecision of [false, true]) {
      expect(await route(prompt, { allowReferenceSearch: true, forceModelDecision })).toEqual(decision);
    }
    expect(callLLM).not.toHaveBeenCalled();
  });

  it.each([
    "不要帮我去找一些天空参考图",
    "不用帮我搜集一些天空照片素材",
    "我不想找一些天空参考图",
    "我需要一些天空的图片素材，但不要搜索",
    "别找天空参考图，只分析图片素材",
    "帮我分析一些天空的图片素材",
    "我想找一些天空参考图的构图问题",
    "我需要一些天空的图片素材的分析",
    "帮我搜集一些天空照片素材的拍摄建议",
    "帮我去找一些天空参考图的含义",
    "解释一下‘帮我找一些天空参考图吧’是什么意思",
    "用户说“我想找一些天空参考图”",
    "“帮我去找一些天空参考图”",
    "“帮我搜集一些天空照片素材”",
    "如何搜集一些天空照片素材？",
    "你有搜集天空照片素材的能力吗？",
    "帮我找一些天空参考图要收费吗？",
    "我需要一些天空的图片素材如何授权？",
    "我想找一些天空参考图，然后生成新图",
    "天空的图片素材",
    "我在考虑天空的图片素材",
  ])("同义索图边界「%s」不被共享决策抢跑", async prompt => {
    expect(getExplicitReferenceSearchDecision(prompt)).toBeNull();
    expect((await route(prompt, { allowReferenceSearch: true })).mode).toBe("text");
  });

  it.each([
    "我需要一些文字素材",
    "我想要一些视频素材",
    "我需要一些3D模型素材",
    "我需要一些代码素材",
  ])("非图片素材「%s」不被共享搜图决策抢跑", prompt => {
    expect(getExplicitReferenceSearchDecision(prompt)).toBeNull();
    expect(callLLM).not.toHaveBeenCalled();
  });

  it.each([
    "帮我生成一些天空的图片素材",
    "帮我画一张新的天空参考图片",
  ])("生成素材「%s」仍走生图而非搜图", async prompt => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt: prompt }) });
    expect(getExplicitReferenceSearchDecision(prompt)).toBeNull();
    expect((await route(prompt, { allowReferenceSearch: true })).mode).toBe("image");
  });

  it("共享决策保留原有搜索词清理", () => {
    for (const prompt of ["请帮我找一些天空参考图", "帮我去找一些天空参考图", "帮我找一些天空参考图吧", "我想找一些天空参考图"]) {
      expect(getExplicitReferenceSearchDecision(prompt)?.searchQuery).toBe("天空参考图");
    }
    expect(callLLM).not.toHaveBeenCalled();
  });

  it.each([
    "",
    "参考",
    "天空参考图",
    "我在考虑天空主题的视觉参考",
    "不要找参考图片",
    "不用搜图，只解释参考图片的含义",
    "不要找图，我只需要一些天空参考图的分析",
    "我需要一些天空参考图，但不要搜索",
    "不要生成，只想看看现成照片如何授权",
    "给我分析一下这些天空图片",
    "如何找天空参考图片？",
    "帮我生成一张天空参考图片",
    "参考这张图片的风格，生成一张天空图片",
    "帮我找一些天空参考图，然后生成一张海报",
    "解释一下‘帮我找一些参考图片’是什么意思",
  ])("共享决策对否定、咨询或创作「%s」返回 null", prompt => {
    expect(getExplicitReferenceSearchDecision(prompt)).toBeNull();
    expect(callLLM).not.toHaveBeenCalled();
  });

  it("现成素材仅交模型判断，模型裁决为咨询时仍返回文字", async () => {
    const decision = await route("我想知道现成照片素材如何授权，不要搜图。", { allowReferenceSearch: true });
    expect(callLLM).toHaveBeenCalledOnce();
    expect(decision.mode).toBe("text");
  });

  it.each([
    "我需要一些天空参考图",
    "帮我找一些参考图片",
    "想看看现成照片，不要新画。",
    "不要生成，只想看看现成照片",
  ])("未启用搜索时，明确素材诉求「%s」也不能越过开关", async prompt => {
    expect(getExplicitReferenceSearchDecision(prompt)?.mode).toBe("reference_search");
    const decision = await route(prompt, { allowReferenceSearch: false });
    expect(decision.mode).toBe("text");
  });

  it("参考图片只是生成风格时，仍尊重模型的创作裁决", async () => {
    const prompt = "参考这张图片的风格，生成一张天空图片";
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt: "按引用风格生成天空图片" }) });
    expect(getExplicitReferenceSearchDecision(prompt)).toBeNull();
    const decision = await route(prompt, { allowReferenceSearch: true });
    expect(callLLM).toHaveBeenCalledOnce();
    expect(decision).toMatchObject({ mode: "image", imagePrompt: "按引用风格生成天空图片" });
  });

  it("有引用图且强制模型裁决时，明确搜图也必须先读图裁决", async () => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "reference_search", searchQuery: "天空" }) });
    const decision = await route("帮我找天空参考图", {
      allowReferenceSearch: true,
      referencedAssets: [{ src: "data:image/png;base64,AAAA" }],
      forceModelDecision: true,
    });
    expect(decision.mode).toBe("reference_search");
    expect(callLLM).toHaveBeenCalledOnce();
    expect(callLLM.mock.calls[0][0].images).toHaveLength(1);
  });

  it("语义不明确时仍由模型读上下文，不把图片名词当动作", async () => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "reference_search", searchQuery: "天空 参考图" }) });
    const decision = await route("想看看类似的方向", { allowReferenceSearch: true, forceModelDecision: true });
    expect(callLLM).toHaveBeenCalledOnce();
    expect(decision.mode).toBe("reference_search");
    const { prompt } = callLLM.mock.calls[0][0];
    expect(prompt).toContain('text|image|reference_search');
    expect(prompt).toContain("你能给我一些天空的图片吗");
    expect(prompt).not.toContain("凡是疑问句");
  });

  it("未支持搜索的调用方不能收到无法消费的搜索决策", async () => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "reference_search", searchQuery: "天空" }) });
    const decision = await route("想看看类似的方向", { allowReferenceSearch: false, forceModelDecision: true });
    expect(decision.mode).toBe("text");
    expect(decision.reply).not.toContain('"mode"');
  });
});

describe("动作边界与回退保护", () => {
  it.each([
    "生成图片需要付费吗？",
    "生成一张图片要花积分吗？",
    "生成图片支持透明背景吗？",
    "可以不生成图片吗？",
    "能不能生成图片而不扣积分？",
    "生成图片支持透明背景",
    "给我鉴赏一下这些天空图片",
    "给我判断一下这些照片",
  ])("「%s」不明确时必须交给模型，而非正则直接执行", async prompt => {
    expect((await route(prompt, { allowReferenceSearch: true })).mode).toBe("text");
    expect(callLLM).toHaveBeenCalledOnce();
    expect(callLLM.mock.calls[0][0].prompt).toContain(`当前用户输入：${prompt}`);
  });

  it.each([
    "生成图片需要付费吗？",
    "生成一张图片要花积分吗？",
    "生成图片支持透明背景吗？",
    "可以不生成图片吗？",
    "给我解释一下这张图片",
    "给我分析一下这些天空图片",
    "给我总结一下这些照片",
    "请给我对比一下这两张图片",
    "你能给我一些天空的图片吗？",
    "帮我找天空参考图",
  ])("有引用图+forceModelDecision：「%s」不得被索图正则抢跑", async prompt => {
    const refs = [{ src: "data:image/png;base64,AAAA" }];
    const decision = await route(prompt, {
      allowReferenceSearch: true,
      forceModelDecision: true,
      referencedAssets: refs,
    });
    expect(callLLM).toHaveBeenCalledOnce();
    expect(callLLM.mock.calls[0][0].images).toEqual(refs);
    expect(decision.mode).toBe("text");
  });

  it.each([
    "生成图片需要付费吗？",
    "生成一张图片要花积分吗？",
    "生成图片支持透明背景吗？",
    "可以不生成图片吗？",
    "生成图片支持透明背景",
    "帮我分析这张图，然后重新生成图片",
  ])("模型建议切换时「%s」不能绕过咨询/混合保护", prompt => {
    for (const raw of ["请切换到图片模型", JSON.stringify({ mode: "text", reply: "请切换到图片模型" })]) {
      const decision = inferCreativeIntentDecision(raw, prompt);
      expect(decision.mode).toBe("text");
      expect(decision.imagePrompt).toBeUndefined();
    }
  });

  it.each(["生成一张天空图片", "你能帮我生成一张天空图片吗？", "能不能画一只橘猫？"])("模型切换回退仍能执行完整创作动作「%s」", prompt => {
    expect(inferCreativeIntentDecision("请切换到图片模型", prompt).mode).toBe("image");
    expect(inferCreativeIntentDecision(JSON.stringify({ mode: "text", reply: "请切换到图片模型" }), prompt).mode).toBe("image");
  });
});

describe.each(["home-prompt-canvas-router", "bottom-global-prompt-router"])("%s 单图引用的严格规划", module => {
  const prompt = "把这张图的背景换成海边";
  const reference = { src: "data:image/png;base64,AAAA", title: "原图" };
  const imagePrompt = "保留原图主体和原有构图，仅将背景替换为海边";
  const input = { module, prompt, referencedAssets: [reference], forceModelDecision: true };

  it.each(["当前引用", "历史图片"])("%s 经真实路由验证后带上消费门禁要求的标记", async source => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt }) });
    const decision = await routeCreativeIntent(source === "当前引用" ? input : {
      ...input,
      referencedAssets: [],
      recentMessages: [{ role: "assistant", content: "已生成", images: [reference] }],
    });
    expect(decision).toMatchObject({ mode: "image", imagePrompt, modelImagePromptValidated: true });
    expect(decision.batchPlan).toBeUndefined();
    expect(callLLM).toHaveBeenCalledOnce();
    expect(callLLM.mock.calls[0][0].images).toEqual([reference]);
  });

  it.each([undefined, "", "   ", 42, null, prompt])("引用图的无效画面描述 %s 不得回退用户原句", async imagePrompt => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt }) });
    await expect(routeCreativeIntent(input)).rejects.toThrow(/有效画面描述/);
    expect(callLLM).toHaveBeenCalledOnce();
  });

  it.each(["garbled", "{}", '{"mode":"bad"}'])("非结构响应 %s 不得绕过严格校验", async text => {
    callLLM.mockResolvedValue({ text });
    await expect(routeCreativeIntent(input)).rejects.toThrow(/格式无效/);
    expect(callLLM).toHaveBeenCalledOnce();
  });

  it("模型切换话术保持文字，不得兜底为未经验证的生图", async () => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "text", reply: "请切换到图片模型" }) });
    const decision = await routeCreativeIntent(input);
    expect(decision.mode).toBe("text");
    expect(decision.imagePrompt).toBeUndefined();
    expect(decision.modelImagePromptValidated).toBeUndefined();
  });

  it("无引用的单图入口仍兼容原有回退，不伪造引用验证标记", async () => {
    callLLM.mockResolvedValue({ text: '{"mode":"image"}' });
    const decision = await routeCreativeIntent({ ...input, referencedAssets: [] });
    expect(decision).toMatchObject({ mode: "image", imagePrompt: prompt });
    expect(decision.modelImagePromptValidated).toBeUndefined();
  });
});

describe("交给大模型时的提示词约束", () => {
  it("必须告诉模型「看动作诉求而不是名词」，并在不确定时倾向文字", async () => {
    await route("帮我分析一下这张海报，然后帮我重新画一张");
    const payload = callLLM.mock.calls[0][0] as { prompt: string };

    // 这三条是防误判的核心指令，掉任何一条都会让模型退回「见名词就出图」
    expect(payload.prompt).toContain("不是句子里出现了什么名词");
    expect(payload.prompt).not.toContain("凡是疑问句");
    expect(payload.prompt).toContain("礼貌疑问句不等于知识问答");
    expect(payload.prompt).toContain("无法确信用户想要图片");
  });
});
