import type { ImageGenerationTaskInput } from "./ai";
import { resolveImageRatio } from "../../../shared/image-ratios";
import type { FrameGenerationTarget } from "../../../shared/canvas-frame-generation";

export function createImageRegenerationTaskInput(detail: {
  generationId?: string;
  backgroundTaskInput?: ImageGenerationTaskInput;
  editMode?: boolean;
  imageSrc?: string;
  prompt: string;
  model: string;
  ratio: string;
  style?: string;
  referencesEnabled?: boolean;
  referencedAssets?: Array<{ src: string; title?: string }>;
  targetWidth?: number;
  targetHeight?: number;
  frameTarget?: FrameGenerationTarget;
  aspectLockWidth?: number;
  aspectLockHeight?: number;
  deliverable?: "svg" | "gif";
  displaySize: { w: number; h: number };
}, taskId: string): ImageGenerationTaskInput {
  const editing = detail.editMode && detail.imageSrc && !detail.frameTarget;
  const input = detail.backgroundTaskInput || {
    capability: editing ? "image_edit" : "text_to_image",
    intent: editing ? "image_edit" : "text_to_image",
    operation: editing ? "edit" : "generate",
    prompt: editing ? detail.prompt : [
      detail.style ? `风格：${detail.style}` : "",
      detail.referencesEnabled ? "参考当前画布和已引用素材进行生成。" : "",
      detail.prompt,
    ].filter(Boolean).join("\n"),
    model: detail.model,
    imageSrc: editing ? detail.imageSrc : undefined,
    images: detail.referencedAssets,
    ratio: resolveImageRatio(detail.ratio),
    style: detail.style,
    targetWidth: editing ? detail.displaySize.w : detail.targetWidth,
    targetHeight: editing ? detail.displaySize.h : detail.targetHeight,
    aspectLockWidth: detail.aspectLockWidth,
    aspectLockHeight: detail.aspectLockHeight,
    frameTarget: detail.frameTarget,
  };
  return {
    ...input,
    taskId,
    generationId: taskId,
    parentTaskId: detail.generationId || detail.backgroundTaskInput?.taskId,
    source: "canvas:regenerate",
    count: 1,
    deliverable: detail.deliverable ?? detail.backgroundTaskInput?.deliverable,
  };
}
