// Neo-Studio Dark Workspace — Data & Types
import {
  DEFAULT_IMAGE_MODEL_ID,
  IMAGE_MODEL_PRIORITY_IDS,
  NODE_COMPOSER_EDIT_MODEL_ID,
  SUPPORTED_IMAGE_MODEL_IDS,
  sortImageModelIdsByPriority,
} from "../../../shared/image-models";
import { DEFAULT_TEXT_MODEL, PRIMARY_TEXT_MODEL, FALLBACK_TEXT_MODEL } from "../../../shared/text-models";
import { THREED_SELECTABLE_MODEL_IDS } from "../../../shared/model3d";
import { getImageModelCapabilities, type ImageModelCapabilities } from "../../../shared/image-model-capabilities";

// ── AI Models ────────────────────────────────────────────────
export type AiModelOption = {
  id: string;
  label: string;
  color: string;
  description?: string;
  icon?: string;
  disabled?: boolean;
  unavailableReason?: string;
  capabilities?: ImageModelCapabilities;
};

export const AUTO_AI_MODEL: AiModelOption = {
  id: "auto",
  label: "auto",
  color: "#bbbbbb",
  description: "根据提示词自动选择对话或生图模型",
};

export const DEFAULT_IMAGE_AI_MODEL_ID = DEFAULT_IMAGE_MODEL_ID;

/**
 * 画布节点悬浮提示词面板（局部重绘）的默认模型 —— 即梦 4.0。
 * 语义与全站默认出图模型不同，见 shared/image-models.ts 的常量说明。
 */
export const NODE_COMPOSER_EDIT_AI_MODEL_ID = NODE_COMPOSER_EDIT_MODEL_ID;

/**
 * 选择器里的图片模型清单。**全部走腾讯云 VOD AIGC 直连**
 * （server/tencent-vod-aigc.ts）。
 *
 * 2026-09-12 中转站图片模型（og-image2-* / gemini-3.5-flash-preview /
 * jimeng-4.0 / mj-v7 / mj-v8.1 / keling）已整体下线并从此表移除。
 * 中转站本身仍在服务文本/大语言模型，只是不再提供图片生成。
 *
 * 老用户本地草稿或白名单里残留的旧 id，由 shared/image-models.ts 的
 * RETIRED_RELAY_IMAGE_MODEL_IDS 自动迁移到等价 VOD 模型，不会变成无效选项。
 */
export const IMAGE_AI_MODELS: AiModelOption[] = [
  // 注意 icon 必须显式给出品牌名：getModelBrandIconKind 的正则匹配的是
  // `${icon} ${modelId}`，而 "vod-gem" / "vod-si" / "vod-qwen" 这些 id
  // 本身不含任何品牌关键字，不写 icon 就会落到 "none" 变成无图标。
  // OG image2.5 两系列（2026-09-11 接入，sunburst medium 为全站默认）。
  // 两系价格完全相同，画风不同，都放出来供用户手动切换。
  { id: "vod-og25-sunburst-medium", label: "image2.5 medium", color: "#333333", description: "高性价比，日常首选", icon: "openai" },
  { id: "vod-og25-flare-medium", label: "image2.5 medium flare", color: "#f5f6f8", description: "高性价比，色彩浓郁", icon: "openai" },
  { id: "vod-og25-sunburst-low", label: "image2.5 low", color: "#aaaaaa", description: "出图快，适合打草稿", icon: "openai" },
  { id: "vod-og25-flare-low", label: "image2.5 low flare", color: "#aaaaaa", description: "快速试风格与配色", icon: "openai" },
  { id: "vod-og25-sunburst-high", label: "image2.5 high", color: "#cccccc", description: "高清细节，适合成稿", icon: "openai" },
  { id: "vod-og25-flare-high", label: "image2.5 high flare", color: "#cccccc", description: "高清质感，氛围感强", icon: "openai" },
  // label 是纯展示文案，与 id / 后端真实接口解耦
  // （路由看 id，发给腾讯的版本串由 tencent-vod-aigc.ts 决定）。
  // 2026-09-12 按要求调整对外命名：去掉 og 前缀、gem 前缀改 banana，后缀不变。
  // 这张表必须与 server/image-generation.ts 的 imageModelLabels 保持一致，
  // 否则 /api/ai/models 下发的目录文案会覆盖前端，UI 上出现两套名字。
  { id: "vod-gem", label: "banana 3.1", color: "#333333", description: "指令理解准，改图听话", icon: "gemini" },
  { id: "vod-gem-lite", label: "banana 3.1 lite", color: "#bbbbbb", description: "响应快，适合多轮微调", icon: "gemini" },
  // NanoBanana 3.0 = 腾讯 VOD GG 3.0。能力边界以 VOD 实测为准：14 张参考图、蒙版编辑、透明背景；
  // 分层图像 / 分层 SVG / 8K / 实时交互属于独立 Gemini API 能力，当前不在 VOD 任务结果里。
  { id: "vod-nano-banana-3", label: "NanoBanana 3.0", color: "#f5a623", description: "14图参考，蒙版编辑与透明背景尝试", icon: "gemini", capabilities: getImageModelCapabilities("vod-nano-banana-3") },
  // nano banana 2.1 = 腾讯 VOD GG 3.6（2026-10-11 接入）。必须与 server/image-generation.ts 三张表一致。
  { id: "vod-gg36", label: "banana 2.1", color: "#f5f6f8", description: "多图融合，角色一致性强", icon: "gemini" },
  // image2.6（OG，2026-10 接入）：独有 SVG 矢量导出 / GIF 动图。sunburst 与 flare 价格完全相同。
  { id: "vod-og26-sunburst-medium", label: "image2.6 medium", color: "#333333", description: "新一代主力，可导SVG/GIF", icon: "openai" },
  { id: "vod-og26-flare-medium", label: "image2.6 medium flare", color: "#f5f6f8", description: "色彩浓郁，可导SVG/GIF", icon: "openai" },
  { id: "vod-og26-sunburst-low", label: "image2.6 low", color: "#aaaaaa", description: "快速出稿，可导SVG/GIF", icon: "openai" },
  { id: "vod-og26-flare-low", label: "image2.6 low flare", color: "#aaaaaa", description: "快速试色，可导SVG/GIF", icon: "openai" },
  { id: "vod-og26-sunburst-high", label: "image2.6 high", color: "#cccccc", description: "高清成稿，可导SVG/GIF", icon: "openai" },
  { id: "vod-og26-flare-high", label: "image2.6 high flare", color: "#cccccc", description: "高清质感，可导SVG/GIF", icon: "openai" },
  { id: "vod-og", label: "image2", color: "#f5f6f8", description: "画面稳定，长文案不崩", icon: "openai" },
  { id: "vod-mj", label: "mj v8.2", color: "#bbbbbb", description: "艺术表现强，构图出彩", icon: "midjourney" },
  { id: "vod-kling", label: "kling 3.0", color: "#bbbbbb", description: "国风人像与电商主图", icon: "kling" },
  { id: "vod-si", label: "si 5.0 pro", color: "#cccccc", description: "真实感强，接近摄影", icon: "si" },
  { id: "vod-qwen", label: "qwen 0925", color: "#aaaaaa", description: "中文排版与海报文字", icon: "qwen" },
  { id: "vod-jimeng", label: "jimeng 4.0", color: "#cccccc", description: "性价比高，国潮插画", icon: "jimeng" },
];

// 对话、首页及图片节点共用此清单；语言理解与图片生成型号严格分开。
// 手选型号优先执行，自动模式仍使用 shared/text-models.ts 中的三级链。
export const TEXT_AI_MODELS: AiModelOption[] = [
  { id: PRIMARY_TEXT_MODEL, label: "Claude Opus 5.5", color: "#bbbbbb", description: "图文理解、创意分析与多轮对话", icon: "anthropic" },
  { id: DEFAULT_TEXT_MODEL, label: "GPT-6 Luna", color: "#bbbbbb", description: "图文理解、提示词优化与多轮对话", icon: "openai" },
  { id: FALLBACK_TEXT_MODEL, label: "DeepSeek V4 Flash", color: "#bbbbbb", description: "图文理解、文案分析与多轮对话", icon: "deepseek" },
];

// ── 3D 生成模型 ───────────────────────────────────────────────
/**
 * AI 文字 → 3D 生成模型清单。
 *
 * id 与 shared/model3d.ts 的 THREED_GEN_MODEL_IDS 以及
 * shared/ai-credit-policy.ts 的 AI_THREED_MODEL_CREDIT_POLICIES 三处保持一致；
 * 只改这里不更新那两处 = 积分定价失效且没有任何报错（已犯过同类错误）。
 *
 * icon 值对应 ModelBrandIconKind（client/src/components/canvas/model-brand-icons.tsx），
 * 必须与该文件的 getModelBrandIconKind 正则一致。
 */
export const THREED_AI_MODELS: AiModelOption[] = [
  {
    id: "hunyuan3d-2.5",
    label: "混元 3D 2.5",
    color: "#2a2a2a",
    icon: "hunyuan3d",
    description: "腾讯自研，带纹理 GLB，约 2–3 分钟出模",
  },
  {
    id: "tripo3d-v2.5",
    label: "Tripo3D v2.5",
    color: "#2a2a2a",
    icon: "tripo3d",
    description: "毫秒级出模，电商 / 游戏道具首选，GLB / GLTF",
  },
  {
    id: "meshy-4",
    label: "Meshy 4",
    color: "#2a2a2a",
    icon: "meshy",
    description: "纹理细节丰富，OBJ / FBX / GLTF / GLB 全格式",
  },
  {
    id: "stability3d-fast",
    label: "Stability 3D fast",
    color: "#2a2a2a",
    icon: "stability3d",
    description: "快速原型，GLB 导出，适合快速验证造型",
  },
];

/** 选择器只展示有真实上游的 3D 模型（见 shared/model3d.ts THREED_SELECTABLE_MODEL_IDS）。 */
export const THREED_AI_MODEL_OPTIONS: AiModelOption[] = THREED_AI_MODELS.filter(model =>
  (THREED_SELECTABLE_MODEL_IDS as readonly string[]).includes(model.id)
);


/**
 * 选择器里的展示顺序必须 = IMAGE_MODEL_PRIORITY_IDS 的优先级顺序。
 *
 * 此前这里是 `[AUTO, ...IMAGE_AI_MODELS]` 直拼，等于把「源数组的书写顺序」
 * 当成了展示顺序，与真正的 auto fallback 优先级是两套独立的顺序。
 * 2026-09-11 把默认模型切到 image2.5 后立刻暴露问题：
 * 优先级链首已经是 vod-og25-sunburst-medium，
 * 而用户在下拉框里第一眼看到的仍然是旧的 og-image2-medium ——
 * 「默认模型」与「默认选项」对不上。
 *
 * 统一走 sortImageModelIdsByPriority 之后，这两套顺序只剩一个真相来源。
 */
export const IMAGE_AI_MODEL_OPTIONS: AiModelOption[] = (() => {
  const optionById = new Map(IMAGE_AI_MODELS.map(option => [option.id, option]));
  const ordered = sortImageModelIdsByPriority(IMAGE_AI_MODELS.map(option => option.id))
    .map(id => optionById.get(id))
    .filter((option): option is AiModelOption => Boolean(option));
  // 兜底：万一某个选项不在优先级表里，也不能凭空从 UI 消失。
  const missing = IMAGE_AI_MODELS.filter(option => !ordered.some(item => item.id === option.id));
  return [AUTO_AI_MODEL, ...ordered, ...missing];
})();
export const TEXT_AI_MODEL_OPTIONS: AiModelOption[] = [AUTO_AI_MODEL, ...TEXT_AI_MODELS];
export const ALL_AI_MODEL_OPTIONS: AiModelOption[] = [
  AUTO_AI_MODEL,
  ...IMAGE_AI_MODELS,
  ...TEXT_AI_MODELS,
];

function isImageModelOption(option: AiModelOption) {
  const id = option.id.toLowerCase();
  return SUPPORTED_IMAGE_MODEL_IDS.has(id);
}

/**
 * 腾讯云 VOD AIGC 模型 —— 必须无条件保留在选择器里。
 *
 * 服务端 /api/ai/models 的目录是「中转站 /models 返回 ∩ 本地注册表」，
 * 而这些模型压根不在中转站上（它们走 server/tencent-vod-aigc.ts 的独立签名链路），
 * 因此永远不会出现在 discoveredModels 里。
 *
 * 若不做这层兜底，下面「有目录就用目录」的逻辑会把它们整体丢弃，
 * 结果就是 IMAGE_AI_MODELS 里明明加了，UI 上却一个都看不到。
 */
const VOD_ONLY_MODELS = IMAGE_AI_MODELS.filter(model => model.id.startsWith("vod-"));

export function mergeImageAiModelOptions(discoveredModels: AiModelOption[] = []) {
  const merged = new Map<string, AiModelOption>();
  const validDiscoveredModels = discoveredModels.filter(isImageModelOption);
  const sourceModels = validDiscoveredModels.length > 0
    ? [
        ...validDiscoveredModels,
        // 目录里已有的条目优先，避免覆盖服务端下发的 label/description。
        ...VOD_ONLY_MODELS.filter(
          model => !validDiscoveredModels.some(item => item.id === model.id)
        ),
      ]
    : IMAGE_AI_MODELS;
  const optionById = new Map(sourceModels.map(option => [option.id, option]));
  const orderedModelIds = sortImageModelIdsByPriority(sourceModels.map(option => option.id));
  for (const id of orderedModelIds.length > 0 ? orderedModelIds : IMAGE_MODEL_PRIORITY_IDS) {
    const option = optionById.get(id) || IMAGE_AI_MODELS.find(model => model.id === id);
    if (!option) continue;
    if (!option.id || option.id === AUTO_AI_MODEL.id || !isImageModelOption(option)) continue;
    // icon 必须和 label 同等对待地兜底。
    //
    // 服务端下发的条目**优先级高于本地目录**（见上面的 sourceModels 构造），
    // 一旦某个条目缺 icon，它就会把本地 IMAGE_AI_MODELS 里写好的正确 icon
    // 整条覆盖掉，UI 上表现为「这个模型选中后没有图标」。
    // 2026-09-13 修过一次同类现象，根因在调用点漏传 icon；这里是同一个坑的
    // 另一个出口 —— 数据侧的 icon 丢失，本地目录是唯一的真相来源。
    const localFallback = IMAGE_AI_MODELS.find(model => model.id === option.id);
    merged.set(option.id, {
      ...option,
      label: option.label || option.id,
      icon: option.icon || localFallback?.icon,
    });
  }
  return [AUTO_AI_MODEL, ...Array.from(merged.values())];
}

export type AssetType = "image" | "video" | "brand" | "poster";

export interface Project {
  id: string;
  title: string;
  subtitle?: string;
  updatedAt: string;
  active?: boolean;
}

export interface GeneratedAsset {
  id: string;
  type: AssetType;
  title: string;
  width: number;
  height: number;
  src: string;
  projectId: string;
  tags?: string[];
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  steps?: AgentStep[];
  assets?: GeneratedAsset[];
  timestamp: Date;
}

export interface AgentStep {
  id: string;
  label: string;
  detail: string;
  status: "pending" | "running" | "done";
}

export interface Layer {
  id: string;
  name: string;
  type: "image" | "text" | "shape" | "group";
  visible: boolean;
  locked: boolean;
  children?: Layer[];
}

// ── Static mock data ──────────────────────────────────────────

export const PROJECTS: Project[] = [
  { id: "p1", title: "跑鞋产品页", subtitle: "Athletic Product Launch", updatedAt: "2 小时前", active: true },
  { id: "p2", title: "咖啡品牌系统", subtitle: "Coffee Shop Brand System", updatedAt: "昨天" },
  { id: "p3", title: "登山品牌视频", subtitle: "Hiking Brand Campaign", updatedAt: "3 天前" },
  { id: "p4", title: "眼镜电商海报", subtitle: "Eyewear E-commerce", updatedAt: "上周" },
  { id: "p5", title: "科技产品发布", subtitle: "Tech Product Launch", updatedAt: "2 周前" },
];

export const POSTER_1 = "https://d2xsxph8kpxj0f.cloudfront.net/310419663029167149/8AvWe7ZtcQhNUZsh6cyAoU/ai-generated-poster-1-DATcWhVcZRVivtUCucEHfs.webp";
export const POSTER_2 = "https://d2xsxph8kpxj0f.cloudfront.net/310419663029167149/8AvWe7ZtcQhNUZsh6cyAoU/ai-generated-poster-2-NTxjh66koAhnBAhhcjC89d.webp";
export const BRAND_KIT = "https://d2xsxph8kpxj0f.cloudfront.net/310419663029167149/8AvWe7ZtcQhNUZsh6cyAoU/ai-generated-brand-kit-V9KcLx992pZUUDT7GuBo2a.webp";
export const SOCIAL_AD = "https://d2xsxph8kpxj0f.cloudfront.net/310419663029167149/8AvWe7ZtcQhNUZsh6cyAoU/ai-generated-social-ad-RrSD9DQUDaqwSjKBeYF3Wy.webp";
export const BG_GLOW = "https://d2xsxph8kpxj0f.cloudfront.net/310419663029167149/8AvWe7ZtcQhNUZsh6cyAoU/workspace-bg-glow-VcrGoRhdfcRLpcj7oX2BTa.webp";

export const GENERATED_ASSETS: GeneratedAsset[] = [
  { id: "a1", type: "image", title: "时尚大片海报", width: 720, height: 960, src: POSTER_1, projectId: "p1", tags: ["fashion", "editorial"] },
  { id: "a2", type: "image", title: "跑鞋产品图", width: 720, height: 960, src: POSTER_2, projectId: "p1", tags: ["product", "shoe"] },
  { id: "a3", type: "brand", title: "咖啡品牌手册", width: 1440, height: 1080, src: BRAND_KIT, projectId: "p2", tags: ["brand", "identity"] },
  { id: "a4", type: "poster", title: "科技产品广告", width: 720, height: 960, src: SOCIAL_AD, projectId: "p4", tags: ["tech", "ad"] },
];

export const INITIAL_MESSAGES: ChatMessage[] = [
  {
    id: "m1",
    role: "user",
    content: "为一个次世代跑鞋品牌设计产品页视觉资产，包括英雄图、产品特写和运动员穿着图，突出性能与材质。",
    timestamp: new Date(Date.now() - 120000),
  },
  {
    id: "m2",
    role: "assistant",
    content: "我已为次世代跑鞋产品详情页生成了一套视觉资产，聚焦清晰度与性能冲击力。\n\n该套图包含速度感十足的英雄图、材质特写以及精心控制的穿着图，统一的光线和视角贯穿全套，完整支撑 PDP 页面流程。",
    steps: [
      { id: "s1", label: "分析用户意图", detail: "Analyzed user intent", status: "done" },
      { id: "s2", label: "搜索高质量参考", detail: "Explored visual trends", status: "done" },
      { id: "s3", label: "调研品牌信息", detail: "Collected references", status: "done" },
    ],
    assets: [
      { id: "a1", type: "image", title: "时尚大片海报", width: 720, height: 960, src: POSTER_1, projectId: "p1" },
      { id: "a2", type: "image", title: "跑鞋产品图", width: 720, height: 960, src: POSTER_2, projectId: "p1" },
    ],
    timestamp: new Date(Date.now() - 60000),
  },
];

export const LAYERS: Layer[] = [
  { id: "l1", name: "英雄图层组", type: "group", visible: true, locked: false, children: [
    { id: "l1a", name: "背景", type: "image", visible: true, locked: true },
    { id: "l1b", name: "产品主图", type: "image", visible: true, locked: false },
  ]},
  { id: "l2", name: "文字层", type: "group", visible: true, locked: false, children: [
    { id: "l2a", name: "标题文字", type: "text", visible: true, locked: false },
    { id: "l2b", name: "副标题", type: "text", visible: true, locked: false },
  ]},
  { id: "l3", name: "装饰形状", type: "shape", visible: true, locked: false },
];

export const NAV_ITEMS: Array<{ id: string; label: string; icon: string; badge?: string | number }> = [
  { id: "home", label: "首页", icon: "Home" },
  { id: "projects", label: "工作台", icon: "FolderOpen", badge: 5 },
  { id: "assets", label: "素材库", icon: "Image" },
  { id: "brand", label: "品牌套件", icon: "Palette" },
  { id: "templates", label: "模板", icon: "LayoutTemplate" },
  { id: "history", label: "生成历史", icon: "History" },
  // 邀请入口：点击打开弹窗（不是路由页面），见 Sidebar.tsx 的 handleNavClick。
  // ⚠️ 新增导航项必须同时改三处：本数组、Sidebar 的 ICON_MAP、handleNavClick 的分支。
  // 漏掉任何一处的表现分别是「图标变成默认 Home」或「点了只弹『功能即将上线』」。
  { id: "invite", label: "邀请好友", icon: "Gift" },
];

export const BOTTOM_NAV_ITEMS = [
  { id: "settings", label: "设置", icon: "Settings" },
  { id: "help", label: "帮助", icon: "HelpCircle" },
  { id: "upgrade", label: "升级计划", icon: "Zap" },
];
