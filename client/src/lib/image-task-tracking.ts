export type ImageTaskTracking = {
  taskId?: string;
  generationId?: string;
  parentTaskId?: string;
  source?: string;
};

const IMAGE_OPERATIONS = new Set([
  "text_to_image", "image_edit", "image_expansion", "background_removal",
  "element_erasure", "smart_background", "image_enhance", "image_erase", "watermark_removal", "element_background", "generate", "edit", "expand",
  "remove-background", "remove-watermark", "create-background", "enhance", "erase",
]);

export function prepareImageTaskRequest<T extends Record<string, unknown>>(path: string, body: T): T & ImageTaskTracking {
  const isImageRequest = /^\/api\/images\/(tasks|expand|enhance|remove-background|remove-watermark|create-background|erase)$/.test(path)
    || (path === "/api/ai/orchestrate" && [body.capability, body.intent, body.operation].some(value => IMAGE_OPERATIONS.has(String(value))));
  if (!isImageRequest) return body;
  const taskId = String(body.taskId || body.generationId || `image-${globalThis.crypto.randomUUID()}`);
  const source = String(body.source || (taskId.startsWith("ec-") ? "ecommerce" : taskId.startsWith("smart-") ? "smart-commerce" : "canvas"))
    + (body.source ? "" : `:${String(body.operation || body.capability || path.split("/").pop())}`);
  return { ...body, taskId, generationId: taskId, source };
}

export function reportImageRequestFailure(
  endpoint: string,
  body: Record<string, unknown>,
  error: unknown,
  headers: Record<string, string>,
) {
  if (!body.taskId || !body.generationId || !headers.Authorization || (error as { name?: string })?.name === "AbortError") return;
  const base = endpoint.slice(0, endpoint.indexOf("/api/"));
  try {
    void fetch(`${base}/api/ai/task-events`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({
        taskId: body.taskId,
        generationId: body.generationId || body.taskId,
        parentTaskId: body.parentTaskId,
        source: body.source,
        event: "request_failed",
        phase: "request_failed",
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        model: body.model,
        capability: body.capability,
        operation: body.operation,
      }),
      signal: AbortSignal.timeout(5000),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // 上报不可覆盖原请求错误，也不可触发新的生成请求。
  }
}
