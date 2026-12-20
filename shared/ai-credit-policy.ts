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

/**
 * 分辨率计费系数。
 *
 * 【2026-09-18 新增】此前分辨率**完全不参与计费**：quoteAiUsage 只看 model，
 * 2K/4K 与 1K 收同样的积分。当时这么做没出问题，是因为
 * image-generation.ts 恒向 VOD 传 `Resolution: "1K"`，高分辨率靠本地 sharp
 * 放大实现，上游成本确实没有差别。
 *
 * 本次改造让高分辨率**真的向 VOD 下发 2K/4K**（画质真实提升），
 * 上游成本随之上涨，必须同步分档计费，否则 2K/4K 的毛利会被直接吃穿。
 *
 * ⚠️ creditsMultiplier **刻意低于** costMultiplier：
 *   2K 成本 2.33× 只收 2.14×，4K 成本 2.91× 只收 2.71×。
 *   让「往上买一档」显得划算，引导用户使用高分辨率，
 *   同时毛利率仍守在 58% 以上（高于 55% 红线）。
 *
 * ⚠️ 8K 上游**没有这一档**（官方报价止于 4K）。8K = 4K 出图 + 本地放大，
 *   所以 costMultiplier 与 4K 相同，但 creditsMultiplier 更高 ——
 *   多出来的部分是本地算力与存储溢价，同时抑制无意义的滥用
 *   （8K 相比 4K 没有真实画质收益，纯插值）。
 */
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
 *    否则 text_generation 恰好 20 积分，0 余额用户的差额正好等于容差上限，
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

export const AI_CREDIT_POLICIES: AiBillingPolicy[] = [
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
    /**
     * 腾讯云 VOD Kling expand 官方刊例 0.028 美元/张（1K）≈ 0.199 元。
     * 2026-09-13 从佐糖切换至 Kling，单次成本由 0.118 元升至约 0.199 元（+69%）。
     *
     * ✅ 2026-09-13 已完成毛利核算，结论是 **200 不需要上调**，别再被「+69%」吓到：
     *   充值最优惠档是「大额补充」170 积分/元，即 200 积分 ≈ 1.176 元，
     *   扣掉 0.199 元成本后毛利 0.977 元，**毛利率 83.1%**（最坏档；
     *   轻量档 130 积分/元时毛利率 87.1%）。
     *   涨价前后的差别只是毛利率从 90.0% 降到 83.1%，仍远高于健康线。
     *
     * 📌 反过来说，若哪天想把毛利率主动压到 50%/60%/70% 让利用户，
     *    对应的 baseCredits 约为 70 / 80 / 110（按最坏档 170 积分/元换算）。
     *
     * ⚠️ 改这个数 = 改钱，属产品决策。任何调整都必须先把影响换算成积分/人民币
     *    报给用户确认，不要因为「上游涨价了」就自动跟涨。
     */
    estimatedCostPerUnit: 0.199,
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
   * 与混元生 3D 同价（2400 积分 / 成本 ¥3.0），定价推导见文件末尾 3D 策略注释。
   */
  {
    capability: "text_to_3d",
    label: "3D 模型生成",
    billingUnit: "per_request",
    baseCredits: 2400,
    estimatedCostPerUnit: 3.0,
    providerDefault: "混元3D",
  },
];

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

export const AI_IMAGE_MODEL_CREDIT_POLICIES: AiImageModelCreditPolicy[] = [
  /**
   * OG image2.5（腾讯 VOD 直连）—— 2026-09-11 起 sunburst medium 为全站默认。
   *
   * 【2026-09-12 定价重制】estimatedCostPerImage 口径从 4K 改为 **1K**。
   *
   * 原因：站点实际出图请求绝大多数落在 1K 档（短边 ≤1088px），
   * 此前存 4K 价（low 0.100 / medium 0.227 / high 0.890）导致
   * 后台 grossMargin 统计系统性失真约 3 倍，看起来像是在亏钱。
   * image2.5 官方 1K 价：low 0.036 / medium 0.078 / high 0.316。
   *
   * creditsPerImage 按 55% 毛利红线反推后取整十：
   * low 40 / medium 70 / high 300，对应毛利率 69.0% / 61.6% / 63.7%。
   * medium 为全站默认档，70 积分/张是所有套餐额度换算的基准。
   * sunburst 与 flare 两系官方价格完全相同，因此计费完全一致。
   */
  { model: "vod-og25-sunburst-low", creditsPerImage: 40, estimatedCostPerImage: 0.036 },
  { model: "vod-og25-flare-low", creditsPerImage: 40, estimatedCostPerImage: 0.036 },
  { model: "vod-og25-sunburst-medium", creditsPerImage: 70, estimatedCostPerImage: 0.078 },
  { model: "vod-og25-flare-medium", creditsPerImage: 70, estimatedCostPerImage: 0.078 },
  { model: "vod-og25-sunburst-high", creditsPerImage: 300, estimatedCostPerImage: 0.316, qualityTier: "high" },
  { model: "vod-og25-flare-high", creditsPerImage: 300, estimatedCostPerImage: 0.316, qualityTier: "high" },
  /**
   * OG image2.6（2026-10 接入）。
   * ⚠️ 腾讯截至接入日**没有 image2.6 公开报价**，按同系 image2.5 1K 价暂代
   * （low 0.036 / medium 0.078 / high 0.316），积分沿用 40 / 70 / 300（毛利 69.0% / 61.6% / 63.7%）。
   * 拿到官方单价后按 55% 毛利红线复核（signup-initial-credits.test.ts 的毛利循环会自动覆盖）。
   * SVG / GIF 交付物的加价见下方 IMAGE_DELIVERABLE_BILLING。
   */
  { model: "vod-og26-sunburst-low", creditsPerImage: 40, estimatedCostPerImage: 0.036 },
  { model: "vod-og26-flare-low", creditsPerImage: 40, estimatedCostPerImage: 0.036 },
  { model: "vod-og26-sunburst-medium", creditsPerImage: 70, estimatedCostPerImage: 0.078 },
  { model: "vod-og26-flare-medium", creditsPerImage: 70, estimatedCostPerImage: 0.078 },
  { model: "vod-og26-sunburst-high", creditsPerImage: 300, estimatedCostPerImage: 0.316, qualityTier: "high" },
  { model: "vod-og26-flare-high", creditsPerImage: 300, estimatedCostPerImage: 0.316, qualityTier: "high" },
  /**
   * 2026-09-12 中转站图片模型下线，已移除
   * og-image2-low/medium/high、jimeng-4.0、mj-v7、mj-v8.1 六条。
   *
   * 它们的等价 VOD 模型（vod-og25-* / vod-jimeng / vod-mj）由
   * getAiImageModelCreditPolicy 内的归一化自动命中，历史订单不受影响。
   *
   * 下面保留的非 vod- 条目是**固定后端能力**（不在选择器里，内部流程调用），
   * 不属于中转站图片模型，不能一起删。
   */
  { model: "gpt-image-2", creditsPerImage: 300, estimatedCostPerImage: 1.335 },
  { model: "gem-3.1-lite", creditsPerImage: 150, estimatedCostPerImage: 0.42 },
  { model: "gem-3.1", creditsPerImage: 300, estimatedCostPerImage: 1.3 },
  { model: "gemini-3.1-flash-image-preview", creditsPerImage: 150, estimatedCostPerImage: 0.42 },
  { model: "gemini-3.1-flash-image", creditsPerImage: 300, estimatedCostPerImage: 1.3 },
  { model: "kling-2.1", creditsPerImage: 200, estimatedCostPerImage: 0.56 },
  /**
   * 其余 VOD 直连模型。此前**整组缺失**，导致 vod-gem / vod-mj / vod-kling /
   * vod-si / vod-qwen / vod-jimeng / vod-og 落不到任何条目，
   * quoteAiUsage 会回落到 policy.baseCredits（通用价），与真实成本脱钩。
   *
   * 单价口径与本表其余条目一致（4K 档），数值取自
   * 《腾讯VOD-AIGC生图定价对照》。gem 族腾讯尚未给出公开报价，
   * 此处按同档位的 GG 3.1 / 3.1-lite 价格暂代，待商务确认后修正。
   */
  { model: "vod-og", creditsPerImage: 300, estimatedCostPerImage: 1.335 },
  { model: "vod-gem", creditsPerImage: 300, estimatedCostPerImage: 1.3 },
  { model: "vod-gem-lite", creditsPerImage: 150, estimatedCostPerImage: 0.42 },
  /**
   * NanoBanana 3.0（GG 3.0，2026-12-19 生产探活确认）。
   * 腾讯公开文档确认 GG 3.0 可用，但本次未取得独立的 NanoBanana 3.0 计费项；
   * 暂按同族 3.1 的 300 积分/张预估，并标记高消耗，正式定价前不允许把它设为默认或免费档。
   */
  { model: "vod-nano-banana-3", creditsPerImage: 300, estimatedCostPerImage: 1.3 },
  /**
   * nano banana 2.1（GG 3.6，2026-10-11 接入）。
   * ⚠️ 腾讯《计费项抵扣比例说明》截至接入日只列到 GG 3.1（1K 0.50 / 2K 0.75 / 4K 1.12 元），
   * **3.6 尚无公开报价**。按同族旗舰 vod-gem 的口径暂代（300 积分/张），
   * 待商务给出 3.6 单价后按 55% 毛利红线复核。>70 积分 → 自动标「高消耗」、免费版锁定。
   */
  { model: "vod-gg36", creditsPerImage: 300, estimatedCostPerImage: 1.3 },
  { model: "vod-jimeng", creditsPerImage: 120, estimatedCostPerImage: 0.22 },
  { model: "vod-mj", creditsPerImage: 180, estimatedCostPerImage: 0.46 },
  { model: "vod-kling", creditsPerImage: 200, estimatedCostPerImage: 0.56 },
  { model: "vod-si", creditsPerImage: 200, estimatedCostPerImage: 0.56 },
  { model: "vod-qwen", creditsPerImage: 180, estimatedCostPerImage: 0.46 },
];

/**
 * image2.6 交付物（SVG / GIF）计费。**shared/quoteAiUsage 与 server quoteAiUsageFromData 必须都调
 * applyImageDeliverableBilling**，只改一份 = 界面报价和真实扣费不一致。
 *
 * - SVG：出图后腾讯再调一次 gpt-5 做矢量化（svg.model 必填）。按约 3k 输出 token 估成本
 *   ≈ 0.25 元/次，固定加收 180 积分。low 220 / medium 250 / high 480，毛利 57.0% / 56.6% / 61.0%。
 * - GIF：固定 9 帧（512~768px），像素总量约为一张 1K 图的 2.3 倍，保守按 **3 倍**成本估，
 *   积分同比 ×3（low 120 / medium 210 / high 900），毛利与单图档位完全相同。
 * ⚠️ 两项都是**暂估成本**（腾讯无公开价），拿到账单后复核。
 * 交付物恒按 1k 档计（svg 1024² / gif 短边 ≤512，实际输出也落 1k 档）。
 */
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
 * auto 放行的理由：计费按 tracking.model（auto → 默认档 70）计，用户付费恒为 70。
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
export function resolveImageResolutionTier(width?: number, height?: number): AiImageResolutionTier {
  const w = Math.max(0, Math.round(width || 0));
  const h = Math.max(0, Math.round(height || 0));
  if (!w || !h) return DEFAULT_IMAGE_RESOLUTION_TIER;
  const shortSide = Math.min(w, h);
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
 * 记忆附加费的唯一计算口径。shared/quoteAiUsage 与 server 的
 * quoteAiUsageFromData（生产链路）必须都调它 —— 只改一份等于没改。
 */
export function getMemoryContextSurcharge(capability: AiBillingCapability, userMemoryContext?: string) {
  if (!userMemoryContext?.trim()) return 0;
  return MEMORY_CONSUMING_CAPABILITIES.includes(capability) ? MEMORY_CONTEXT_SURCHARGE_CREDITS : 0;
}

export function quoteAiUsage(input: {
  capability: AiBillingCapability;
  outputCount?: number;
  planId?: string;
  model?: string;
  /**
   * 出图分辨率档位。**只对 text_to_image 生效**。
   *
   * ⚠️ 不传时恒为 1k（系数 1），与本次改造前的计费结果**逐位一致**。
   * 这是刻意的：没有声明分辨率的历史调用点一分钱都不该变。
   */
  resolutionTier?: string;
  /**
   * 用户的长期记忆上下文。有内容且 `contextEnabled` 时加收固定附加费。
   * 
   * ⚠️ 服务端注入，客户端不要传这个字段。
   */
  userMemoryContext?: string;
  /**
   * image2.6 交付物。调用方须先用 shared/image-deliverable.ts 的 resolveImageDeliverable
   * 裁决（非 og26 模型恒为 undefined）。传了就强制 1 张、1k 档。
   */
  deliverable?: "svg" | "gif";
}) {
  const policy = getAiBillingPolicy(input.capability);
  const discount = getAiPlanDiscount(input.planId);
  const rawModelPolicy = input.capability === "text_to_image"
    ? getAiImageModelCreditPolicy(input.model)
    : null;
  /**
   * 3D 生成按模型精确计费（类似 text_to_image 查 AI_IMAGE_MODEL_CREDIT_POLICIES）。
   * 找不到具体模型 id 时返回 null，后续落回 text_to_3d 兜底 baseCredits。
   */
  const threeDModelPolicy = input.capability === "text_to_3d"
    ? getAiThreeDModelCreditPolicy(input.model)
    : null;
  const deliverable = rawModelPolicy ? input.deliverable : undefined;
  const outputCount = deliverable ? 1 : Math.max(1, Math.round(input.outputCount || 1));
  const modelPolicy = rawModelPolicy && deliverable
    ? (() => {
        const applied = applyImageDeliverableBilling(deliverable, rawModelPolicy.creditsPerImage, rawModelPolicy.estimatedCostPerImage);
        return { ...rawModelPolicy, creditsPerImage: applied.creditsPerImage, estimatedCostPerImage: applied.costPerImage };
      })()
    : rawModelPolicy;
  /**
   * 分辨率只对出图生效。抠图/擦除/OCR 这些能力的上游报价与分辨率无关，
   * 给它们乘系数等于凭空加价。3D 生成同理，不受分辨率影响。
   */
  const resolutionPolicy = input.capability === "text_to_image" && !deliverable
    ? getAiImageResolutionPolicy(input.resolutionTier)
    : AI_IMAGE_RESOLUTION_POLICIES[0];
  /**
   * 计费优先级：
   * 1. 3D 模型精确策略（text_to_3d + 能匹配到具体模型）
   * 2. 图片模型精确策略（text_to_image + 能匹配到具体模型）
   * 3. 兜底 billingUnit / baseCredits
   */
  const rawCredits = threeDModelPolicy
    ? threeDModelPolicy.creditsPerGeneration
    : modelPolicy
      ? modelPolicy.creditsPerImage * outputCount
      : policy.billingUnit === "per_image"
        ? policy.baseCredits * outputCount + (policy.perOutputCredits || 0) * Math.max(0, outputCount - 1)
        : policy.baseCredits;
  const discountMultiplier = modelPolicy?.applyPlanDiscount === false ? 1 : discount.multiplier;
  /**
   * 取整到十位，与 creditsPerImage 的定价口径保持一致（low 40 / medium 70 / high 300）。
   * 不取整会出现 150.something 这种数字，展示到前端很难看，
   * 也让用户无法心算「我还能出几张」。
   * 3D 本身已是 50 的倍数（300/350/400/500），取整不改变数字，只统一口径。
   */
  const scaledCredits = rawCredits * discountMultiplier * resolutionPolicy.creditsMultiplier;
  const memorySurcharge = getMemoryContextSurcharge(input.capability, input.userMemoryContext);
  const chargedCredits = Math.max(1, Math.round(scaledCredits / 10) * 10) + memorySurcharge;
  const estimatedCost = Number((
    (threeDModelPolicy?.estimatedCostPerGeneration
      || modelPolicy?.estimatedCostPerImage
      || policy.estimatedCostPerUnit)
    * (policy.billingUnit === "per_image" ? outputCount : 1)
    * resolutionPolicy.costMultiplier
  ).toFixed(2));

  return {
    policy,
    discount,
    resolutionPolicy,
    chargedCredits,
    estimatedCost,
    deliverable,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 3D 生成积分策略（2026-11-17 接入腾讯云 VOD 混元生 3D 真实上游后重新定价）
// 按次计费（per_request）。
//
// 成本：混元生 3D「Normal」（带纹理）= 20–25 混元积分/次，后付费 ¥0.12/积分
//       → ¥2.4–3.0/次，按上限 ¥3.0 计；失败不计费。
// 定价：沿用 3D 原有毛利口径——最坏充值档（Pro 年卡 331 积分/元）毛利 58.6%，
//       轻量档（130 积分/元）毛利 84%（与主力能力 83–91% 对齐）。
//       → 3.0 / (1 − 0.586) × 331 ≈ 2400 积分/次。
// ⚠️ 旧的 tripo3d / meshy / stability3d 三个 id 未签约、后端一律走混元，
//    必须与混元同价：便宜档 = 用户挑旧 id 就能低价吃到混元成本。
// ─────────────────────────────────────────────────────────────────────────────

export const HUNYUAN3D_COST_PER_GENERATION_CNY = 3.0;
export const HUNYUAN3D_CREDITS_PER_GENERATION = 2400;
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
