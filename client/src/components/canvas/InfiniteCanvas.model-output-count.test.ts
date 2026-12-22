import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_IMAGE_OUTPUT_COUNT,
  IMAGE_MODEL_DEFAULT_OUTPUT_COUNTS,
  MAX_IMAGE_OUTPUT_COUNT,
  getImageModelDefaultOutputCount,
  hasCustomDefaultOutputCount,
} from "../../../../shared/image-models";
import { quoteAiUsage, resolveImageResolutionTier } from "../../../../shared/ai-credit-policy";
import { assertStripKeptSource, stripSourceComments } from "@shared/strip-source-comments";
import { quoteAssistantImages } from "./assistant-submission-ui";

const REPO_ROOT = resolve(__dirname, "../../../..");

/**
 * 「模型默认出图张数」的语义锁。
 *
 * 背景：用户反馈「MJ 8.2 文档说默认出 4 张，平台只出 1 张，是不是藏了 3 张？」
 * 排查结论是**没有藏图**——我们接的是腾讯云 VOD 直连的 MJ v8.2，
 * VOD 把张数参数化成 OutputImageCount，请求侧一直只要 1 张，
 * 返回侧全链路（.map / 数组类型 / orchestrator 透传 / 前端多图布局）都是干净的。
 *
 * 所以这里锁两件事：
 *   1. MJ 的默认张数必须是 4（还原用户对 MJ 的产品预期）；
 *   2. 其他模型不得被顺手改成多张 —— 每多一张就多一份积分，是真金白银。
 */
describe("模型默认出图张数", () => {
  it("MJ 各种别名都要解析到 4 张", () => {
    expect(getImageModelDefaultOutputCount("vod-mj")).toBe(4);
    expect(getImageModelDefaultOutputCount("mj")).toBe(4);
    expect(getImageModelDefaultOutputCount("mj-v8.2")).toBe(4);
    expect(hasCustomDefaultOutputCount("vod-mj")).toBe(true);
  });

  it("未登记的模型、空值、未知值都回落到全站默认 1 张", () => {
    expect(DEFAULT_IMAGE_OUTPUT_COUNT).toBe(1);
    expect(getImageModelDefaultOutputCount("vod-gem")).toBe(1);
    expect(getImageModelDefaultOutputCount("")).toBe(1);
    expect(getImageModelDefaultOutputCount(undefined)).toBe(1);
    expect(getImageModelDefaultOutputCount("完全不存在的模型")).toBe(1);
    expect(hasCustomDefaultOutputCount("vod-gem")).toBe(false);
  });

  /**
   * 这条是**成本闸门**，不是风格检查。
   *
   * 登记表每多一个条目，就有一个模型的每次点击消耗变成 N 倍。
   * 如果有人在这里加了模型而没有同步产品定价口径，这条会失败，
   * 失败信息会直接把「你正在让哪个模型涨到多少积分」摆在面前。
   */
  it("登记表只能包含经过定价确认的模型，且张数在 UI 可选范围内", () => {
    const entries = Object.entries(IMAGE_MODEL_DEFAULT_OUTPUT_COUNTS);
    const costs = entries.map(([modelId, count]) => {
      const { chargedCredits } = quoteAiUsage({ capability: "text_to_image", model: modelId, outputCount: count });
      return `${modelId}=${count}张，${chargedCredits}积分/次`;
    });

    expect(
      entries.map(([modelId]) => modelId).sort(),
      `默认张数登记表发生变化，请先确认定价：${costs.join("；")}`
    ).toEqual(["vod-mj"]);

    for (const [modelId, count] of entries) {
      expect(Number.isInteger(count), `${modelId} 的默认张数必须是整数`).toBe(true);
      expect(count).toBeGreaterThan(DEFAULT_IMAGE_OUTPUT_COUNT);
      /*
       * 超过 UI 上限会出现「默认值选不中」的死角：
       * 徽标写着 N 张，但弹层里根本没有 N 这个按钮。
       */
      expect(count).toBeLessThanOrEqual(MAX_IMAGE_OUTPUT_COUNT);
    }
  });

  it("UI 上限不得超过服务端上限", () => {
    const serverSource = readFileSync(
      resolve(REPO_ROOT, "server/image-generation.ts"),
      "utf-8"
    );
    /*
     * 服务端把张数夹在 [1, 9]，UI 只暴露到 4。
     * 若服务端上限被调低到 4 以下，这条会提醒同步收窄 UI。
     */
    expect(serverSource).toContain("Math.min(Number(input.count) || 1, 9)");
    expect(MAX_IMAGE_OUTPUT_COUNT).toBeLessThanOrEqual(9);
  });

  it("VOD 请求体确实把张数透传成 OutputImageCount", () => {
    const vodSource = readFileSync(
      resolve(REPO_ROOT, "server/tencent-vod-aigc.ts"),
      "utf-8"
    );
    expect(vodSource).toContain("OutputImageCount: input.count || 1");
  });
});

/**
 * 前端联动的结构锁。
 *
 * 自动带出默认张数有个必须守住的边界：**用户一旦手动选过张数，
 * 后续切模型就不能再覆盖他的选择**，否则用户会觉得「我明明改成 1 张了，
 * 换个模型又跳回 4 张」，并且在他没注意时多扣积分。
 */
describe("画布张数选择器与模型的联动", () => {
  const source = readFileSync(
    resolve(__dirname, "InfiniteCanvas.tsx"),
    "utf-8"
  );

  it("张数初值来自模型且为惰性初始化", () => {
    expect(source).toContain(
      "const [assistantImageCount, setAssistantImageCount] = useState(() =>"
    );
    expect(source).toContain(
      "getImageModelDefaultOutputCount(assistantImageModelId)"
    );
    // 反向断言：不允许退回「写死 1 再用 effect 纠正」——会闪一下，且有竞态。
    expect(source).not.toContain(
      "const [assistantImageCount, setAssistantImageCount] = useState(1);"
    );
  });

  it("用户手动选过之后，切模型不再覆盖张数", () => {
    expect(source).toContain("const assistantImageCountTouchedRef = useRef(false);");
    expect(source).toContain("assistantImageCountTouchedRef.current = true;");
    expect(source).toContain("if (assistantImageCountTouchedRef.current) return;");
    // 选择器必须接包装函数，裸 setter 会绕开「已手动选过」的标记。
    expect(source).toContain("onChange={handleAssistantImageCountChange}");
    expect(source).not.toContain("onChange={setAssistantImageCount}");
  });

  it("选择器和模型下拉都要显示默认张数说明", () => {
    /*
     * 2026-11-18：模型下拉浮层收口到 ModelSelector.tsx 的公共组件
     * AssistantModelPopover，「模型下拉里的默认张数角标」断言随之指向该文件；
     * 「张数选择器」的说明仍在 InfiniteCanvas.tsx。守护意图不变。
     */
    const selectorSource = readFileSync(
      resolve(__dirname, "ModelSelector.tsx"),
      "utf-8"
    );
    expect(selectorSource).toContain("hasCustomDefaultOutputCount(model.id)");
    expect(selectorSource).toContain("默认{getImageModelDefaultOutputCount(model.id)}张");
    expect(source).toContain("默认{recommendedCount}张");
  });

  it("助手接入整笔报价，数量按钮和默认徽标只在悬停时显示积分", () => {
    const selectors = source.match(/function ImageCountSelector\([\s\S]*?^\}$/gm);
    expect(selectors).toHaveLength(1);
    const selector = stripSourceComments(selectors![0]);
    assertStripKeptSource(selectors![0], selector);
    const assistants = source.match(/<ImageCountSelector\s+value=\{assistantImageCount\}[\s\S]*?\/>/g);
    expect(assistants).toHaveLength(1);
    const assistant = stripSourceComments(assistants![0]);
    assertStripKeptSource(assistants![0], assistant);
    expect(assistant).toContain("quoteCount={quoteAssistantCount}");
    expect(selector).toContain("const quote = quoteCount?.(count)");
    expect(selector).toContain("title={hovered ? countTitle(value,");
    expect(selector).toContain('约消耗 ${quote.credits.toLocaleString("zh-CN")} 积分');
    expect(selector).toContain("title={countTitle(recommendedCount,");
    expect(selector).toContain("title={countTitle(count,");
    expect(selector).not.toContain("creditsPerImage");
    const markup = selector.match(/<div ref=\{selectorRef\}[\s\S]+/)?.[0];
    expect(markup).toBeTruthy();
    expect(markup).not.toContain("积分");
  });
});

describe("助手图片任务报价", () => {
  const base = { model: "auto", prompt: "画山水风景", selectorCount: 4, referenceImageCount: 1, isSameStyle: false };
  const capability = "text_to_image";

  it("同批四张只算一次参考图和实际注入的记忆，分图按独立请求报价", () => {
    const input = { ...base, userMemoryContext: "实际注入的记忆" };
    const batch = quoteAssistantImages(input);
    const split = quoteAssistantImages({ ...input, prompt: "分开生成4张图" });
    const expected = (outputCount: number) => quoteAiUsage({ capability, model: "auto", outputCount, referenceImageCount: 1, userMemoryContext: input.userMemoryContext }).chargedCredits;
    expect(batch?.credits).toBe(expected(4));
    expect(split?.credits).toBe(expected(1) * 4);
    expect(split?.credits).not.toBe(batch?.credits);
  });

  it.each(["vod-gg36", "vod-og25-sunburst-medium"])("%s 按模型识别 1088 像素档位，提示词张数覆盖选择器", model => {
    const result = quoteAssistantImages({ ...base, model, prompt: "生成2张图，1088×1088" });
    const resolutionTier = resolveImageResolutionTier(1088, 1088, model);
    expect(result).toMatchObject({ count: 2, credits: quoteAiUsage({ capability, model, outputCount: 2, resolutionTier, referenceImageCount: 1 }).chargedCredits });
  });

  it.each(["svg", "gif"] as const)("特殊交付物 %s 按单份报价", deliverable => {
    const model = "vod-og26-sunburst-medium";
    const result = quoteAssistantImages({ ...base, model, prompt: `导出${deliverable}` });
    expect(result).toEqual({ count: 1, deliverable, credits: quoteAiUsage({ capability, model, deliverable, referenceImageCount: 1 }).chargedCredits });
  });

  it("记忆来源可决定尺寸但不等于收费记忆，同款不发送目标像素", () => {
    const input = { ...base, memorySources: [{ layer: "project" as const, text: "输出尺寸 2048×2048" }] };
    expect(quoteAssistantImages(input)?.credits).toBe(quoteAiUsage({ capability, model: "auto", resolutionTier: "2k", outputCount: 4, referenceImageCount: 1 }).chargedCredits);
    expect(quoteAssistantImages({ ...input, isSameStyle: true })).toEqual(quoteAssistantImages(base));
  });

  it("多图修改与编辑技能按单次编辑计入底图，不按生图张数或合成画幅计价", () => {
    const input = { ...base, prompt: "替换背景，4096×4096", referenceImageCount: 4 };
    const expected = { count: 1, credits: quoteAiUsage({ capability: "image_edit", model: "auto", referenceImageCount: 4 }).chargedCredits };
    expect(quoteAssistantImages({ ...input, selectorCount: 1 })).toMatchObject(expected);
    expect(quoteAssistantImages({ ...input, skill: { capability: "image_edit", context: "" } })).toMatchObject(expected);
  });

  it("非法分组不在渲染时抛出，也不展示虚假报价", () => {
    expect(quoteAssistantImages({ ...base, prompt: "生成12张图" })).toBeUndefined();
  });
});
