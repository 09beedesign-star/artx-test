import { brandKitToPrompt, getBrandKit } from "./brand-kit";
import { editImageWithPrompt, eraseImageObjects, expandImageWithVodKling, generateImages, removeImageBackground, type ImageBilling } from "./image-generation";
import { DEFAULT_IMAGE_EXPANSION_PROMPT } from "../shared/image-expansion";
import { normalizeFrameGenerationTarget, resolveFrameGenerationRatio, type FrameGenerationTarget } from "../shared/canvas-frame-generation";
import { isSelectableTextModelId } from "../shared/text-models";
import { generateText, type TextMessage } from "./text-generation";
import { prepareVisualPlanningInput } from "./image-reference-input";
import { getSkill, matchSkill } from "./skill-registry";
import { resolveModelRoute, type AiCapability } from "./model-router";
import { isVisualPlanningRequest, usesExplicitVisualContent } from "./visual-content-policy";

export type OrchestrateRequest = {
  intent?: string;
  capability?: AiCapability;
  operation?: string;
  prompt?: string;
  model?: string;
  /** 仅本次请求显式选择合法当前文本型号时启用优先执行。 */
  modelSelection?: "manual";
  ratio?: string;
  frameTarget?: FrameGenerationTarget;
  deliverable?: "svg" | "gif";
  count?: number;
  style?: string;
  imageSrc?: string;
  image_url?: string;
  image_base64?: string;
  images?: Array<{ src: string; title?: string }>;
  referencesEnabled?: boolean;
  /** 透明背景意图；NanoBanana3 当前仅作为提示词级尝试，不保证上游 alpha。 */
  transparentBackground?: boolean;
  maskSrc?: string;
  mask_url?: string;
  mask_base64?: string;
  preserveSource?: boolean;
  /**
   * 输出尺寸必须等于原图像素（auto 分辨率下的全站默认行为）。
   * ⚠️ 透传 ≠ 被消费：下方 editImageWithPrompt 调用处必须真的把它传下去。
   */
  preserveSourceSize?: boolean;
  /**
   * 画布框选式局部重绘：后端据此强制做蒙版贴回（2026-09-23）。
   * ⚠️ 透传 ≠ 被消费：下方 editImageWithPrompt 调用处必须真的把它传下去。
   */
  regionSelectEdit?: boolean;
  targetWidth?: number;
  targetHeight?: number;
  /** 「一键同款」画幅锁：模板图真实像素，只裁不放大。 */
  aspectLockWidth?: number;
  aspectLockHeight?: number;
  top?: number;
  bottom?: number;
  left?: number;
  right?: number;
  brandKitId?: string;
  skillId?: string;
  messages?: TextMessage[];
  /** 智能文案编辑：原图 OCR 识别的文字区域（x/y/width/height/text/rotate/fontColor/fontFamily），用于确定性文字绘制 */
  textRegions?: Array<{
    x: number;
    y: number;
    width: number;
    height: number;
    text?: string;
    rotate?: number;
    fontColor?: string;
    fontFamily?: string;
  }>;
  /** 智能文案编辑：修改后的完整文案（多行用 \n 分隔），用于确定性文字绘制 */
  editedText?: string;
  /**
   * 智能文案编辑：新文案贴回方式。
   * - "local"（默认）：本地字体确定性绘制，不调用图片模型。
   * - "ai"：交给图片模型叠字（当前为 VOD 即梦 4.0，见
   *   shared/image-models.ts 的 SMART_TEXT_EDIT_AI_MODEL_ID）。
   */
  textApplyMode?: "ai" | "local";
  /**
   * 按账号的分层记忆（长期设计习惯 + 项目记忆 + 近期提示词）。
   *
   * ⚠️⚠️⚠️ **由服务端自己从库里取并填进来，绝不接受客户端传值。**
   * 它会被拼进发给上游的提示词，客户端可写就等于任何人都能
   * 往别人的生成里注入内容。身份恒取自会话，见 server/index.ts 的注入点。
   *
   * ⚠️ 必须是**独立字段而不是直接拼进 input.prompt**：
   * shared/prompt-size-intent.ts 会从提示词里解析「4K / 高清 / A4」这类尺寸意图。
   * 用户的长期记忆里只要写过一句「我习惯出 4K 图」，
   * 拼进 prompt 就会被当成**本次**的尺寸要求 —— 每一张图都悄悄按 4K 出、
   * 按 4K 计费，而界面报价仍是 1K。零报错，账单翻三倍。
   * 📌 判据：**凡是会被下游正则扫描的字段，都不能往里塞"背景信息"。**
   */
  userMemory?: string;
};

export type OrchestrateResponse = {
  type: "text" | "image";
  capability: AiCapability;
  model: string;
  text?: string;
  images?: Array<{ src: string; width: number; height: number }>;
  image_base64?: string;
  providerTaskId?: string;
  providerTaskIds?: string[];
  imageBilling?: ImageBilling;
  route: string;
  skill?: string;
  /**
   * 上游回传的真实 token 用量。定价必须用它，不能靠字节数估算。
   * 只在 chat / brand_kit_parse 链路有值（图片链路上游不回传 usage）。
   */
  usage?: { promptTokens?: number; completionTokens?: number };
};

const AI_CAPABILITIES = new Set<AiCapability>([
  "chat",
  "text_to_image",
  "image_edit",
  "image_expansion",
  "background_removal",
  "element_erasure",
  "brand_kit_parse",
]);

export function inferAiCapability(input: OrchestrateRequest): AiCapability {
  if (input.capability) {
    if (!AI_CAPABILITIES.has(input.capability)) throw new Error("Unsupported AI capability");
    return input.capability;
  }
  const token = `${input.intent || ""} ${input.operation || ""}`.toLowerCase();
  if (/remove.*background|background.*removal|去背|去除背景|抠图/.test(token)) return "background_removal";
  if (/erase|eraser|element.*erasure|擦除|橡皮/.test(token)) return "element_erasure";
  if (/expand|outpaint|扩图|扩展/.test(token)) return "image_expansion";
  if (/edit|局部|重绘|修改/.test(token) && (input.imageSrc || input.image_url || input.image_base64)) return "image_edit";
  if (/image|generate|poster|生图|生成图片|海报/.test(token)) return "text_to_image";
  return input.imageSrc || input.image_url || input.image_base64 ? "image_edit" : "chat";
}

function asDataUrl(value?: string, fallbackMime = "image/png") {
  if (!value) return undefined;
  if (value.startsWith("data:") || /^https?:\/\//i.test(value)) return value;
  return `data:${fallbackMime};base64,${value}`;
}

function firstImageBase64(images?: Array<{ src: string }>) {
  const src = images?.[0]?.src || "";
  const marker = ";base64,";
  const index = src.indexOf(marker);
  return index >= 0 ? src.slice(index + marker.length) : undefined;
}

function buildPrompt(input: OrchestrateRequest, brandPrompt: string, skillPrompt = "") {
  /*
   * 顺序即优先级，**本次指令必须在最后**。
   *
   * 记忆排在前面、用户这一次说的话排在最后，是因为上游对
   * 「最靠后的指令」权重更高。反过来写（记忆在后）会出现
   * 用户明说「这次不要用蓝色」却仍然出蓝色 ——
   * 📌 记忆的定位是「没说的时候照这个来」，不是「覆盖用户本次要求」。
   */
  return [
    skillPrompt ? `能力说明：\n${skillPrompt}` : "",
    input.userMemory ? input.userMemory : "",
    brandPrompt ? `品牌约束：\n${brandPrompt}` : "",
    input.prompt || "",
  ].filter(Boolean).join("\n\n").trim();
}

export const __testBuildPrompt = buildPrompt;

function resolveImageEditReferences(
  input: Pick<OrchestrateRequest, "images" | "operation">,
  fallbackImages: Array<{ src: string; title?: string }> | undefined,
) {
  return input.operation === "text_edit" ? (input.images || []) : fallbackImages;
}

export const __testResolveImageEditReferences = resolveImageEditReferences;

export class AIOrchestrator {
  async run(input: OrchestrateRequest): Promise<OrchestrateResponse> {
    const capability = inferAiCapability(input);
    const frameTarget = normalizeFrameGenerationTarget(input.frameTarget);
    if (frameTarget && capability !== "text_to_image") {
      throw new Error("frameTarget 仅支持普通生图任务");
    }
    const route = resolveModelRoute(capability, input.model);
    const imageSrc = input.imageSrc || input.image_url || asDataUrl(input.image_base64);
    const images = input.images?.length ? input.images : imageSrc ? [{ src: imageSrc }] : undefined;
    const maskSrc = input.maskSrc || input.mask_url || asDataUrl(input.mask_base64);
    if (input.referencesEnabled && !images?.length) {
      throw new Error("已启用参考素材，但没有可用图片，不能无参考生成。");
    }
    if (images?.some(image => !image || typeof image.src !== "string" || !image.src.trim())) {
      throw new Error("引用图片不完整，请重新上传，不能忽略引用继续生成。");
    }
    if (capability === "text_to_image" && !input.prompt?.trim()) {
      throw new Error("图片生成需要本次提示词，不能补写默认内容。");
    }
    const brandKit = input.brandKitId ? await getBrandKit(input.brandKitId) : undefined;
    const isTextCapability = capability === "chat" || capability === "brand_kit_parse";
    const allowImplicitContext = isTextCapability && !usesExplicitVisualContent(input, capability);
    const skill = input.skillId ? await getSkill(input.skillId)
      : allowImplicitContext ? await matchSkill(capability, input.prompt) : undefined;
    // 图片及其文本规划只使用本次请求和显式选择，不能自动补写画面内容。
    const prompt = buildPrompt(allowImplicitContext ? input : { ...input, userMemory: undefined }, brandKitToPrompt(brandKit), skill?.prompt);

    if (capability === "chat" || capability === "brand_kit_parse") {
      const visualInput = usesExplicitVisualContent(input, capability)
        ? await prepareVisualPlanningInput({ images, messages: input.messages })
        : { images, messages: input.messages };
      const result = await generateText({
        prompt,
        messages: visualInput.messages,
        model: route.model,
        // 原始型号无效时不能把路由默认的 Luna 当成手动选择。
        modelSelection: input.modelSelection === "manual" && isSelectableTextModelId(input.model)
          ? "manual"
          : undefined,
        module: capability,
        outputContract: isVisualPlanningRequest(input) ? "visual-planning-json" : undefined,
        images: visualInput.images,
      });
      return {
        type: "text",
        capability,
        model: result.model,
        text: result.text,
        route: route.provider,
        skill: skill?.id,
        usage: result.usage,
      };
    }

    if (capability === "background_removal") {
      if (!imageSrc) throw new Error("Missing image for background removal");
      const result = await removeImageBackground({
        imageSrc,
        model: route.model,
        prompt: prompt || "Remove background only. Preserve foreground pixels and alpha channel.",
      });
      return {
        type: "image",
        capability,
        model: route.model,
        images: result.images,
        image_base64: firstImageBase64(result.images),
        providerTaskId: result.providerTaskId,
        providerTaskIds: result.providerTaskIds,
        imageBilling: result.imageBilling,
        route: route.provider,
        skill: skill?.id,
      };
    }

    if (capability === "image_expansion") {
      if (!imageSrc) throw new Error("Missing image");
      const result = await expandImageWithVodKling({
        imageSrc,
        maskSrc,
        model: route.model,
        prompt: prompt || DEFAULT_IMAGE_EXPANSION_PROMPT,
        targetWidth: input.targetWidth,
        targetHeight: input.targetHeight,
        top: input.top,
        bottom: input.bottom,
        left: input.left,
        right: input.right,
      });
      return {
        type: "image",
        capability,
        model: route.model,
        images: result.images,
        image_base64: firstImageBase64(result.images),
        providerTaskId: result.providerTaskId,
        providerTaskIds: result.providerTaskIds,
        imageBilling: result.imageBilling,
        route: route.provider,
        skill: skill?.id,
      };
    }

    if (capability === "element_erasure") {
      if (!imageSrc || !maskSrc) throw new Error("Missing image or mask");
      const result = await eraseImageObjects({
        imageSrc,
        maskSrc,
        model: route.model,
        prompt: prompt || "Remove only the masked content and rebuild the area naturally. Preserve unmasked pixels.",
        targetWidth: input.targetWidth,
        targetHeight: input.targetHeight,
        preserveUnmaskedPixels: true,
      });
      return {
        type: "image",
        capability,
        model: route.model,
        images: result.images,
        image_base64: firstImageBase64(result.images),
        providerTaskId: result.providerTaskId,
        providerTaskIds: result.providerTaskIds,
        imageBilling: result.imageBilling,
        route: route.provider,
        skill: skill?.id,
      };
    }

    if (capability === "image_edit") {
      if (!imageSrc) throw new Error("Missing image for edit");
      const result = await editImageWithPrompt({
        imageSrc,
        maskSrc,
        model: route.model,
        prompt: prompt || "Edit the image according to the user instruction. Preserve composition and aspect ratio.",
        operation: input.operation,
        targetWidth: input.targetWidth,
        targetHeight: input.targetHeight,
        images: resolveImageEditReferences(input, images),
        preserveSource: input.preserveSource,
        preserveSourceSize: input.preserveSourceSize,
        regionSelectEdit: input.regionSelectEdit,
        textRegions: input.textRegions,
        editedText: input.editedText,
        textApplyMode: input.textApplyMode,
      });
      return {
        type: "image",
        capability,
        model: route.model,
        images: result.images,
        image_base64: firstImageBase64(result.images),
        providerTaskId: result.providerTaskId,
        providerTaskIds: result.providerTaskIds,
        imageBilling: result.imageBilling,
        route: route.provider,
        skill: skill?.id,
      };
    }

    const result = await generateImages({
      prompt: prompt || "Generate an image.",
      model: route.model,
      ratio: frameTarget ? resolveFrameGenerationRatio(frameTarget) : input.ratio,
      frameTarget,
      deliverable: input.deliverable,
      transparentBackground: input.transparentBackground,
      count: input.count,
      style: input.style,
      images,
      referencesEnabled: input.referencesEnabled,
      // ⚠️ 提示词尺寸意图（2k/4k/A4/16:9…）解析出的像素。
      // 图片编辑分支（上面 :231）早就在传这两个字段，唯独文生图这条没接 ——
      // 于是「提示词写 4K」在编辑时生效、在生成时静默失效。
      targetWidth: frameTarget?.width ?? input.targetWidth,
      targetHeight: frameTarget?.height ?? input.targetHeight,
      // 同款画幅锁（只裁不放大）。⚠️ 透传 ≠ 被消费：generateImages 两条分支都消费它。
      aspectLockWidth: input.aspectLockWidth,
      aspectLockHeight: input.aspectLockHeight,
    });

    return {
      type: "image",
      capability,
      model: route.model,
      images: result.images,
      image_base64: firstImageBase64(result.images),
      route: route.provider,
      skill: skill?.id,
      // ⚠️ 必须透传上游任务号。本文件共有 5 个 image 返回体，文生图（这里）和
      // image_edit 两处都曾漏掉这两行 —— 最常用的两条链路上游任务号在
      // orchestrator 这一层被静默丢弃，后台恒显示 "provider-task-missing"。
      // 底层 generateImages() / editImageWithPrompt() 都已正确返回任务号，
      // 丢失点在返回体的字段拼装，排查时极易被"底层已修好"误导。
      // 新增 image 分支时务必同步带上，测试会逐个返回体做断言。
      providerTaskId: result.providerTaskId,
      providerTaskIds: result.providerTaskIds,
      imageBilling: result.imageBilling,
    };
  }
}
