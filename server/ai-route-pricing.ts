import { estimateTextEditInput, getAiImageModelCreditPolicy, resolveImageResolutionTier, type AiBillingCapability, type AiQuoteInput } from "../shared/ai-credit-policy";
import { VOD_IMAGE_EXPANSION_MODEL } from "../shared/image-expansion";
import { normalizeFrameGenerationTarget } from "../shared/canvas-frame-generation";
import { resolveImageDeliverable } from "../shared/image-deliverable";
import { DEFAULT_IMAGE_MODEL_ID, normalizeImageModelId } from "../shared/image-models";
import { isKnownTextModelId } from "../shared/text-models";

type Tracking = { capabilityKey: AiBillingCapability; model?: string; orchestrated?: boolean; includesOcr?: boolean };
type ImageReceipt = import("./image-generation").ImageBilling;

/** 请求只用来预估；绝不从请求解构 imageBilling、referenceImageCount 或上游成本档。 */
export function routePricing(tracking: Tracking, request: unknown, result?: unknown): AiQuoteInput {
  const body = (request && typeof request === "object" ? request : {}) as Record<string, unknown>;
  const capability = tracking.capabilityKey;
  const generating = capability === "text_to_image";
  const editing = capability === "image_edit";
  const rawCount = Number(body.count ?? body.imageCount ?? body.outputCount);
  const count = Number.isFinite(rawCount) ? Math.max(1, Math.min(9, Math.round(rawCount))) : 1;
  const response = result as { imageBilling?: ImageReceipt; images?: { width?: number; height?: number }[] } | undefined;
  const receipt = response?.imageBilling;
  const outputCount = Array.isArray(response?.images) && response.images.length ? response.images.length : count;
  if (!generating && !editing) {
    const fixedModel = capability === "smart_background" ? "picwish-r-background"
      : capability === "image_expansion" ? VOD_IMAGE_EXPANSION_MODEL : tracking.model;
    return {
      capability, model: receipt?.model || fixedModel, outputCount,
      referenceImageCount: receipt?.referenceImageCount,
      upstreamResolutionTier: receipt?.resolutionTier,
    };
  }
  const hasSource = Boolean(body.imageSrc || body.image_url || body.image_base64);
  const images = Array.isArray(body.images) ? body.images.filter(item => typeof item?.src === "string" && item.src.trim()).length : 0;
  let model = tracking.model || DEFAULT_IMAGE_MODEL_ID;
  if (isKnownTextModelId(model)) model = DEFAULT_IMAGE_MODEL_ID;
  let references = images || (tracking.orchestrated && hasSource ? 1 : 0);
  if (editing && tracking.includesOcr) {
    // 文字替换接口只发送原图和替换指令，不消费外部蒙版或参考图。
    references = 1;
  } else if (editing) {
    const text = body.operation === "text_edit";
    const masked = Boolean(body.maskSrc || body.maskUrl || body.mask_url || body.mask_base64);
    const regions = Array.isArray(body.textRegions) && body.textRegions.length > 0;
    references = 1 + (text ? images : references);
    if (body.operation === "annotation_edit") {
      model = body.regionSelectEdit === true ? normalizeImageModelId(model) || "vod-jimeng" : "vod-jimeng";
      references = 2; // 原图和提示引导图；独立蒙版不是输入图。
    } else if (body.operation === "camera_view" && (model === "camera-view-auto" || model === "auto")) {
      model = "vod-gem";
    } else if (text && masked) {
      if (result === undefined && body.textApplyMode === "ai") {
        const deletingLine = Boolean(String(body.editedText || "").trim()) && Array.isArray(body.textRegions)
          && body.textRegions.some(region => typeof region?.targetText === "string" && !region.targetText.trim()
            && typeof region.text === "string" && region.text.trim());
        return estimateTextEditInput(model, images, regions, deletingLine);
      }
      if (body.textApplyMode !== "ai" && regions && String(body.editedText || "").trim()) {
        model = "local-text-edit";
        references = 0;
      } else {
        references += 1 + Number(regions && body.textApplyMode === "ai"); // 引导图、可选原字样本
      }
    }
  }
  model = receipt?.model || model;
  const deliverable = generating ? resolveImageDeliverable({
    model: getAiImageModelCreditPolicy(model)?.model,
    deliverable: receipt ? receipt.deliverable : body.deliverable,
    prompt: receipt ? undefined : String(body.prompt || ""),
  }) : undefined;
  const frame = generating && !response ? normalizeFrameGenerationTarget(body.frameTarget) : undefined;
  const target = frame || { width: Number(body.targetWidth), height: Number(body.targetHeight) };
  const deliveredShortSide = Array.isArray(response?.images)
    ? response.images.reduce((max, image) => Math.max(max, Math.min(Number(image?.width) || 0, Number(image?.height) || 0)), 0)
    : 0;
  // 普通编辑只把比例传给生图模型，源图的本地合成尺寸不是上游采购档。
  const tier = deliveredShortSide ? resolveImageResolutionTier(deliveredShortSide, deliveredShortSide, model)
    : receipt?.resolutionTier || (editing ? "1k" : resolveImageResolutionTier(target.width, target.height, model));
  return {
    capability, model, deliverable, outputCount: deliverable || editing ? 1 : outputCount,
    resolutionTier: deliverable ? "1k" : tier,
    upstreamResolutionTier: receipt?.resolutionTier,
    referenceImageCount: receipt?.referenceImageCount ?? references,
    includesOcr: editing && tracking.includesOcr || undefined,
    eraseStages: editing ? receipt?.eraseStages : undefined,
  };
}
