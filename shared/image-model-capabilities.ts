export type ImageModelCapabilitySupport =
  | "native"
  | "app-composed"
  | "prompt-only"
  | "unverified"
  | "unsupported";

export type ImageModelCapability = {
  support: ImageModelCapabilitySupport;
  label: string;
  detail: string;
};

export type ImageModelCapabilities = {
  modelId: string;
  displayName: string;
  verifiedAt?: string;
  maxReferenceImages?: number;
  nativeResolutions?: Array<"1K" | "2K" | "4K" | "8K">;
  maxBatchCount?: number;
  textToImage: ImageModelCapability;
  imageToImage: ImageModelCapability;
  referenceImages: ImageModelCapability;
  maskEdit: ImageModelCapability;
  objectEdit: ImageModelCapability;
  textAndColorEdit: ImageModelCapability;
  backgroundReplacement: ImageModelCapability;
  backgroundRemoval: ImageModelCapability;
  transparentBackground: ImageModelCapability;
  layerEditing: ImageModelCapability;
  layeredSvg: ImageModelCapability;
  occlusionCompletion: ImageModelCapability;
  realtimeAdjustments: ImageModelCapability;
};

const NATIVE = (label: string, detail: string): ImageModelCapability => ({ support: "native", label, detail });
const COMPOSED = (label: string, detail: string): ImageModelCapability => ({ support: "app-composed", label, detail });
const PROMPT_ONLY = (label: string, detail: string): ImageModelCapability => ({ support: "prompt-only", label, detail });
const UNVERIFIED = (label: string, detail: string): ImageModelCapability => ({ support: "unverified", label, detail });
const UNSUPPORTED = (label: string, detail: string): ImageModelCapability => ({ support: "unsupported", label, detail });

/**
 * NanoBanana 3.0 is routed to Tencent VOD GG/3.0.
 *
 * This is deliberately a capability contract rather than a marketing list:
 * native means the VOD request/result contract has evidence, app-composed means
 * ArtX supplies the missing behaviour locally, and unsupported/unverified must
 * stay visible in the UI instead of being presented as a working upstream API.
 */
const NANO_BANANA_3_CAPABILITIES: ImageModelCapabilities = {
  modelId: "vod-nano-banana-3",
  displayName: "NanoBanana 3.0",
  verifiedAt: "2026-12-19",
  maxReferenceImages: 14,
  nativeResolutions: ["1K", "2K", "4K"],
  maxBatchCount: 9,
  textToImage: NATIVE("文生图", "VOD GG/3.0 已真实创建并完成任务。"),
  imageToImage: NATIVE("图生图", "VOD FileInfos 支持普通图片参考。"),
  referenceImages: NATIVE("多参考图", "VOD 接受最多 14 张非蒙版参考图。"),
  maskEdit: COMPOSED("蒙版局部编辑", "VOD 接受 ReferenceType=mask；ArtX 负责蒙版外原图保护与回贴。"),
  objectEdit: COMPOSED("对象级编辑", "通过画布选区生成蒙版后编辑；不是 VOD 返回的对象结构化协议。"),
  textAndColorEdit: COMPOSED("文案与颜色调整", "通过选区/蒙版和提示词完成；不承诺上游可编辑文本对象。"),
  backgroundReplacement: COMPOSED("背景替换", "由 ArtX 的参考图/蒙版编辑链路编排，不是独立实时接口。"),
  backgroundRemoval: COMPOSED("抠图", "使用 ArtX 现有抠图工具链；不是 GG/3.0 原生分层输出。"),
  transparentBackground: PROMPT_ONLY("透明背景尝试", "仅将透明背景意图写入提示词；必须下载后检查 alpha，不能保证上游返回透明 PNG。"),
  layerEditing: COMPOSED("画布图层编辑", "ArtX 可将结果拆分/管理为本地图层；VOD 当前只返回单个文件。"),
  layeredSvg: UNSUPPORTED("分层 SVG", "VOD GG/3.0 实测仍返回单个 png_pipe 文件，未开放分层 SVG 协议。"),
  occlusionCompletion: UNVERIFIED("遮挡补全", "产品资料有描述，但 VOD GG/3.0 返回契约未提供可验证的独立能力字段。"),
  realtimeAdjustments: UNSUPPORTED("实时图片调整", "未发现 VOD GG/3.0 的实时会话或 Interactions API，不能伪装成已接入。"),
};

const CAPABILITIES_BY_MODEL = new Map<string, ImageModelCapabilities>([
  [NANO_BANANA_3_CAPABILITIES.modelId, NANO_BANANA_3_CAPABILITIES],
]);

export function getImageModelCapabilities(modelId?: string): ImageModelCapabilities | undefined {
  const normalized = String(modelId || "").trim().toLowerCase();
  return CAPABILITIES_BY_MODEL.get(normalized);
}

export function listImageModelCapabilities(): ImageModelCapabilities[] {
  return Array.from(CAPABILITIES_BY_MODEL.values());
}

export function isCapabilityAvailable(capability: ImageModelCapability | undefined): boolean {
  return capability?.support === "native"
    || capability?.support === "app-composed"
    || capability?.support === "prompt-only";
}

const CAPABILITY_SUPPORT_LABELS: Record<ImageModelCapabilitySupport, string> = {
  native: "已验证",
  "app-composed": "组合",
  "prompt-only": "尝试",
  unverified: "未验证",
  unsupported: "不可用",
};

/**
 * 选择器使用的短摘要。完整能力仍保留在 capabilities 对象和 title 中，
 * 可见行只列出用户最关心的生图、编辑、透明背景和未开放能力，避免把
 * NanoBanana 3.0 的 VOD 单文件结果误读成原生分层协议。
 */
export function summarizeImageModelCapabilities(capabilities: ImageModelCapabilities): string {
  const groups = new Map<string, string[]>();
  const add = (support: ImageModelCapabilitySupport, label: string) => {
    const key = CAPABILITY_SUPPORT_LABELS[support];
    const labels = groups.get(key) || [];
    labels.push(label);
    groups.set(key, labels);
  };

  for (const capability of [
    capabilities.textToImage,
    capabilities.imageToImage,
    capabilities.referenceImages,
    capabilities.maskEdit,
    capabilities.objectEdit,
    capabilities.backgroundRemoval,
    capabilities.transparentBackground,
    capabilities.layeredSvg,
    capabilities.realtimeAdjustments,
  ]) {
    add(capability.support, capability.label);
  }

  return Array.from(groups.entries())
    .map(([status, labels]) => `${status}：${labels.join("/")}`)
    .join(" · ");
}
