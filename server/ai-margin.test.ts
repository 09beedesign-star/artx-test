import { describe, expect, it } from "vitest";
import { AI_CREDIT_POLICIES, AI_IMAGE_MODEL_CREDIT_POLICIES, AI_PRICING_CREDITS_PER_CNY, quoteAiUsage, resolveImageResolutionTier } from "../shared/ai-credit-policy";
import { IMAGE_MODEL_PRIORITY_IDS, SMART_TEXT_EDIT_AI_MODEL_ID } from "../shared/image-models";
import { routePricing } from "./ai-route-pricing";

it("实际回执覆盖预估，不信任请求体伪造的计费字段或未消费的输入图", () => {
  const tracking = { capabilityKey: "text_to_image", model: "auto" } as const;
  const request = { count: 3, frameTarget: { frameId: "frame1", width: 2160, height: 3840 }, images: [{ src: "ref" }],
    referenceImageCount: 0, imageBilling: { model: "vod-gg36", referenceImageCount: 0 } };
  expect(routePricing(tracking, request)).toMatchObject({ model: "auto", resolutionTier: "4k", referenceImageCount: 1 });
  const result = { images: [{ width: 1080, height: 1920 }], imageBilling: { model: "vod-gg36", resolutionTier: "1k", referenceImageCount: 0 } };
  expect(routePricing(tracking, request, result)).toMatchObject({ model: "vod-gg36", resolutionTier: "2k", upstreamResolutionTier: "1k", referenceImageCount: 0 });
  const edit = { capabilityKey: "image_edit", model: "vod-gem" } as const;
  expect(routePricing(edit, { operation: "annotation_edit", count: 4 })).toMatchObject({ model: "vod-jimeng", outputCount: 1, referenceImageCount: 2 });
  expect(routePricing(edit, { operation: "text_edit", maskSrc: "mask", textRegions: [{}], editedText: "新文字" })).toMatchObject({ model: "local-text-edit", referenceImageCount: 0 });
});

const image = (model: string, resolutionTier = "1k", referenceImageCount = 0, outputCount = 1) =>
  quoteAiUsage({ capability: "text_to_image", model, resolutionTier, referenceImageCount, outputCount });

describe("模型定价：整笔成本、原价保护与输入图", () => {
  it("在售 Studio 年付按原 Pro 压力口径向上取整，不能把 HKD 当 CNY", () => {
    expect(AI_PRICING_CREDITS_PER_CNY).toBe(Math.ceil((960000 / 3025) * 331 / (336000 / 1187)));
  });
  it.each([
    ["auto", [0.078, 0.182, 0.227, 0.227], [70, 160, 190, 260]],
    ["vod-og", [0.398, 0.803, 1.335, 1.335], [330, 670, 1110, 1110]],
    ["banana-3.0", [1, 1, 1.8, 1.8], [830, 830, 1490, 1490]],
    ["vod-gg36", [0.314, 0.44, 0.912, 0.912], [300, 640, 810, 1110]],
    ["vod-kling", [0.2, 0.2, 0.4, 0.4], [200, 430, 540, 740]],
  ] as const)("%s：独立分档，不把上调后的 1K 再乘倍率", (model, costs, credits) => {
    const quotes = ["1k", "2k", "4k", "8k"].map(t => image(model, t));
    expect(quotes.map(q => q.estimatedCost)).toEqual(costs);
    expect(quotes.map(q => q.chargedCredits)).toEqual(credits);
  });
  it("单批输入计一次，成本不先截成分，记忆只追加一次", () => {
    expect(image("auto", "1k", 1, 4)).toMatchObject({ estimatedCost: 0.412, chargedCredits: 350 });
    expect(image("vod-gg36", "1k", 1, 2).estimatedCost).toBe(0.6405);
    expect(quoteAiUsage({ capability: "text_to_image", model: "auto", outputCount: 4, referenceImageCount: 1, userMemoryContext: "非空" }).chargedCredits).toBe(355);
  });
  it("仅支持的交付物才能压成单张 1K", () => {
    const input = { capability: "text_to_image", outputCount: 4, resolutionTier: "4k", deliverable: "svg" } as const;
    expect(quoteAiUsage({ ...input, model: "vod-og26-flare-medium" })).toMatchObject({ chargedCredits: 280, estimatedCost: 0.328 });
    expect(quoteAiUsage({ ...input, model: "vod-og26-flare-medium", deliverable: "gif" })).toMatchObject({ chargedCredits: 210, estimatedCost: 0.234 });
    expect(quoteAiUsage({ ...input, model: "vod-nano-banana-3" })).toEqual(image("vod-nano-banana-3", "4k", 0, 4));
  });
  it("按实际模型识别短边，原生采购档和本地交付档分开", () => {
    expect(resolveImageResolutionTier(1080, 1920, "auto")).toBe("1k");
    expect(resolveImageResolutionTier(1080, 1920, "vod-gg36")).toBe("2k");
    expect(quoteAiUsage({ capability: "text_to_image", model: "vod-og", resolutionTier: "2k", upstreamResolutionTier: "4k" })).toMatchObject({ estimatedCost: 1.335, chargedCredits: 1110 });
  });
  it("编辑和商品图保留请求起价，同时核算不同上游的实际成本", () => {
    expect(quoteAiUsage({ capability: "image_edit", model: "auto", referenceImageCount: 1 }).chargedCredits).toBe(180);
    expect(quoteAiUsage({ capability: "image_edit", model: "vod-nano-banana-3", resolutionTier: "4k" }).chargedCredits).toBe(1490);
    expect(quoteAiUsage({ capability: "smart_background", model: "vod-gem", outputCount: 1 }).chargedCredits).toBe(480);
    expect(quoteAiUsage({ capability: "smart_background", outputCount: 4 })).toMatchObject({ estimatedCost: 0.63, chargedCredits: 530 });
  });
  it("智能文案 1K 预检考虑可能的擦字；实际结算不收未发生的工序或样本图", () => {
    const tracking = { capabilityKey: "image_edit", model: SMART_TEXT_EDIT_AI_MODEL_ID } as const;
    const request = { operation: "text_edit", maskSrc: "mask", textApplyMode: "ai", editedText: "新", textRegions: [{ text: "旧" }] };
    const estimate = routePricing(tracking, request);
    expect(quoteAiUsage(estimate)).toMatchObject({ estimatedCost: 0.836, chargedCredits: 700 });
    const actual = routePricing(tracking, request, { imageBilling: { model: tracking.model, resolutionTier: "1k", referenceImageCount: 2 } });
    expect(actual.eraseStages).toBeUndefined();
    expect(quoteAiUsage(actual)).toMatchObject({ estimatedCost: 0.516, chargedCredits: 430 });
    const deletion = routePricing(tracking, { ...request, textRegions: [{ text: "旧", targetText: "" }] });
    expect(quoteAiUsage(deletion)).toMatchObject({ estimatedCost: 0.616, chargedCredits: 510 });
    expect(routePricing(tracking, request, {}).eraseStages).toBeUndefined();
  });
  it("仅服务端标记的合并 OCR 计一次，擦字读取自身原生分档与输入价", () => {
    const tracking = { capabilityKey: "image_edit", model: "auto" } as const;
    const request = { imageSrc: "source", includesOcr: true, eraseStages: [{ model: "vod-gem", referenceImageCount: 1 }] };
    const result = { imageBilling: { model: "vod-og25-flare-medium", referenceImageCount: 3, resolutionTier: "1k",
      eraseStages: [{ model: "vod-gg36", referenceImageCount: 2, resolutionTier: "2k" }] } };
    // 0.078 + 0.1 + 0.440 + 2 × 0.0125，不把擦字的两张输入套用 OG 的单价。
    expect(quoteAiUsage(routePricing(tracking, request, result))).toMatchObject({ estimatedCost: 0.643, chargedCredits: 540 });
    expect(quoteAiUsage(routePricing({ ...tracking, includesOcr: true }, request, result)))
      .toMatchObject({ estimatedCost: 0.665, chargedCredits: 550 });
    expect(quoteAiUsage({ capability: "image_edit", model: "local-text-edit", referenceImageCount: 1,
      eraseStages: [{ model: "picwish-inpaint", referenceImageCount: 1 }] })).toMatchObject({ estimatedCost: 0.18, chargedCredits: 180 });
  });
  it("每个可选模型都有实价策略，全部内部 ID、能力、会员、张数、档位过线", () => {
    const ids = AI_IMAGE_MODEL_CREDIT_POLICIES.map(p => p.model);
    expect(new Set(ids).size).toBeGreaterThanOrEqual(28);
    expect(ids).toEqual(expect.arrayContaining([...IMAGE_MODEL_PRIORITY_IDS]));
    const check = (input: Parameters<typeof quoteAiUsage>[0]) => {
      const q = quoteAiUsage(input);
      if (!(q.estimatedCost > 0 && 1 - q.estimatedCost * 372 / q.chargedCredits >= 0.55 - 1e-12)) {
        throw new Error(JSON.stringify({ input, q }));
      }
    };
    for (const { capability } of AI_CREDIT_POLICIES) check({ capability });
    for (const { model, creditsPerImage } of AI_IMAGE_MODEL_CREDIT_POLICIES) {
      expect(image(model).chargedCredits, model).toBe(creditsPerImage);
      for (const planId of ["free", "lite", "pro", "studio"]) for (const resolutionTier of ["1k", "2k", "4k", "8k"]) {
        for (const outputCount of [1, 2, 4, 9]) for (const referenceImageCount of [0, 1, 3]) {
          for (const capability of ["text_to_image", "image_edit"] as const) {
            check({ capability, model, planId, resolutionTier, outputCount, referenceImageCount });
          }
        }
      }
    }
  });
});
