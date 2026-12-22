#!/usr/bin/env node
/** npx tsx scripts/verify-resolution-pricing.mjs — 刊例/暂估压力测试，并非实际结算。 */
import {
  AI_CREDIT_POLICIES, AI_IMAGE_MODEL_CREDIT_POLICIES, AI_IMAGE_RESOLUTION_POLICIES,
  AI_MARGIN_FLOOR, AI_PRICING_CREDITS_PER_CNY, quoteAiUsage, resolveImageResolutionTier,
} from "../shared/ai-credit-policy.ts";
import { IMAGE_MODEL_PRIORITY_IDS } from "../shared/image-models.ts";
import { MEMBERSHIP_PLANS, SUBSCRIPTION_PLAN_IDS, SIGNUP_INITIAL_CREDITS, SIGNUP_IP_RATE_LIMIT } from "../shared/billing-config.ts";

const TIERS = AI_IMAGE_RESOLUTION_POLICIES.map(p => p.tier);
const pct = n => (n * 100).toFixed(2) + "%";
const yuan = n => "¥" + n.toFixed(4);
let failures = 0;
const fail = msg => { failures++; console.error(msg); };
const rate = AI_PRICING_CREDITS_PER_CNY;
let checked = 0, worst = 1;
function check(input) {
  const q = quoteAiUsage(input);
  const margin = 1 - q.estimatedCost * rate / q.chargedCredits;
  if (!(Number.isFinite(margin) && q.estimatedCost > 0 && margin >= AI_MARGIN_FLOOR - 1e-12)) fail(JSON.stringify({ input, q, margin }));
  checked++;
  worst = Math.min(margin, worst);
  return q;
}
console.log("【1】压力口径：", rate, "积分/CNY；底线", pct(AI_MARGIN_FLOOR));
const ids = new Set(AI_IMAGE_MODEL_CREDIT_POLICIES.map(p => p.model));
if (!ids.size || ids.size !== AI_IMAGE_MODEL_CREDIT_POLICIES.length || TIERS.join() !== "1k,2k,4k,8k") fail("模型表重复、为空或分辨率不完整");
for (const model of IMAGE_MODEL_PRIORITY_IDS) if (!ids.has(model)) fail("未定价：" + model);
for (const policy of AI_CREDIT_POLICIES) check({ capability: policy.capability });
// ── 2. 落档判定：按短边，不按长边 ────────────────────────────────
console.log("\n【2】落档判定（按输出短边像素）");
const cases = [
  [1024, 1024, "1k"],
  [1088, 1088, "1k"], // OG 系列实际输出 1088，放宽
  [1089, 1089, "2k"],
  [1024, 4096, "1k"], // 长条：长边 4096 但短边 1024，不应升档
  [2048, 2048, "2k"],
  [2160, 3840, "4k"],
  [4096, 4096, "4k"],
  [4097, 4097, "8k"],
];
for (const [w, h, expected] of cases) {
  const got = resolveImageResolutionTier(w, h);
  if (got !== expected) fail(`${w}×${h} 应为 ${expected}，实际 ${got}`);
  else console.log(`  ✓ ${String(`${w}×${h}`).padEnd(12)} → ${got}`);
}

console.log("\n【3】每档单图原价→新价（不含参考图或记忆），成本来源为刊例或暂估");
let changed = 0, selectableChanged = 0;
for (const p of AI_IMAGE_MODEL_CREDIT_POLICIES) {
  const model = p.model;
  const base = { capability: "text_to_image", model };
  if (check(base).chargedCredits !== p.creditsPerImage) fail(model + " 展示与缺省报价不一致");
  const prices = AI_IMAGE_RESOLUTION_POLICIES.map(tier => {
    const input = { ...base, resolutionTier: tier.tier };
    const price = check(input).chargedCredits;
    const old = Math.round(p.originalCredits * tier.creditsMultiplier / 10) * 10;
    if (price < old) fail(model + " 不应降价");
    if (price > old) { changed++; if (IMAGE_MODEL_PRIORITY_IDS.includes(model)) selectableChanged++; }
    for (const planId of ["free", ...SUBSCRIPTION_PLAN_IDS]) for (const outputCount of [1, 2, 3, 4, 9]) {
      for (const referenceImageCount of [0, 1, 3]) for (const userMemoryContext of ["", "memory"]) {
        const args = { ...input, planId, outputCount, referenceImageCount, userMemoryContext };
        check(args);
        check({ ...args, capability: "image_edit" });
        if (model.startsWith("vod-og26-")) for (const deliverable of ["svg", "gif"]) check({ ...args, deliverable });
      }
    }
    return old + "→" + price;
  });
  console.log(model.padEnd(32), p.costSource === "vod-list" ? "刊例" : "暂估", ...prices);
}
console.log("【4】校验", checked, "组合，最低预估毛利", pct(worst), "调价", changed, "其中可选", selectableChanged);
// ── 5. 各套餐出图张数 ────────────────────────────────────────────
console.log("\n【5】各套餐可出图张数（medium 档）");
const perTier = {};
for (const tier of TIERS) {
  perTier[tier] = quoteAiUsage({
    capability: "text_to_image",
    model: "vod-og25-sunburst-medium",
    resolutionTier: tier,
  }).chargedCredits;
}
console.log(`  单张积分：${TIERS.map((t) => `${t}=${perTier[t]}`).join("  ")}`);
console.log("\n  套餐                积分      1K     2K     4K     8K");
for (const plan of MEMBERSHIP_PLANS.filter(p => SUBSCRIPTION_PLAN_IDS.includes(p.id))) {
  const credits = plan.monthlyCredits ?? plan.credits ?? 0;
  if (!credits) continue;
  const row = TIERS.map((t) => String(Math.floor(credits / perTier[t])).padStart(5)).join("  ");
  console.log(`  ${String(plan.name ?? plan.id).padEnd(18)} ${String(credits).padStart(6)}   ${row}`);
}

// ── 6. 注册初始额度 ──────────────────────────────────────────────
console.log("\n【6】注册初始额度");
console.log(`  额度：${SIGNUP_INITIAL_CREDITS.credits} 积分`);
console.log(
  `  等于：1K ${Math.floor(SIGNUP_INITIAL_CREDITS.credits / perTier["1k"])} 张 / ` +
    `2K ${Math.floor(SIGNUP_INITIAL_CREDITS.credits / perTier["2k"])} 张 / ` +
    `4K ${Math.floor(SIGNUP_INITIAL_CREDITS.credits / perTier["4k"])} 张`,
);
console.log(`  有效期：${SIGNUP_INITIAL_CREDITS.expiryDays} 天`);
console.log(`  活动截止：${SIGNUP_INITIAL_CREDITS.activeUntil ?? "永久（⚠️ 确认是否有意）"}`);
const cashCost =
  Math.floor(SIGNUP_INITIAL_CREDITS.credits / perTier["1k"]) *
  quoteAiUsage({ capability: "text_to_image", model: "vod-og25-sunburst-medium" }).estimatedCost;
console.log(`  默认模型 1K 无参考图单张生成示例：${yuan(cashCost)} / 人（不含平台垫付，不是全场景上限）`);
console.log(
  `  IP 限频：精确 IP ${SIGNUP_IP_RATE_LIMIT.maxPerWindow} 次 / ` +
    `网段 ${SIGNUP_IP_RATE_LIMIT.maxPerSubnetWindow} 次 / ` +
    `窗口 ${SIGNUP_IP_RATE_LIMIT.windowHours}h`,
);
if (SIGNUP_IP_RATE_LIMIT.maxPerSubnetWindow <= SIGNUP_IP_RATE_LIMIT.maxPerWindow * 3) {
  fail("网段配额未显著宽于精确 IP 配额，共享出口用户会被误伤");
}
console.log(
  `  同一网段满额注册的上述示例成本：${yuan(SIGNUP_IP_RATE_LIMIT.maxPerSubnetWindow * cashCost)} / ${SIGNUP_IP_RATE_LIMIT.windowHours}h`,
);

console.log(
  failures === 0
    ? "\n✅ 全部检查通过\n"
    : `\n❌ ${failures} 项检查未通过，定价参数不要上线\n`,
);
process.exit(failures === 0 ? 0 : 1);
