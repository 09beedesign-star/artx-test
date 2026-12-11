const IMAGE_CONTENT_CAPABILITIES = new Set([
  "text_to_image", "image_edit", "image_expansion", "smart_background", "create-background",
]);

const VISUAL_PLANNING_OPERATIONS = new Set([
  "right-ai-assistant", "bottom-global-prompt-router", "home-prompt-canvas-router",
  "image-quick-edit-prompt", "quick-edit-reference-router",
  "right-skill-reference-router", "bottom-skill-reference-router",
]);

/** Visual requests already carry explicitly resolved references and relevant context.
 * Account memories are not a second source of scene/subject instructions.
 */
export function usesExplicitVisualContent(
  input: Record<string, unknown>,
  capability?: string,
): boolean {
  if (capability && IMAGE_CONTENT_CAPABILITIES.has(capability)) return true;
  if (typeof input.capability === "string" && IMAGE_CONTENT_CAPABILITIES.has(input.capability)) return true;
  return isVisualPlanningRequest(input);
}

/** 只识别已有结构化规划入口，不扩展到普通聊天或纯文本提示词优化。 */
export function isVisualPlanningRequest(input: Record<string, unknown>): boolean {
  return [input.intent, input.operation, input.module].some(value =>
    typeof value === "string" && VISUAL_PLANNING_OPERATIONS.has(value),
  );
}
