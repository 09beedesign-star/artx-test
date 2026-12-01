import { SUPPORTED_IMAGE_RATIOS } from "./image-ratios";

/** 提交时的 frame 快照；生成过程中不得读取后来调整的画幅尺寸。 */
export type FrameGenerationTarget = {
  frameId: string;
  width: number;
  height: number;
};

// 按四舍五入后的整数像素校验：每边 1–8192，总像素不超过 33,554,432（32 Mi 像素）。
// 超限直接拒绝，绝不静默缩小目标画幅。
export const FRAME_GENERATION_MAX_EDGE = 8192;
export const FRAME_GENERATION_MAX_PIXELS = 33_554_432;

export function normalizeFrameGenerationTarget(value: unknown): FrameGenerationTarget | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("frameTarget 必须包含有效的 frameId、width 和 height");
  }
  const { frameId, width, height } = value as Record<string, unknown>;
  if (typeof frameId !== "string" || !frameId.trim()) {
    throw new Error("frameTarget.frameId 不能为空");
  }
  if (typeof width !== "number" || typeof height !== "number"
    || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error("frameTarget 宽高必须为有限正数像素");
  }
  const w = Math.round(width);
  const h = Math.round(height);
  if (w < 1 || h < 1 || w > FRAME_GENERATION_MAX_EDGE || h > FRAME_GENERATION_MAX_EDGE
    || w * h > FRAME_GENERATION_MAX_PIXELS) {
    throw new Error("frameTarget 尺寸超限：每边须为 1–8192 像素，总像素不得超过 33,554,432；不会自动缩放");
  }
  return { frameId: frameId.trim(), width: w, height: h };
}

/** 仅选择上游合法档位；最终交付仍必须回到 frame 的精确像素，不按档位裁切。 */
export function resolveFrameGenerationRatio(target: FrameGenerationTarget): string {
  const aspect = target.width / target.height;
  return SUPPORTED_IMAGE_RATIOS.reduce((nearest, candidate) => {
    const distance = (ratio: string) => {
      const [w, h] = ratio.split(":").map(Number);
      return Math.abs(Math.log(aspect / (w / h)));
    };
    return distance(candidate) < distance(nearest) ? candidate : nearest;
  });
}

export function buildFrameGenerationPrompt(prompt: string, target: FrameGenerationTarget): string {
  const normalized = normalizeFrameGenerationTarget(target)!;
  return [
    prompt.trim(),
    `画幅硬约束（尺寸优先）：目标宽 ${normalized.width} 像素，高 ${normalized.height} 像素（${normalized.width}×${normalized.height}）。此尺寸优先于提示词、风格或参考素材中的其他尺寸与比例。`,
    "请为该画幅设计完整构图，全部主体、标题、文字和标识保持在画面安全边距内，四周预留留白，不可截断、裁掉或拉伸。上游比例档位不完全匹配时保留完整画面，等比缩放并居中补边，禁止铺满裁切。",
  ].filter(Boolean).join("\n\n");
}
