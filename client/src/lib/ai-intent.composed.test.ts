import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import ts from "typescript";
import vm from "node:vm";
import { buildAssistantBatchPlanInstruction, buildAssistantVisualPlanInstruction } from "./assistant-visual-plan";

const callLLM = vi.fn();

vi.mock("@/lib/ai", () => ({
  callLLM: (...args: unknown[]) => callLLM(...args),
  generateImages: vi.fn(),
}));

const { routeCreativeIntent, inferCreativeIntentDecision } = await import("./ai-intent");
const { normalizeImageModelId } = await import("../../../shared/image-models");
const { DEFAULT_TEXT_MODEL } = await import("../../../shared/text-models");

const REFERENCE = { title: "产品主图", src: "data:image/png;base64,AAAA" };

describe("图文混排提示词的意图路由", () => {
  beforeEach(() => {
    callLLM.mockReset();
    callLLM.mockResolvedValue({
      text: JSON.stringify({
        mode: "image",
        imagePrompt: "A red sneaker on a marble podium, studio lighting",
        reason: "用户想基于引用图出新图",
        confidence: "high",
      }),
    });
  });

  it("默认链路在有引用图时也会交给大模型判断，不再无条件出图", async () => {
    /**
     * 【2026-09-11 行为变更】
     *
     * 改动前：只要有引用图，preferImageWhenReferences 就直接 early return
     * mode:"image"，**一次大模型都不调**，imagePrompt 原封不动带着
     * 「引用图 1：xxx」这种占位编号扔给图片模型，图文关系从未被理解过。
     * 副作用是用户贴张图随便问一句也会被重画一张。
     *
     * 改动后：这一步交给大模型读图 + 读文案后裁决，
     * 于是 forceModelDecision 不再是「唯一能让模型读图」的开关，
     * 而只是「跳过全部正则短路」的强制手段。
     */
    const decision = await routeCreativeIntent({
      module: "test",
      prompt: "引用图 1：产品主图\n换成大理石背景",
      referencedAssets: [REFERENCE],
      preferImageWhenReferences: true,
    });

    expect(callLLM).toHaveBeenCalledTimes(1);
    expect(decision.mode).toBe("image");
    // 既然走了模型，产出的就是整合后的描述，不该再残留占位编号
    expect(decision.imagePrompt).toBe(
      "A red sneaker on a marble podium, studio lighting"
    );
    expect(decision.imagePrompt).not.toContain("引用图 1");
  });

  it("forceModelDecision 打开后，必须把图和文案一起交给大模型判断", async () => {
    const decision = await routeCreativeIntent({
      module: "test",
      prompt: "引用图 1：产品主图\n换成大理石背景",
      referencedAssets: [REFERENCE],
      preferImageWhenReferences: true,
      forceModelDecision: true,
    });

    expect(callLLM).toHaveBeenCalledTimes(1);
    const payload = callLLM.mock.calls[0][0] as {
      model: string;
      images: Array<{ src: string }>;
      prompt: string;
    };

    // 图必须真的随请求送进去，否则模型只能看见文字，谈不上「理解图文关系」
    expect(payload.images).toHaveLength(1);
    expect(payload.images[0].src).toBe(REFERENCE.src);

    // 必须显式告诉模型「编号 = 输入框中的真实位置」，否则顺序信息白给
    expect(payload.prompt).toContain("就是这张图在输入框里的真实位置");
    expect(payload.prompt).toContain("不要在 imagePrompt 里保留");

    // 产出的 imagePrompt 应当是整合后的完整描述，不再含占位编号
    expect(decision.mode).toBe("image");
    expect(decision.imagePrompt).toBe(
      "A red sneaker on a marble podium, studio lighting"
    );
    expect(decision.imagePrompt).not.toContain("引用图");
  });

  it("默认使用 claude 文本模型做这个判断", async () => {
    await routeCreativeIntent({
      module: "test",
      prompt: "引用图 1：产品主图\n换个背景",
      referencedAssets: [REFERENCE],
      forceModelDecision: true,
    });

    const payload = callLLM.mock.calls[0][0] as { model: string };
    expect(payload.model).toBe(DEFAULT_TEXT_MODEL);
    expect(DEFAULT_TEXT_MODEL).toBe("gpt-6-luna");
  });

  it.each([
    "帮我找一些赛博朋克海报参考图",
    "我需要一些天空参考图",
    "我在搜集天空主题的视觉参考，想看看现成照片，不要新画。",
    "不要生成，只想看看现成照片",
  ])("没有引用图时，强制模型判断仍允许明确搜图「%s」短路", async prompt => {
    const decision = await routeCreativeIntent({
      module: "test",
      prompt,
      referencedAssets: [],
      allowReferenceSearch: true,
      forceModelDecision: true,
    });

    expect(callLLM).not.toHaveBeenCalled();
    expect(decision.mode).toBe("reference_search");
  });

  it.each([
    "我需要一些天空参考图",
    "不要生成，只想看看现成照片",
  ])("有引用图时，明确素材诉求「%s」仍服从强制读图判断", async prompt => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "text", reply: "先确认当前引用图的用途" }) });
    const decision = await routeCreativeIntent({
      module: "test", prompt, referencedAssets: [REFERENCE],
      allowReferenceSearch: true, forceModelDecision: true,
    });
    expect(callLLM).toHaveBeenCalledOnce();
    expect(callLLM.mock.calls[0][0].images).toEqual([REFERENCE]);
    expect(decision).toMatchObject({ mode: "text", reply: "先确认当前引用图的用途" });
  });



  it("没有引用图时，提示词里不应混入图文混排的说明", async () => {
    callLLM.mockResolvedValue({
      text: JSON.stringify({ mode: "text", reply: "好的" }),
    });
    await routeCreativeIntent({
      module: "test",
      prompt: "随便聊聊",
      referencedAssets: [],
      forceModelDecision: true,
    });

    const payload = callLLM.mock.calls[0][0] as { prompt: string };
    expect(payload.prompt).not.toContain("真实位置");
  });
});

describe("多图融合时的底图裁决（targetImageIndex）", () => {
  const FOOT = { title: "脚部特写", src: "data:image/png;base64,Rk9PVA==" };
  const SHOE = { title: "红色球鞋", src: "data:image/png;base64,U0hPRQ==" };

  beforeEach(() => {
    callLLM.mockReset();
  });

  const mockDecision = (extra: Record<string, unknown>) => {
    callLLM.mockResolvedValue({
      text: JSON.stringify({
        mode: "image",
        imagePrompt: "The same bare foot now wearing the red sneaker",
        ...extra,
      }),
    });
  };

  it("≥2 张引用图时，提示词必须要求模型指认底图", async () => {
    mockDecision({ targetImageIndex: 1 });
    await routeCreativeIntent({
      module: "test",
      prompt: "引用图 1：脚部特写\n引用图 2：红色球鞋\n让脚穿上这双鞋",
      referencedAssets: [FOOT, SHOE],
      forceModelDecision: true,
    });

    const payload = callLLM.mock.calls[0][0] as { prompt: string };
    expect(payload.prompt).toContain("另外必须返回 targetImageIndex");
    // 必须讲清判断依据是语义而非顺序，否则模型会退化成「取最后一张」
    expect(payload.prompt).toContain("判断依据是语义而不是顺序");
    // JSON 示例里也要带上该字段，否则模型可能认为它不是合法键
    expect(payload.prompt).toContain('"targetImageIndex":1');
  });

  it("只有 1 张引用图时不应索要 targetImageIndex", () => {
    // 单图场景没有「选哪张」的问题，多说只会污染提示词。
    mockDecision({});
    return routeCreativeIntent({
      module: "test",
      prompt: "引用图 1：脚部特写\n换个背景",
      referencedAssets: [FOOT],
      forceModelDecision: true,
    }).then(() => {
      const payload = callLLM.mock.calls[0][0] as { prompt: string };
      expect(payload.prompt).not.toContain("targetImageIndex");
    });
  });

  it("模型指认第 1 张为底图时，决策里如实带回", async () => {
    // 用户 bug 的正解：脚是底图，鞋只是素材。
    mockDecision({ targetImageIndex: 1 });
    const decision = await routeCreativeIntent({
      module: "test",
      prompt: "让脚穿上这双鞋",
      referencedAssets: [FOOT, SHOE],
      forceModelDecision: true,
    });

    expect(decision.mode).toBe("image");
    expect(decision.targetImageIndex).toBe(1);
  });

  it("模型回字符串数字也能正确解析", async () => {
    // 大模型返回 JSON 时把数字写成字符串是常见现象，不能因此丢掉裁决。
    mockDecision({ targetImageIndex: "2" });
    const decision = await routeCreativeIntent({
      module: "test",
      prompt: "让脚穿上这双鞋",
      referencedAssets: [FOOT, SHOE],
      forceModelDecision: true,
    });

    expect(decision.targetImageIndex).toBe(2);
  });

  it("模型没给或给了非法值时，字段为 undefined 交由调用方兜底", async () => {
    for (const bad of [undefined, 0, -1, null, "abc", 0.6, 1.5, 2.9, "1.5", "", " ", Number.MAX_SAFE_INTEGER + 1]) {
      callLLM.mockReset();
      mockDecision(bad === undefined ? {} : { targetImageIndex: bad });
      const decision = await routeCreativeIntent({
        module: "test",
        prompt: "让脚穿上这双鞋",
        referencedAssets: [FOOT, SHOE],
        forceModelDecision: true,
      });
      expect(decision.targetImageIndex).toBeUndefined();
    }
  });
});

describe("快捷编辑真实模块的严格规划门禁", () => {
  const prompt = "根据这张参考图片，生成9个方案，分三张图呈现的每张图三个方案";
  const modules = ["image-quick-edit-prompt", "quick-edit-reference-router", "right-skill-reference-router", "bottom-skill-reference-router"];
  const route = (module: string) => routeCreativeIntent({
    module, prompt, referencedAssets: [REFERENCE], forceModelDecision: true,
  });

  beforeEach(() => { callLLM.mockReset(); });

  for (const module of modules) {
    it(`${module} 仅为有效模型画面描述设置标记，忽略远端伪造标志`, async () => {
      callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt: "原白兔的三图分组布局", modelImagePromptValidated: false }) });
      const decision = await route(module);
      expect(decision).toMatchObject({ mode: "image", imagePrompt: "原白兔的三图分组布局", modelImagePromptValidated: true });
      expect(callLLM).toHaveBeenCalledOnce();
      expect(callLLM.mock.calls[0][0].images).toEqual([REFERENCE]);
    });

    it.each([
      ["空描述", { mode: "image", imagePrompt: "" }],
      ["空白描述", { mode: "image", imagePrompt: "  " }],
      ["缺失描述", { mode: "image" }],
      ["非字符串描述", { mode: "image", imagePrompt: 123 }],
      ["原话回显", { mode: "image", imagePrompt: prompt }],
      ["无效模式", { mode: "invalid", imagePrompt: "白兔" }],
      ["无效正文", "不能切换模型，只能生成图片"],
    ])(`${module} 拒绝%s，即使远端伪造 validated=true`, async (_name, response) => {
      callLLM.mockResolvedValue({ text: typeof response === "string" ? response : JSON.stringify({ ...response, modelImagePromptValidated: true }) });
      await expect(route(module)).rejects.toThrow("未提交图片任务");
    });

    it.each(["无法确认参考图片", "请切换模型后生成图片"])(`${module} text 不被用户出图原话反向升级：%s`, async reply => {
      callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "text", reply, imagePrompt: "白兔", modelImagePromptValidated: true }) });
      const decision = await route(module);
      expect(decision.mode).toBe("text");
      expect(decision.modelImagePromptValidated).toBeUndefined();
      expect(decision.imagePrompt).toBeUndefined();
    });

    it(`${module} 缺少必要分类计划不得获得校验标记`, async () => {
      callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt: "白兔", modelImagePromptValidated: true }) });
      await expect(routeCreativeIntent({ module, prompt, referencedAssets: [REFERENCE], forceModelDecision: true, requiredImageCategories: ["1", "2"] })).rejects.toThrow();
    });

    it(`${module} 完整合法 visualPlans 校验后保留分类计划与标记`, async () => {
      const imagePlans = [
        { category: "1", sourceImageIndex: 1, visualDescription: "白色兔子直立轮廓", imagePrompt: "白兔直立方案延展" },
        { category: "2", sourceImageIndex: 1, visualDescription: "白色兔子侧身轮廓", imagePrompt: "白兔侧身方案延展" },
      ];
      callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt: "保留原白兔的共同约束", imagePlans }) });
      const decision = await routeCreativeIntent({ module, prompt, referencedAssets: [REFERENCE], forceModelDecision: true, requiredImageCategories: ["1", "2"] });
      expect(decision.modelImagePromptValidated).toBe(true);
      expect(decision.imagePlans).toEqual(imagePlans);
    });

    it(`${module} 无引用时不会凭模块名获得校验标记`, async () => {
      callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt: "白兔", modelImagePromptValidated: true }) });
      const decision = await routeCreativeIntent({ module, prompt, forceModelDecision: true });
      expect(decision.mode).toBe("image");
      expect(decision.modelImagePromptValidated).toBeUndefined();
    });
  }

  it("未列入清单的模块不额外获得校验标记", async () => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt: "白兔", modelImagePromptValidated: true }) });
    expect((await route("ordinary-chat")).modelImagePromptValidated).toBeUndefined();
  });

  for (const module of modules) {
    it(`反向变异：移除 ${module} 校验接线会被行为判据抓获`, async () => {
      const source = fs.readFileSync(new URL("./ai-intent.ts", import.meta.url), "utf8");
      const ast = ts.createSourceFile("ai-intent.ts", source, ts.ScriptTarget.Latest, true);
      const fn = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "routeCreativeIntentWithModel");
      if (!fn) throw new Error("找不到实际规划函数");
      const code = fn.getText(ast);
      const anchor = `"${module}"`;
      expect(code.split(anchor)).toHaveLength(2);
      const compiled = ts.transpileModule(code.replace(anchor, '"removed-quick-edit-module"'), { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
      const mutatedRoute = vm.runInNewContext(`${compiled};routeCreativeIntentWithModel`, {
        callLLM, inferCreativeIntentDecision, buildAssistantVisualPlanInstruction, buildAssistantBatchPlanInstruction, MAX_CONTEXT_MESSAGES: 8,
      });
      callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt: "原白兔三图规划" }) });
      const decision = await mutatedRoute({ module, model: DEFAULT_TEXT_MODEL, trimmedPrompt: prompt, referencedAssets: [REFERENCE], recentMessages: [], allowReferenceSearch: false, requiredImageCategories: [] });
      expect(() => expect(decision.modelImagePromptValidated).toBe(true)).toThrow();
    });
  }
});

describe("整批规划复用意图请求且失败关闭", () => {
  const requirement = { totalVariants: 9, slots: [[1, 2, 3], [4, 5, 6], [7, 8, 9]] };
  const prompt = "保留相同构图和场景，仅变服饰颜色，生成九个方案分三张图，不要额外文字";
  const colors = ["红", "橙", "黄", "绿", "青", "蓝", "紫", "粉", "灰"];
  const plan = { variants: colors.map((color, i) => ({ variantId: i + 1, designDescription: `主体同构图同场景，服饰${color}色`, distinction: `仅服饰采用${color}色` })) };
  const route = (module = "right-ai-assistant") => routeCreativeIntent({ module, prompt, referencedAssets: [REFERENCE], batchRequirement: requirement });
  beforeEach(() => { callLLM.mockReset(); });

  it.each(["right-ai-assistant", "image-quick-edit-prompt", "quick-edit-reference-router", "right-skill-reference-router", "bottom-skill-reference-router"])("%s 单次请求包含全部分组并实际返回已校验九项", async module => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt: "保留附件主体和用户限定，仅按允许颜色执行整批差异", batchPlan: plan }) });
    const decision = await route(module);
    expect(callLLM).toHaveBeenCalledOnce();
    expect(decision.batchPlan).toEqual(plan);
    expect(decision.modelImagePromptValidated).toBe(true);
    const payload = callLLM.mock.calls[0][0];
    expect(payload.images).toEqual([REFERENCE]);
    expect(payload.prompt).toContain(buildAssistantBatchPlanInstruction(requirement));
    expect(payload.prompt).toContain("slots=[[1,2,3],[4,5,6],[7,8,9]]");
    expect(payload.prompt).toContain("只在其他被允许的维度变化");
    expect(payload.prompt).toContain("不能为了去重强制换主题、风格、场景或构图");
    expect(payload.prompt).toContain("禁止擅加任何文案");
    expect(payload.prompt).toContain("编号默认仅供内部执行分组");
    expect(payload.prompt).toContain("而非第二份内容指令");
    expect(payload.prompt).toContain("返回mode=text");
  });

  it.each([
    ["缺计划", undefined],
    ["缺第九项", { variants: plan.variants.slice(0, 8) }],
    ["重复ID", { variants: plan.variants.map((item, i) => i === 8 ? { ...item, variantId: 1 } : item) }],
    ["完全复制描述", { variants: plan.variants.map(item => ({ ...item, designDescription: "same" })) }],
    ["完全复制差异", { variants: plan.variants.map(item => ({ ...item, distinction: "same" })) }],
  ])("%s 不回退用户原话，不再次调用模型", async (_name, batchPlan) => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt: "附件主体的执行描述", batchPlan }) });
    await expect(route()).rejects.toThrow(/整批方案/);
    expect(callLLM).toHaveBeenCalledOnce();
  });

  it.each(["garbled", "{}", '{"mode":"image","batchPlan":{}}'])("批次推断即使未显式打开strict也拒绝无效正文：%s", raw => {
    expect(() => inferCreativeIntentDecision(raw, "画一张海报", { batchRequirement: requirement })).toThrow(/未提交图片任务/);
  });

  it("批次要求绕过明确生图正则，不能从原句直接创建", async () => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "text", reply: "无法完整确认九项依据" }) });
    expect(await routeCreativeIntent({ module: "ordinary-chat", prompt: "画一张海报", batchRequirement: requirement })).toMatchObject({ mode: "text", reply: "无法完整确认九项依据" });
    expect(callLLM).toHaveBeenCalledOnce();
  });

  it("批次要求也绕过明确索图短路，但文本结果不保留计划", async () => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "text", reply: "缺少整批依据", batchPlan: plan }) });
    const decision = await routeCreativeIntent({ module: "ordinary-chat", prompt: "帮我找一些天空参考图", allowReferenceSearch: true, batchRequirement: requirement });
    expect(callLLM).toHaveBeenCalledOnce();
    expect(decision.mode).toBe("text");
    expect(decision.batchPlan).toBeUndefined();
  });

  it("非法分组在请求前失败，无需调用模型", async () => {
    await expect(routeCreativeIntent({ module: "right-ai-assistant", prompt, batchRequirement: { totalVariants: 9, slots: [[1, 2, 3]] } })).rejects.toThrow(/整批方案/);
    expect(callLLM).not.toHaveBeenCalled();
  });

  it("整批保留预算内用户原话与历史图，但不命令继承旧模型画面描述", async () => {
    callLLM.mockResolvedValue({ text: JSON.stringify({ mode: "image", imagePrompt: "整批执行描述", batchPlan: plan }) });
    await routeCreativeIntent({ module: "right-ai-assistant", prompt, batchRequirement: requirement, referencedAssets: [REFERENCE], recentMessages: [
      { role: "user", content: "最早用户约束保留标记" },
      ...Array.from({ length: 7 }, () => ({ role: "user" as const, content: "保持用户原始限制" })),
      { role: "assistant", content: "旧模型扩写不是用户授权", images: [{ src: "old-local.png" }] },
    ] });
    const payload = callLLM.mock.calls[0][0];
    expect(payload.prompt).toContain("最早用户约束保留标记");
    expect(payload.prompt).not.toContain("在**上一版提示词的基础上做增量修改**");
    expect(payload.images.map((image: { src: string }) => image.src)).toEqual([REFERENCE.src, "old-local.png"]);
    expect(callLLM).toHaveBeenCalledOnce();
  });

  it("网络错误原样上抛，不自动补问或回退用户原话", async () => {
    callLLM.mockRejectedValue(new Error("本地模拟网络失败"));
    await expect(route()).rejects.toThrow("本地模拟网络失败");
    expect(callLLM).toHaveBeenCalledOnce();
  });

  it("普通单图明确指令保持原短路，不新增调用", async () => {
    const decision = await routeCreativeIntent({ module: "ordinary-chat", prompt: "画一张海报" });
    expect(decision).toMatchObject({ mode: "image", imagePrompt: "画一张海报" });
    expect(decision.batchPlan).toBeUndefined();
    expect(callLLM).not.toHaveBeenCalled();
  });
});

describe("图文混排出图使用的图片模型", () => {
  it("「gem」归一化后必须是一个真实存在的通道 id", () => {
    // InfiniteCanvas 里的 COMPOSED_REFERENCE_IMAGE_MODEL_ID 就取自这里。
    // 一旦 gem 的通道 id 变了，这条会先炸，而不是等到线上出图失败。
    expect(normalizeImageModelId("gem")).toBe("vod-gem");
  });

  it("gem 不是默认图片模型，所以必须显式指定才会生效", async () => {
    const { DEFAULT_IMAGE_MODEL_ID } = await import(
      "../../../shared/image-models"
    );
    // 这条断言的意义：说明「不改代码就能用上 gem」是不成立的。
    expect(DEFAULT_IMAGE_MODEL_ID).not.toBe("vod-gem");
  });
});
