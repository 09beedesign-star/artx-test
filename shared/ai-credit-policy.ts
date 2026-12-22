import { BILLING_CYCLES, CREDIT_RECHARGE_TIERS, FIRST_RECHARGE_BONUS, MEMBERSHIP_PLANS, SUBSCRIPTION_PLAN_IDS, getPlanQuote } from "./billing-config";
import { resolveImageDeliverable } from "./image-deliverable";
import { IMAGE_MODEL_PRIORITY_IDS, normalizeImageModelId } from "./image-models";

export type AiBillingCapability =
  | "text_generation"
  | "text_to_image"
  | "background_removal"
  | "image_enhance"
  | "watermark_removal"
  | "smart_background"
  | "image_edit"
  | "image_erase"
  | "image_expansion"
  | "image_ocr"
  | "text_to_mindmap"
  | "text_to_3d";

export type AiBillingPolicy = {
  capability: AiBillingCapability;
  label: string;
  billingUnit: "per_request" | "per_image";
  baseCredits: number;
  perOutputCredits?: number;
  estimatedCostPerUnit: number;
  providerDefault: string;
};

export type AiPlanDiscountPolicy = {
  planId: "lite" | "creator" | "pro" | "studio" | "business";
  multiplier: number;
  label: string;
};

export type AiImageModelCreditPolicy = {
  model: string;
  creditsPerImage: number;
  estimatedCostPerImage: number;
  /** 调整前的积分锚点，不把 1K 毛利补差重复乘到高分辨率。 */
  originalCredits: number;
  outputCosts: readonly [number, number, number];
  inputCost: number;
  costSource: "vod-list" | "estimate";
  qualityTier?: "standard" | "high";
  applyPlanDiscount?: boolean;
};

/**
 * 出图分辨率档位。**与腾讯 VOD 的 Resolution 参数一一对应**（8K 除外）。
 *
 * ⚠️ 落档口径是「输出**短边**像素」，不是长边，也不是总像素：
 *   1K: 短边 ≤ 1024（OG 系列放宽至 ≤ 1088）
 *   2K: 1024 < 短边 ≤ 2048
 *   4K: 短边 > 2048
 * 来源：《腾讯VOD-AIGC生图定价对照》。按长边判会系统性低估一档，导致少收钱。
 */
export type AiImageResolutionTier = "1k" | "2k" | "4k" | "8k";

/** 原始售价倍率；成本倍率只在无型号时兜底。具体模型使用逐档成本，不重复放大。 */
export type AiImageResolutionPolicy = {
  tier: AiImageResolutionTier;
  label: string;
  /** 落档判定用：短边像素上限。8K 为兜底档，无上限。 */
  maxShortSide: number;
  creditsMultiplier: number;
  costMultiplier: number;
  /** 是否真的向上游下发该档位。false = 本地放大实现。 */
  nativeUpstream: boolean;
};

export const AI_IMAGE_RESOLUTION_POLICIES: AiImageResolutionPolicy[] = [
  { tier: "1k", label: "标准 1K", maxShortSide: 1088, creditsMultiplier: 1, costMultiplier: 1, nativeUpstream: true },
  { tier: "2k", label: "高清 2K", maxShortSide: 2048, creditsMultiplier: 2.14, costMultiplier: 2.33, nativeUpstream: true },
  { tier: "4k", label: "超清 4K", maxShortSide: 4096, creditsMultiplier: 2.71, costMultiplier: 2.91, nativeUpstream: true },
  { tier: "8k", label: "极清 8K", maxShortSide: Number.POSITIVE_INFINITY, creditsMultiplier: 3.71, costMultiplier: 2.91, nativeUpstream: false },
];

export const DEFAULT_IMAGE_RESOLUTION_TIER: AiImageResolutionTier = "1k";

/**
 * 容差垫付：用户余额不足，但差额很小的时候由平台补足并放行。
 *
 * 动机是转化 —— 用户卡在「最后一张图」上被弹窗拦下来体感最差，
 * 差几积分就让人去充值不划算，垫这几分钱换一次完整体验是笔好买卖。
 *
 * ⚠️ 三条硬约束，缺一条就会退化成无门槛白嫖：
 *
 * 1. **用户必须自付一部分**（`availableCredits > 0`）。
 *    否则当低价能力的单价不高于容差上限时，
 *    「0 积分用不了 AI」这条保证会被自己打穿。
 *
 * 2. **单笔上限 = AI_CREDIT_GRACE_LIMIT**，超了就正常走 402 引导充值。
 *
 * 3. **每用户每日累计上限 = AI_CREDIT_GRACE_DAILY_CAP**。
 *    垫付是在放行之后才结算的（`recordAiUsage` 在任务成功后才扣），
 *    无法有效冻结余额，所以并发请求会各自独立地通过事前校验、各自垫一次。
 *    没有日上限的话，余额 50 的用户并发 100 次就能让平台垫出去几千积分。
 *
 * 调策略只改这两个常量，不必动 admin-store。
 */
export const AI_CREDIT_GRACE_LIMIT = 20;

/** 单个用户每天累计垫付上限。达到后当天不再垫付，退化为正常的 402。 */
export const AI_CREDIT_GRACE_DAILY_CAP = 100;

/**
 * 计费拦截的用户可见文案 —— **前后端唯一事实源**。
 *
 * 服务端用它构造 AiBillingError.message（见 server/admin-store.ts）；
 * 客户端用它反查「这次失败到底是没钱，还是真的网络/上游故障」。
 *
 * 【为什么客户端要按文案反查】
 * 出图链路的占位节点是在请求**发出之前**就插进画布的（用户要立刻看到
 * "正在生成中"的那格），而 402 是请求回来才知道的。全站 15 处 catch 都只把
 * `error.message` 往下传、丢掉了 402 的 code，所以画布侧只能靠文案判定。
 * 把文案收到这里，「哪句话代表被计费拦截」就只有一个答案 ——
 * 若在两端各写一份字面量，服务端改文案时画布侧会**静默失效**：
 * 弹窗照旧、空白失败节点又开始残留。
 */
export const AI_BILLING_BLOCKED_MESSAGES = {
  NO_SUBSCRIPTION: "当前未订阅套餐，暂无可用创作积分",
  INSUFFICIENT_BALANCE: "当前可用积分不足以完成本次创作",
} as const;

export type AiBillingBlockedCode = keyof typeof AI_BILLING_BLOCKED_MESSAGES;

export function isAiBillingBlockedMessage(message?: string | null): boolean {
  const text = String(message ?? "").trim();
  if (!text) return false;
  return Object.values(AI_BILLING_BLOCKED_MESSAGES).some((item) => item === text);
}

// 定价压力测试，不是实时汇率：原 Pro 年付 336000 积分 / HK$1187 按 331 积分/CNY。
// 固定历史换算锚点，不能随 Pro 改价反向抵消；从在售货架和充值重新求最大积分/HKD。
const STRESS_HKD_PER_CNY = 331 * 1187 / 336000;
const paidRates = MEMBERSHIP_PLANS.filter(p => SUBSCRIPTION_PLAN_IDS.includes(p.id))
  .flatMap(plan => BILLING_CYCLES.map(cycle => getPlanQuote(plan, cycle).creditsPerYuan));
const rechargeRates = CREDIT_RECHARGE_TIERS.map(tier =>
  tier.creditsPerHkd + FIRST_RECHARGE_BONUS.credits / Math.max(tier.minAmount, FIRST_RECHARGE_BONUS.minAmount));
export const AI_PRICING_CREDITS_PER_CNY = Math.ceil(Math.max(...paidRates, ...rechargeRates) * STRESS_HKD_PER_CNY);
export const AI_MARGIN_FLOOR = 0.55;

export function estimatedAiMargin(credits: number, costCny: number) {
  return credits > 0 ? 1 - costCny * AI_PRICING_CREDITS_PER_CNY / credits : 0;
}

function protectedCredits(original: number, costCny: number) {
  // 以百万分之一元计算，避免 3 元刚好 2480 积分时浮点误差多收十积分。
  const micros = Math.round(costCny * 1e6);
  const minimum = Math.ceil(micros * AI_PRICING_CREDITS_PER_CNY / Math.round(1e7 * (1 - AI_MARGIN_FLOOR))) * 10;
  return Math.max(original, minimum);
}

export const HUNYUAN3D_COST_PER_GENERATION_CNY = 3.0;
export const HUNYUAN3D_CREDITS_PER_GENERATION = protectedCredits(2400, HUNYUAN3D_COST_PER_GENERATION_CNY);
const originalPolicies: AiBillingPolicy[] = [
  {
    capability: "text_generation",
    label: "提示词优化 / 文案生成",
    billingUnit: "per_request",
    baseCredits: 20,
    estimatedCostPerUnit: 0.05,
    providerDefault: "OpenAI",
  },
  {
    capability: "text_to_image",
    label: "普通图片生成",
    billingUnit: "per_image",
    baseCredits: 300,
    perOutputCredits: 0,
    estimatedCostPerUnit: 0.4,
    providerDefault: "OpenAI",
  },
  {
    capability: "background_removal",
    label: "抠图 / 去背景",
    billingUnit: "per_request",
    baseCredits: 60,
    estimatedCostPerUnit: 0.03,
    providerDefault: "PicWish/佐糖",
  },
  {
    capability: "image_enhance",
    label: "高清图片生成",
    billingUnit: "per_request",
    baseCredits: 160,
    estimatedCostPerUnit: 0.15,
    providerDefault: "OpenAI",
  },
  {
    capability: "watermark_removal",
    label: "去水印",
    billingUnit: "per_request",
    baseCredits: 120,
    estimatedCostPerUnit: 0.1,
    providerDefault: "PicWish/佐糖",
  },
  {
    capability: "smart_background",
    label: "商品图 / 海报一键生成",
    billingUnit: "per_request",
    baseCredits: 480,
    estimatedCostPerUnit: 0.15,
    providerDefault: "PicWish/佐糖",
  },
  {
    capability: "image_edit",
    label: "图片编辑",
    billingUnit: "per_request",
    baseCredits: 180,
    estimatedCostPerUnit: 0.13,
    providerDefault: "OpenAI",
  },
  {
    capability: "image_erase",
    label: "图片擦除",
    billingUnit: "per_request",
    baseCredits: 90,
    estimatedCostPerUnit: 0.05,
    providerDefault: "PicWish/佐糖",
  },
  {
    capability: "image_expansion",
    label: "扩图 / 外延生成",
    billingUnit: "per_request",
    baseCredits: 200,
    estimatedCostPerUnit: 0.20,
    providerDefault: "腾讯云 VOD Kling",
  },
  {
    capability: "image_ocr",
    label: "图片 OCR / 文案提取",
    billingUnit: "per_request",
    baseCredits: 40,
    estimatedCostPerUnit: 0.022,
    providerDefault: "PicWish/佐糖",
  },
  {
    capability: "text_to_mindmap",
    label: "AI 生成思维导图",
    billingUnit: "per_request",
    baseCredits: 40,
    estimatedCostPerUnit: 0.05,
    providerDefault: "OpenAI",
  },
  /**
   * text_to_3d 兜底条目 —— 匹配不到特定模型时的回落值。
   *
   * ⚠️ quoteAiUsage 对 text_to_3d 能力会优先查 AI_THREED_MODEL_CREDIT_POLICIES
   *    按模型精确计费；只有完全找不到模型 id 时才落到这里。
   *
   * 与混元生 3D 同价，定价推导见文件末尾 3D 策略注释。
   */
  {
    capability: "text_to_3d",
    label: "3D 模型生成",
    billingUnit: "per_request",
    baseCredits: HUNYUAN3D_CREDITS_PER_GENERATION,
    estimatedCostPerUnit: HUNYUAN3D_COST_PER_GENERATION_CNY,
    providerDefault: "混元3D",
  },
];

export const AI_CREDIT_POLICIES = originalPolicies.map(policy => ({
  ...policy, baseCredits: protectedCredits(policy.baseCredits, policy.estimatedCostPerUnit),
}));

/**
 * 档位折扣系数 —— **全部为 1.0 是刻意的产品决策（用户 2026-09-13 拍板），不是没填完。**
 *
 * 这个系数直接乘在扣费积分上：>1 多扣，<1 少扣。历史上曾是
 * `lite 1.08 / pro 0.95 / studio 0.85 / business 0.82`，问题出在：
 *
 *   ⚠️ **前台展示价不走这个系数**（InfiniteCanvas.tsx 读 getAiImageModelCreditPolicy，
 *      即本文件的常量原值），于是 lite 用户看到"200 积分"、实际被扣 216 ——
 *      名义上给的"入门加价"福利，在用户眼里就是**偷偷多扣了 8%**。
 *      高档位同理：studio 看到 200 实扣 170，虽然占便宜但同样对不上账。
 *
 * 统一 1.0 后「展示价 = 实扣价」，用户能自己算明白账。会员福利继续通过
 * **每月发放多少积分**体现（见 shared/billing-config.ts 的 creditsPerPeriod），
 * 而不是在扣费侧再藏一层系数。
 *
 * 📌 若将来要恢复差异化系数，**必须同时改前台展示让它按用户档位算价**，
 *    否则就是再造一次"展示与实扣不一致"。
 */
export const AI_PLAN_DISCOUNTS: AiPlanDiscountPolicy[] = [
  { planId: "lite", multiplier: 1.0, label: "标准" },
  { planId: "creator", multiplier: 1.0, label: "标准" },
  { planId: "pro", multiplier: 1.0, label: "标准" },
  { planId: "studio", multiplier: 1.0, label: "标准" },
  { planId: "business", multiplier: 1.0, label: "标准" },
];

/**
 * 公开按量刊例（不是账户结算单）：https://cloud.tencent.com/document/product/266/95125
 * outputCosts = 1K / 2K / 4K 人民币每张，8K 本地放大沿用 4K。inputCost 按实际输入张次。
 * 未核价的型号保留原成本作为各档暂估，不将 GEM 等同 GG，也不再将 4K 成本翻倍。
 */
function imagePrice(model: string, originalCredits: number, costs: number | AiImageModelCreditPolicy["outputCosts"],
  inputCost = 0, costSource: AiImageModelCreditPolicy["costSource"] = "estimate"): AiImageModelCreditPolicy {
  const outputCosts = typeof costs === "number" ? [costs, costs, costs] as const : costs;
  return {
    model, originalCredits, outputCosts, inputCost, costSource,
    estimatedCostPerImage: outputCosts[0], creditsPerImage: protectedCredits(originalCredits, outputCosts[0]),
    ...(model.endsWith("-high") ? { qualityTier: "high" as const } : {}),
  };
}

export const AI_IMAGE_MODEL_CREDIT_POLICIES: AiImageModelCreditPolicy[] = [
  ...["25", "26"].flatMap(version => {
    // 2.6 尚无匹配刊例，暂以 2.5 同档含输入成本估算。
    const source = version === "25" ? "vod-list" : "estimate";
    return ["sunburst", "flare"].flatMap(style => {
      const prefix = "vod-og" + version + "-" + style;
      return [
        imagePrice(prefix + "-low", 40, [0.036, 0.080, 0.100], 0.1, source),
        imagePrice(prefix + "-medium", 70, [0.078, 0.182, 0.227], 0.1, source),
        imagePrice(prefix + "-high", 300, [0.316, 0.710, 0.890], 0.1, source),
      ];
    });
  }),
  imagePrice("gpt-image-2", 300, 1.335),
  imagePrice("gem-3.1-lite", 150, 0.42),
  imagePrice("gem-3.1", 300, 1.3),
  imagePrice("gemini-3.1-flash-image-preview", 150, 0.42),
  imagePrice("gemini-3.1-flash-image", 300, 1.3),
  imagePrice("kling-2.1", 200, 0.56),
  imagePrice("vod-og", 300, [0.398, 0.803, 1.335], 0.1, "vod-list"),
  imagePrice("vod-gem", 300, 1.3),
  imagePrice("vod-gem-lite", 150, 0.42),
  imagePrice("vod-nano-banana-3", 300, [1, 1, 1.8], 0, "vod-list"), // GG 3.0
  imagePrice("vod-gg36", 300, [0.314, 0.440, 0.912], 0.0125, "vod-list"),
  imagePrice("vod-jimeng", 120, 0.22),
  imagePrice("vod-mj", 180, 0.46),
  imagePrice("vod-kling", 200, [0.2, 0.2, 0.4], 0, "vod-list"), // 3.0-Omni
  imagePrice("vod-si", 200, 0.56),
  imagePrice("vod-qwen", 180, 0.46),
];

/** 2.6 的 SVG 矢量化、GIF 多帧均为暂估，先按原规则换算，再对整笔应用毛利底线。 */
export const IMAGE_DELIVERABLE_BILLING: Record<"svg" | "gif", {
  creditsMultiplier: number;
  creditsSurcharge: number;
  costMultiplier: number;
  costSurcharge: number;
}> = {
  svg: { creditsMultiplier: 1, creditsSurcharge: 180, costMultiplier: 1, costSurcharge: 0.25 },
  gif: { creditsMultiplier: 3, creditsSurcharge: 0, costMultiplier: 3, costSurcharge: 0 },
};

/** 把单张积分 / 成本换算成交付物口径。deliverable 为空 → 原样返回。 */
export function applyImageDeliverableBilling(
  deliverable: string | undefined,
  creditsPerImage: number,
  costPerImage: number,
) {
  const rule = deliverable === "svg" || deliverable === "gif" ? IMAGE_DELIVERABLE_BILLING[deliverable] : null;
  if (!rule) return { creditsPerImage, costPerImage, deliverable: undefined as "svg" | "gif" | undefined };
  return {
    creditsPerImage: creditsPerImage * rule.creditsMultiplier + rule.creditsSurcharge,
    costPerImage: costPerImage * rule.costMultiplier + rule.costSurcharge,
    deliverable: deliverable as "svg" | "gif",
  };
}

export function getAiBillingPolicy(capability: AiBillingCapability) {
  return AI_CREDIT_POLICIES.find((item) => item.capability === capability) || AI_CREDIT_POLICIES[0];
}

export function getAiPlanDiscount(planId?: string) {
  return AI_PLAN_DISCOUNTS.find((item) => item.planId === planId) || AI_PLAN_DISCOUNTS[1];
}

export function getAiImageModelCreditPolicy(model?: string) {
  const trimmed = (model || "").trim();
  if (!trimmed) return null;
  /**
   * 「auto」必须按**真正会跑的首选模型**估价（IMAGE_MODEL_PRIORITY_IDS[0]）。
   *
   * 2026-09-30 事故：这里曾对 auto 直接返回 null，quoteAiUsage 于是回落到
   * text_to_image 的通用 baseCredits（300/张，2K 再 ×2.14 ≈ 640），
   * 而实际出图的是 70 积分的 vod-og25-sunburst-medium。
   * 结果新注册用户手握 350 积分却被事前闸门以「暂无可用积分」拦下（402），
   * 真实扣费（recordAiUsage 记的是实际模型）从来不会出现 auto，只有预检被高估。
   */
  const normalized = trimmed.toLowerCase() === "auto" ? IMAGE_MODEL_PRIORITY_IDS[0] : trimmed;
  const exact = AI_IMAGE_MODEL_CREDIT_POLICIES.find((item) => item.model === normalized);
  if (exact) return exact;
  /**
   * 精确匹配失败时，再按图片模型归一化规则重试一次。
   *
   * 这一步是为**已下线的中转站图片模型**准备的：历史订单、重新生成、
   * 管理后台的用量报表里仍然存着 `og-image2-medium` 这类旧 id，
   * 而计费表已经不再收录它们。若不重试，这些记录会拿到 null，
   * quoteAiUsage 就会回落到通用 baseCredits —— 相当于**按错误的价格计费**。
   *
   * normalizeImageModelId 会把旧 id 迁移到等价的 VOD 模型，
   * 从而命中新表里对应的条目，保证新旧数据的计费口径一致。
   */
  const migrated = normalizeImageModelId(normalized);
  if (!migrated || migrated === normalized) return null;
  return AI_IMAGE_MODEL_CREDIT_POLICIES.find((item) => item.model === migrated) || null;
}

export function isHighQualityImageModel(model?: string) {
  return getAiImageModelCreditPolicy(model)?.qualityTier === "high";
}

/**
 * 「高消耗」标记阈值 = 全站默认档（image2.5 medium）的单价 70 积分/张。
 *
 * 口径：**单价高于默认档的模型一律标「高消耗」**。用默认档做基准而不是拍一个
 * 绝对数字，是因为所有套餐额度都按 70 积分/张换算（见上方定价注释），
 * 用户心里的「正常一张图」就是 70 —— 超过它就意味着同样的积分出图更少。
 * ⚠️ 默认档调价时这里自动跟随，不要改成字面量。
 */
export const HIGH_COST_IMAGE_CREDITS_THRESHOLD =
  AI_IMAGE_MODEL_CREDIT_POLICIES.find((item) => item.model === IMAGE_MODEL_PRIORITY_IDS[0])?.creditsPerImage ?? 70;

/** 是否在模型选择器里标「高消耗」。auto / 未知模型 → false（auto 按默认档计价）。 */
export function isHighCostImageModel(model?: string) {
  const trimmed = (model || "").trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") return false;
  const policy = getAiImageModelCreditPolicy(trimmed);
  return Boolean(policy && policy.creditsPerImage > HIGH_COST_IMAGE_CREDITS_THRESHOLD);
}

/**
 * Free 用户被锁定的唯一出图模型 = 全站默认档（70 积分/张）。
 * 2026-10 用户拍板：「免费用户默认锁定 70 积分的默认档」。
 */
export const FREE_PLAN_LOCKED_IMAGE_MODEL_ID = IMAGE_MODEL_PRIORITY_IDS[0];

/**
 * Free 用户能否使用该模型。
 *
 * ⚠️ 只锁「用户可在选择器里挑的出图模型」（IMAGE_MODEL_PRIORITY_IDS）。
 *    抠图/扩图/去水印等固定后端能力（picwish-* / vod-kling-image-expand）、
 *    文本模型、auto / 空值一律放行 —— 它们不是用户选的，锁了等于把
 *    免费用户的整条功能链砍断，且零报错地表现为「什么都用不了」。
 * auto 以默认模型预估，参考图、分辨率和记忆按任务另计。
 */
export function isImageModelAllowedForFreePlan(model?: string) {
  const trimmed = (model || "").trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") return true;
  const normalized = normalizeImageModelId(trimmed) || trimmed;
  const selectable = (IMAGE_MODEL_PRIORITY_IDS as readonly string[]).includes(normalized);
  if (!selectable) return true;
  return normalized === FREE_PLAN_LOCKED_IMAGE_MODEL_ID;
}

export function getAiImageResolutionPolicy(tier?: string) {
  const normalized = (tier || "").trim().toLowerCase();
  return AI_IMAGE_RESOLUTION_POLICIES.find((item) => item.tier === normalized)
    || AI_IMAGE_RESOLUTION_POLICIES[0];
}

/**
 * 按**输出短边像素**判定分辨率档位。
 *
 * ⚠️ 必须用短边。用长边判会让 2160×3840 的竖版 4K 被算成 4K 没错，
 * 但 1080×3840 这种极端长条也会被算成 4K —— 而它的实际像素量还不到 1K 图的两倍。
 * 腾讯按短边计费，我们也必须按短边，否则计费口径与成本口径不一致。
 */
export function resolveImageResolutionTier(width?: number, height?: number, model?: string): AiImageResolutionTier {
  const w = Math.max(0, Math.round(width || 0));
  const h = Math.max(0, Math.round(height || 0));
  if (!w || !h) return DEFAULT_IMAGE_RESOLUTION_TIER;
  const shortSide = Math.min(w, h);
  const id = getAiImageModelCreditPolicy(model || "auto")?.model;
  if (shortSide > 1024 && shortSide <= 1088 && !id?.startsWith("vod-og")) return "2k";
  const matched = AI_IMAGE_RESOLUTION_POLICIES.find((item) => shortSide <= item.maxShortSide);
  return matched?.tier || DEFAULT_IMAGE_RESOLUTION_TIER;
}

/**
 * 开启上下文记忆的固定附加费（积分）。
 * 
 * 成本构成：约 500 token 长期画像 + 1500 token 项目摘要 + 1000 token 检索片段 = 3000 token，
 * 按 gpt-4o 输入价（$5/MTok）≈ $0.015/次，换算成积分约 5。
 * 
 * 📌 平台选择固定价而非按实际 token 数浮动：
 *    - 用户端：固定价让成本透明可预测，不会「用着用着突然贵了」。
 *    - 平台端：平摊成本简单，记忆控制在预算内即可，不需要每次实时计费。
 * 
 * 2026-10-17 用户拍板：「记忆成本由用户承担，不是平台吃」。
 */
export const MEMORY_CONTEXT_SURCHARGE_CREDITS = 5;

/**
 * 真正会把记忆送进模型的能力。
 *
 * ⚠️ 记忆会被注入到很多路由的请求体里（抠图/去水印/扩图也走同一个收口），
 *    但这些能力的上游根本不读提示词 —— 记忆注入了也没人用。
 *    对它们收附加费 = 白扣用户的钱。只有下游确实消费了 userMemory 的能力才收：
 *    - text_to_image：image-generation.ts buildPrompt + orchestrator buildPrompt
 *    - text_generation：orchestrator buildPrompt
 *    新增消费点时必须同步加进这里，否则就是平台白吃成本。
 */
export const MEMORY_CONSUMING_CAPABILITIES: readonly AiBillingCapability[] = [
  "text_to_image",
  "text_generation",
];

/**
 * 记忆附加费的唯一计算口径。客户端与服务端都经 quoteAiUsage 按请求加收一次。
 */
export function getMemoryContextSurcharge(capability: AiBillingCapability, userMemoryContext?: string) {
  if (!userMemoryContext?.trim()) return 0;
  return MEMORY_CONSUMING_CAPABILITIES.includes(capability) ? MEMORY_CONTEXT_SURCHARGE_CREDITS : 0;
}

export type AiEditStage = { model: string; referenceImageCount: number; resolutionTier?: AiImageResolutionTier };

export type AiQuoteInput = {
  /** 仅来自路由定义和服务端实际执行记录，不接收客户端自报的工序。 */
  includesOcr?: boolean;
  eraseStages?: AiEditStage[];
  capability: AiBillingCapability;
  outputCount?: number;
  planId?: string;
  model?: string;
  resolutionTier?: string;
  /** 仅服务端从实际输出取得；本地缩放不应改变供应商成本。 */
  upstreamResolutionTier?: string;
  /** 整笔提交的输入张次，不含单独的蒙版，不随同批输出数重复计。 */
  referenceImageCount?: number;
  userMemoryContext?: string;
  deliverable?: "svg" | "gif";
};

// 仅用于 AI 叠字的事前余额检查与界面估价，不能写入结算记录。
// 有 OCR 区域时有原图、引导图、可选字样样本；独立蒙版不计费。
export function estimateTextEditInput(model: string, extraImages = 0, hasRegions = true, deletingLine = false): AiQuoteInput {
  const referenceImageCount = extraImages + 2 + Number(hasRegions);
  const base: AiQuoteInput = { capability: "image_edit", model, outputCount: 1, resolutionTier: "1k", referenceImageCount };
  if (deletingLine) return base;
  // 即梦与引擎/佐糖是不同路径，不能把两条都加进去。取可选路径中较贵的预检。
  const paths: AiEditStage[][] = [[{ model: "picwish-inpaint", referenceImageCount: 1 }]];
  if (hasRegions) {
    paths[0].unshift({ model: "text-engine", referenceImageCount: 1 });
    paths.push([{ model: "vod-jimeng", referenceImageCount: 1, resolutionTier: "1k" }]);
  }
  return paths.map(eraseStages => ({ ...base, eraseStages,
    referenceImageCount: referenceImageCount + eraseStages.reduce((sum, step) => sum + step.referenceImageCount, 0),
  })).sort((a, b) => quoteAiUsage(b).estimatedCost - quoteAiUsage(a).estimatedCost)[0];
}

export function quoteAiUsage(input: AiQuoteInput) {
  const policy = getAiBillingPolicy(input.capability);
  const discount = getAiPlanDiscount(input.planId);
  const generating = input.capability === "text_to_image";
  const editing = input.capability === "image_edit";
  const image = generating || editing ? getAiImageModelCreditPolicy(input.model) : null;
  const threeD = input.capability === "text_to_3d" ? getAiThreeDModelCreditPolicy(input.model) : null;
  const deliverable = generating ? resolveImageDeliverable({ model: image?.model, deliverable: input.deliverable }) : undefined;
  const count = deliverable || !Number.isFinite(input.outputCount) ? 1 : Math.max(1, Math.round(input.outputCount!));
  const references = Number.isFinite(input.referenceImageCount) ? Math.max(0, Math.trunc(input.referenceImageCount!)) : 0;
  const resolutionPolicy = getAiImageResolutionPolicy((generating || editing) && !deliverable ? input.resolutionTier : undefined);
  const upstream = getAiImageResolutionPolicy(deliverable ? "1k" : input.upstreamResolutionTier || resolutionPolicy.tier);
  const costIndex = upstream.tier === "1k" ? 0 : upstream.tier === "2k" ? 1 : 2;
  const original = originalPolicies.find(p => p.capability === input.capability) ?? policy;
  let price = threeD?.creditsPerGeneration ?? original.baseCredits;
  let cost = threeD?.estimatedCostPerGeneration ?? policy.estimatedCostPerUnit;
  if (image) {
    const unit = applyImageDeliverableBilling(deliverable, image.originalCredits, image.outputCosts[costIndex]);
    // 回执汇总所有上传张次；擦字与叠字可能属于不同供应商，不能全部套用最终模型的输入单价。
    const previousInputs = editing ? input.eraseStages?.reduce((sum, step) => sum + step.referenceImageCount, 0) ?? 0 : 0;
    cost = unit.costPerImage * count + image.inputCost * Math.max(0, references - previousInputs);
    if (generating) price = unit.creditsPerImage * count;
    // 编辑按请求保留原起价；仅按实际成本补差，不再额外叠一笔生图费。
  } else if (generating) {
    price = price * count + (policy.perOutputCredits || 0) * (count - 1);
    cost *= count * upstream.costMultiplier;
  } else if (input.capability === "smart_background") {
    // createProductBackground 固定一次抠图，随后每张独立调用佐糖，不能按选择器里的 VOD 型号收费。
    cost = getAiBillingPolicy("background_removal").estimatedCostPerUnit + count * policy.estimatedCostPerUnit;
  }
  if (editing) {
    if (input.includesOcr) cost += getAiBillingPolicy("image_ocr").estimatedCostPerUnit;
    for (const step of input.eraseStages ?? []) {
      const eraser = getAiImageModelCreditPolicy(step.model);
      const index = step.resolutionTier === "2k" ? 1 : step.resolutionTier === "4k" || step.resolutionTier === "8k" ? 2 : 0;
      cost += eraser ? eraser.outputCosts[index] + eraser.inputCost * step.referenceImageCount
        : getAiBillingPolicy("image_erase").estimatedCostPerUnit;
    }
  }
  const multiplier = image?.applyPlanDiscount === false ? 1 : discount.multiplier;
  const scaled = price * multiplier * (generating ? resolutionPolicy.creditsMultiplier : 1);
  const estimatedCost = Number(cost.toFixed(6));
  const chargedCredits = protectedCredits(Math.max(1, Math.round(scaled / 10) * 10), estimatedCost)
    + getMemoryContextSurcharge(input.capability, input.userMemoryContext);
  return { policy, discount, resolutionPolicy, chargedCredits, estimatedCost, deliverable };
}

// 旧 3D ID 后端同样使用混元 Normal，按成本上限 ¥3/次统一保护。
const THREED_POLICY_MODEL_IDS = ["hunyuan3d-2.5", "tripo3d-v2.5", "meshy-4", "stability3d-fast"];

export type AiThreeDModelCreditPolicy = {
  model: string;
  creditsPerGeneration: number;
  estimatedCostPerGeneration: number;
};

export const AI_THREED_MODEL_CREDIT_POLICIES: AiThreeDModelCreditPolicy[] = THREED_POLICY_MODEL_IDS.map(
  (model) => ({
    model,
    creditsPerGeneration: HUNYUAN3D_CREDITS_PER_GENERATION,
    estimatedCostPerGeneration: HUNYUAN3D_COST_PER_GENERATION_CNY,
  })
);

export function getAiThreeDModelCreditPolicy(model?: string): AiThreeDModelCreditPolicy | null {
  if (!model) return null;
  return AI_THREED_MODEL_CREDIT_POLICIES.find((p) => p.model === model) ?? null;
}
