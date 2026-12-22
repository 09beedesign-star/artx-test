/**
 * 同款直接拼提示词，不走大模型路由、不下发目标像素，多图也按带参考图的文生图提交。
 * 模板图与额外引用都参与成本保护，无参考图的基准价不是实际同款报价。
 */
import { INSPIRATION_SAME_STYLE_MODEL_ID } from "@shared/image-models";
import { toNearestSupportedRatio } from "@shared/edit-aspect-lock";

/** 历史单张预算目标，不作为含参考图的结算封顶值。 */
export const SAME_STYLE_MAX_CREDITS_PER_IMAGE = 90;

/**
 * 判定本次提交是不是「同款出图」。
 *
 * 四个条件缺一不可：
 *   - 图片页签 + 非 auto + 模型就是同款模型：用户手动换模型/开 auto 视为放弃同款，
 *     按他自己的选择计费（不越权）；
 *   - 输入框里还挂着同款模板图：用户把模板标签删了，就只是一次普通出图；
 *   - 没有激活技能：技能是用户显式选的另一种能力，走技能自己的链路。
 */
export function isSameStyleGeneration(input: {
  modelTab: "image" | "text";
  autoMode: boolean;
  imageModelId: string | undefined;
  referenceIds: readonly string[];
  sameStyleReferenceIds: ReadonlySet<string>;
  hasActiveSkill: boolean;
}) {
  if (input.hasActiveSkill) return false;
  if (input.modelTab !== "image" || input.autoMode) return false;
  if (input.imageModelId !== INSPIRATION_SAME_STYLE_MODEL_ID) return false;
  return input.referenceIds.some(id => input.sameStyleReferenceIds.has(id));
}

/**
 * 同款出图的画幅锁（2026-11-14 用户硬规定：同款结果与模板图**比例完全一致**，
 * 除非用户手动调了比例 / 分辨率）。
 *
 * ── 为什么要单独一个字段，而不是复用 targetWidth/Height ──────────────
 * 上游 VOD 只认白名单比例（1:1 / 3:4 / 9:16 …），模板图常是 1237×1653 这种非整比，
 * 只靠 ratio 永远对不上 → 必须服务端出图后再按模板比例裁一次。
 * 但 targetWidth/Height 一下发，服务端就会把长边抬到 ≥1536 并向上游要 2K
 * → 可能升至 2K，增加与裁切无关的生成费用。
 * 📌 所以用独立的 aspectLockWidth/Height：**只裁不放大**，短边不增 → 计费档位不变。
 *
 * 返回 null = 不锁（用户手动指定了画幅/分辨率，或读不到模板尺寸），按原链路走。
 */
export function resolveSameStyleAspectLock(input: {
  /** 模板图真实像素（getImageNaturalSize），不是画布显示尺寸。 */
  templateWidth?: number | null;
  templateHeight?: number | null;
  /** 比例选择器当前值；非 auto = 用户手动调过。 */
  selectorRatio?: string | null;
  /** resolveOutputSizeFromPromptAndSelector 的 source；"prompt" = 提示词里写了尺寸/比例/分辨率。 */
  promptSizeSource?: string | null;
}): { ratio: string; aspectLockWidth: number; aspectLockHeight: number } | null {
  const selector = input.selectorRatio?.trim().toLowerCase();
  if (selector && selector !== "auto") return null;
  if (input.promptSizeSource === "prompt") return null;
  const width = Number(input.templateWidth);
  const height = Number(input.templateHeight);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return {
    ratio: toNearestSupportedRatio(width, height),
    aspectLockWidth: Math.round(width),
    aspectLockHeight: Math.round(height),
  };
}

/**
 * 同款模式的出图提示词（替代大模型路由产出的 imagePrompt）。
 *
 * ⚠️ 不能直接用 routedPrompt：里面是「引用图 1：同款参考图」这种占位编号，
 * 原本要靠路由大模型翻译。这里明确告诉图片模型「第几张是模板、照它的什么」。
 */
export function buildSameStyleImagePrompt(input: {
  userText: string;
  referenceTitles: readonly string[];
  templateIndexes: readonly number[];
  extraContext?: string;
}) {
  const userText = input.userText.trim();
  const templateLabels = input.templateIndexes.map(index => `参考图 ${index + 1}`).join("、");
  const otherCount = input.referenceTitles.length - input.templateIndexes.length;
  return [
    `${templateLabels || "参考图"} 是用户选中的同款模板。请生成一张与模板风格、构图、配色、光影和质感保持一致的新图片。`,
    otherCount > 0 ? "其余参考图是用户补充的素材，请按用户需求融入画面。" : "",
    input.extraContext?.trim() || "",
    userText ? `用户需求：${userText}` : "用户没有补充需求：请直接生成一张同款图片。",
  ]
    .filter(Boolean)
    .join("\n");
}
