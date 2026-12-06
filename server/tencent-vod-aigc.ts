/**
 * Tencent Cloud VOD AIGC Service Client
 * Supports image generation using various AI models (GEM, OG, MJ, Kling, etc.)
 * Documentation: https://cloud.tencent.com/document/product/266/126240
 */
import crypto from "crypto";
import axios from "axios";
import { assertAiTaskTracePersistence, beginProviderSubmission, finishProviderSubmission, getProviderSubmissionCorrelation, recordProviderTrace } from "./ai-task-context";

import { DEFAULT_AUTO_RATIO } from "../shared/image-ratios";

const VOD_AIGC_ENDPOINT = "https://vod.tencentcloudapi.com";
const SERVICE = "vod";
const VERSION = "2018-07-17";
const ALGORITHM = "TC3-HMAC-SHA256";

type VodAigcConfig = {
  secretId: string;
  secretKey: string;
  subAppId: number;
};

type ImageOutputConfig = {
  StorageMode?: "Temporary" | "Permanent";
  Resolution?: "1K" | "2K" | "4K";
  AspectRatio?: string;
  OutputImageCount?: number;
  OutputFormat?: "png" | "jpeg";
  MediaName?: string;
  PersonGeneration?: "AllowAdult" | "Disallowed";
  InputComplianceCheck?: "Enabled" | "Disabled";
  OutputComplianceCheck?: "Enabled" | "Disabled";
};

type FileInfo = {
  Type: "File" | "Url" | "Base64";
  Url?: string;
  FileId?: string;
  Base64?: string;
  Category?: "Image" | "Video" | "Audio";
  ReferenceType?: string;
  ObjectId?: string;
  Usage?: "FirstFrame" | "Reference" | "LastFrame";
};

type CreateImageTaskRequest = {
  SubAppId: number;
  ModelName: string;
  ModelVersion: string;
  Prompt: string;
  FileInfos?: FileInfo[];
  OutputConfig?: ImageOutputConfig;
  SceneType?: string;
  ExtInfo?: string;
  EnhancePrompt?: "Enabled" | "Disabled";
  NegativePrompt?: string;
  SessionId?: string;
  SessionContext?: string;
};

type CreateImageTaskResponse = {
  Response: {
    TaskId: string;
    RequestId: string;
  };
};

type TaskDetail = {
  Response: {
    TaskId: string;
    Status: string;
    TaskType: string;
    CreateTime: string;
    BeginProcessTime: string;
    FinishTime: string;
    AigcImageTask?: {
      Status: string;
      ErrCode: number;
      Message: string;
      Progress: number;
      Input: Record<string, unknown>;
      Output?: {
        FileInfos: Array<{
          FileId: string;
          FileUrl: string;
          FileType: string;
          StorageMode: string;
          ExpireTime: string;
          MetaData?: {
            Width: number;
            Height: number;
            Size: number;
            Container: string;
          };
        }>;
      };
    };
    RequestId: string;
  };
};

function getConfig(): VodAigcConfig {
  const secretId = process.env.TENCENT_VOD_SID;
  const secretKey = process.env.TENCENT_VOD_SKEY;
  const subAppId = parseInt(process.env.TENCENT_VOD_SUB_APP_ID || "0", 10);

  if (!secretId || !secretKey) {
    throw new Error("Missing TENCENT_VOD_SID or TENCENT_VOD_SKEY environment variables");
  }
  if (!subAppId) {
    throw new Error("Missing TENCENT_VOD_SUB_APP_ID environment variable");
  }

  return { secretId, secretKey, subAppId };
}

function sha256(message: string): string {
  return crypto.createHash("sha256").update(message, "utf8").digest("hex");
}

function hmacSha256(key: Buffer | string, message: string): Buffer {
  return crypto.createHmac("sha256", key).update(message, "utf8").digest();
}

function getSignature(
  secretId: string,
  secretKey: string,
  timestamp: number,
  payload: string,
  action: string,
): { authorization: string; timestamp: number } {
  const date = new Date(timestamp * 1000);
  const dateStr = date.toISOString().split("T")[0];

  // Step 1: Build canonical request
  const httpRequestMethod = "POST";
  const canonicalUri = "/";
  const canonicalQueryString = "";
  const canonicalHeaders = `content-type:application/json\nhost:vod.tencentcloudapi.com\nx-tc-action:${action.toLowerCase()}\n`;
  const signedHeaders = "content-type;host;x-tc-action";
  const hashedRequestPayload = sha256(payload);
  const canonicalRequest = `${httpRequestMethod}\n${canonicalUri}\n${canonicalQueryString}\n${canonicalHeaders}\n${signedHeaders}\n${hashedRequestPayload}`;

  // Step 2: Build string to sign
  const credentialScope = `${dateStr}/${SERVICE}/tc3_request`;
  const hashedCanonicalRequest = sha256(canonicalRequest);
  const stringToSign = `${ALGORITHM}\n${timestamp}\n${credentialScope}\n${hashedCanonicalRequest}`;

  // Step 3: Calculate signature
  const secretDate = hmacSha256(`TC3${secretKey}`, dateStr);
  const secretService = hmacSha256(secretDate, SERVICE);
  const secretSigning = hmacSha256(secretService, "tc3_request");
  const signature = crypto.createHmac("sha256", secretSigning).update(stringToSign, "utf8").digest("hex");

  // Step 4: Build authorization
  const authorization = `${ALGORITHM} Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return { authorization, timestamp };
}

async function callVodApi<T>(action: string, payload: Record<string, unknown>): Promise<T> {
  const config = getConfig();
  const submission = action === "CreateAigcImageTask"
    ? await beginProviderSubmission("tencent-vod", action)
    : undefined;
  // unknown attempt 已持久化后才构造发送内容；丢创建响应时凭完成事件关联原 attempt。
  const correlation = submission ? getProviderSubmissionCorrelation(submission) : undefined;
  const wirePayload = correlation ? {
    ...payload,
    SessionContext: correlation,
    // UUID 最长36字符，位于官方50字符限制内。同一attempt绝不主动重建付费请求。
    SessionId: submission!.attemptId,
  } : payload;
  const timestamp = Math.floor(Date.now() / 1000);
  const payloadStr = JSON.stringify(wirePayload);
  const { authorization } = getSignature(config.secretId, config.secretKey, timestamp, payloadStr, action);
  const capture = async (data: unknown, headers?: Record<string, unknown>) => {
    const body = (data as { Response?: { TaskId?: string; RequestId?: string; Error?: { Code?: string } } } | undefined)?.Response;
    await recordProviderTrace({
      provider: "tencent-vod",
      phase: action,
      providerTaskId: body?.TaskId,
      providerRequestId: body?.RequestId || (headers?.["x-tc-requestid"] as string | undefined),
    });
    if (submission && typeof body?.TaskId === "string" && body.TaskId.trim()) {
      await finishProviderSubmission(submission, "accepted", body.TaskId);
    } else if (submission && body?.Error?.Code) {
      await finishProviderSubmission(submission, "rejected");
    }
  };

  try {
    const response = await axios.post<T>(VOD_AIGC_ENDPOINT, payloadStr, {
      headers: {
        "Content-Type": "application/json",
        Authorization: authorization,
        "X-TC-Action": action,
        "X-TC-Version": VERSION,
        "X-TC-Timestamp": timestamp.toString(),
        "X-TC-Region": "ap-guangzhou",
      },
      timeout: 30000,
    });
    // 创建响应到达即记录，不等轮询、下载或落图成功。
    await capture(response.data, response.headers);
    return response.data;
  } catch (error) {
    const response = (error as { response?: { data?: unknown; headers?: Record<string, unknown> } } | null)?.response;
    // 错误响应也可能携带真实编号；先捕获证据，再执行失败屏障。
    // 已失败的写队列仍会独立保存新证据，但绝不允许继续业务或创建。
    try {
      await capture(response?.data, response?.headers);
    } catch {}
    await assertAiTaskTracePersistence(error);
    throw error;
  }
}

/** 不进入用户任务 AsyncLocalStorage，不把后台消费请求号串到正在生成的任务。 */
export async function callVodControlApi<T>(action: string, payload: Record<string, unknown>): Promise<T> {
  if (!["DescribeEventConfig", "PullEvents", "ConfirmEvents", "DescribeTaskDetail", "DescribeTasks"].includes(action)) {
    throw new Error("VOD control action is not allowed");
  }
  const config = getConfig();
  const timestamp = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ ...payload, SubAppId: config.subAppId });
  const { authorization } = getSignature(config.secretId, config.secretKey, timestamp, body, action);
  const response = await axios.post<T>(VOD_AIGC_ENDPOINT, body, {
    headers: {
      "Content-Type": "application/json", Authorization: authorization,
      "X-TC-Action": action, "X-TC-Version": VERSION, "X-TC-Timestamp": String(timestamp),
      "X-TC-Region": "ap-guangzhou",
    },
    timeout: action === "PullEvents" ? 10000 : 15000,
  });
  const result = (response.data as { Response?: { Error?: { Code?: string; Message?: string }; RequestId?: string } })?.Response;
  if (result?.Error) {
    // 腾讯用此精确业务错误表示拉取队列为空；其他接口和错误仍须失败关闭。
    if (action === "PullEvents" && result.Error.Code === "ResourceNotFound" && result.Error.Message === "no event") {
      return { Response: { EventSet: [], RequestId: result.RequestId } } as T;
    }
    // 不记录签名、请求体或上游原始消息，以免控制接口日志泄漏信息。
    throw new Error(`VOD control request failed: ${action}`);
  }
  return response.data;
}

export type VodImageGenerationInput = {
  prompt: string;
  model?: string;
  modelVersion?: string;
  aspectRatio?: string;
  resolution?: "1K" | "2K" | "4K";
  count?: number;
  imageUrl?: string;
  imageUrls?: string[];
  maskDataUrl?: string;
  enhancePrompt?: boolean;
  negativePrompt?: string;
  storageMode?: "Temporary" | "Permanent";
  outputFormat?: "png" | "jpeg";
  /**
   * 特殊交付物（仅 image2.6 / og26-* 支持）：svg = 矢量化导出，gif = 9 帧动图。
   * 不走 OutputConfig.OutputFormat（那里只认 png/jpeg），而是走 ExtInfo.AdditionalParameters。
   */
  deliverable?: VodImageDeliverable;
};

export type VodImageDeliverable = "svg" | "gif";

/** 只有 image2.6（站点 id `og26-*`）支持 svg / gif 交付物。 */
export function isVodDeliverableCapableModel(model?: string): boolean {
  return /^(vod-)?og26-/i.test(String(model || "").trim());
}

/**
 * GIF 尺寸：腾讯侧像素预算有上限，1024x1024 实测 ErrCode 70000，≤768 边长可过。
 * 已实测通过的三档：512x512 / 768x512 / 512x768（2026-10 生产机探针）。
 * 只用这三档，不自己算任意尺寸 —— 未实测的尺寸可能同样撞预算。
 */
export function resolveVodGifSize(aspectRatio?: string): string {
  const normalized = String(aspectRatio || "").replace("x", ":").trim();
  const [w, h] = normalized.split(":").map((part) => Number(part));
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return "512x512";
  const ratio = w / h;
  if (ratio > 1.1) return "768x512";
  if (ratio < 0.9) return "512x768";
  return "512x512";
}

/**
 * 构造 image2.6 交付物的 ExtInfo（双层 JSON 字符串，实测格式）：
 *   ExtInfo = JSON.stringify({ AdditionalParameters: JSON.stringify({...}) })
 * - svg：必须带 svg.model（缺了腾讯报参数错），gpt-5 实测输出真 <path> 矢量。
 * - gif：固定 9 帧 × 200ms 循环，帧参数会被忽略，只有 size 生效。
 * ⚠️ 未知 output_format 腾讯会静默接受并照常出 png —— 所以只认这两个值。
 */
export function buildVodDeliverableExtInfo(deliverable: VodImageDeliverable, aspectRatio?: string): string {
  const params = deliverable === "svg"
    ? { output_format: "svg", svg: { model: "gpt-5" } }
    : { output_format: "gif", size: resolveVodGifSize(aspectRatio) };
  return JSON.stringify({ AdditionalParameters: JSON.stringify(params) });
}

export type VodImageGenerationResult = {
  images: Array<{ src: string; width: number; height: number }>;
  taskId: string;
  model: string;
};

/**
 * Kling 扩图（外延生成）输入。
 *
 * 四个方向的比例都是**相对原图边长的倍数**，不是像素、也不是目标画布占比：
 *   up/down 基于原图高度，left/right 基于原图宽度。
 *   例：原图高 480，up=0.2 → 顶部向外扩 480 × 0.2 = 96 像素。
 */
export type VodImageExpandInput = {
  imageUrl: string;
  prompt?: string;
  up?: number;
  down?: number;
  left?: number;
  right?: number;
  resolution?: "1K" | "2K" | "4K";
  storageMode?: "Temporary" | "Permanent";
  seed?: number;
};

/** 扩图比例上限。腾讯侧约束：单边 [0,2]，且新图总面积 ≤ 原图 3 倍。 */
export const VOD_EXPAND_RATIO_MAX = 2;
export const VOD_EXPAND_AREA_MULTIPLIER_MAX = 3;

function clampExpansionRatio(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(VOD_EXPAND_RATIO_MAX, value);
}

/**
 * 把四向比例收敛到腾讯的面积约束内。
 *
 * 面积倍数 = (1 + left + right) × (1 + up + down)，超过 3 倍会被上游拒绝。
 * 这里按**等比缩小四个方向**的方式回退，而不是直接报错——扩图是用户点一下就触发的
 * 交互，报错体验差；等比缩小能保持用户期望的扩展方向与相对比例。
 *
 * 导出供测试直接验证，避免只能通过打真实接口才能覆盖这段逻辑。
 */
export function __testClampExpansionToAreaLimit(input: {
  up?: number;
  down?: number;
  left?: number;
  right?: number;
}): { up: number; down: number; left: number; right: number } {
  let up = clampExpansionRatio(input.up);
  let down = clampExpansionRatio(input.down);
  let left = clampExpansionRatio(input.left);
  let right = clampExpansionRatio(input.right);

  const area = (1 + left + right) * (1 + up + down);
  if (area <= VOD_EXPAND_AREA_MULTIPLIER_MAX) {
    return { up, down, left, right };
  }

  // 二分找一个统一缩放因子 k，使面积刚好落在上限内。
  // 直接解析求解要处理二次方程的边界情况，二分 40 次精度已远超需要且不会写错。
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    const a = (1 + (left + right) * mid) * (1 + (up + down) * mid);
    if (a > VOD_EXPAND_AREA_MULTIPLIER_MAX) hi = mid;
    else lo = mid;
  }
  return { up: up * lo, down: down * lo, left: left * lo, right: right * lo };
}

/**
 * 创建 Kling 扩图任务。
 *
 * ⚠️ 两个实测结论，文档里没有明说，改动前务必先看：
 * 1. `SceneType: "image_expand"` 时 `ModelVersion` **必须是 "scene"**。
 *    传 "3.0" 会被拒：`ModelVersion must be scene when SceneType is image_expand`。
 * 2. 扩图比例走 `ExtInfo`，且是**双层 JSON 字符串**：
 *    ExtInfo = JSON.stringify({ AdditionalParameters: JSON.stringify({...}) })
 *    少一层会被当成普通字段忽略，扩图静默退化成原样重绘。
 *
 * 输出尺寸实测：宽高比严格等于扩图比例算出的比例（原图 640x480 右扩 0.5 →
 * 输出 1664x832，比值 2.0000 与预期完全一致），只是整体缩放到目标分辨率档位。
 * 因此调用方按目标宽高等比缩放即可，不会变形。
 */
export async function createVodImageExpandTask(input: VodImageExpandInput): Promise<{ taskId: string }> {
  const config = getConfig();
  const ratios = __testClampExpansionToAreaLimit(input);

  if (ratios.up === 0 && ratios.down === 0 && ratios.left === 0 && ratios.right === 0) {
    throw new Error("扩图需要至少一个方向的扩展比例大于 0");
  }

  const toFileInfo = (url: string): FileInfo => {
    if (url.startsWith("data:")) {
      const commaIndex = url.indexOf(",");
      return { Type: "Base64", Base64: commaIndex >= 0 ? url.slice(commaIndex + 1) : url };
    }
    return { Type: "Url", Url: url };
  };

  // 扩图同样把原图以 base64 塞进请求体，2K 图一张就可能越过 10MB 上限 ——
  // 与 createVodImageTask 走同一个收口，避免只修一个出口。
  const expandFileInfos = await shrinkFileInfosToLimit([toFileInfo(input.imageUrl)]);

  const payload: CreateImageTaskRequest = {
    SubAppId: config.subAppId,
    ModelName: "Kling",
    ModelVersion: "scene",
    SceneType: "image_expand",
    Prompt: input.prompt || "",
    FileInfos: expandFileInfos,
    ExtInfo: JSON.stringify({
      AdditionalParameters: JSON.stringify({
        up_expansion_ratio: ratios.up,
        down_expansion_ratio: ratios.down,
        left_expansion_ratio: ratios.left,
        right_expansion_ratio: ratios.right,
      }),
    }),
    OutputConfig: {
      StorageMode: input.storageMode || "Temporary",
      Resolution: input.resolution || "1K",
    },
  };

  console.log("[vod-aigc] create expand task", JSON.stringify({
    ratios,
    resolution: payload.OutputConfig?.Resolution,
    promptLength: (input.prompt || "").length,
  }));

  const result = await callVodApi<CreateImageTaskResponse>(
    "CreateAigcImageTask",
    payload as unknown as Record<string, unknown>,
  );

  if (!result.Response?.TaskId) {
    throw new Error(`Failed to create VOD Kling expand task: ${JSON.stringify(result)}`);
  }

  return { taskId: result.Response.TaskId };
}

const MODEL_VERSION_MAP: Record<string, string> = {
  gem: "3.1",
  "gem-lite": "3.1-lite",
  "gem-3.1-lite": "3.1-lite",
  /**
   * nano banana 2.1（2026-10-11 接入）—— 腾讯侧 ModelName=**GG**、ModelVersion=**3.6**。
   * 注意 ModelName 是 GG 不是 GEM：resolveModelName 的 "gg" 分支必须排在默认 GEM 兜底之前，
   * 否则会静默发成 GEM/3.6。实测（生产机 scripts/probe-vod-gg36.mjs）：
   * 1K 21:9 → 1584×672，37s 出图，中文/英文字形正确。
   * 能力：文生图 + 图生图（最多 14 张参考图，其中最多 4 张角色图）；1K/2K/4K；
   * 宽高比 1:1 9:16 16:9 3:4 4:3 2:3 3:2 5:4 4:5 21:9。
   */
  gg36: "3.6",
  og: "image2_medium",
  "og-image2-low": "image2_low",
  "og-image2-medium": "image2_medium",
  "og-image2-high": "image2_high",
  /**
   * OG image2.5 —— 站点新的默认出图模型（2026-09-11 接入）。
   *
   * 版本串必须带系列名（sunburst / flare），这是实测结论：
   * `image2.5_medium` / `image2_5_medium` / `2.5_medium` 全部被腾讯拒为
   * `InvalidParameterValue: ModelVersion ... is invalid for ModelName OG`，
   * 只有 `image2.5_{sunburst|flare}_{low|medium|high}` 这 6 个能建任务。
   * 两系价格完全相同（medium @1K = 0.078 元，比 image2_medium 的 0.398 便宜 5.1 倍）。
   *
   * 站点 id 用 `og25-` 而不是 `og-image2.5-`：id 里带小数点会在
   * 正则、CSS 选择器、URL 片段里反复要转义，得不偿失。
   */
  "og25-sunburst-low": "image2.5_sunburst_low",
  "og25-sunburst-medium": "image2.5_sunburst_medium",
  "og25-sunburst-high": "image2.5_sunburst_high",
  "og25-flare-low": "image2.5_flare_low",
  "og25-flare-medium": "image2.5_flare_medium",
  "og25-flare-high": "image2.5_flare_high",
  /**
   * OG image2.6（2026-10 接入）—— 版本串规则与 2.5 相同，必须 `image2.6_{sunburst|flare}_{low|medium|high}`。
   * 独有能力：经 ExtInfo.AdditionalParameters 输出 SVG 矢量 / GIF 动图（见 buildVodDeliverableExtInfo）。
   * 实测：SVG 1024×1024 约 7KB、真 <path>；GIF 768×512 / 512×768 / 512×512，9 帧 200ms 循环。
   */
  "og26-sunburst-low": "image2.6_sunburst_low",
  "og26-sunburst-medium": "image2.6_sunburst_medium",
  "og26-sunburst-high": "image2.6_sunburst_high",
  "og26-flare-low": "image2.6_flare_low",
  "og26-flare-medium": "image2.6_flare_medium",
  "og26-flare-high": "image2.6_flare_high",
  mj: "v8.2",
  "mj-v7": "v7",
  "mj-niji": "niji_7",
  kling: "3.0-Omni",
  "kling-3.0": "3.0",
  // 混元（Hunyuan）已于 2026-09-11 按用户要求整体下线：
  // 注册表里的 vod-hunyuan、isVodModelId 裸名单、normalizeImageModelId 别名均已移除，
  // 这里的版本映射同步删掉，避免留下「看起来还支持」的误导。
  si: "5.0-pro",
  "si-5.0-lite": "5.0-lite",
  qwen: "0925",
  jimeng: "4.0",
};

/**
 * 各 ModelName 的参考图上限（不含蒙版）。超限时腾讯整单拒绝，所以在客户端层截断。
 * GG 3.6：最多 14 张（其中最多 4 张角色图）。
 */
const VOD_MODEL_REFERENCE_LIMITS: Record<string, number> = {
  GG: 14,
};

/** 仅供测试。 */
export const __testResolveModelAndVersion = (model?: string, version?: string) =>
  resolveModelAndVersion(model, version);

function resolveModelAndVersion(model?: string, version?: string): { modelName: string; modelVersion: string } {
  // 项目内部模型 id 带 "vod-" 前缀（如 vod-og / vod-gem），而 VOD 接口只认去掉前缀后的
  // 模型族名（og / gem / mj ...）。前缀不剥离会导致所有 vod-* 都匹配不上、
  // 全部落到 resolveModelName 的默认分支返回 GEM，模型选择形同虚设。
  const modelKey = (model || "gem").toLowerCase().replace(/^vod-/, "");

  if (version) {
    return { modelName: resolveModelName(modelKey), modelVersion: version };
  }

  const mapped = MODEL_VERSION_MAP[modelKey];
  if (mapped) {
    const parts = mapped.split("|");
    return { modelName: resolveModelName(modelKey), modelVersion: parts[0] };
  }

  return { modelName: resolveModelName(modelKey), modelVersion: "3.1" };
}

function resolveModelName(model: string): string {
  const lower = model.toLowerCase();
  // nano banana 2.1 走 ModelName=GG（不是 GEM），见 MODEL_VERSION_MAP.gg36。
  if (lower.startsWith("gg")) return "GG";
  if (lower.startsWith("gem")) return "GEM";
  if (lower.startsWith("og")) return "OG";
  if (lower.startsWith("mj")) return "MJ";
  if (lower.startsWith("kling")) return "Kling";
  // hunyuan 分支已随混元下线一并移除（2026-09-11）。
  if (lower.startsWith("si")) return "SI";
  if (lower.startsWith("qwen")) return "Qwen";
  if (lower.startsWith("jimeng")) return "Jimeng";
  if (lower.startsWith("vidu")) return "Vidu";
  return "GEM";
}

/**
 * 【2026-09-13】auto / 缺省 / 脏值一律回落 DEFAULT_AUTO_RATIO（9:16），不再回落 1:1。
 *
 * ⚠️ 这里是最后一道防线：前端本应已把 auto 解析掉，但白名单原本不含 "auto"，
 * 一旦漏过来会**静默**变成 1:1 方图，全程零报错、日志里也看不出异常。
 * 保持与前端 resolveImageRatio 同一个默认值，避免两端不一致。
 */
function resolveAspectRatio(ratio?: string): string {
  if (!ratio) return DEFAULT_AUTO_RATIO;
  const normalized = ratio.replace("x", ":").trim().toLowerCase();
  if (!normalized || normalized === "auto") return DEFAULT_AUTO_RATIO;
  const validRatios = ["1:1", "16:9", "9:16", "3:2", "2:3", "3:4", "4:3", "4:5", "5:4", "21:9", "9:21"];
  if (validRatios.includes(normalized)) return normalized;
  return DEFAULT_AUTO_RATIO;
}

/**
 * 腾讯云 VOD 对整个请求体有 10MB 硬上限（错误码 RequestSizeLimitExceeded）。
 * 原图 + 蒙版都以 base64 内联时，2K 图（2048x1152）实测请求体约 19.8MB，**必然失败**。
 *
 * ⚠️ 这里必须收口在 VOD 客户端层：上游调用方有多个出口（AI 叠字 / 擦字 / 普通图生图），
 * 只在某一条链路上降采样，其余出口照样会挂，且报错在上游看不出是尺寸问题。
 *
 * ⚠️⚠️ 蒙版必须保持 PNG + alpha（OG 系列用 alpha<=127 判编辑区，转 JPEG 会整份失效），
 * 且蒙版与原图必须**同一个缩放比例**，否则编辑区会整体错位——零报错。
 */
const VOD_REQUEST_MAX_BYTES = 10 * 1024 * 1024;
/** 留出 Prompt / 签名 / JSON 结构的余量，实际压到 8.5MB 以内 */
const VOD_PAYLOAD_TARGET_BYTES = 8.5 * 1024 * 1024;

function measureBase64Bytes(list: FileInfo[]): number {
  return list.reduce((sum, f) => sum + (f.Base64?.length ?? 0), 0);
}

async function shrinkFileInfosToLimit(list: FileInfo[]): Promise<FileInfo[]> {
  let current = measureBase64Bytes(list);
  if (current <= VOD_PAYLOAD_TARGET_BYTES) return list;

  const sharp = (await import("sharp")).default;
  let working = list;

  // 最多 4 轮：每轮按实测超出比例等比缩小，直到达标
  for (let attempt = 0; attempt < 4 && current > VOD_PAYLOAD_TARGET_BYTES; attempt++) {
    const scale = Math.sqrt(VOD_PAYLOAD_TARGET_BYTES / current) * 0.92;
    const next: FileInfo[] = [];
    for (const file of working) {
      if (!file.Base64) {
        next.push(file);
        continue;
      }
      const buffer = Buffer.from(file.Base64, "base64");
      const meta = await sharp(buffer, { limitInputPixels: false }).metadata();
      const w = Math.max(1, Math.round((meta.width || 1) * scale));
      const h = Math.max(1, Math.round((meta.height || 1) * scale));
      const isMask = file.ReferenceType === "mask";
      const pipeline = sharp(buffer, { limitInputPixels: false }).resize(w, h, {
        fit: "fill",
        // 蒙版用最近邻，避免插值把 alpha 糊成中间值导致编辑区边界漂移
        kernel: isMask ? "nearest" : "lanczos3",
      });
      const output = isMask
        ? await pipeline.png({ compressionLevel: 9 }).toBuffer()
        : await pipeline.jpeg({ quality: 88, mozjpeg: true }).toBuffer();
      next.push({ ...file, Base64: output.toString("base64") });
    }
    working = next;
    current = measureBase64Bytes(working);
  }

  // 兜底：等比循环没收敛（极端长宽比 / 蒙版 PNG 压不动）时，按最长边硬封顶再压一次。
  // 不加这一步的话，超限载荷会被原样发出去，用户只看到上游那句 RequestSizeLimit。
  if (current > VOD_PAYLOAD_TARGET_BYTES) {
    const HARD_MAX_EDGE = 1024;
    const next: FileInfo[] = [];
    for (const file of working) {
      if (!file.Base64) {
        next.push(file);
        continue;
      }
      const buffer = Buffer.from(file.Base64, "base64");
      const isMask = file.ReferenceType === "mask";
      const output = await sharp(buffer, { limitInputPixels: false })
        .resize(HARD_MAX_EDGE, HARD_MAX_EDGE, {
          fit: "inside",
          withoutEnlargement: true,
          kernel: isMask ? "nearest" : "lanczos3",
        })
        [isMask ? "png" : "jpeg"](isMask ? { compressionLevel: 9 } : { quality: 80, mozjpeg: true })
        .toBuffer();
      next.push({ ...file, Base64: output.toString("base64") });
    }
    working = next;
    current = measureBase64Bytes(working);
    console.log(`[vod-aigc] 请求体硬封顶到最长边 ${HARD_MAX_EDGE}px -> ${(current / 1048576).toFixed(1)}MB`);
  }

  console.log(
    `[vod-aigc] 请求体降采样: ${(measureBase64Bytes(list) / 1048576).toFixed(1)}MB -> ${(current / 1048576).toFixed(1)}MB（上限 ${VOD_REQUEST_MAX_BYTES / 1048576}MB）`,
  );

  // 仍然超限：显式失败，给出可读原因，而不是把注定被拒的载荷发给上游。
  if (current > VOD_REQUEST_MAX_BYTES) {
    throw new Error(
      `VOD 请求体降采样后仍为 ${(current / 1048576).toFixed(1)}MB，超过上限 ` +
        `${VOD_REQUEST_MAX_BYTES / 1048576}MB。请减少参考图数量或降低分辨率后重试。`,
    );
  }
  return working;
}

/** 仅供测试：暴露降采样收口逻辑（两个 CreateAigcImageTask 出口都走它）。 */
export const __testShrinkFileInfosToLimit = shrinkFileInfosToLimit;
/** 仅供测试：暴露上限常量，避免测试里写死魔数与实现漂移。 */
export const __testVodRequestLimits = {
  maxBytes: VOD_REQUEST_MAX_BYTES,
  targetBytes: VOD_PAYLOAD_TARGET_BYTES,
};

export async function createVodImageTask(input: VodImageGenerationInput): Promise<{ taskId: string }> {
  const config = getConfig();
  const { modelName, modelVersion } = resolveModelAndVersion(input.model, input.modelVersion);
  console.log("[vod-aigc] create task", JSON.stringify({
    requestedModel: input.model,
    modelName,
    modelVersion,
    referenceCount: input.imageUrls?.length ?? (input.imageUrl ? 1 : 0),
    hasMask: Boolean(input.maskDataUrl),
    enhancePrompt: input.enhancePrompt ? "Enabled" : "Disabled",
  }));

  const toFileInfo = (url: string, usage?: "Reference"): FileInfo => {
    if (url.startsWith("data:")) {
      const commaIndex = url.indexOf(",");
      const base64 = commaIndex >= 0 ? url.slice(commaIndex + 1) : url;
      return { Type: "Base64", Base64: base64, ...(usage ? { Usage: usage } : {}) };
    }
    return { Type: "Url", Url: url, ...(usage ? { Usage: usage } : {}) };
  };

  const fileInfos: FileInfo[] | undefined = (() => {
    if (!input.imageUrl && !input.imageUrls?.length) return undefined;
    const refLimit = VOD_MODEL_REFERENCE_LIMITS[modelName];
    const urls = input.imageUrl ? [input.imageUrl] : input.imageUrls || [];
    if (refLimit && urls.length > refLimit) {
      console.log(`[vod-aigc] ${modelName} 参考图 ${urls.length} 张超过上限 ${refLimit}，截取前 ${refLimit} 张`);
    }
    const list: FileInfo[] = (refLimit ? urls.slice(0, refLimit) : urls).map((url) => toFileInfo(url));
    // OG（GPT-Image2）系列支持蒙版编辑：白色区域=待替换/编辑区域。
    // 参考 https://cloud.tencent.com/document/product/266/126240
    // 注意：mask 参考图不能带 Usage 字段，只需 ReferenceType:"mask"。
    if (input.maskDataUrl) {
      list.push({ ...toFileInfo(input.maskDataUrl), ReferenceType: "mask" });
    }
    return list;
  })();

  const sizedFileInfos = fileInfos ? await shrinkFileInfosToLimit(fileInfos) : undefined;

  const payload: CreateImageTaskRequest = {
    SubAppId: config.subAppId,
    ModelName: modelName,
    ModelVersion: modelVersion,
    Prompt: input.prompt,
    FileInfos: sizedFileInfos,
    OutputConfig: {
      StorageMode: input.storageMode || "Temporary",
      Resolution: input.resolution || "1K",
      AspectRatio: resolveAspectRatio(input.aspectRatio),
      OutputImageCount: input.count || 1,
      OutputFormat: input.outputFormat,
    },
    EnhancePrompt: input.enhancePrompt ? "Enabled" : "Disabled",
  };

  if (input.negativePrompt) {
    payload.NegativePrompt = input.negativePrompt;
  }

  if (input.deliverable) {
    // 非 image2.6 传了交付物 → 显式报错，而不是静默出一张 png 冒充 svg/gif。
    if (!isVodDeliverableCapableModel(input.model)) {
      throw new Error(`当前模型不支持 ${input.deliverable.toUpperCase()} 输出，请切换到 image2.6`);
    }
    payload.ExtInfo = buildVodDeliverableExtInfo(input.deliverable, payload.OutputConfig?.AspectRatio);
    // GIF/SVG 尺寸由 AdditionalParameters 决定，强制 1K 避免高分辨率挤爆像素预算。
    if (payload.OutputConfig) {
      payload.OutputConfig.Resolution = "1K";
      payload.OutputConfig.OutputImageCount = 1;
      delete payload.OutputConfig.OutputFormat;
    }
  }

  const result = await callVodApi<CreateImageTaskResponse>("CreateAigcImageTask", payload as unknown as Record<string, unknown>);

  if (!result.Response?.TaskId) {
    throw new Error(`Failed to create VOD AIGC image task: ${JSON.stringify(result)}`);
  }

  const taskId = result.Response.TaskId;
  console.log("[vod-aigc] task created, taskId:", taskId);

  return { taskId };
}

export async function getVodTaskDetail(taskId: string): Promise<TaskDetail> {
  const config = getConfig();

  const payload = {
    TaskId: taskId,
    SubAppId: config.subAppId,
  };

  return callVodApi<TaskDetail>("DescribeTaskDetail", payload);
}

export type VodPollResult = {
  status: "pending" | "processing" | "success" | "failed";
  progress?: number;
  images?: Array<{ src: string; width: number; height: number }>;
  error?: string;
};

export async function pollVodTask(taskId: string, maxAttempts = 120, intervalMs = 3000): Promise<VodPollResult> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const detail = await getVodTaskDetail(taskId);
      const task = detail.Response;

      if (task.Status === "FINISH") {
        const imageTask = task.AigcImageTask;
        if (imageTask?.Status === "FINISH" && imageTask.Output?.FileInfos) {
          const images = imageTask.Output.FileInfos.map((file) => ({
            src: file.FileUrl || `https://vod.qcloud.com/${file.FileId}`,
            width: file.MetaData?.Width || 1024,
            height: file.MetaData?.Height || 1024,
          }));
          return { status: "success", progress: 100, images };
        }

        if (imageTask?.ErrCode && imageTask.ErrCode !== 0) {
          console.error("[vod-aigc] task finished with error, taskId:", taskId, "errCode:", imageTask.ErrCode, "message:", imageTask.Message);
          return { status: "failed", error: imageTask.Message || `Error code: ${imageTask.ErrCode}` };
        }
      }

      if (task.Status === "FAIL") {
        const imageTask = task.AigcImageTask;
        console.error("[vod-aigc] task failed, taskId:", taskId, "message:", imageTask?.Message);
        return { status: "failed", error: imageTask?.Message || "Task failed" };
      }
    } catch (error) {
      await assertAiTaskTracePersistence(error);
      console.warn("[vod-aigc] poll error, taskId:", taskId, "attempt:", attempt + 1, "error:", error);
      if (attempt === maxAttempts - 1) {
        return { status: "failed", error: String(error) };
      }
    }

    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  console.error("[vod-aigc] polling timeout, taskId:", taskId);
  return { status: "failed", error: "Polling timeout" };
}

export async function generateImageWithVod(input: VodImageGenerationInput): Promise<VodImageGenerationResult> {
  const { taskId } = await createVodImageTask(input);

  const result = await pollVodTask(taskId);

  if (result.status === "failed") {
    console.error("[vod-aigc] generation failed, taskId:", taskId, "error:", result.error);
    throw new Error(`VOD AIGC image generation failed: ${result.error} (taskId: ${taskId})`);
  }

  if (result.status !== "success" || !result.images?.length) {
    console.error("[vod-aigc] no valid images returned, taskId:", taskId, "status:", result.status);
    throw new Error(`VOD AIGC image generation did not return valid images (taskId: ${taskId})`);
  }

  return {
    images: result.images,
    taskId,
    model: input.model || "gem",
  };
}

export function isVodAigcConfigured(): boolean {
  return !!(process.env.TENCENT_VOD_SID && process.env.TENCENT_VOD_SKEY && process.env.TENCENT_VOD_SUB_APP_ID);
}

// ─────────────────────────────────────────────────────────────────────────────
// 3D 模型生成 —— 混元 Hunyuan3D（CreateAigcHunyuan3DTask）
// 文档：https://cloud.tencent.com/document/product/266/138303
// 字段以官方 SDK vod_models.ts 为准（2026-11-17 核对）：
// - Prompt / ImageInfos(≤1) / MultiViewImageInfos(2-8，须含 ViewType=front) 三者互斥
// - ImageInfos 只认 Type=Url|File，**不支持 Base64**
// - EnablePBR / KeepUV 是字符串 "Enabled"|"Disabled"，不是布尔
// - ResultFormat 只能填 "FBX"（额外格式），OBJ+GLB 永远会返回 → 不传
// - FaceCount 3000-1500000
// - 结果在 DescribeTaskDetail.AigcHunyuan3DTask.Output.FileInfos[]，按 FileType 挑 GLB
// ─────────────────────────────────────────────────────────────────────────────

type Hunyuan3DImageInfo = { Type: "Url" | "File"; Url?: string; FileId?: string };

export type CreateHunyuan3DTaskRequest = {
  SubAppId: number;
  Prompt?: string;
  ImageInfos?: Hunyuan3DImageInfo[];
  GenerateType?: "Normal" | "Geometry" | "LowPoly" | "Sketch";
  EnablePBR?: "Enabled" | "Disabled";
  FaceCount?: number;
  OutputConfig?: { StorageMode?: "Temporary" | "Permanent" };
};

type Hunyuan3DFileInfo = {
  FileType?: string;
  FileUrl?: string;
  PreviewFileUrl?: string;
  StorageMode?: string;
  ExpireTime?: string;
};

type Hunyuan3DTaskDetailResponse = {
  Response: {
    TaskId: string;
    Status: string;
    TaskType?: string;
    AigcHunyuan3DTask?: {
      Status?: string;
      ErrCode?: number;
      ErrCodeExt?: string;
      Message?: string;
      Progress?: number;
      Output?: { FileInfos?: Hunyuan3DFileInfo[] };
    };
    RequestId: string;
    Error?: { Code: string; Message: string };
  };
};

export type Hunyuan3DInput = {
  prompt?: string;
  /** 公网可访问的 http(s) 图片 URL。给了就走图生 3D（与 Prompt 互斥）。 */
  imageUrl?: string;
  generateType?: "Normal" | "Geometry" | "LowPoly" | "Sketch";
  enablePbr?: boolean;
  faceCount?: number;
};

/** 纯函数：构造请求体（便于单测锁住字段形状） */
export function buildHunyuan3DPayload(subAppId: number, input: Hunyuan3DInput): CreateHunyuan3DTaskRequest {
  const imageUrl = input.imageUrl && /^https?:\/\//i.test(input.imageUrl) ? input.imageUrl : undefined;
  const prompt = (input.prompt || "").trim();
  if (!imageUrl && !prompt) throw new Error("混元 3D 需要提供描述或参考图");
  const payload: CreateHunyuan3DTaskRequest = {
    SubAppId: subAppId,
    OutputConfig: { StorageMode: "Temporary" },
  };
  if (imageUrl) payload.ImageInfos = [{ Type: "Url", Url: imageUrl }];
  else payload.Prompt = prompt.slice(0, 1000);
  if (input.generateType && input.generateType !== "Normal") payload.GenerateType = input.generateType;
  if (input.enablePbr) payload.EnablePBR = "Enabled";
  if (typeof input.faceCount === "number" && Number.isFinite(input.faceCount)) {
    payload.FaceCount = Math.min(1_500_000, Math.max(3000, Math.round(input.faceCount)));
  }
  return payload;
}

/** 纯函数：从 FileInfos 里挑 GLB（顺序不保证，禁止取 [0]） */
export function pickHunyuan3DGlb(files: Hunyuan3DFileInfo[] | undefined): string | undefined {
  const list = files || [];
  const glb = list.find((f) => String(f.FileType || "").toUpperCase() === "GLB" && f.FileUrl)
    || list.find((f) => /\.glb(\?|$)/i.test(String(f.FileUrl || "")));
  return glb?.FileUrl;
}

export async function createVodHunyuan3DTask(input: Hunyuan3DInput): Promise<{ taskId: string }> {
  const config = getConfig();
  const payload = buildHunyuan3DPayload(config.subAppId, input);
  console.log("[vod-aigc-3d] create", JSON.stringify({
    mode: payload.ImageInfos ? "image" : "prompt",
    generateType: payload.GenerateType || "Normal",
    faceCount: payload.FaceCount,
  }));
  const result = await callVodApi<{ Response: { TaskId?: string; RequestId: string; Error?: { Code: string; Message: string } } }>(
    "CreateAigcHunyuan3DTask",
    payload as unknown as Record<string, unknown>,
  );
  if (result.Response?.Error) {
    throw new Error(`混元 3D 创建失败：${result.Response.Error.Code} ${result.Response.Error.Message}`);
  }
  if (!result.Response?.TaskId) throw new Error(`混元 3D 创建失败：${JSON.stringify(result).slice(0, 300)}`);
  return { taskId: result.Response.TaskId };
}

/** 生产实测 Geometry 147s；Normal 带纹理更久，给 7 分钟。 */
export const HUNYUAN3D_POLL_TIMEOUT_MS = 7 * 60 * 1000;

export type VodHunyuan3DPollResult =
  | { status: "success"; modelUrl: string }
  | { status: "failed"; error: string };

export async function pollVodHunyuan3DTask(
  taskId: string,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<VodHunyuan3DPollResult> {
  // ⚠️ 必须短于前端轮询上限（client/src/lib/ai.ts THREED_TASK_POLL_MAX_ATTEMPTS ≈ 8 分钟），
  //    否则前端先放弃、后端还在等，用户看到失败但任务稍后又「成功」。
  const timeoutMs = options.timeoutMs ?? HUNYUAN3D_POLL_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? 5000;
  const deadline = Date.now() + timeoutMs;
  let consecutiveErrors = 0;
  let lastProgress = -1;
  while (Date.now() < deadline) {
    try {
      const detail = (await callVodApi<Hunyuan3DTaskDetailResponse>("DescribeTaskDetail", {
        TaskId: taskId,
        SubAppId: getConfig().subAppId,
      })).Response;
      consecutiveErrors = 0;
      if (detail.Error) return { status: "failed", error: `${detail.Error.Code} ${detail.Error.Message}` };
      const t = detail.AigcHunyuan3DTask;
      if (t?.ErrCode) return { status: "failed", error: t.Message || `ErrCode ${t.ErrCode}` };
      if (detail.Status === "FAIL" || t?.Status === "FAIL") return { status: "failed", error: t?.Message || "混元 3D 任务失败" };
      if (detail.Status === "FINISH" || t?.Status === "FINISH") {
        const url = pickHunyuan3DGlb(t?.Output?.FileInfos);
        if (url) return { status: "success", modelUrl: url };
        return { status: "failed", error: `混元 3D 未返回 GLB：${JSON.stringify(t?.Output || {}).slice(0, 300)}` };
      }
      if (typeof t?.Progress === "number" && t.Progress !== lastProgress) {
        lastProgress = t.Progress;
        console.log(`[vod-aigc-3d] ${taskId} progress ${t.Progress}%`);
      }
    } catch (error) {
      await assertAiTaskTracePersistence(error);
      consecutiveErrors += 1;
      console.warn(`[vod-aigc-3d] poll error (${consecutiveErrors}):`, error instanceof Error ? error.message : error);
      if (consecutiveErrors >= 5) return { status: "failed", error: `查询混元 3D 任务连续失败：${String(error)}` };
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return { status: "failed", error: `混元 3D 生成超时（${Math.round(timeoutMs / 60000)} 分钟）` };
}

export async function generateHunyuan3DWithVod(input: Hunyuan3DInput): Promise<{ modelUrl: string; taskId: string }> {
  const { taskId } = await createVodHunyuan3DTask(input);
  const result = await pollVodHunyuan3DTask(taskId);
  if (result.status === "failed") throw new Error(result.error);
  console.log(`[vod-aigc-3d] ${taskId} done`);
  return { modelUrl: result.modelUrl, taskId };
}
