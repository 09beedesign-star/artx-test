import type { Node } from "@xyflow/react";
import { parsePromptSizeIntent, resolveOutputSizeFromPromptAndSelector } from "@shared/prompt-size-intent";
import type { AssistantHistoryMessage } from "@/lib/ai-intent";
import { resolveImageRatio } from "@shared/image-ratios";
import { looksLikeImagePreview, getExplicitReferenceSearchDecision, detectVisualSpecInput } from "@/lib/ai-intent";
import { buildAssistantImagePrompt, planAssistantImageOutputs, requestedImageCategories, shouldEditAssistantReferences } from "@/lib/assistant-image-request";
import { getAiImageModelCreditPolicy, quoteAiUsage, resolveImageResolutionTier } from "@shared/ai-credit-policy";
import { resolveImageDeliverable } from "@shared/image-deliverable";

// 只补分组句里省略的名词，数量校验仍复用真实执行规划器。
export function planAssistantPreparationOutputs(input: { prompt: string; selectorCount: number }) {
  const number = "(?:\\d+|[一壹两俩二贰三叁四肆五六七八九十]+)";
  const groupedPrompt = input.prompt.replace(new RegExp(`((?:分(?:成|为)?|拆(?:成|为)?)\\s*${number}\\s*(?:张|幅))(?!\\s*(?:图片|图像|图))`, "g"), "$1图");
  const prompt = !groupedPrompt.includes("方案") ? groupedPrompt : groupedPrompt
    .replace(new RegExp(`(每(?:一)?(?:张|幅)\\s*${number}\\s*(?:个|种|款))(?!\\s*方案)`, "g"), "$1方案");
  return planAssistantImageOutputs({ ...input, prompt });
}

/** 已关联的用户要求合为一条，避免通用聊天窗口再次截掉最初主体约束。 */
export function buildAssistantVisualRequirementContext(messages: AssistantHistoryMessage[]): Array<{ role: "user"; content: string }> {
  const content = messages.filter(message => message.role === "user").map(message => message.content).filter(Boolean).join("\n\n");
  return content ? [{ role: "user", content }] : [];
}

/** 仅消费调用方已精确关联的用户历史，不读取账号记忆或助手自由改写。 */
export function resolveAssistantConversationExecution(input: {
  prompt: string;
  historyMessages?: AssistantHistoryMessage[];
  selectorCount: number;
  selectorRatio?: string;
  resolvedSelectorRatio?: string;
  memorySources?: Parameters<typeof resolveOutputSizeFromPromptAndSelector>[0]["memorySources"];
}) {
  const history = (input.historyMessages ?? []).filter(message => message.role === "user").map(message => message.content);
  const number = "[\\-−负]?\\s*(?:\\d+|[零〇一壹两俩二贰三叁四肆五六七八九十百千万亿]+)";
  let countClause = "";
  let totalClause = "";
  let perImageClause = "";
  // 当前非法数量必须拒绝；较早已被用户纠正的数量不再执行。
  const currentPlan = planAssistantPreparationOutputs({ prompt: input.prompt, selectorCount: input.selectorCount });
  for (const text of [...history, input.prompt]) {
    const grouped = text.match(new RegExp(`(?:分(?:成|为)?|拆(?:成|为)?)\\s*${number}\\s*(?:张|幅)(?:图片|图像|图)?`));
    const output = text.match(new RegExp(`(?:生成|产出|输出|绘制|制作|设计|创作|渲染|给我|我要|画|做|要|来|出)\\s*${number}\\s*(?:张|幅)(?:图片|图像|图)?`));
    const per = text.match(new RegExp(`每(?:一)?(?:张|幅)\\s*(?:图片|图像|图)?\\s*(?:呈现|展示|包含|放|设计|生成)?\\s*${number}\\s*(?:个|种|款)?方案`));
    const withoutPer = per ? text.replace(per[0], "") : text;
    const total = withoutPer.match(new RegExp(`(?:生成|设计|制作|创作|输出|共|一共|总共|总计)\\s*${number}\\s*(?:个|种|款)方案`));
    const totalImages = text.match(new RegExp(`(?:共|一共|总共|总计)\\s*${number}\\s*(?:张|幅)(?:图片|图像|图)?`));
    if (grouped || output || totalImages) countClause = (grouped ?? output ?? totalImages)![0];
    if (total) totalClause = total[0];
    if (per) perImageClause = per[0];
    // 当前调整总量/张数时重新分配，不把较早的每图数变成不可修改的硬锁。
    else if ((grouped || output || totalImages || total) && totalClause) perImageClause = "";
  }
  const executionPrompt = [input.prompt, countClause, totalClause, perImageClause].filter(Boolean).join("\n");
  const outputPlan = history.length && requestedImageCategories(input.prompt).length === 0
    ? planAssistantPreparationOutputs({ prompt: executionPrompt, selectorCount: input.selectorCount })
    : currentPlan;
  const sizePrompt = [...history, input.prompt].reverse().find(text => parsePromptSizeIntent(text)) ?? input.prompt;
  const sizeDecision = resolveOutputSizeFromPromptAndSelector({
    prompt: sizePrompt,
    selectorRatio: input.selectorRatio,
    resolvedSelectorRatio: input.resolvedSelectorRatio ?? resolveImageRatio(input.selectorRatio ?? "auto"),
    memorySources: input.memorySources,
  });
  return { outputPlan, sizeDecision };
}

/** 只估图片任务，不把尚未发生的意图路由算进去。独立分图逐笔取整、逐笔计输入图。 */
export function quoteAssistantImages(input: Parameters<typeof resolveAssistantConversationExecution>[0] & {
  model: string;
  referenceImageCount: number;
  isSameStyle: boolean;
  skill?: { capability?: string; context: string };
  userMemoryContext?: string;
}) {
  const model = getAiImageModelCreditPolicy(input.model)?.model;
  if (!model) return;
  let execution: ReturnType<typeof resolveAssistantConversationExecution>;
  try {
    execution = resolveAssistantConversationExecution(input);
  } catch {
    // 正在输入的分组/数量可能暂不合法，不能让悬停影响编辑。
    return;
  }
  const { outputPlan, sizeDecision } = execution;
  const editing = input.skill
    ? input.skill.capability === "image_edit" && input.referenceImageCount > 0
    : shouldEditAssistantReferences({
        prompt: input.prompt,
        referenceCount: input.referenceImageCount,
        count: outputPlan.count,
        isSameStyle: input.isSameStyle,
      });
  const prompt = buildAssistantImagePrompt({ userPrompt: input.prompt, historyMessages: input.historyMessages, imagePrompt: "" });
  const deliverable = editing ? undefined : resolveImageDeliverable({ model, prompt: [prompt, input.skill?.context].join("\n") });
  const requests = editing ? 1 : outputPlan.slots?.length ?? 1;
  const outputCount = editing || outputPlan.slots || deliverable ? 1 : outputPlan.count;
  const quote = quoteAiUsage({
    capability: editing ? "image_edit" : "text_to_image",
    model, outputCount, deliverable,
    // 编辑只向上游传比例，同款不传目标像素；均不能用本地合成尺寸升档。
    resolutionTier: editing || input.isSameStyle ? "1k" : resolveImageResolutionTier(sizeDecision.width, sizeDecision.height, model),
    referenceImageCount: input.referenceImageCount,
    userMemoryContext: input.userMemoryContext,
  });
  return { count: outputCount * requests, credits: quote.chargedCredits * requests, deliverable };
}

export function resolveAssistantPreparation(input: {
  projectId: string;
  requestId: string;
  prompt: string;
  selectorCount: number;
  selectorRatio: string;
  explicitImage: boolean;
  allowLocalIntent: boolean;
  memorySources?: Parameters<typeof resolveOutputSizeFromPromptAndSelector>[0]["memorySources"];
  historyMessages?: AssistantHistoryMessage[];
  displaySizeForRatio: (ratio: string) => { w: number; h: number };
}): AssistantPreparation | null {
  if (getExplicitReferenceSearchDecision(input.prompt)) return null;
  if (!input.explicitImage && !input.allowLocalIntent) return null;
  let execution: ReturnType<typeof resolveAssistantConversationExecution>;
  try {
    execution = resolveAssistantConversationExecution(input);
  } catch {
    // 正式提交路径负责报错；这里不制造一个错误张数的预览。
    return null;
  }
  const { outputPlan: outputs, sizeDecision: size } = execution;
  const intentPrompt = outputs.totalVariants
    ? input.prompt.split(/分(?:成|为)?|拆(?:成|为)?/)[0]
      .replace(/^(?:请)?(?:根据|参照|参考|基于)[^，,。.!！?？\n]{1,80}[，,]\s*/, "")
      .replace(/[，,\s]+$/, "")
      .replace(/方案/g, "图片")
    : input.prompt;
  // 使用已有解析器的本地回落判定，不调用异步路由或大模型。
  const localImage = detectVisualSpecInput(input.prompt)
    || looksLikeImagePreview(intentPrompt, input.historyMessages?.some(message => message.role === "user"));
  if (!input.explicitImage && !localImage) return null;
  const displaySize = input.displaySizeForRatio(size.ratio);
  // 精确像素可能不是白名单比例，展示仍须保持它的真实形状。
  const scale = size.width && size.height ? Math.max(displaySize.w, displaySize.h) / Math.max(size.width, size.height) : 0;
  return {
    projectId: input.projectId,
    requestId: input.requestId,
    count: outputs.count,
    size: scale ? { w: size.width! * scale, h: size.height! * scale } : displaySize,
  };
}

export const ASSISTANT_PREPARATION_EVENT = "canvas-assistant-preparation";

export type AssistantPreparation = {
  projectId: string;
  requestId: string;
  size: { w: number; h: number };
  count?: number;
  placement?: { x: number; y: number };
  inPlaceRepaintNodeId?: string;
};

export type AssistantPreparationEvent = AssistantPreparation & {
  active: boolean;
  takeover?: { generationId: string; offset: number; count: number };
};

// 只发送展示事件，不生成任务号、不持久化，也不接入后台恢复器。
export function beginAssistantPreparation(
  preparation: AssistantPreparation | null,
  signal: AbortSignal,
  emit: (event: AssistantPreparationEvent) => void
) {
  let active = preparation !== null && !signal.aborted;
  const finish = () => {
    if (!active) return;
    active = false;
    signal.removeEventListener("abort", finish);
    emit({ ...preparation!, active: false });
  };
  if (active) {
    signal.addEventListener("abort", finish, { once: true });
    emit({ ...preparation!, active: true });
  }
  return Object.assign(finish, {
    takeover(generationId: string, offset: number, count: number) {
      if (active) emit({ ...preparation!, active: true, takeover: { generationId, offset, count } });
    },
  });
}

// 只派生到渲染数组，不进入真实 nodes、撤销历史或存储协议。
export function updateAssistantPreparationNodes(
  nodes: Node[],
  event: AssistantPreparationEvent,
  projectId: string,
  center: { x: number; y: number }
): Node[] {
  if (event.projectId !== projectId) return nodes;
  const id = `assistant-preparation-${event.requestId}`;
  const owns = (node: Node) => node.data.assistantPreparation === true && (
    node.data.assistantPreparationRequestId === event.requestId || node.id === id
  );
  if (event.takeover) {
    const takeover = event.takeover;
    return nodes.map(node => owns(node) && Number(node.data.assistantPreparationIndex) >= takeover.offset
      && Number(node.data.assistantPreparationIndex) < takeover.offset + takeover.count
      ? { ...node, data: { ...node.data, assistantPreparationGenerationId: takeover.generationId,
        assistantPreparationGenerationIndex: Number(node.data.assistantPreparationIndex) - takeover.offset } }
      : node);
  }
  const remaining = nodes.filter(node => !owns(node));
  if (!event.active) return remaining;
  const origin = event.placement ?? { x: center.x - event.size.w / 2, y: center.y - event.size.h / 2 };
  return [...remaining, ...Array.from({ length: event.count ?? 1 }, (_, index) => ({
    id: index === 0 ? id : `${id}-${index}`,
    type: "asset",
    position: { x: origin.x + index * (event.size.w + 20), y: origin.y },
    zIndex: 10000,
    style: { width: event.size.w, height: event.size.h },
    selectable: false,
    draggable: false,
    connectable: false,
    data: {
      assistantPreparation: true,
      inPlaceRepaintNodeId: event.inPlaceRepaintNodeId,
      assistantPreparationProjectId: event.projectId,
      assistantPreparationRequestId: event.requestId,
      assistantPreparationIndex: index,
      assetId: "default",
      title: "正在理解需求",
      isGeneratingImage: true,
      processingTitle: "正在理解需求",
      processingSubtitle: "正在准备图片生成任务",
    },
  }))];
}

// 单次派生渲染中替换，不把预览标记或提前任务写入真实 nodes。
export function mergeAssistantPreparationNodes(actual: Node[], previews: Node[], projectId: string): Node[] {
  const visible = previews.filter(node => node.data.assistantPreparationProjectId === projectId);
  // 编辑预览只装饰原节点；绝不把它当新图插入，也不修改持久化数据。
  const targets = new Set(visible.map(node => node.data.inPlaceRepaintNodeId).filter(Boolean));
  const displayed = targets.size === 0 ? actual : actual.map(node => {
    if (node.type !== "asset" || !targets.has(node.id) || node.data.isGeneratingImage) return node;
    return { ...node, data: { ...node.data, isGeneratingImage: true, inPlaceRepainting: true,
      sourceBackgroundSrc: node.data.localSrc, processingTitle: "AI 局部重绘中", processingSubtitle: "正在理解修改要求" } };
  });
  return [...displayed, ...visible.filter(preview => !preview.data.inPlaceRepaintNodeId && !actual.some(node =>
    preview.data.assistantPreparationGenerationId !== undefined
    && preview.data.assistantPreparationGenerationId === node.data.generationId
    && preview.data.assistantPreparationGenerationIndex === node.data.generationIndex
  ))];
}
