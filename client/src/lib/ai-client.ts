import { ART_X_TEST_API_BASE_URL, normalizeApiBaseUrl } from "./api-base-url";
import type { AiBillingErrorCode } from "./ai-credit-gate";
import { emitInsufficientCredits } from "./ai-credit-gate";
import { prepareImageTaskRequest, reportImageRequestFailure, type ImageTaskTracking } from "./image-task-tracking";

type ApiErrorResponse = {
  error?: string;
  message?: string;
  /** 仅服务端 402 计费拦截时才有，与 ai.ts 共用同一份契约。 */
  code?: AiBillingErrorCode;
  requiredCredits?: number;
  availableCredits?: number;
};

let backendApiBaseOverride: string | null = null;

export type AiCapability =
  | "chat"
  | "text_to_image"
  | "image_edit"
  | "image_expansion"
  | "background_removal"
  | "element_erasure"
  | "brand_kit_parse";

export type AiImage = {
  src: string;
  width: number;
  height: number;
};

export type BrandKit = {
  id: string;
  name: string;
  colors: string[];
  typography?: string;
  tone?: string;
  logoPrompt?: string;
  constraints?: string[];
  createdAt: string;
  updatedAt: string;
};

export type OrchestrateRequest = ImageTaskTracking & {
  intent?: string;
  capability?: AiCapability;
  operation?: string;
  prompt?: string;
  model?: string;
  ratio?: string;
  count?: number;
  imageSrc?: string;
  image_url?: string;
  image_base64?: string;
  images?: Array<{ src: string; title?: string }>;
  referencesEnabled?: boolean;
  deliverable?: "svg" | "gif";
  regionSelectEdit?: boolean;
  transparentBackground?: boolean;
  maskSrc?: string;
  mask_url?: string;
  mask_base64?: string;
  targetWidth?: number;
  targetHeight?: number;
  brandKitId?: string;
  skillId?: string;
  messages?: Array<{ role: "system" | "user" | "assistant"; content: string }>;
};

export type OrchestrateResponse = {
  type: "text" | "image";
  capability: AiCapability;
  model: string;
  text?: string;
  images?: AiImage[];
  image_base64?: string;
  route: string;
  skill?: string;
};

function getBackendApiBaseUrl() {
  if (backendApiBaseOverride) return backendApiBaseOverride;
  const configured = (
    import.meta.env.VITE_API_BASE_URL ||
    ""
  );
  const normalized = normalizeApiBaseUrl(configured);
  if (normalized) return normalized;
  if (typeof window !== "undefined" && window.location.hostname.endsWith("github.io")) {
    return ART_X_TEST_API_BASE_URL;
  }
  return "";
}

function getLocalApiFallbackEndpoint(endpoint: string) {
  if (typeof window === "undefined") return "";
  try {
    const current = new URL(endpoint, window.location.href);
    const isLoopback = current.hostname === "localhost"
      || current.hostname === "127.0.0.1"
      || current.hostname === "::1";
    if (!isLoopback) return "";
    return new URL(current.pathname + current.search, ART_X_TEST_API_BASE_URL).toString();
  } catch {
    return "";
  }
}

function isBackendConnectionError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error || "");
  return /non-JSON response|Failed to fetch|NetworkError|网页内容|后端地址未正确连接/i.test(message);
}

function getAuthToken() {
  if (typeof window === "undefined") return "";
  try {
    const raw = window.localStorage.getItem("artx-auth-session");
    const parsed = raw ? JSON.parse(raw) as { token?: string } : null;
    return parsed?.token || "";
  } catch {
    return "";
  }
}

function getAuthHeaders(): Record<string, string> {
  const token = getAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function readJsonResponse<T extends ApiErrorResponse>(response: Response, fallbackError: string): Promise<T> {
  const text = await response.text();
  const contentType = response.headers.get("content-type") || "";
  const isJson = contentType.includes("application/json") || text.trim().startsWith("{") || text.trim().startsWith("[");
  if (!isJson) {
    const snippet = text.trim().slice(0, 180).replace(/\s+/g, " ");
    throw new Error(`${fallbackError}: received non-JSON response from ${response.url || "API"}${snippet ? ` (${snippet})` : ""}`);
  }
  return JSON.parse(text) as T;
}

async function postJson<T extends ApiErrorResponse>(path: string, body: unknown, fallbackError: string, allowLocalFallback = true): Promise<T> {
  const endpoint = `${getBackendApiBaseUrl()}${path}`;
  const preparedBody = prepareImageTaskRequest(path, body as Record<string, unknown>);
  // 图片追踪封装仅对图片请求返回新对象；受理结果未知时不能跨后端重发。
  const isImageRequest = preparedBody !== body;
  body = preparedBody;
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...getAuthHeaders() },
      body: JSON.stringify(body),
    });
    const result = await readJsonResponse<T>(response, fallbackError);
    if (!response.ok) {
      /**
       * 402 必须在**抛错之前**派发，且只能在这里派发。
       *
       * ⚠️ 挪到外层 catch 会踩两个坑：一是 local fallback 重试会把同一个 402
       * 再放一遍（同一件事弹两次窗）；二是连不上后端时根本走不到这里，事件就丢了。
       */
      emitInsufficientCredits(result);
      throw new Error(result.error || result.message || fallbackError);
    }
    return result;
  } catch (error) {
    const fallbackEndpoint = allowLocalFallback && !isImageRequest ? getLocalApiFallbackEndpoint(endpoint) : "";
    if (fallbackEndpoint && fallbackEndpoint !== endpoint && isBackendConnectionError(error)) {
      backendApiBaseOverride = ART_X_TEST_API_BASE_URL;
      return postJson<T>(path, body, fallbackError, false);
    }
    reportImageRequestFailure(endpoint, body as Record<string, unknown>, error, getAuthHeaders());
    throw error;
  }
}

async function getJson<T extends ApiErrorResponse>(path: string, fallbackError: string, allowLocalFallback = true): Promise<T> {
  const endpoint = `${getBackendApiBaseUrl()}${path}`;
  try {
    const response = await fetch(endpoint, { headers: getAuthHeaders() });
    const result = await readJsonResponse<T>(response, fallbackError);
    if (!response.ok) {
      emitInsufficientCredits(result);
      throw new Error(result.error || result.message || fallbackError);
    }
    return result;
  } catch (error) {
    const fallbackEndpoint = allowLocalFallback ? getLocalApiFallbackEndpoint(endpoint) : "";
    if (fallbackEndpoint && fallbackEndpoint !== endpoint && isBackendConnectionError(error)) {
      backendApiBaseOverride = ART_X_TEST_API_BASE_URL;
      return getJson<T>(path, fallbackError, false);
    }
    throw error;
  }
}

export async function orchestrateAi(input: OrchestrateRequest) {
  return postJson<OrchestrateResponse & ApiErrorResponse>("/api/ai/orchestrate", input, "AI 编排失败");
}

export async function expandImage(input: OrchestrateRequest) {
  return postJson<{ images: AiImage[]; image_base64?: string; model?: string } & ApiErrorResponse>(
    "/api/images/expand",
    input,
    "AI 扩图失败",
  );
}

export async function listBrandKits() {
  const result = await getJson<{ kits?: BrandKit[] } & ApiErrorResponse>("/api/brand-kits", "品牌包读取失败");
  return { kits: result.kits || [] };
}

export async function saveBrandKit(input: Partial<BrandKit>) {
  return postJson<{ kit: BrandKit } & ApiErrorResponse>("/api/brand-kits", input, "品牌包保存失败");
}

export async function parseBrandKit(input: { imageSrc?: string; image_url?: string; image_base64?: string }) {
  return postJson<{ kit: BrandKit } & ApiErrorResponse>("/api/brand-kits/parse", input, "品牌包解析失败");
}
