/**
 * 全站默认图片模型 = 腾讯 VOD 直连的 OG image2.5 medium（sunburst 系）。
 *
 * 2026-09-11 从 `og-image2-medium`（中转站，0.398 元/张 @1K）切换而来：
 * image2.5 medium 同档只要 0.078 元/张，**便宜 5.1 倍**，且走 VOD 直连不经中转站。
 *
 * 版本字符串 `image2.5_sunburst_medium` 是实测确认的
 * （scripts/probe-vod-og-image25.mjs 枚举验证，sunburst / flare 两系
 * 各 low/medium/high 共 6 个版本有效并真实出图；
 * `image2.5_medium` 这种不带系列名的写法一律被腾讯拒为 InvalidParameterValue）。
 */
export const DEFAULT_IMAGE_MODEL_ID = "vod-og25-sunburst-medium";

/**
 * 「智能文案编辑」在 AI 叠字模式下使用的模型。
 *
 * 2026-09-13：从 `DEFAULT_IMAGE_MODEL_ID`（image2.5 medium）切换为
 * **字节即梦 4.0（vod-jimeng）**，用于评估即梦在「保真文字替换」上的表现。
 *
 * 为什么单独抽一个常量，而不是就地写 `"vod-jimeng"`：
 * 与 `DEFAULT_IMAGE_MODEL_ID` 解耦 —— 智能文案编辑依赖的是「某个模型在
 * 文字渲染上的具体表现」，不应随全局出图优先级漂移；A/B 换模型时也只改这一处。
 *
 * 背景（2026-09-12 的 A/B 基线，用的是 image2.5）：
 * AI 叠字逐字命中率仅 3/7、4/7，且出现过错字（"秋季"→"秋香"），耗时 29~42s。
 * 该基线低于本地确定性绘制的 7/7，因此 AI 叠字一直不是默认通道，
 * 仅在显式 `textApplyMode: "ai"` 时启用。
 *
 * 2026-09-22：改为 **vod-og25-sunburst-high**。
 * 依据是 12 个 VOD 模型在同一张篮球海报上的真实横评
 * （`scripts/probe-vod-textedit-matrix.mts`，全部带蒙版调用）：
 *   - jimeng：字形完整，但**配色全变**（两行都成橙色）、右上 SUPREME 被重绘成红块
 *   - og25-sunburst-high：字形最稳、61s，原版破碎笔刷风格与白/橙配色均保留
 * ⚠️ 横评同时证明：**12 个模型无一真正遵守蒙版**，全部整图重绘
 *（保留区改动 9.2~71.3，应 ≈0）。因此「不许改别处」不能指望模型，
 * 必须靠服务端 `finalizeImages` 的「蒙版外回贴原图」来兜住 —— 那条保护已在线。
 * ⚠️ `image_edit` 是 per_request 固定 180 积分（`shared/ai-credit-policy.ts`），
 * 换模型**不改变用户支付**，成本差额由平台承担（$0.13 → $0.316）。
 */
export const SMART_TEXT_EDIT_AI_MODEL_ID = "vod-og25-sunburst-high";

/**
 * 画布节点下方「悬浮提示词面板」做局部重绘时的默认模型 —— 字节即梦 4.0。
 *
 * 【为什么不能继续用 "auto"】
 * 这个面板的语义是「针对**选中的那张图**做局部重绘」，不是从零生图。
 * 但 "auto" 在服务端会被 getImageModelFallbackAttempts 展开成
 * IMAGE_MODEL_PRIORITY_IDS，**首位恒为 vod-og25-sunburst-medium**，
 * 即梦排在第 6 位、永远轮不到。表现就是「面板里默认写着 auto，
 * 实际出图的是 image2.5」—— 全程零报错，日志里也只显示 auto。
 *
 * 【为什么单独抽常量而不是就地写 "vod-jimeng"】
 * 与 DEFAULT_IMAGE_MODEL_ID（全站文生图默认）解耦：
 * 全站默认挑的是「性价比最优」，而局部重绘挑的是
 * 「对参考图内容的保真度」，两者的选型依据完全不同，
 * 不应该随对方漂移。与 SMART_TEXT_EDIT_AI_MODEL_ID 同样的理由。
 *
 * ⚠️ 必须是 IMAGE_MODEL_PRIORITY_IDS 里的合法 id，
 * 否则前端 ModelSelector 选不中（回落显示 auto）、
 * 服务端 isVodModelId 判定也会走错分支。
 */
export const NODE_COMPOSER_EDIT_MODEL_ID = "vod-jimeng";

/**
 * 灵感模板「一键同款」导入画布后，右侧助手自动选中的图片模型（2026-11-13 用户拍板）。
 *
 * 用户约束：单张 ≤ 90 积分，范围内挑质量最好的。
 * ≤ 90 的只有 og25 / og26 的 low（40）与 medium（70）；即梦 120、gem-lite 150、
 * MJ/qwen 180、kling/si 200、gem/gg36/og 300 全部超线。
 *
 * 为什么是 og25 sunburst medium 而不是同价的 og26 medium：
 * 1. 2026-11-13 真实横评（同一模板图 + 改写提示词，prompt-14 人像 / prompt-20 排版海报，
 *    og25-medium / og26-medium / og26-flare-medium / gem 各出一张）：四者构图、光线、
 *    配色、版式保持度肉眼同档，og26 没有拉开差距；
 * 2. **Free 用户只能用 FREE_PLAN_LOCKED_IMAGE_MODEL_ID（= 本模型）**，选 og26 会让
 *    免费用户一点生成就被服务端拒（「免费版仅可使用默认模型」）—— 而一键同款的主力人群
 *    恰恰是免费用户和游客；
 * 3. og26 的 70 积分是按 og25 报价暂代的，官方价未出。
 *
 * ⚠️ 为什么不能继续用 auto：auto + 有引用图会被 preferGemForComposedReferences 改道 gem
 *（300 积分/张），超出 90 积分上限 3 倍多。
 */
export const INSPIRATION_SAME_STYLE_MODEL_ID = "vod-og25-sunburst-medium";

/**
 * auto 模式的 fallback 链，**按优先级从高到低**。
 *
 * 2026-09-12 起为**纯 VOD 链路**：中转站图片模型已全部下线。
 *
 * 演进过程（两步）：
 * 1. 2026-09-11 先把 vod-* 提到链首，中转站图片模型退到链尾作兜底；
 * 2. 2026-09-12 按用户要求彻底摘除中转站图片模型 ——
 *    「不用保留中转站作为兜底，默认为 vod」。
 *
 * 注意边界：**中转站本身没有下线**，它继续承载文本/大语言模型
 * （AI_TEXT_BASE_URL，见 server/text-generation.ts）。
 * 这里下线的只是「中转站的图片生成能力」。
 *
 * 被摘除的 8 个 id 不是简单删掉就完事 —— 见下方
 * RETIRED_RELAY_IMAGE_MODEL_IDS 的说明，它们必须继续被识别并迁移，
 * 否则存量账号的模型白名单会被静默清空。
 */
export const IMAGE_MODEL_PRIORITY_IDS = [
  // —— 腾讯 VOD 直连：性价比最优的 image2.5 排最前 ——
  "vod-og25-sunburst-medium",
  "vod-og25-flare-medium",
  "vod-og25-sunburst-low",
  "vod-og25-flare-low",
  // —— 腾讯 VOD 直连：其余模型 ——
  "vod-gem",
  "vod-gem-lite",
  // Nano Banana 3.0（腾讯 VOD GG 3.0，2026-12-19 生产探活确认）。
  // 这是独立模型 id，不能复用 banana 2.1 的 vod-gg36，也不能与 banana 3.1（GEM 3.1）混淆。
  "vod-nano-banana-3",
  // nano banana 2.1（GG 3.6，2026-10-11 接入）。排在 gem 族之后，
  // 不改变 auto 链前段（og25 → gem）的既有兜底顺序。
  "vod-gg36",
  // image2.6（OG，2026-10 接入）：独有 SVG 矢量导出 / GIF 动图。排在 gg36 之后，
  // 不改变 auto 链前段（og25 → gem → gg36）的既有兜底顺序。
  "vod-og26-sunburst-medium",
  "vod-og26-flare-medium",
  "vod-og26-sunburst-low",
  "vod-og26-flare-low",
  "vod-jimeng",
  "vod-og",
  "vod-mj",
  "vod-kling",
  "vod-si",
  "vod-qwen",
  "vod-og25-sunburst-high",
  "vod-og25-flare-high",
  "vod-og26-sunburst-high",
  "vod-og26-flare-high",
] as const;

/** image2.6（og26-*）是唯一支持 SVG / GIF 交付物的模型族。前后端共用此判据。 */
export function isImage26ModelId(model?: string): boolean {
  return /^vod-og26-/.test(normalizeImageModelId(model));
}

/**
 * 已下线的中转站图片模型 → 等价 VOD 模型的迁移映射。
 *
 * **为什么必须保留这张表，而不是把 id 直接删干净：**
 *
 * 这些 id 已经被写进了持久化数据 —— 用户的 `allowedAiModels` 白名单
 * （.artx-data/auth-users.json）、历史作品记录里的 modelId、前端本地草稿。
 * server/model-router.ts 的 normalizeAllowedModels 在**读盘那一刻**
 * 就会 `.filter(isSelectableModel)`，任何不再被识别的 id 会被直接丢弃。
 *
 * 若只删不迁，后果是：
 *   - 白名单里只有中转站图片模型的账号 → 过滤后变成**空数组** `[]`；
 *     而鉴权逻辑里只有 `undefined` 才表示「放行全部」，`[]` 等于「一个都不准用」，
 *     该账号会彻底失去出图能力，且报错是误导性的「当前账号无权使用该模型」。
 *   - 历史作品的模型名会退化成裸 id，UI 上显示为无图标的陌生字符串。
 *
 * 所以正确做法是「迁移」而非「丢弃」：把旧 id 映射到画风/档位最接近的 VOD 模型，
 * 用户无感知地继续可用。映射按**同厂同档**原则选取。
 */
export const RETIRED_RELAY_IMAGE_MODEL_IDS = {
  // OpenAI 系：image2 的三个档位对应到 image2.5 的同名档位。
  // image2.5 同档更便宜且质量更好（medium 便宜 5.1 倍），属纯升级。
  "og-image2-low": "vod-og25-sunburst-low",
  "og-image2-medium": "vod-og25-sunburst-medium",
  "og-image2-high": "vod-og25-sunburst-high",
  // Google 系：中转站的 gemini-3.5-flash-preview 对应 VOD 的 gem 3.1 lite。
  "gemini-3.5-flash-preview": "vod-gem-lite",
  // 字节即梦。
  "jimeng-4.0": "vod-jimeng",
  // Midjourney：v7 / v8.1 统一迁移到 VOD 侧的 v8.2。
  "mj-v7": "vod-mj",
  "mj-v8.1": "vod-mj",
  // 快手可灵。
  "keling": "vod-kling",
} as const satisfies Record<string, (typeof IMAGE_MODEL_PRIORITY_IDS)[number]>;

export type RetiredRelayImageModelId = keyof typeof RETIRED_RELAY_IMAGE_MODEL_IDS;

export const RETIRED_RELAY_IMAGE_MODEL_ID_SET = new Set<string>(
  Object.keys(RETIRED_RELAY_IMAGE_MODEL_IDS)
);

/** 判断某个 id 是否为「已下线的中转站图片模型」。 */
export function isRetiredRelayImageModelId(model?: string): boolean {
  return RETIRED_RELAY_IMAGE_MODEL_ID_SET.has((model || "").trim().toLowerCase());
}

export type VodModelId = (typeof IMAGE_MODEL_PRIORITY_IDS)[number];

export const VOD_MODEL_IDS = new Set<string>(
  IMAGE_MODEL_PRIORITY_IDS.filter((id): id is VodModelId => id.startsWith("vod-"))
);

export const SUPPORTED_IMAGE_MODEL_IDS = new Set<string>(IMAGE_MODEL_PRIORITY_IDS);

export function isVodModelId(model?: string): boolean {
  const normalized = (model || "").trim().toLowerCase();
  if (normalized.startsWith("vod-")) return true;
  /**
   * 注册表里的 id 一律原样判定，不再走下面的别名规则。
   *
   * （历史背景：`jimeng-4.0` 曾被误列入裸名单。它当时是**中转站**的正式模型 id，
   * 判成 VOD 会导致用户选中转站的 jimeng-4.0 时被路由到腾讯云链路。
   * 2026-09-12 中转站图片模型整体下线后，jimeng-4.0 已改为迁移到 vod-jimeng，
   * 这条防御依然保留 —— 它保证「注册表 id」与「别名」两个概念不互相污染。）
   */
  if (SUPPORTED_IMAGE_MODEL_IDS.has(normalized)) return false;
  /**
   * 已下线的中转站图片模型会被 normalizeImageModelId 迁移到 VOD 模型，
   * 因此它们在语义上也属于 VOD 链路。这里必须一并判 true，
   * 否则 server/image-generation.ts 的路由分支会把它们错发给中转站的图片端点
   * （该端点已不再提供这些模型，必然 404）。
   */
  if (RETIRED_RELAY_IMAGE_MODEL_ID_SET.has(normalized)) return true;
  return ["gem", "gem-3.1", "gem-3.1-lite", "gem-lite", "og", "og-image2", "mj", "mj-v8.2",
    "kling", "kling-3.0", "si", "si-5.0", "qwen", "jimeng"].includes(normalized);
}

/**
 * 对外展示名（label）→ 注册表 id。
 *
 * 2026-10-17：MCP 调用方按界面上看到的「banana 2.1」传参，归一化不认带空格的写法，
 * 落到 resolveModelRoute 的默认分支，**静默换成了 image2.5 medium 且按它扣费**。
 * 这里收录 server/image-generation.ts `imageModelLabels` 里的展示名（空格/下划线统一转连字符后匹配）。
 *
 * ⚠️ 刻意不收 "image2"：它的历史别名是 DEFAULT_IMAGE_MODEL_ID（见下方），
 *    持久化数据依赖这条映射，改成 vod-og 会让历史调用的计费翻 4 倍。
 */
const DISPLAY_LABEL_ALIASES: Record<string, VodModelId> = {
  "banana-3.0": "vod-nano-banana-3",
  "nano-banana-3.0": "vod-nano-banana-3",
  "nanobanana-3.0": "vod-nano-banana-3",
  "gemini-nano-banana-3": "vod-nano-banana-3",
  "banana-2.1": "vod-gg36",
  "banana-3.1": "vod-gem",
  "banana-3.1-lite": "vod-gem-lite",
  "image2.5-medium": "vod-og25-sunburst-medium",
  "image2.5-medium-flare": "vod-og25-flare-medium",
  "image2.5-low": "vod-og25-sunburst-low",
  "image2.5-low-flare": "vod-og25-flare-low",
  "image2.5-high": "vod-og25-sunburst-high",
  "image2.5-high-flare": "vod-og25-flare-high",
  "image2.6-medium": "vod-og26-sunburst-medium",
  "image2.6-medium-flare": "vod-og26-flare-medium",
  "image2.6-low": "vod-og26-sunburst-low",
  "image2.6-low-flare": "vod-og26-flare-low",
  "image2.6-high": "vod-og26-sunburst-high",
  "image2.6-high-flare": "vod-og26-flare-high",
  "image2.6": "vod-og26-sunburst-medium",
  "mj-v8.2": "vod-mj",
  "kling-3.0": "vod-kling",
  "si-5.0-pro": "vod-si",
  "qwen-0925": "vod-qwen",
  "jimeng-4.0": "vod-jimeng",
};

export function normalizeImageModelId(model?: string) {
  const value = (model || "").trim();
  const normalized = value.toLowerCase();
  if (!value || value.toLowerCase() === "auto") return "";
  if (value === "IMAGE2" || normalized === "image2") return DEFAULT_IMAGE_MODEL_ID;
  const labelTarget = DISPLAY_LABEL_ALIASES[normalized.replace(/[\s_]+/g, "-")];
  if (labelTarget) return labelTarget;
  /**
   * 注册表里已存在的 id 一律原样返回，不得再被下面的别名规则改写。
   *
   * 别名的职责是「把裸名/历史写法映射到注册表 id」，
   * 而不是「把一个注册表 id 改写成另一个注册表 id」。
   */
  if (SUPPORTED_IMAGE_MODEL_IDS.has(normalized)) return normalized;
  /**
   * 已下线的中转站图片模型 → 等价 VOD 模型。
   *
   * 这一步必须排在所有别名规则**之前**，因为持久化数据里存的就是这些 id，
   * 它们的优先级高于任何裸名简写。详见 RETIRED_RELAY_IMAGE_MODEL_IDS 的说明。
   */
  const retiredTarget = RETIRED_RELAY_IMAGE_MODEL_IDS[normalized as RetiredRelayImageModelId];
  if (retiredTarget) return retiredTarget;
  // nano-banana 曾指向中转站的 gemini-3.5-flash-preview，该模型已下线，
  // 现直接落到等价的 VOD 模型 gem 3.1 lite。
  if (normalized === "nano-banana" || normalized === "nano-banana-lite") return "vod-gem-lite";
  // Nano Banana 3.0 = 腾讯 VOD 的 GG 3.0。与 banana 3.1（GEM 3.1）是两条不同路由。
  if (["nano-banana-3", "nano-banana-3.0", "nanobanana-3", "nanobanana-3.0", "banana-3", "banana-3.0", "gg-3.0", "gg30"].includes(normalized)) {
    return "vod-nano-banana-3";
  }
  // nano banana 2.1 = 腾讯 VOD 的 GG 3.6。
  if (["nano-banana-2.1", "banana-2.1", "gg", "gg-3.6", "gg36"].includes(normalized)) return "vod-gg36";
  if (normalized === "gem" || normalized === "gem-3.1") return "vod-gem";
  if (normalized === "gem-3.1-lite" || normalized === "gem-lite") return "vod-gem-lite";
  if (normalized === "og" || normalized === "og-image2") return "vod-og";
  if (normalized === "mj" || normalized === "mj-v8.2") return "vod-mj";
  if (normalized === "kling" || normalized === "kling-3.0") return "vod-kling";
  if (normalized === "si" || normalized === "si-5.0") return "vod-si";
  if (normalized === "qwen") return "vod-qwen";
  // 裸名 "jimeng"。带版本号的 "jimeng-4.0" 由上面的下线迁移表处理。
  if (normalized === "jimeng") return "vod-jimeng";
  return normalized;
}

export function isSupportedImageModelId(model?: string) {
  const normalized = normalizeImageModelId(model);
  return Boolean(normalized && SUPPORTED_IMAGE_MODEL_IDS.has(normalized));
}

/**
 * 模型的推荐出图张数。**只有与全站默认（1 张）不同的模型才需要在这里登记。**
 *
 * 【为什么需要这张表】
 * Midjourney 官方产品形态是「一次出 4 张让你挑」，用户对 MJ 的预期就是四宫格。
 * 但我们接的是**腾讯云 VOD 直连的 MJ v8.2**，不是 MJ 官方 API ——
 * VOD 把出图数量参数化成了 `OutputImageCount`（见 server/tencent-vod-aigc.ts），
 * 语义变成「你要几张给几张」，**没有 MJ 原生的四宫格默认行为**。
 * 所以要还原用户预期，必须由我们主动把默认值调成 4。
 *
 * ⚠️ **计费按张数线性叠加**（admin-store.ts 的 quoteAiUsageFromData：
 * `creditsPerImage * outputCount`）。在这里给某个模型登记 4，
 * 等于让该模型每次点击的积分消耗变成 4 倍。
 * **新增条目前必须先确认该模型的 creditsPerImage 与产品定价口径。**
 *
 * 登记后生效范围：仅影响「切换到该模型时自动带出的张数」，
 * 用户随时可以手动改回去，我们不锁死选择。
 */
export const IMAGE_MODEL_DEFAULT_OUTPUT_COUNTS: Record<string, number> = {
  "vod-mj": 4,
};

/** 全站默认出图张数。未在上表登记的模型都用这个值。 */
export const DEFAULT_IMAGE_OUTPUT_COUNT = 1;

/** UI 允许用户选择的最大张数（服务端上限是 9，UI 只暴露到 4）。 */
export const MAX_IMAGE_OUTPUT_COUNT = 4;

/**
 * 取某个模型的推荐出图张数。传入的 id 会先做归一化，
 * 所以 `mj` / `mj-v8.2` / `mj-v7` 这些别名都能正确命中 `vod-mj`。
 */
export function getImageModelDefaultOutputCount(model?: string) {
  const normalized = normalizeImageModelId(model);
  return IMAGE_MODEL_DEFAULT_OUTPUT_COUNTS[normalized] || DEFAULT_IMAGE_OUTPUT_COUNT;
}

/** 该模型是否有「区别于全站默认」的推荐张数 —— UI 据此决定要不要显示提示。 */
export function hasCustomDefaultOutputCount(model?: string) {
  return getImageModelDefaultOutputCount(model) !== DEFAULT_IMAGE_OUTPUT_COUNT;
}

export function sortImageModelIdsByPriority(modelIds: string[]) {
  const uniqueIds = Array.from(new Set(modelIds.map(normalizeImageModelId).filter(Boolean)));
  const priority = new Map<string, number>(IMAGE_MODEL_PRIORITY_IDS.map((id, index) => [id, index]));
  return uniqueIds
    .filter(id => SUPPORTED_IMAGE_MODEL_IDS.has(id))
    .sort((a, b) => (priority.get(a) ?? 999) - (priority.get(b) ?? 999));
}

export function getImageModelFallbackAttempts(requestedModel?: string) {
  const normalized = normalizeImageModelId(requestedModel);
  const requested = normalized && SUPPORTED_IMAGE_MODEL_IDS.has(normalized)
    ? [normalized]
    : [];
  return Array.from(new Set([...requested, ...IMAGE_MODEL_PRIORITY_IDS]));
}

export function getDefaultImageModelPriorityLabel() {
  return IMAGE_MODEL_PRIORITY_IDS.join(" -> ");
}
