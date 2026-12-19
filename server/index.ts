import express from "express";
import { randomUUID } from "node:crypto";
import { createVodCallbackRouter, startVodEventWorker } from "./vod-event-service";
import { runWithAiTaskTrace, getAiTaskTraceSnapshot, type AiTaskTraceContext } from "./ai-task-context";
import {
  AiTaskTraceError, beginAiTaskTrace, getAiTaskTrace, listAiTaskTraces,
  recordAiTaskClientEvent, recordAiTaskProviderTrace, recordAiTaskProviderSubmission, finishAiTaskTrace,
  failInterruptedAiTaskTraces, sanitizeAiTaskError, aiTaskIdentifier, type AiTaskTrace,
} from "./ai-task-trace-store";
import { createServer } from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import "./env";
import { AIOrchestrator, inferAiCapability } from "./ai-orchestrator";
import { usesExplicitVisualContent } from "./visual-content-policy";
import { resolveBackgroundImageTaskCapability } from "./background-image-capability";
import { createBrandKit, deleteBrandKit, getBrandKit, listBrandKits, parseBrandKitFromImage } from "./brand-kit";
import { getWorkspaceSyncDocument, mergeWorkspaceSyncDocument } from "./workspace-sync-store";
import {
  getUserMemoryDocument,
  recordPromptMemory,
  saveProjectMemory,
  updateUserMemorySettings,
} from "./user-memory-store";
import {
  buildUserMemoryContext,
  getMemoryLimitsForPlan,
  isSkillOversized,
  readMemoryScope,
  SKILL_DIMENSION_LIMIT,
} from "../shared/user-memory";

/**
 * 该用户当前会员档位的长期记忆容量。
 * ⚠️ 取档失败时回落 Free（最保守），不能回落到最大档 —— 那等于给所有人白送顶配。
 */
async function memoryLimitsForUser(userId: string) {
  try {
    const planId = await getPlanIdForUser(userId);
    return { planId, limits: getMemoryLimitsForPlan(planId) };
  } catch (error) {
    console.warn("[user-memory] 取会员档位失败，按 Free 容量处理", error);
    return { planId: "free", limits: getMemoryLimitsForPlan("free") };
  }
}

function memoryLimitsPayload(planId: string, limits: { perDimension: number; total: number }) {
  return { planId, limits: { ...limits, skill: SKILL_DIMENSION_LIMIT } };
}
import {
  failInterruptedBackgroundImageTasks,
  getBackgroundImageTask,
  saveBackgroundImageTask,
  type PersistedBackgroundImageTask,
} from "./background-image-task-store";
import { createElementBackgroundLayer, createProductBackground, editImageWithPrompt, enhanceImage, eraseImageObjects, expandImageWithVodKling, extractImageText, generateImages, listImageModelCatalog, removeImageBackground, removeImageWatermark } from "./image-generation";
import {
  DEFAULT_IMAGE_EXPANSION_PROMPT,
  VOD_IMAGE_EXPANSION_MODEL,
  VOD_IMAGE_EXPANSION_PROVIDER,
} from "../shared/image-expansion";
import { replaceImageText } from "./text-replace";
import { getPicWishBackgroundTemplates } from "./picwish-background-templates";
import { DEFAULT_IMAGE_MODEL_ID, IMAGE_MODEL_PRIORITY_IDS, isSupportedImageModelId, isVodModelId, normalizeImageModelId } from "../shared/image-models";
import { DEFAULT_TEXT_MODEL } from "../shared/text-models";
import { THREED_GENERATION_OFFLINE_NOTICE_ZH, isThreeDGenerationEnabled } from "../shared/model3d";
import { getInspirationReferences } from "./inspiration-references";
import { cleanupExpiredUploads, getFeedbackRetentionDays, getUploadRetentionDays, getUploadsRoot, listExpiringUploadsForUser, storeGeneratedImagesForUser } from "./local-image-storage";
import { ProjectCoverError, storeProjectCover } from "./project-cover-storage";
import { handleModel3DDelete, handleModel3DGet, handleModel3DUpload } from "./model3d-routes";
import { cleanupExpiredModels3D, storeModel3DFromUrl } from "./model3d-storage";
import {
  failInterruptedThreeDTasks,
  getThreeDTask,
  handleThreeDGenerate,
  type ThreeDGenerationTask,
} from "./threed-generation";
import { searchReferenceImages } from "./reference-search";
import { finishVoiceSession, startVoiceSession } from "./voice-routes";
import { generateText } from "./text-generation";
import { recordCrossBorderCommerceGeneration } from "./cross-border-commerce-records";
import { createApiKeyForAuthorization, findUserById, getAdminSessionFromAuthorization, getApiKeyUserFromAuthorization, getDevAutoLoginSession, getInviteSummaryForUser, getSessionUserFromAuthorization, handleAuthAction, listApiKeysForAuthorization, listAuthUsers, setInviteAcceptDisabled } from "./auth-store";
import communityRoutes from "./community-routes";
import { acknowledgeCreditGiftNotification, AiBillingError, assertCanUseAiImageModel, assertUserCanAffordAiUsage, createBillingOrder, createCreditRechargeOrder, getAiModelEntitlementsForUser, getPlanIdForUser, getBillingOrderForPayment, getBillingSnapshotForUser, getCreditGiftNotificationsForUser, grantSignupInitialCredits, handleAdminApiRequest, markBillingOrderPaid, quoteAdminAiUsage, recordAiUsage, recordBillingPaymentCreated, recordBillingPaymentFailure, recordRiskEvent, releaseTestAccountAiUsage, reserveTestAccountAiUsage, submitUserFeedback, sendInviteEmail, getInviteEarnedCreditsForUser } from "./admin-store";
import { getAllowedCorsOrigin } from "./cors";
import { sendOpsNotification, sendUserEmailNotification } from "./notifications";
import { checkDailyLimit, checkRecipientCooldown, isSelfInvite, isAlreadyRegistered, buildInviteEmailHtml } from "./invite-email";
import { classifyApplicationSecuritySignal, createSecurityEventDetector, validateSecurityEventIngest } from "./security-events";
import { InMemoryRateLimiter, readRuleFromEnv, resolveClientIp } from "./ai-rate-limit";
import { assertUserCanUseSelectableModel, resolveRequestAccessModel } from "./user-model-access";
import { exportImageProviderFailureLog } from "./image-provider-failure-log";
import { resolveImageResolutionTier, type AiBillingCapability } from "../shared/ai-credit-policy";
import {
  CROSS_BORDER_CATEGORIES,
  CROSS_BORDER_COMMERCE_VERSION,
  CROSS_BORDER_MARKETS,
  CROSS_BORDER_TEMPLATES,
  composeCrossBorderCommerceContext,
  evaluateCrossBorderCommerceRisk,
  getAvailableCrossBorderPlatforms,
  type CrossBorderComposeInput,
} from "../shared/cross-border-commerce-agent";
import {
  createWallytPayment,
  getClientIp,
  getWallytConfig,
  getWallytConfigStatus,
  isWallytPaymentSuccess,
  parseWallytXml,
  queryWallytOrder,
  verifyWallytSignature,
} from "./wallyt-payment";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * 后台出图任务。
 *
 * ⚠️⚠️⚠️ 2026-09-19：唯一事实源已迁到 background-image-task-store.ts，
 *    这里只保留一个别名，避免出现两份会各自漂移的结构定义。
 */
type BackgroundImageTask = PersistedBackgroundImageTask;

type SessionUser = {
  id: string;
  username: string;
  allowedAiModels: string[];
};

type AuthAction = "register" | "login" | "me" | "logout" | "social" | "forgot-password" | "reset-password" | "change-password" | "sms-send-code" | "sms-login" | "email-send-code" | "email-login";

type AiRouteTracking = {
  capabilityKey: AiBillingCapability;
  capability: string;
  provider: string;
  model?: string;
  failureMessage: string;
  outputUnits?: (result: unknown) => number;
  providerTaskIds?: (result: unknown) => string[] | undefined;
};

type AiUsageReservation = {
  taskId: string;
  active: boolean;
};

type McpJsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

/**
 * 后台出图任务判定「超时失败」的阈值。
 *
 * ⚠️⚠️ 2026-09-19 从 5 分钟上调到 10 分钟。
 *
 * 【为什么 5 分钟不够】
 * 智能文案编辑（operation: "text_edit" + textApplyMode: "ai"）是
 * **两次串行即梦出图**：先擦字修背景、再 AI 叠字，日志里能看到两次
 * `[vod-aigc] create task`。单次即梦实测 29~42s，叠加上传/下载/蒙版计算后
 * 很容易逼近 5 分钟。用户实测那次图在 21:31:15 才落盘，而任务早已被判超时。
 *
 * 【为什么必须比前端轮询上限长】
 * 前端 waitForImageGenerationTask 轮询 100 次 × 3s = 5 分钟。
 * 两边取同一个值时，谁先到点谁判负 —— 而服务端一旦先判 failed，
 * 前端就算再等也只会拿到 failed，**图明明已经生成出来了也没用**。
 * 📌 服务端阈值要始终留出余量，让前端先放弃、服务端后判定。
 */
const BACKGROUND_IMAGE_TASK_TIMEOUT_MS = 10 * 60 * 1000;
const IMAGE_PROXY_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36 ArtX/1.0";

function isImageContentType(contentType: string) {
  return contentType.startsWith("image/") || contentType === "application/octet-stream";
}

function getWechatGroupQrPath() {
  const configuredPath = process.env.WECHAT_GROUP_QR_PATH || "";
  if (configuredPath.trim()) return path.resolve(configuredPath);
  return path.join(process.env.ARTX_DATA_DIR || path.join(process.cwd(), ".artx-data"), "community", "wechat-group-qr.jpg");
}

/**
 * 启动时做一次过期文件清理。
 *
 * ⚠️ 2026-09-13 移除了这里原有的 `setInterval(runCleanup, 24h)`，原因不是"重启会断档"
 * 这么轻——而是**那个周期清理从未触发过一次**：
 *   生产 7 天内重启 29 次（每次部署都重启），进程从未连续存活满 24 小时；
 *   再加上 `timer.unref()`，它连阻止进程退出都做不到。
 * 也就是说过去一直只有"启动那一次"在生效，定时器纯属摆设。
 *
 * 周期性清理已改由 systemd timer 驱动（artx-uploads-cleanup.timer），
 * 调用 dist/cleanup-uploads-cli.js。那边不受部署重启影响，且失败有独立退出码可告警。
 *
 * 这里**保留启动时的一次**是有意为之：timer 未部署或被禁用时仍有兜底，
 * 成本也只是一次目录扫描。
 * 📌 别再把周期逻辑加回来 —— 要改周期请改 timer 的 OnCalendar。
 */
function scheduleUploadCleanup() {
  console.log(
    `[uploads] temporary image retention is ${getUploadRetentionDays()} natural days; feedback retention is ${getFeedbackRetentionDays()} natural days`
  );

  cleanupExpiredUploads()
    .then(result => {
      if (result.deletedFiles > 0 || result.removedDirectories > 0) {
        console.log(
          `[uploads] startup cleanup deleted ${result.deletedFiles} expired files and ${result.removedDirectories} empty directories; retention=${result.retentionDays}d root=${result.uploadsRoot}`
        );
      }
    })
    .catch(error => {
      console.warn("[uploads] startup cleanup failed", error instanceof Error ? error.message : error);
    });

  // 3D 画布模型文件（48 小时保留）的启动兜底清理；周期回收由 systemd timer 每小时执行。
  cleanupExpiredModels3D()
    .then(result => {
      if (result.deletedFiles > 0) {
        console.log(`[models3d] startup cleanup deleted ${result.deletedFiles} expired model files`);
      }
    })
    .catch(error => {
      console.warn("[models3d] startup cleanup failed", error instanceof Error ? error.message : error);
    });
}

function isLoopbackAddress(value?: string) {
  const address = value?.trim().toLowerCase() || "";
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function getSecurityEventSource(req: express.Request) {
  const directPeer = req.socket.remoteAddress || "";
  if (!isLoopbackAddress(directPeer)) return directPeer;
  const forwarded = req.headers["x-forwarded-for"];
  const chain = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded || "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
  return chain[chain.length - 1] || directPeer;
}

function decodeHtmlAttribute(value: string) {
  const decoded = value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\\u0026/g, "&")
    .replace(/\\u003d/g, "=")
    .replace(/\\u002f/gi, "/")
    .replace(/\\\//g, "/");
  try {
    return decodeURIComponent(decoded);
  } catch {
    return decoded;
  }
}

function normalizeExternalImageCandidate(value: string, baseUrl: string) {
  const source = decodeHtmlAttribute(value)
    .trim()
    .replace(/^url\((['"]?)(.*?)\1\)$/i, "$2")
    .replace(/[),.;\]}]+$/g, "");
  if (!source || /^(javascript|mailto|tel):/i.test(source)) return "";
  if (/^\/\//.test(source)) return `https:${source}`;
  if (/^https?:\/\//i.test(source)) return source;
  if (/^data:image\//i.test(source)) return source;
  try {
    return new URL(source, baseUrl).toString();
  } catch {
    return "";
  }
}

function firstSrcsetCandidate(value: string) {
  const candidates = value
    .split(",")
    .map(candidate => {
      const [url = "", descriptor = ""] = candidate.trim().split(/\s+/);
      const width = Number(descriptor.match(/^(\d+)w$/)?.[1] || 0);
      const density = Number(descriptor.match(/^(\d+(?:\.\d+)?)x$/)?.[1] || 0);
      return { url, score: width || density * 1000 || 1 };
    })
    .filter(candidate => candidate.url);
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.url || "";
}

function looksLikeImageCandidate(value: string) {
  return (
    /\.(?:png|jpe?g|gif|webp|avif|svg)(?:[?#].*)?$/i.test(value) ||
    /(?:image|img|pic|photo|thumb|cover|poster|media|original|large|mmbiz|qpic|hbimg|gtimg|qq\.com|shiply-cdn\.qq|alicdn|bdimg|sinaimg|byteimg|douyinpic|xiaohongshu|xhscdn|pinimg|twimg|fbcdn|cdninstagram|ggpht|googleusercontent|ytimg|wp\.com|cloudfront|akamaihd|unsplash|pexels|shopifycdn)/i.test(value)
  );
}

function imageCandidateScore(value: string) {
  let score = 0;
  if (/\.(?:jpe?g|png|webp|avif)(?:[?#].*)?$/i.test(value)) score += 20;
  if (/(?:original|orig|large|full|raw|master|media|image|photo|pic)/i.test(value)) score += 16;
  if (/(?:thumb|thumbnail|avatar|logo|icon|sprite|favicon|placeholder|blank|loading)/i.test(value)) score -= 18;
  const width = Number(value.match(/(?:^|[?&/_-])(?:w|width)[=/_-]?(\d{3,5})/i)?.[1] || 0);
  const height = Number(value.match(/(?:^|[?&/_-])(?:h|height)[=/_-]?(\d{3,5})/i)?.[1] || 0);
  score += Math.min(30, Math.round((width + height) / 120));
  return score;
}

function extractImageCandidatesFromHtml(html: string, baseUrl: string) {
  const candidates: Array<{ url: string; score: number }> = [];
  const add = (value: string, priority = 0) => {
    const normalized = normalizeExternalImageCandidate(value, baseUrl);
    if (normalized) candidates.push({ url: normalized, score: priority + imageCandidateScore(normalized) });
  };
  const metaPatterns = [
    /<meta[^>]+(?:property|name|itemprop)=["'](?:og:image|og:image:url|og:image:secure_url|twitter:image|twitter:image:src|image|thumbnail|thumbnailUrl)["'][^>]+content=["']([^"']+)["'][^>]*>/gi,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name|itemprop)=["'](?:og:image|og:image:url|og:image:secure_url|twitter:image|twitter:image:src|image|thumbnail|thumbnailUrl)["'][^>]*>/gi,
    /<link[^>]+rel=["'][^"']*(?:image_src|preload|apple-touch-icon)[^"']*["'][^>]+href=["']([^"']+)["'][^>]*>/gi,
    /<link[^>]+href=["']([^"']+)["'][^>]+rel=["'][^"']*(?:image_src|preload|apple-touch-icon)[^"']*["'][^>]*>/gi,
  ];
  metaPatterns.forEach(pattern => {
    Array.from(html.matchAll(pattern)).forEach(match => add(match[1] || "", 40));
  });
  Array.from(html.matchAll(/<(?:img|source|video|picture)[^>]+(?:src|srcset|data-src|data-srcset|data-url|data-thumb|data-thumb-url|data-original|data-original-src|data-image|data-image-url|data-full-src|data-large-src|data-lazy-src|data-actualsrc|data-zoom-src|data-backup|data-orig-file|data-media|data-pin-media|data-hi-res-src|poster|data-poster)=["']([^"']+)["'][^>]*>/gi)).forEach(match =>
    add(match[1] || "", 18)
  );
  Array.from(html.matchAll(/<(?:img|source)[^>]+(?:srcset|data-srcset)=["']([^"']+)["'][^>]*>/gi)).forEach(match =>
    add(firstSrcsetCandidate(match[1] || ""), 24)
  );
  Array.from(html.matchAll(/url\((['"]?)(.*?)\1\)/gi)).forEach(match =>
    add(match[2] || "", 8)
  );
  Array.from(
    html.matchAll(
      /["'](?:url|src|image|images|imageUrl|image_url|imageURL|original|originalUrl|original_url|originalURL|originUrl|raw|rawUrl|large|largeUrl|media|mediaUrl|contentUrl|thumbnail|thumbnailUrl|thumbnail_url|cover|coverUrl|cover_url|poster|posterUrl|poster_url|pic|picUrl|pic_url|img|imgUrl|img_url|displayUrl|display_url|downloadUrl|download_url)["']\s*:\s*["']([^"']+)["']/gi
    )
  ).forEach(match => add(match[1] || "", 28));
  Array.from(
    html.matchAll(
      /(?:url|src|image|imageUrl|originalUrl|mediaUrl|contentUrl|thumbnailUrl|coverUrl|posterUrl|picUrl|imgUrl|displayUrl|downloadUrl)\s*[:=]\s*["']([^"']+)["']/gi
    )
  ).forEach(match => add(match[1] || "", 22));
  Array.from(
    html.matchAll(
      /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
    )
  ).forEach(match => {
    const jsonText = match[1] || "";
    Array.from(jsonText.matchAll(/["'](?:url|contentUrl|image|thumbnailUrl)["']\s*:\s*["']([^"']+)["']/gi)).forEach(jsonMatch =>
      add(jsonMatch[1] || "", 36)
    );
  });
  Array.from(
    html.matchAll(/(?:https?:)?\\?\/\\?\/[^"'<>\\\s]+/gi)
  ).forEach(match => {
    const value = match[0] || "";
    if (looksLikeImageCandidate(value)) add(value, 6);
  });
  return Array.from(
    new Map(
      candidates
        .filter(candidate => looksLikeImageCandidate(candidate.url))
        .sort((a, b) => b.score - a.score)
        .map(candidate => [candidate.url, candidate.url])
    ).values()
  );
}

async function resolveHuabanPinImageUrl(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "";
  }
  if (!/(^|\.)huaban\.com$/i.test(parsed.hostname)) return "";
  const pinId = parsed.pathname.match(/\/pins\/(\d+)/)?.[1];
  if (!pinId) return "";
  const headers = {
    "User-Agent": IMAGE_PROXY_USER_AGENT,
    "Accept": "application/json,text/plain,*/*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Referer": url,
    "Origin": "https://huaban.com",
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-site",
  };
  const endpoints = [
    `https://api.huaban.com/pins/${pinId}/`,
    `https://api.huaban.com/pins/${pinId}`,
  ];
  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, {
        redirect: "follow",
        headers,
      });
      if (!response.ok) continue;
      const payload = await response.json() as {
        pin?: { file?: { url?: string; key?: string } };
        file?: { url?: string; key?: string };
      };
      const file = payload.pin?.file || payload.file;
      if (file?.url) return file.url;
      if (file?.key) return `https://gd-hbimg-edge.huaban.com/${file.key}`;
    } catch {
      // Try the next Huaban endpoint shape.
    }
  }
  return "";
}

function getImageProxyHeaders(targetUrl: string, referer?: string) {
  const headers: Record<string, string> = {
    "User-Agent": IMAGE_PROXY_USER_AGENT,
    "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,text/html;q=0.6,*/*;q=0.5",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  };
  if (referer) headers.Referer = referer;
  try {
    const parsed = new URL(targetUrl);
    headers.Origin = `${parsed.protocol}//${parsed.host}`;
  } catch {
    // Ignore malformed origin candidates; URL validity is checked by callers.
  }
  return headers;
}

function getImageProxyDocumentHeaders(targetUrl: string, referer?: string) {
  return {
    ...getImageProxyHeaders(targetUrl, referer),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": referer ? "same-origin" : "none",
    "Upgrade-Insecure-Requests": "1",
  };
}

function resolveBackgroundImageTask(task: BackgroundImageTask) {
  if (task.status !== "pending") return task;
  if (Date.now() - task.createdAt <= BACKGROUND_IMAGE_TASK_TIMEOUT_MS) return task;
  return {
    ...task,
    status: "failed" as const,
    error: "图片生成任务超时，请稍后重试",
    updatedAt: Date.now(),
  };
}

async function persistBackgroundImageTaskResult(task: BackgroundImageTask): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await saveBackgroundImageTask(task);
      return;
    } catch (error) {
      console.warn("[background-image-task] 结果持久化失败", {
        taskId: task.taskId, status: task.status, attempt,
        error: sanitizeAiTaskError(error instanceof Error ? error.message : "未知错误"),
      });
      if (attempt === 3) throw error;
    }
  }
}

async function requireSessionUser(req: express.Request, res: express.Response): Promise<SessionUser | null> {
  const result = await getSessionUserFromAuthorization(req.headers.authorization);
  if (result.status !== 200 || !("user" in result.body)) {
    res.status(result.status).json(result.body);
    return null;
  }
  return {
    id: result.body.user.id,
    username: result.body.user.username,
    allowedAiModels: result.body.user.allowedAiModels,
  };
}

function getPublicAppUrl() {
  return (process.env.PUBLIC_APP_URL || process.env.APP_PUBLIC_URL || process.env.SITE_URL || "https://admin.artxsd.com").replace(/\/+$/, "");
}

function getMcpPublicBaseUrl() {
  return (
    process.env.ARTX_MCP_PUBLIC_BASE_URL ||
    process.env.VITE_API_BASE_URL ||
    process.env.PUBLIC_API_BASE_URL ||
    process.env.PUBLIC_APP_URL ||
    process.env.APP_PUBLIC_URL ||
    process.env.SITE_URL ||
    "https://backstage.artxsd.com"
  ).replace(/\/+$/, "");
}

function toPublicMcpImageUrl(src: string) {
  const trimmed = String(src || "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const path = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return `${getMcpPublicBaseUrl()}${path}`;
}

function getRouteModel(body: unknown, fallback: string) {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  return typeof record.model === "string" && record.model.trim()
    ? record.model.trim()
    : fallback;
}

function getDefaultRouteImageModel(body: unknown) {
  return getRouteModel(body, process.env.AI_IMAGE_MODEL || DEFAULT_IMAGE_MODEL_ID);
}

/**
 * 后台「第三方接口 / AI 成本」按 provider 字符串分组统计。
 * 图片生成有两条完全不同的上游链路（腾讯云 VOD 直连 vs 中转站 BKEEL），
 * 此前统一硬编码成 "AI_IMAGE"，导致 VOD 的真实调用量全部被记到中转站名下，
 * 后台看不到腾讯云 VOD 的任何使用数据。
 *
 * 这里按模型 id 归属判定：
 *   - 显式 VOD 模型（vod-* 及已迁移的旧中转站 id）→ 腾讯云 VOD
 *   - auto / 空值 → 走 IMAGE_MODEL_PRIORITY_IDS 兜底链，该链 2026-09-12 起是纯 VOD
 *   - 其余 → 中转站 BKEEL
 *
 * provider 名称必须与 admin-store.ts buildProviderHealth() 里的 name 对齐，
 * 否则健康度列表和成本分组会对不上号。
 *
 * ⚠️ 图片中转站与文本中转站是**同一个上游**（token.bkeel.com），
 * 健康度里只注册了一个条目 `ai_bkeel` / name "BKEEL"（configLocation 正是
 * `AI_IMAGE_*`）。这里曾经写成 "AI_IMAGE"（环境变量前缀），与健康度
 * 对不上，导致所有走中转站的图片任务在成本分组里变成无归属孤儿，
 * 且不会报任何错。**环境变量前缀 ≠ 厂商名，别再混用。**
 */
const IMAGE_PROVIDER_TENCENT_VOD = "腾讯云 VOD";
const IMAGE_PROVIDER_RELAY = "BKEEL";
/**
 * 文本/多模态理解链路的厂商名（生产走 token.bkeel.com 中转站，
 * 健康度列表里注册为 ai_bkeel / "BKEEL"）。
 */
const TEXT_PROVIDER_BKEEL = "BKEEL";

function resolveImageProviderLabel(model?: string) {
  const normalized = (model || "").trim().toLowerCase();
  if (!normalized || normalized === "auto") {
    // auto 兜底链当前全是 VOD；若日后重新混入中转站模型，这里要跟着改。
    return IMAGE_MODEL_PRIORITY_IDS.every(isVodModelId)
      ? IMAGE_PROVIDER_TENCENT_VOD
      : IMAGE_PROVIDER_RELAY;
  }
  return isVodModelId(normalized) ? IMAGE_PROVIDER_TENCENT_VOD : IMAGE_PROVIDER_RELAY;
}

function getRouteImageProvider(body: unknown) {
  return resolveImageProviderLabel(getDefaultRouteImageModel(body));
}

/**
 * 根据能力类型判定上游厂商：
 * - 文本/多模态理解（chat / brand_kit_parse）→ BKEEL 中转站
 * - 图片生成/编辑 → 按模型归属到腾讯云 VOD 或中转站 BKEEL
 */
function resolveProviderByCapability(capabilityKey: AiBillingCapability, model: string): string {
  if (capabilityKey === "text_generation" || capabilityKey === "text_to_mindmap") {
    return TEXT_PROVIDER_BKEEL;
  }
  if (capabilityKey === "text_to_3d") {
    return "AI_3D";
  }
  // OCR 走中转站的视觉模型，不是 VOD 出图链路，
  // 归属固定为 AI_IMAGE（与 /api/images/ocr 路由写入的值保持一致）。
  if (capabilityKey === "image_ocr") {
    return IMAGE_PROVIDER_RELAY;
  }
  return resolveImageProviderLabel(model);
}

function getImageEditCapabilityLabel(input: Record<string, unknown>) {
  return input.operation === "camera_view" ? "视角调整" : "图片编辑";
}

function getImageOutputUnits(result: unknown) {
  const record = result && typeof result === "object" ? result as { images?: unknown[] } : {};
  return Math.max(1, Array.isArray(record.images) ? record.images.length : 1);
}

/**
 * 从出图结果里取**实际输出像素**，判定分辨率计费档位。
 *
 * ⚠️ 为什么取实际输出而不是用户请求的尺寸：
 * 上游可能因比例归一化、模型能力上限而给出与请求不完全一致的尺寸。
 * 按用户「要的」计费而不是「拿到的」计费，一旦上游降档就会变成多收钱 ——
 * 这类账最难解释，也最伤信任。以实际交付为准，宁可少收。
 *
 * 多图时取**最大**的那张：同一次请求里的图规格一致，
 * 取最大可避免个别缩略图把整单拉低一档。
 */
function getImageResolutionTier(result: unknown): string | undefined {
  const record = result && typeof result === "object" ? result as { images?: unknown[] } : {};
  if (!Array.isArray(record.images) || record.images.length === 0) return undefined;
  let best: string | undefined;
  let bestShortSide = 0;
  for (const image of record.images) {
    if (!image || typeof image !== "object") continue;
    const { width, height } = image as { width?: unknown; height?: unknown };
    const w = typeof width === "number" ? width : 0;
    const h = typeof height === "number" ? height : 0;
    if (!w || !h) continue;
    const shortSide = Math.min(w, h);
    if (shortSide > bestShortSide) {
      bestShortSide = shortSide;
      best = resolveImageResolutionTier(w, h);
    }
  }
  return best;
}

function getProviderTaskIds(result: unknown) {
  const record = result && typeof result === "object"
    ? result as { providerTaskId?: unknown; providerTaskIds?: unknown[] }
    : {};
  const ids = Array.isArray(record.providerTaskIds)
    ? record.providerTaskIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
  if (typeof record.providerTaskId === "string" && record.providerTaskId.trim()) {
    ids.unshift(record.providerTaskId.trim());
  }
  return ids.length ? Array.from(new Set(ids)) : undefined;
}

function mcpResult(id: McpJsonRpcRequest["id"], result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function mcpError(id: McpJsonRpcRequest["id"], code: number, message: string, data?: Record<string, unknown>) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } };
}

function getMcpTools() {
  return [
    {
      name: "artx_health",
      description: "验证 ArtX API key 和 MCP 服务是否可用，不消耗积分。",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: "artx_generate_image",
      description: "使用 ArtX 图片生成能力根据提示词生成图片。该工具会消耗账号积分。",
      inputSchema: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "图片生成提示词" },
          model: {
            type: "string",
            description: "可选模型 id 或展示名，例如 vod-gg36 / banana 2.1、vod-og25-sunburst-medium / image2.5 medium。不传或传 auto 用默认模型；无法识别的模型直接报错，不会静默回落。",
          },
          ratio: { type: "string", description: "可选画幅比例，例如 1:1、4:5、16:9" },
          count: { type: "number", description: "生成数量，默认 1，最多 9" },
          skillId: { type: "string", description: "可选 ArtX Skill ID" },
        },
        required: ["prompt"],
        additionalProperties: true,
      },
    },
  ];
}

function capabilityFromOrchestrator(capability: string): AiBillingCapability {
  if (capability === "chat" || capability === "brand_kit_parse") return "text_generation";
  if (capability === "element_erasure") return "image_erase";
  if (capability === "text_to_image") return "text_to_image";
  if (capability === "background_removal" || capability === "remove-background") return "background_removal";
  if (capability === "image_enhance" || capability === "enhance") return "image_enhance";
  if (capability === "watermark_removal" || capability === "remove-watermark") return "watermark_removal";
  if (capability === "smart_background" || capability === "create-background") return "smart_background";
  if (capability === "image_expansion" || capability === "expand") return "image_expansion";
  if (capability === "image_edit" || capability === "edit") return "image_edit";
  if (capability === "image_erase" || capability === "erase") return "image_erase";
  if (capability === "image_ocr") return "image_ocr";
  if (capability === "text_to_mindmap" || capability === "mindmap") return "text_to_mindmap";
  return "text_generation";
}

function getBackgroundImageTaskPreflightTracking(input: Record<string, unknown>, capability: string): AiRouteTracking {
  switch (capability) {
    case "smart_background":
    case "create-background":
      return {
        capabilityKey: "smart_background",
        capability: "智能产品图 / 海报一键生成",
        provider: "PicWish/佐糖 r-background",
        model: getRouteModel(input, "picwish-r-background"),
        failureMessage: "Create background failed",
      };
    case "background_removal":
    case "remove-background":
      return {
        capabilityKey: "background_removal",
        capability: "抠图 / 去背景",
        provider: "PicWish/佐糖",
        model: getRouteModel(input, "picwish-segmentation"),
        failureMessage: "Background removal failed",
      };
    case "image_enhance":
    case "enhance":
      return {
        capabilityKey: "image_enhance",
        capability: "高清图片生成",
        provider: "PicWish/佐糖",
        model: getRouteModel(input, "picwish-scale"),
        failureMessage: "Image enhancement failed",
      };
    case "watermark_removal":
    case "remove-watermark":
      return {
        capabilityKey: "watermark_removal",
        capability: "去水印",
        provider: "PicWish/佐糖",
        model: getRouteModel(input, "picwish-watermark"),
        failureMessage: "Image watermark removal failed",
      };
    case "image_erase":
    case "erase":
      return {
        capabilityKey: "image_erase",
        capability: "图片擦除",
        provider: "PicWish/佐糖",
        model: getRouteModel(input, "picwish-remove-unwanted-object"),
        failureMessage: "Image erase failed",
      };
    case "element_background":
    case "element-background":
      return {
        capabilityKey: "image_erase",
        capability: "编辑元素背景层",
        provider: "PicWish/佐糖",
        model: getRouteModel(input, "picwish-inpaint"),
        failureMessage: "Element background layer failed",
      };
    case "image_expansion":
    case "expand":
      return {
        capabilityKey: "image_expansion",
        capability: "扩图 / 外延生成",
        provider: VOD_IMAGE_EXPANSION_PROVIDER,
        model: getRouteModel(input, VOD_IMAGE_EXPANSION_MODEL),
        failureMessage: "Image expansion failed",
      };
    case "image_edit":
    case "edit":
      return {
        capabilityKey: "image_edit",
        capability: getImageEditCapabilityLabel(input),
        provider: getRouteImageProvider(input),
        model: getDefaultRouteImageModel(input),
        failureMessage: "Image edit failed",
      };
    case "text_to_image":
      return {
        capabilityKey: "text_to_image",
        capability: "text_to_image",
        provider: getRouteImageProvider(input),
        model: getDefaultRouteImageModel(input),
        failureMessage: "Image generation failed",
      };
    default:
      return {
        capabilityKey: capabilityFromOrchestrator(capability),
        capability,
        provider: getRouteImageProvider(input),
        model: getDefaultRouteImageModel(input),
        failureMessage: "Image generation failed",
      };
  }
}

function requestedAiOutputCount(input: unknown) {
  if (!input || typeof input !== "object") return 1;
  const body = input as Record<string, unknown>;
  const raw = body.count ?? body.imageCount ?? body.outputCount;
  const count = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(count) ? Math.max(1, Math.min(9, Math.round(count))) : 1;
}

/**
 * 读请求里声明的目标像素，供**事前**估价用。
 *
 * ⚠️ 拿不到就返回 null 让下游按 1K 保底，千万别兜底成 1024×1024：
 * 用户点名要 4K 时只按 1K 收门槛费，交付后却按 2.71 倍扣，差额就是漏进去的成本。
 */
function requestedTargetSize(input: unknown): { width: number; height: number } | null {
  if (!input || typeof input !== "object") return null;
  const body = input as Record<string, unknown>;
  const width = Number(body.targetWidth);
  const height = Number(body.targetHeight);
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function requestedOrchestratorCapability(input: unknown) {
  const body = input && typeof input === "object" ? input : {};
  return capabilityFromOrchestrator(inferAiCapability(body));
}

function createAiReservationId(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 从请求体里读「本次归属哪个项目 / 画布」。
 *
 * 记忆按项目分桶，拿不到 projectId 就只用全局那层（长期记忆），
 * 不会把别的项目的风格串进来。
 */
function requestedMemoryProjectId(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const body = input as Record<string, unknown>;
  const raw = body.projectId ?? body.canvasId;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

/**
 * 从请求里提取已注入的用户记忆上下文。
 * 
 * ⚠️ 客户端不要传这个字段 —— `withUserMemory` 里会剥掉它自己注入一份。
 * 这个函数只取决定传给计费的值，供报价、余额校验、扣费共用同一数字。
 */
function requestedUserMemoryContext(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const body = input as Record<string, unknown>;
  return typeof body.userMemory === "string" && body.userMemory.trim() ? body.userMemory.trim() : undefined;
}

/**
 * 给一次 AI 请求注入该账号的分层记忆。
 *
 * ⚠️⚠️⚠️ **注入必须发生在服务端，不能只在前端拼。**
 * 生图有三个出口（/api/images/generate、/api/images/tasks、/api/ai/orchestrate），
 * 只改前端某一个调用处 = 另外两条链路悄悄没有记忆，且零报错 ——
 * 这是本项目踩过十四次的「同一份逻辑的多个出口」事故族。
 * 📌 所以记忆只认一个事实源：这里。
 *
 * ⚠️ `userMemory` 刻意写成**独立字段**，不拼进 `prompt`：
 *    prompt 会被 shared/prompt-size-intent.ts 扫描尺寸意图，
 *    记忆里一句「我习惯 4K」就会让每张图都按 4K 计费。
 *
 * ⚠️ 请求体里客户端传来的 userMemory 一律**丢弃并覆盖** ——
 *    否则任何人都能伪造别人的记忆内容注入提示词。
 */
async function withUserMemory<T extends Record<string, unknown>>(
  user: SessionUser,
  body: T,
  capability?: string,
): Promise<T & { userMemory?: string }> {
  // 客户端传什么都不作数，先剥掉。
  const { userMemory: _ignored, ...rest } = (body || {}) as Record<string, unknown>;
  // Skip before reading/charging memory: visual content must only use this request's sources.
  if (usesExplicitVisualContent(rest, capability)) return rest as T;
  try {
    const memory = await getUserMemoryDocument(user.id);
    const scope = readMemoryScope(body);
    // 注入按「当前」档位裁：降级用户库里留着的超额内容不再生效。
    const { limits } = await memoryLimitsForUser(user.id);
    const context = buildUserMemoryContext({
      document: memory,
      limits,
      projectId: requestedMemoryProjectId(body),
      /*
       * 2026-10-17 用户拍板：对话记忆与对话窗口强制绑定、彼此独立；
       * 电商画布有专属记忆。只有**本次请求所在的对话 / 电商画布**开了记忆，
       * 才带它自己的近期记忆；都没开 → 只用长期记忆。
       * 长期记忆（用户亲手写的规则）**不受开关影响**。
       * ⚠️ 不再读账号全局 contextEnabled：那会让一个对话开了，所有对话都带记忆。
       */
      conversationId: scope.scopeId,
      includeRecentPrompts: scope.enabled,
    });
    if (!context) return rest as T;
    return { ...(rest as T), userMemory: context };
  } catch (error) {
    /*
     * ⚠️ 记忆读失败**不能让整次生成失败**：它是增强项，不是必需项。
     *    但必须留日志，否则「记忆静默失效」会被当成模型不听话，
     *    排查方向完全跑偏。
     */
    console.warn("[user-memory] 读取失败，本次按无记忆处理", error);
    return rest as T;
  }
}

/**
 * 出图/对话成功后把这次的提示词记进记忆。
 *
 * ⚠️ 用**用户原始提示词**（req.body.prompt），不是注入后的完整提示词 ——
 *    后者含上一轮的记忆，记回去会自我累积，几轮后记忆里全是自己的复制品。
 * ⚠️ 失败不影响主流程：返回值被忽略时异常会冒泡，所以这里显式 catch。
 */
async function rememberPromptQuietly(user: SessionUser, body: unknown) {
  try {
    const raw = body && typeof body === "object" ? (body as Record<string, unknown>).prompt : "";
    if (typeof raw !== "string" || !raw.trim()) return;
    const scope = readMemoryScope(body);
    // 没开本对话 / 电商记忆就不记（用户以为没开记忆，就不能偷偷记录）。
    if (!scope.enabled || !scope.scopeId) return;
    await recordPromptMemory(
      user.id,
      {
        prompt: raw,
        ...(requestedMemoryProjectId(body) ? { projectId: requestedMemoryProjectId(body)! } : {}),
        conversationId: scope.scopeId,
        createdAt: new Date().toISOString(),
      },
      scope.enabled
    );
  } catch (error) {
    console.warn("[user-memory] 提示词记录失败", error);
  }
}

async function reserveAiRouteUsage(input: {
  user: SessionUser;
  tracking: AiRouteTracking;
  request: unknown;
  taskId?: string;
}): Promise<AiUsageReservation> {
  const outputCount = requestedAiOutputCount(input.request);
  await assertCanUseAiImageModel({
    userId: input.user.id,
    model: input.tracking.model,
    outputCount,
    capabilityKey: input.tracking.capabilityKey,
  });
  const userMemoryContext = requestedUserMemoryContext(input.request);
  const quote = await quoteAdminAiUsage({
    capability: input.tracking.capabilityKey,
    outputCount,
    model: input.tracking.model,
    userMemoryContext,
  });
  /**
   * ⚠️ 事前余额校验，必须夹在报价之后、发请求之前。
   * 缺这一步时，0 积分账号可以无限调用 AI（扣费发生在上游返回之后，
   * 且 `Math.max(0, credits - x)` 扣到 0 就算完）。完整 rationale 见
   * admin-store.ts 的 assertUserCanAffordAiUsage。
   */
  const targetSize = requestedTargetSize(input.request);
  await assertUserCanAffordAiUsage({
    userId: input.user.id,
    capabilityKey: input.tracking.capabilityKey,
    outputCount,
    model: input.tracking.model,
    userMemoryContext,
    ...(targetSize ? { targetWidth: targetSize.width, targetHeight: targetSize.height } : {}),
  });
  const taskId = input.taskId || createAiReservationId("ai-request");
  const reservation = await reserveTestAccountAiUsage({
    userId: input.user.id,
    taskId,
    estimatedCredits: quote.chargedCredits,
  });
  return { taskId, active: reservation.status === "reserved" };
}

async function releaseAiRouteUsage(user: SessionUser, reservation?: AiUsageReservation) {
  if (!reservation?.active) return;
  await releaseTestAccountAiUsage({ userId: user.id, taskId: reservation.taskId });
}

function providerTokenUsage(result: unknown) {
  const usage = result && typeof result === "object"
    ? (result as { usage?: { promptTokens?: unknown; completionTokens?: unknown } }).usage
    : undefined;
  const promptTokens = typeof usage?.promptTokens === "number" ? usage.promptTokens : undefined;
  const completionTokens = typeof usage?.completionTokens === "number" ? usage.completionTokens : undefined;
  return { promptTokens, completionTokens };
}

function aiRequestErrorStatus(error: unknown) {
  /**
   * 余额不足是**业务分支**，不是服务器故障。
   * 返回 500 会让前端把它当成系统错误去重试，也会触发本不该有的告警。
   */
  if (error instanceof AiTaskTraceError) return error.status;
  if (error instanceof AiBillingError) return 402;
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (message.includes("无权使用该模型")) return 403;
  // 免费版锁默认模型（admin-store FREE_PLAN_MODEL_LOCK_MESSAGE）—— 权限问题，不是服务器故障。
  if (message.startsWith("免费版仅可使用默认模型")) return 403;
  if (message.includes("今日 AI 限额")) return 429;
  if (message.includes("测试账号")) return 403;
  return 500;
}

/** 402 响应体集中在这里，保证 13 个 AI 调用点形状一致 —— 前端靠 code 分流文案。 */
function aiBillingErrorBody(error: AiBillingError) {
  return {
    error: error.message,
    code: error.code,
    requiredCredits: error.requiredCredits,
    availableCredits: error.availableCredits,
  };
}

async function recordAiRouteUsage(input: {
  user: SessionUser;
  tracking: AiRouteTracking;
  startedAt: number;
  status: "success" | "failed";
  result?: unknown;
  error?: string;
  request?: unknown;
  trace?: AiTaskTrace;
  traceContext?: AiTaskTraceContext;
}) {
  const snapshot = getAiTaskTraceSnapshot(input.traceContext);
  if (input.trace) await recordAiTaskProviderTrace(input.trace.taskId, input.user.id, snapshot.providerTraces);
  const outputUnits = input.status === "success"
    ? input.tracking.outputUnits?.(input.result) || getImageOutputUnits(input.result)
    : 0;
  const providerTaskIds = Array.from(new Set([
    ...(input.tracking.providerTaskIds?.(input.result) || getProviderTaskIds(input.result) || []),
    ...snapshot.providerTaskIds,
  ]));
  if (input.trace && providerTaskIds.length) await recordAiTaskProviderTrace(input.trace.taskId, input.user.id,
    providerTaskIds.map((providerTaskId) => ({ providerTaskId, provider: input.tracking.provider })));

  const tokenUsage = providerTokenUsage(input.result);
  const userMemoryContext = requestedUserMemoryContext(input.request);
  const record = await recordAiUsage({
    userId: input.user.id,
    username: input.user.username,
    capability: input.tracking.capability,
    capabilityKey: input.tracking.capabilityKey,
    provider: input.tracking.provider,
    model: input.tracking.model || "auto",
    status: input.status,
    latencyMs: Date.now() - input.startedAt,
    // 把指令下发时刻透传下去，让任务追踪能展示真实的开始时间，
    // 而不是靠 createdAt 减 latencyMs 反推。
    startedAtMs: input.startedAt,
    failureReason: sanitizeAiTaskError(input.error),
    generationId: input.trace?.generationId,
    backendTaskId: input.trace?.taskId,
    parentTaskId: input.trace?.parentTaskId,
    source: input.trace?.source,
    providerRequestId: snapshot.providerRequestId,
    providerRequestIds: snapshot.providerRequestIds,
    outputUnits,
    // 按实际交付像素落档计费。失败的任务不计费，也就无需判定档位。
    resolutionTier: input.status === "success"
      ? getImageResolutionTier(input.result)
      : undefined,
    providerTaskId: providerTaskIds?.[0],
    providerTaskIds,
    inputTokens: tokenUsage.promptTokens,
    outputTokens: tokenUsage.completionTokens,
    userMemoryContext,
  });

  if (input.status !== "success") {
    await sendOpsNotification({
      title: `AI 任务失败 · ${input.tracking.capability}`,
      message: `${input.user.username} 调用 ${input.tracking.model || "auto"} 失败：${input.error || input.tracking.failureMessage}`,
      severity: "warning",
      category: "ai",
      metadata: {
        userId: input.user.id,
        provider: input.tracking.provider,
        model: input.tracking.model,
        capability: input.tracking.capabilityKey,
      },
    });
  }

  return record;
}

/**
 * AI 生图接口的 IP 级防刷闸门 —— **唯一实例**。
 *
 * ⚠️⚠️⚠️ 为什么挂在 handleTrackedAiRequest 里，而不是每个路由各写一份：
 *   生图相关路由有 13 个（generate / edit / erase / expand / ocr / text-replace …），
 *   逐个补必然漏，漏掉的那个就是攻击者刷 Key 的入口，且**零报错**。
 *   这个函数是它们共同的唯一漏斗，收口在这里 = 13 个出口一次全覆盖。
 *
 * ⚠️ 闸门必须在 `reserveAiRouteUsage`（预扣费）**之前**，否则恶意请求
 *   已经把积分扣了、把上游调了，限流再拦已经没有意义。
 */
const aiRateLimiter = new InMemoryRateLimiter(readRuleFromEnv(process.env));

/**
 * 是否信任反代注入的 X-Forwarded-For。
 *
 * ⚠️⚠️⚠️ 生产是 nginx 反代到 127.0.0.1:3002。若不信任 XFF，`req.socket.remoteAddress`
 *   恒为 127.0.0.1 —— **全站所有用户共用一个限流桶**，一个人刷满全站被 429。
 *   功能看起来"在工作"，语义却完全错了，而且零报错。
 * ⚠️ 反过来，本地直连时信任 XFF 会让客户端自己伪造 IP 绕过限流。
 *   所以用显式开关，不做自动猜测：生产置 1，本地默认 0。
 */
const trustProxyHeaders = process.env.TRUST_PROXY_HEADERS === "1"
  || process.env.NODE_ENV === "production";

async function acceptAiTask(req: express.Request, res: express.Response, user: SessionUser) {
  // 升级前已有的 24 小时结果任务仍可读取，不能借 trace 文档切换重跑或抢占旧 ID。
  const requestedId = aiTaskIdentifier(req.body?.taskId);
  if (requestedId) {
    const legacy = await getBackgroundImageTask(requestedId);
    if (legacy && legacy.ownerUserId !== user.id) throw new AiTaskTraceError("任务不存在", 404);
    if (legacy && !await getAiTaskTrace(requestedId)) {
      const { trace } = await beginAiTaskTrace({ ownerUserId: user.id, taskId: requestedId,
        generationId: legacy.generationId, parentTaskId: legacy.parentTaskId, source: legacy.source, route: req.path });
      if (legacy.status !== "pending") await finishAiTaskTrace(trace.taskId, user.id, {
        status: legacy.status, error: legacy.error, httpStatus: legacy.status === "failed" ? 500 : 200,
      });
      res.setHeader("X-Task-Id", encodeURIComponent(requestedId));
      res.status(legacy.status === "pending" ? 202 : legacy.status === "completed" && legacy.images?.length ? 200 : 409)
        .json({ ...legacy, generationId: trace.generationId, duplicate: true, code: legacy.status === "pending" ? "TASK_PENDING" : "TASK_ALREADY_PROCESSED" });
      return undefined;
    }
  }
  const accepted = await beginAiTaskTrace({
    ownerUserId: user.id, taskId: req.body?.taskId, generationId: req.body?.generationId,
    parentTaskId: req.body?.parentTaskId, source: req.body?.source, route: req.path,
  });
  res.setHeader("X-Task-Id", encodeURIComponent(accepted.trace.taskId));
  if (!accepted.created) {
    const background = await getBackgroundImageTask(accepted.trace.taskId);
    const hasResult = background?.ownerUserId === user.id && background.status === "completed" && !!background.images?.length;
    res.status(accepted.trace.status === "pending" ? 202 : hasResult ? 200 : 409).json({
      ...(background?.ownerUserId === user.id ? background : accepted.trace),
      taskId: accepted.trace.taskId, generationId: accepted.trace.generationId, duplicate: true,
      code: accepted.trace.status === "pending" ? "TASK_PENDING" : "TASK_ALREADY_PROCESSED",
      ...(!hasResult && accepted.trace.status !== "pending" ? { error: accepted.trace.error || "该任务已处理，请使用原结果或新任务 ID" } : {}),
    });
    return undefined;
  }
  return accepted.trace;
}

function tracedAiResponse(trace: AiTaskTrace | undefined, result: unknown) {
  return trace ? { ...(result && typeof result === "object" ? result : { result }), taskId: trace.taskId, generationId: trace.generationId,
    phase: trace.phase, providerStarted: trace.providerStarted, providerResponseStatus: trace.providerResponseStatus } : result;
}

async function completeAiTrace(trace: AiTaskTrace, context: AiTaskTraceContext, status: "completed" | "failed", error?: string, httpStatus = 200, providerStarted = true) {
  await recordAiTaskProviderTrace(trace.taskId, trace.ownerUserId, getAiTaskTraceSnapshot(context).providerTraces);
  Object.assign(trace, await finishAiTaskTrace(trace.taskId, trace.ownerUserId, { status, error, httpStatus, providerStarted }));
}

function backgroundProviderIds(context: AiTaskTraceContext, result?: {
  providerTaskId?: string; providerTaskIds?: string[]; providerRequestId?: string; providerRequestIds?: string[];
}) {
  const snapshot = getAiTaskTraceSnapshot(context);
  const providerTaskIds = Array.from(new Set([...snapshot.providerTaskIds, ...(result?.providerTaskIds || []), ...(result?.providerTaskId ? [result.providerTaskId] : [])]));
  const providerRequestIds = Array.from(new Set([...snapshot.providerRequestIds, ...(result?.providerRequestIds || []), ...(result?.providerRequestId ? [result.providerRequestId] : [])]));
  return { providerTaskId: providerTaskIds[0], providerTaskIds, providerRequestId: providerRequestIds[0], providerRequestIds };
}

async function handleTrackedAiRequest<T>(
  req: express.Request,
  res: express.Response,
  tracking: AiRouteTracking,
  handler: (user: SessionUser) => Promise<T>,
) {
  const startedAt = Date.now();
  let user: SessionUser | null = null;
  let reservation: AiUsageReservation | undefined;
  let successRecorded = false;
  let trace: AiTaskTrace | undefined;
  const traceContext: AiTaskTraceContext = {};
  let providerStarted = false;

  /*
   * 限流放在**最前面**：早于鉴权、早于预扣费。
   * 放在鉴权之后的话，未登录的刷量请求仍会每次去查一遍会话（打数据库），
   * 限流就挡不住数据库层面的压力。
   */
  const clientIp = resolveClientIp(
    req.headers as Record<string, unknown>,
    req.socket.remoteAddress,
    trustProxyHeaders,
  );
  const limit = aiRateLimiter.check(`${clientIp}|ai`);
  res.setHeader("X-RateLimit-Remaining", String(limit.remaining));
  if (!limit.allowed) {
    res.setHeader("Retry-After", String(limit.retryAfterSec));
    /*
     * ⚠️ 这里**不直接调** securityEventDetector —— 它是 startServer() 内的局部变量，
     *   模块级函数够不着。而且不需要：下方 app.use 的 finish 钩子会按
     *   classifyApplicationSecuritySignal(path, status) 把这条 429 自动归到
     *   `rate_limited` 规则里，连续触发会升级成安全告警。
     *   在这儿再调一次等于同一事件被记两遍，会让告警阈值提前触发。
     */
    console.warn(`[ai-rate-limit] 拦截刷量请求 ip=${clientIp} path=${req.path}`);
    res.status(429).json({
      error: `请求过于频繁，请 ${limit.retryAfterSec} 秒后再试`,
      code: "RATE_LIMITED",
      retryAfterSec: limit.retryAfterSec,
    });
    return;
  }

  try {
    user = await requireSessionUser(req, res);
    if (!user) return;
    trace = await acceptAiTask(req, res, user);
    if (!trace) return;
    traceContext.traceTaskId = trace.taskId;
    traceContext.onProviderTrace = async (entry) => { await recordAiTaskProviderTrace(trace!.taskId, user!.id, [entry]); };
    traceContext.onProviderSubmission = async (entry) => { await recordAiTaskProviderSubmission(trace!.taskId, user!.id, entry); };
    assertUserCanUseSelectableModel(user, resolveRequestAccessModel(req.body, tracking.model, tracking.capabilityKey), tracking.capabilityKey);
    /*
     * ⚠️⚠️⚠️ 记忆注入收口在这里 —— 13 条 AI 路由共用这一个入口。
     *
     * 刻意**直接改写 req.body**，而不是把记忆作为参数传给 handler：
     * 各路由的 handler 自己去读 req.body（`generateImages(req.body)`），
     * 走参数的话每个 handler 都要记得接一次，漏一个就是一条没有记忆的链路，
     * 且零报错 —— 正是「同一份逻辑的多个出口」这个踩过十四次的坑。
     * 📌 改写入口对象 = 新增路由自动继承，不需要任何人记得接。
     *
     * 放在预扣费**之前**：报价 / 余额校验 / 真实扣费都要看到同一份记忆，
     * 才会一致地加收记忆附加费（2026-10-17 用户拍板：成本由用户承担）。
     * 附加费只对 MEMORY_CONSUMING_CAPABILITIES 生效（抠图等不读提示词的不收）。
     * ⚠️ 记忆走独立字段，**不影响分辨率档位**（尺寸意图只读用户原话）。
     */
    if (req.body && typeof req.body === "object") {
      req.body = await withUserMemory(user, req.body as Record<string, unknown>, tracking.capabilityKey);
    }
    reservation = await reserveAiRouteUsage({ user, tracking, request: req.body, taskId: trace.taskId });
    providerStarted = true;
    const result = await runWithAiTaskTrace(traceContext, () => handler(user!));
    await recordAiRouteUsage({ user, tracking, startedAt, status: "success", result, request: req.body, trace, traceContext });
    successRecorded = true;
    await completeAiTrace(trace, traceContext, "completed");
    // 记忆只记成功的那次：失败的提示词记回去会污染后续参考。
    await rememberPromptQuietly(user, req.body);
    res.json(tracedAiResponse(trace, result));
  } catch (error) {
    const message = sanitizeAiTaskError(error instanceof Error ? error.message : tracking.failureMessage)!;
    if (trace && !successRecorded) await completeAiTrace(trace, traceContext, "failed", message, aiRequestErrorStatus(error), providerStarted);
    const billingError = error instanceof AiBillingError ? error : null;
    /**
     * 余额被拦时不记用量：请求还没发出去，记一条 failed
     * 会污染厂商维度的失败率，还会触发本不该有的 ops 告警。
     */
    if (user && providerStarted && !successRecorded && !billingError) {
      await recordAiRouteUsage({ user, tracking, startedAt, status: "failed", error: message, trace, traceContext });
    }
    if (!res.headersSent) {
      res.status(aiRequestErrorStatus(error)).json(tracedAiResponse(trace, billingError
        ? aiBillingErrorBody(billingError)
        : { error: message }));
    }
  } finally {
    if (user) await releaseAiRouteUsage(user, reservation);
  }
}

async function recordBillingPaymentFailureAndNotify(params: Parameters<typeof recordBillingPaymentFailure>[0]) {
  const result = await recordBillingPaymentFailure(params);
  await sendOpsNotification({
    title: "威富通支付异常",
    message: params.message,
    severity: "critical",
    category: "payment",
    metadata: {
      orderId: params.orderId,
      eventType: params.eventType,
      signatureValid: params.signatureValid,
      expectedAmountCents: params.expectedAmountCents,
    },
  });
  return result;
}

async function confirmWallytOrderPayment(orderId: string, actorName: string) {
  const order = await getBillingOrderForPayment(orderId);
  if (!order || order.status === "paid") return order;

  const raw = await queryWallytOrder(order.id);
  if (raw.status === "0" && raw.result_code === "0" && raw.trade_state === "SUCCESS") {
    await markBillingOrderPaid({
      orderId: order.id,
      actorName,
      expectedAmountCents: Number(raw.total_fee || order.amountCents),
      providerTransactionId: raw.transaction_id,
      eventType: actorName === "wallyt-auto-query" ? "wallyt_auto_query" : "wallyt_query",
    });
    return getBillingOrderForPayment(order.id);
  }

  if (raw.status === "0" && raw.result_code === "0" && (raw.trade_state === "CLOSED" || raw.trade_state === "PAYERROR")) {
    await recordBillingPaymentFailureAndNotify({
      orderId: order.id,
      actorName,
      expectedAmountCents: Number(raw.total_fee || order.amountCents),
      providerTransactionId: raw.transaction_id,
      signatureValid: true,
      eventType: "wallyt_query_failed",
      message: `威富通查询返回交易异常：${raw.trade_state}`,
    });
    return getBillingOrderForPayment(order.id);
  }

  return order;
}

function scheduleWallytPaymentConfirmation(orderId: string) {
  const attempts = [5_000, 15_000, 30_000, 60_000, 120_000];
  for (const delayMs of attempts) {
    setTimeout(() => {
      void confirmWallytOrderPayment(orderId, "wallyt-auto-query").catch((error) => {
        console.warn("[wallyt] auto payment confirmation failed", orderId, error instanceof Error ? error.message : error);
      });
    }, delayMs).unref?.();
  }
}

async function notifyAuthAction(action: AuthAction, body: Record<string, unknown>, result: { status: number; body: unknown }) {
  const responseBody = result.body && typeof result.body === "object" ? result.body as Record<string, unknown> : {};
  const username = typeof body.username === "string" ? body.username.trim() : "";
  const phone = typeof body.phone === "string" ? body.phone.replace(/[^\d]/g, "") : "";

  if ((action === "login" || action === "sms-login" || action === "sms-send-code") && result.status >= 400) {
    const target = action === "login"
      ? username || "unknown-login"
      : phone ? `phone:${phone.slice(0, 3)}****${phone.slice(-4)}` : "unknown-phone";
    const highRisk = result.status === 429;
    await recordRiskEvent({
      title: action === "login"
        ? highRisk ? "账号登录触发锁定" : "账号密码登录失败"
        : action === "sms-send-code"
          ? "短信验证码发送异常"
          : highRisk ? "短信验证码错误次数过多" : "短信验证码登录失败",
      detail: typeof responseBody.error === "string" ? responseBody.error : `auth ${action} failed with ${result.status}`,
      target,
      severity: highRisk ? "high" : "medium",
      actorName: "auth-risk",
      linkedSection: "risk",
    });
    return;
  }

  if (result.status < 200 || result.status >= 300) return;
  const user = responseBody.user && typeof responseBody.user === "object"
    ? responseBody.user as { username?: string; id?: string }
    : null;

  if ((action === "register" || action === "social" || action === "sms-login") && user?.username) {
    await sendOpsNotification({
      title: action === "sms-login" ? "短信验证码登录" : "新用户注册",
      message: `${user.username} 已完成${action === "sms-login" ? "短信验证码登录" : "注册"}`,
      severity: "info",
      category: "auth",
      metadata: { userId: user.id, action },
    });
  }

  if (action === "reset-password") {
    await sendOpsNotification({
      title: "用户密码已重置",
      message: "有用户完成了密码重置流程。",
      severity: "info",
      category: "auth",
    });
  }
}

async function storeImageResultForUser<T extends {
  images?: Array<{ src: string; width: number; height: number }>;
  providerTaskId?: string;
  providerTaskIds?: string[];
}>(result: T, username: string): Promise<T> {
  if (!result.images?.length) return result;
  const images = await storeGeneratedImagesForUser(result.images, username, {
    providerTaskId: result.providerTaskId,
    providerTaskIds: result.providerTaskIds,
  });
  return { ...result, images };
}

async function startServer() {
  // 在开始接受请求之前收敛重启遗留状态，避免把刚受理的新任务误判为中断。
  await failInterruptedAiTaskTraces();
  await failInterruptedBackgroundImageTasks();
  const app = express();
  const server = createServer(app);
  const orchestrator = new AIOrchestrator();
  const securityEventDetector = createSecurityEventDetector({
    secret: process.env.ADMIN_SESSION_SECRET || "",
    record: async (event) => {
      await recordRiskEvent({
        title: event.title,
        detail: event.detail,
        target: event.target,
        severity: event.severity,
        actorName: "security-detector",
        linkedSection: "risk",
      });
      if (event.severity === "high") {
        void sendOpsNotification({
          title: event.title,
          message: event.detail,
          severity: "critical",
          category: "security",
          metadata: { rule: event.rule, count: event.count, target: event.target },
        });
      }
    },
  });

  async function runBackgroundImageTask(input: Record<string, unknown>, user: SessionUser) {
    const capability = resolveBackgroundImageTaskCapability(input);
    const operation = typeof input.operation === "string" && input.operation.trim()
      ? input.operation.trim()
      : capability;
    switch (capability) {
      case "smart_background":
      case "create-background": {
        const result = await createProductBackground(input as Parameters<typeof createProductBackground>[0]);
        const stored = await storeImageResultForUser(result, user.username);
        return {
          result: stored,
          tracking: {
            capabilityKey: "smart_background" as const,
            capability: "智能产品图 / 海报一键生成",
            provider: "PicWish/佐糖 r-background",
            model: getRouteModel(input, "picwish-r-background"),
            failureMessage: "Create background failed",
          },
        };
      }
      case "image_edit":
      case "edit": {
        const result = await editImageWithPrompt(input as Parameters<typeof editImageWithPrompt>[0]);
        const stored = await storeImageResultForUser(result, user.username);
        return {
          result: stored,
          tracking: {
            capabilityKey: "image_edit" as const,
            capability: getImageEditCapabilityLabel(input),
            provider: getRouteImageProvider(input),
            model: getDefaultRouteImageModel(input),
            failureMessage: "Image edit failed",
          },
        };
      }
      case "background_removal":
      case "remove-background": {
        const result = await removeImageBackground(input as Parameters<typeof removeImageBackground>[0]);
        const stored = await storeImageResultForUser(result, user.username);
        return {
          result: stored,
          tracking: {
            capabilityKey: "background_removal" as const,
            capability: "抠图 / 去背景",
            provider: "PicWish/佐糖",
            model: getRouteModel(input, "picwish-segmentation"),
            failureMessage: "Background removal failed",
          },
        };
      }
      case "image_enhance":
      case "enhance": {
        const result = await enhanceImage(input as Parameters<typeof enhanceImage>[0]);
        const stored = await storeImageResultForUser(result, user.username);
        return {
          result: stored,
          tracking: {
            capabilityKey: "image_enhance" as const,
            capability: "高清图片生成",
            provider: "PicWish/佐糖",
            model: getRouteModel(input, "picwish-scale"),
            failureMessage: "Image enhancement failed",
          },
        };
      }
      case "watermark_removal":
      case "remove-watermark": {
        const result = await removeImageWatermark(input as Parameters<typeof removeImageWatermark>[0]);
        const stored = await storeImageResultForUser(result, user.username);
        return {
          result: stored,
          tracking: {
            capabilityKey: "watermark_removal" as const,
            capability: "去水印",
            provider: "PicWish/佐糖",
            model: getRouteModel(input, "picwish-watermark"),
            failureMessage: "Image watermark removal failed",
          },
        };
      }
      case "image_erase":
      case "erase": {
        const result = await eraseImageObjects(input as Parameters<typeof eraseImageObjects>[0]);
        const stored = await storeImageResultForUser(result, user.username);
        return {
          result: stored,
          tracking: {
            capabilityKey: "image_erase" as const,
            capability: "图片擦除",
            provider: "PicWish/佐糖",
            model: getRouteModel(input, "picwish-inpaint"),
            failureMessage: "Image erase failed",
          },
        };
      }
      case "element_background":
      case "element-background": {
        const result = await createElementBackgroundLayer(input as Parameters<typeof createElementBackgroundLayer>[0]);
        const stored = await storeImageResultForUser(result, user.username);
        return {
          result: stored,
          tracking: {
            capabilityKey: "image_erase" as const,
            capability: "编辑元素背景层",
            provider: "PicWish/佐糖",
            model: getRouteModel(input, "picwish-inpaint"),
            failureMessage: "Element background layer failed",
          },
        };
      }
      case "image_expansion":
      case "expand": {
        const imageSrc = typeof input.imageSrc === "string"
          ? input.imageSrc
          : typeof input.image_url === "string"
            ? input.image_url
            : typeof input.image_base64 === "string"
              ? input.image_base64
              : undefined;
        const maskSrc = typeof input.maskSrc === "string"
          ? input.maskSrc
          : typeof input.mask_url === "string"
            ? input.mask_url
            : typeof input.mask_base64 === "string"
              ? input.mask_base64
              : undefined;
        const result = await expandImageWithVodKling({
          ...input,
          imageSrc,
          maskSrc,
          prompt: typeof input.prompt === "string" && input.prompt.trim()
            ? input.prompt
            : DEFAULT_IMAGE_EXPANSION_PROMPT,
        });
        const stored = await storeImageResultForUser({
          images: result.images || [],
          image_base64: result.images?.[0]?.src?.split(";base64,")[1],
          model: VOD_IMAGE_EXPANSION_MODEL,
          providerTaskId: result.providerTaskId,
          providerTaskIds: result.providerTaskIds,
        }, user.username);
        return {
          result: stored,
          tracking: {
            capabilityKey: "image_expansion" as const,
            capability: "扩图 / 外延生成",
            provider: VOD_IMAGE_EXPANSION_PROVIDER,
            model: getRouteModel(input, VOD_IMAGE_EXPANSION_MODEL),
            failureMessage: "Image expansion failed",
          },
        };
      }
      case "text_to_image":
      default: {
        if (operation !== "generate" && capability !== "text_to_image") {
          throw new Error(`Unsupported background image task capability: ${capability}`);
        }
        const result = await orchestrator.run({
          ...input,
          capability: "text_to_image",
          intent: "text_to_image",
          operation: "generate",
        });
        const images = await storeGeneratedImagesForUser(result.images || [], user.username, {
          providerTaskId: result.providerTaskId,
          providerTaskIds: result.providerTaskIds,
        });
        const stored = { ...result, images };
        return {
          result: stored,
          tracking: {
            capabilityKey: capabilityFromOrchestrator(result.capability),
            capability: result.capability,
            // ⚠️ 不能用 result.route。orchestrator 的 route 来自
            // resolveModelRoute().provider，取值只有 "image" / "text"，
            // 那是「走哪条流水线」的分类，不是厂商名。写进去会让
            // 后台第三方接口面板永远看不到腾讯云 VOD / BKEEL 的调用数据。
            provider: resolveProviderByCapability(
              capabilityFromOrchestrator(result.capability),
              result.model,
            ),
            model: result.model,
            failureMessage: "Image generation failed",
          },
        };
      }
    }
  }

  app.use((req, res, next) => {
    const requestId = randomUUID();
    res.setHeader("X-Request-Id", requestId);
    res.setHeader("Access-Control-Expose-Headers", "X-Task-Id, X-Request-Id");
    if (/^\/api\/(?:images|ai)\//.test(req.path)) {
      res.on("finish", () => {
        if (res.statusCode >= 400 && !res.getHeader("X-Task-Id")) {
          console.warn(JSON.stringify({ event: "ai-request-rejected", requestId, route: req.path, status: res.statusCode }));
        }
      });
    }
    const allowedOrigin = getAllowedCorsOrigin(req.headers.origin);
    if (allowedOrigin) {
      res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
    // X-Model-Filename：3D 画布上传模型时携带原文件名（/api/models3d）。
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Model-Filename");

    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }

    next();
  });

  app.post("/api/billing/wallyt/callback", express.text({ type: ["text/xml", "application/xml", "*/xml", "*/*"], limit: "1mb" }), async (req, res) => {
    try {
      const rawBody = typeof req.body === "string" ? req.body : "";
      const payload = parseWallytXml(rawBody);
      const config = getWallytConfig();
      const orderId = payload.out_trade_no || "";
      const totalFee = Number(payload.total_fee || 0);
      const signatureValid = verifyWallytSignature(payload);

      if (!rawBody || !orderId || !signatureValid || payload.mch_id !== config.mchId || !isWallytPaymentSuccess(payload)) {
        await recordBillingPaymentFailureAndNotify({
          orderId,
          actorName: "wallyt",
          expectedAmountCents: Number.isFinite(totalFee) ? totalFee : undefined,
          providerTransactionId: payload.transaction_id,
          signatureValid,
          eventType: "wallyt_callback_failed",
          message: !rawBody
            ? "威富通回调为空"
            : !orderId
              ? "威富通回调缺少本地订单号"
              : !signatureValid
                ? "威富通回调验签失败"
                : payload.mch_id !== config.mchId
                  ? "威富通回调商户号不匹配"
                  : `威富通回调支付状态非成功：status=${payload.status || "-"} result_code=${payload.result_code || "-"} pay_result=${payload.pay_result || "-"}`,
        });
        res.type("text/plain").status(400).send("fail");
        return;
      }

      const order = await getBillingOrderForPayment(orderId);
      if (!order || order.amountCents !== totalFee) {
        await recordBillingPaymentFailureAndNotify({
          orderId,
          actorName: "wallyt",
          expectedAmountCents: totalFee,
          providerTransactionId: payload.transaction_id,
          signatureValid,
          eventType: "wallyt_callback_amount_mismatch",
          message: !order ? "威富通回调对应本地订单不存在" : "威富通回调金额与本地订单不一致",
        });
        res.type("text/plain").status(409).send("fail");
        return;
      }

      const result = await markBillingOrderPaid({
        orderId,
        actorName: "wallyt",
        expectedAmountCents: totalFee,
        providerTransactionId: payload.transaction_id,
        eventType: "wallyt_callback",
      });

      res.type("text/plain").status(result.status === 200 ? 200 : 409).send(result.status === 200 ? "success" : "fail");
    } catch (error) {
      console.error("[wallyt] callback failed", error instanceof Error ? error.message : error);
      res.type("text/plain").status(500).send("fail");
    }
  });

  // 独立小正文解析器必须早于通用25MB解析器；回调不经过用户鉴权/付费入口。
  app.use("/api/callbacks/tencent-vod", createVodCallbackRouter());
  app.use(express.json({ limit: "25mb" }));

  app.post("/internal/security-events", (req, res) => {
    const result = validateSecurityEventIngest({
      peerAddress: req.socket.remoteAddress,
      providedSecret: typeof req.headers["x-artx-security-ingest"] === "string"
        ? req.headers["x-artx-security-ingest"]
        : "",
      expectedSecret: process.env.SECURITY_EVENT_INGEST_SECRET,
      payload: req.body,
    });
    if (!result.accepted) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    void securityEventDetector.observe(result.signal);
    res.status(202).json({ accepted: true });
  });

  app.use((req, res, next) => {
    res.once("finish", () => {
      const rule = classifyApplicationSecuritySignal({ path: req.path, status: res.statusCode });
      const source = getSecurityEventSource(req);
      if (!rule || !source) return;
      void securityEventDetector.observe({ rule, source });
    });
    next();
  });

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.get("/api/community/wechat-group-qr/image", (_req, res) => {
    const externalUrl = (process.env.WECHAT_GROUP_QR_URL || process.env.COMMUNITY_WECHAT_GROUP_QR_URL || "").trim();
    res.setHeader("Cache-Control", "no-store, max-age=0");
    if (/^https?:\/\//i.test(externalUrl)) {
      res.redirect(302, externalUrl);
      return;
    }

    const qrPath = getWechatGroupQrPath();
    if (!fs.existsSync(qrPath)) {
      res.status(404).json({ error: "Wechat group QR is not configured" });
      return;
    }
    res.sendFile(qrPath);
  });

  app.get("/api/ai/models", async (_req, res) => {
    try {
      res.json(await listImageModelCatalog());
    } catch (error) {
      const message = error instanceof Error ? error.message : "Model catalog failed";
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/ai/model-entitlements", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      res.json(await getAiModelEntitlementsForUser(user.id));
    } catch (error) {
      const message = error instanceof Error ? error.message : "AI model entitlements failed";
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/images/proxy", async (req, res) => {
    try {
      const url = typeof req.query.url === "string" ? req.query.url.trim() : "";
      if (!/^https?:\/\//i.test(url)) {
        res.status(400).json({ error: "Invalid image url" });
        return;
      }

      const resolvedHuabanUrl = await resolveHuabanPinImageUrl(url).catch(() => "");
      const firstUrl = resolvedHuabanUrl || url;
      let response = await fetch(firstUrl, {
        redirect: "follow",
        headers: getImageProxyHeaders(firstUrl, firstUrl === url ? undefined : url),
      });
      if (!response.ok && firstUrl === url) {
        response = await fetch(firstUrl, {
          redirect: "follow",
          headers: getImageProxyDocumentHeaders(firstUrl),
        });
      }
      if (!response.ok) {
        res.status(response.status).json({ error: `Image fetch failed: ${response.status}` });
        return;
      }
      const contentType = response.headers.get("content-type") || "application/octet-stream";
      if (isImageContentType(contentType)) {
        const arrayBuffer = await response.arrayBuffer();
        res.setHeader("Content-Type", contentType);
        res.setHeader("Cache-Control", "public, max-age=300");
        res.send(Buffer.from(arrayBuffer));
        return;
      }

      if (!contentType.includes("text/html")) {
        res.status(415).json({ error: "URL did not return an image" });
        return;
      }

      const html = await response.text();
      const candidates = extractImageCandidatesFromHtml(html, response.url || url);
      for (const candidate of candidates) {
        try {
          const imageResponse = await fetch(candidate, {
            redirect: "follow",
            headers: getImageProxyHeaders(candidate, url),
          });
          if (!imageResponse.ok) continue;
          const imageContentType = imageResponse.headers.get("content-type") || "application/octet-stream";
          if (!isImageContentType(imageContentType)) continue;
          const arrayBuffer = await imageResponse.arrayBuffer();
          res.setHeader("Content-Type", imageContentType);
          res.setHeader("Cache-Control", "public, max-age=300");
          res.send(Buffer.from(arrayBuffer));
          return;
        } catch {
          // Try the next page image candidate.
        }
      }

      res.status(415).json({ error: "URL did not return an image" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Image proxy failed";
      res.status(500).json({ error: message });
    }
  });

  app.post("/api/ai/task-events", async (req, res) => {
    const user = await requireSessionUser(req, res);
    if (!user) return;
    try {
      const trace = await recordAiTaskClientEvent(user.id, req.body || {});
      res.setHeader("X-Task-Id", encodeURIComponent(trace.taskId));
      res.json(trace);
    } catch (error) {
      res.status(aiRequestErrorStatus(error)).json({ error: error instanceof Error ? error.message : "任务事件记录失败" });
    }
  });

  app.get("/api/ai/tasks/:taskId", async (req, res) => {
    const user = await requireSessionUser(req, res);
    if (!user) return;
    const trace = await getAiTaskTrace(req.params.taskId, user.id);
    if (!trace) { res.status(404).json({ error: "任务不存在" }); return; }
    res.setHeader("X-Task-Id", encodeURIComponent(trace.taskId));
    res.json(trace);
  });

  app.post("/api/images/generate", async (req, res) => {
    await handleTrackedAiRequest(req, res, {
      capabilityKey: "text_to_image",
      capability: "图片生成",
      provider: getRouteImageProvider(req.body),
      model: getDefaultRouteImageModel(req.body),
      failureMessage: "Image generation failed",
    }, async (user) => {
      const result = await generateImages(req.body);
      const images = await storeGeneratedImagesForUser(result.images, user.username);
      return { ...result, images };
    });
  });

  app.post("/api/images/tasks", async (req, res) => {
    const user = await requireSessionUser(req, res);
    if (!user) return;
    let trace: AiTaskTrace | undefined;
    try {
      trace = await acceptAiTask(req, res, user);
      if (!trace) return;
    } catch (error) {
      res.status(aiRequestErrorStatus(error)).json({ error: error instanceof Error ? error.message : "任务创建失败" });
      return;
    }
    const taskId = trace.taskId;
    const traceContext: AiTaskTraceContext = {
      traceTaskId: taskId,
      onProviderTrace: async (entry) => { await recordAiTaskProviderTrace(taskId, user.id, [entry]); },
      onProviderSubmission: async (entry) => { await recordAiTaskProviderSubmission(taskId, user.id, entry); },
    };
    let taskCapability;
    try {
      taskCapability = resolveBackgroundImageTaskCapability(req.body || {});
    } catch (error) {
      const message = sanitizeAiTaskError(error instanceof Error ? error.message : "Image generation failed")!;
      await completeAiTrace(trace, traceContext, "failed", message, 400, false);
      res.status(400).json(tracedAiResponse(trace, { error: message, status: "failed" }));
      return;
    }
    const preflightTracking = getBackgroundImageTaskPreflightTracking(req.body || {}, taskCapability);
    let reservation: AiUsageReservation;
    try {
      assertUserCanUseSelectableModel(user, preflightTracking.model, preflightTracking.capabilityKey);
      // 与 handleTrackedAiRequest / orchestrate 同口径：先注入记忆再报价，
      // 否则这条后台出图路线既不带记忆、也不收附加费（多出口事故族）。
      if (req.body && typeof req.body === "object") {
        req.body = await withUserMemory(user, req.body as Record<string, unknown>, preflightTracking.capabilityKey);
      }
      reservation = await reserveAiRouteUsage({ user, tracking: preflightTracking, request: req.body, taskId });
    } catch (error) {
      const billingError = error instanceof AiBillingError ? error : null;
      const message = sanitizeAiTaskError(error instanceof Error ? error.message : "Image generation failed")!;
      await completeAiTrace(trace, traceContext, "failed", message, aiRequestErrorStatus(error), false);
      res.status(aiRequestErrorStatus(error)).json(tracedAiResponse(trace, billingError
        ? aiBillingErrorBody(billingError) : { error: message, status: "failed" }));
      return;
    }

    const task: BackgroundImageTask = {
      taskId,
      generationId: trace.generationId,
      parentTaskId: trace.parentTaskId,
      source: trace.source,
      status: "pending",
      input: {},
      ownerUserId: user.id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    // ⚠️ 必须先 await 落库再 res.json：前端拿到 taskId 就会立刻开始轮询，
    //    先回包再写库会出现「刚创建就查不到 → 404 → 被当成致命错误」的窗口。
    try {
      await saveBackgroundImageTask(task);
    } catch (error) {
      await releaseAiRouteUsage(user, reservation);
      const message = "图片任务持久化失败，请重新生成";
      await completeAiTrace(trace, traceContext, "failed", message, 503, false);
      res.status(503).json(tracedAiResponse(trace, { error: message }));
      return;
    }
    res.json(task);

    void (async () => {
      let successRecorded = false;
      try {
        const { result, tracking } = await runWithAiTaskTrace(traceContext, () => runBackgroundImageTask(req.body, user));
        await recordAiRouteUsage({
          user,
          tracking,
          startedAt: task.createdAt,
          status: "success",
          result,
          request: req.body,
          trace, traceContext,
        });
        successRecorded = true;
        // 结果先独立落库；重试只包含保存，不重跑供应商或成功计费。
        try {
          await persistBackgroundImageTaskResult({
            ...task,
            status: "completed",
            images: result.images || [],
            ...backgroundProviderIds(traceContext, result),
            updatedAt: Date.now(),
          });
        } finally {
          try {
            await completeAiTrace(trace!, traceContext, "completed");
          } catch (error) {
            console.warn("[ai-task-trace] 成功任务追踪持久化失败", {
              taskId, error: sanitizeAiTaskError(error instanceof Error ? error.message : "未知错误"),
            });
          }
        }
      } catch (error) {
        if (successRecorded) {
          console.warn("[ai-task-trace] 成功任务收尾持久化失败", { taskId });
          return;
        }
        const message = sanitizeAiTaskError(error instanceof Error ? error.message : "Image generation failed")!;
        try {
          await completeAiTrace(trace!, traceContext, "failed", message, 500);
        } catch {
          console.warn("[ai-task-trace] 失败任务追踪持久化失败", { taskId });
        }
        try {
          await recordAiRouteUsage({
          user,
          tracking: preflightTracking,
          startedAt: task.createdAt,
          status: "failed",
          error: message,
          trace, traceContext,
          });
        } catch (recordError) {
          console.warn("[ai-usage] failed to record background task", recordError instanceof Error ? recordError.message : "unknown error");
        }
        await persistBackgroundImageTaskResult({
          ...task,
          status: "failed",
          error: message,
          ...backgroundProviderIds(traceContext),
          updatedAt: Date.now(),
        });
      } finally {
        await releaseAiRouteUsage(user, reservation);
      }
    })().catch(() => {
      console.warn("[ai-task-trace] 后台任务收尾失败", { taskId });
    });
  });

  app.get("/api/images/tasks/:taskId", async (req, res) => {
    const user = await requireSessionUser(req, res);
    if (!user) return;
    const rawTask = await getBackgroundImageTask(req.params.taskId);
    const task = rawTask ? resolveBackgroundImageTask(rawTask) : undefined;
    const trace = await getAiTaskTrace(req.params.taskId, user.id);
    if (!task || task.ownerUserId !== user.id) {
      // 幂等请求可能先于结果表创建返回；已受理的 trace 不应短暂变成 404。
      if (trace && trace.route !== "client-event") {
        res.setHeader("X-Task-Id", encodeURIComponent(trace.taskId));
        if (trace.status === "pending") res.status(202).json(trace);
        else res.status(409).json({ ...trace, code: "TASK_ALREADY_PROCESSED", error: trace.error || "该任务已处理，结果暂不可用" });
        return;
      }
      res.status(404).json({ error: "Image task not found", taskId: req.params.taskId, status: "failed" });
      return;
    }
    res.setHeader("X-Task-Id", encodeURIComponent(task.taskId));
    // 超时仅为本次查询的展示状态；后台执行仍可能成功，不能写回旧快照或终结 trace。
    res.json({ ...task, ...(trace ? {
      ...backgroundProviderIds({ providerTraces: trace.providerTraces }, task),
      phase: trace.phase, providerStarted: trace.providerStarted, providerResponseStatus: trace.providerResponseStatus,
    } : {}) });
  });

  app.post("/api/images/remove-background", async (req, res) => {
    await handleTrackedAiRequest(req, res, {
      capabilityKey: "background_removal",
      capability: "抠图 / 去背景",
      provider: "PicWish/佐糖",
      model: getRouteModel(req.body, "picwish-segmentation"),
      failureMessage: "Background removal failed",
    }, async (user) => {
      const result = await removeImageBackground(req.body);
      return storeImageResultForUser(result, user.username);
    });
  });

  app.post("/api/images/enhance", async (req, res) => {
    await handleTrackedAiRequest(req, res, {
      capabilityKey: "image_enhance",
      capability: "高清图片生成",
      provider: "PicWish/佐糖",
      model: getRouteModel(req.body, "picwish-scale"),
      failureMessage: "Image enhancement failed",
    }, async (user) => {
      const result = await enhanceImage(req.body);
      return storeImageResultForUser(result, user.username);
    });
  });

  app.post("/api/images/remove-watermark", async (req, res) => {
    await handleTrackedAiRequest(req, res, {
      capabilityKey: "watermark_removal",
      capability: "去水印",
      provider: "PicWish/佐糖",
      model: getRouteModel(req.body, "picwish-watermark"),
      failureMessage: "Image watermark removal failed",
    }, async (user) => {
      const result = await removeImageWatermark(req.body);
      return storeImageResultForUser(result, user.username);
    });
  });

  app.post("/api/images/create-background", async (req, res) => {
    await handleTrackedAiRequest(req, res, {
      capabilityKey: "smart_background",
      capability: "智能产品图 / 海报一键生成",
      provider: "PicWish/佐糖 r-background",
      model: getRouteModel(req.body, "picwish-r-background"),
      failureMessage: "Create background failed",
    }, async (user) => {
      const result = await createProductBackground(req.body);
      return storeImageResultForUser(result, user.username);
    });
  });

  app.get("/api/images/background-templates", async (req, res) => {
    try {
      const templates = await getPicWishBackgroundTemplates();
      res.json({ templates });
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : "PicWish background templates unavailable" });
    }
  });

  app.post("/api/images/ocr", async (req, res) => {
    await handleTrackedAiRequest(req, res, {
      capabilityKey: "image_ocr",
      capability: "图片 OCR / 文案提取",
      // OCR 已统一走 gpt-6-luna 的多模态 chat，不再由请求体或图片模型 env 改写。
      provider: IMAGE_PROVIDER_RELAY,
      model: DEFAULT_TEXT_MODEL,
      failureMessage: "Image OCR failed",
      outputUnits: () => 1,
    }, async () => {
      const result = await extractImageText(req.body);
      return result;
    });
  });

  app.post("/api/images/edit", async (req, res) => {
    await handleTrackedAiRequest(req, res, {
      capabilityKey: "image_edit",
      capability: getImageEditCapabilityLabel(req.body || {}),
      provider: getRouteImageProvider(req.body),
      model: getDefaultRouteImageModel(req.body),
      failureMessage: "Image edit failed",
    }, async (user) => {
      const result = await editImageWithPrompt(req.body);
      return storeImageResultForUser(result, user.username);
    });
  });

  app.post("/api/images/text-replace", async (req, res) => {
    await handleTrackedAiRequest(req, res, {
      capabilityKey: "image_edit",
      capability: "图片文字替换",
      provider: getRouteImageProvider(req.body),
      model: getDefaultRouteImageModel(req.body),
      failureMessage: "Text replacement failed",
    }, async (user) => {
      // First extract text from image
      const ocrResult = await extractImageText({
        imageSrc: req.body.imageSrc,
        model: req.body.ocrModel,
      });
      
      // Then replace the specified text regions
      const result = await replaceImageText(
        req.body,
        ocrResult,
        editImageWithPrompt
      );
      
      return storeImageResultForUser(result, user.username);
    });
  });

  app.post("/api/images/erase", async (req, res) => {
    await handleTrackedAiRequest(req, res, {
      capabilityKey: "image_erase",
      capability: "图片擦除",
      provider: "PicWish/佐糖",
      model: getRouteModel(req.body, "picwish-remove-unwanted-object"),
      failureMessage: "Image erase failed",
    }, async (user) => {
      const result = await eraseImageObjects(req.body);
      return storeImageResultForUser(result, user.username);
    });
  });

  app.post("/api/images/expand", async (req, res) => {
    await handleTrackedAiRequest(req, res, {
      capabilityKey: "image_expansion",
      capability: "扩图 / 外延生成",
      provider: VOD_IMAGE_EXPANSION_PROVIDER,
      model: getRouteModel(req.body, VOD_IMAGE_EXPANSION_MODEL),
      failureMessage: "Image expansion failed",
    }, async (user) => {
      const imageSrc = req.body?.imageSrc || req.body?.image_url || req.body?.image_base64;
      const maskSrc = req.body?.maskSrc || req.body?.mask_url || req.body?.mask_base64;
      const result = await expandImageWithVodKling({
        ...req.body,
        imageSrc,
        maskSrc,
        prompt: req.body?.prompt || DEFAULT_IMAGE_EXPANSION_PROMPT,
      });
      const stored = await storeImageResultForUser({
        images: result.images || [],
        image_base64: result.images?.[0]?.src?.split(";base64,")[1],
        model: VOD_IMAGE_EXPANSION_MODEL,
        providerTaskId: result.providerTaskId,
        providerTaskIds: result.providerTaskIds,
      }, user.username);
      return stored;
    });
  });

  app.post("/api/llm", async (req, res) => {
    await handleTrackedAiRequest(req, res, {
      capabilityKey: "text_generation",
      capability: "提示词优化 / 文案生成",
      provider: "AI_TEXT",
      model: DEFAULT_TEXT_MODEL,
      failureMessage: "AI request failed",
      outputUnits: () => 1,
    }, async () => {
      const result = await generateText(req.body);
      return result;
    });
  });

  app.post("/api/references/search", async (req, res) => {
    try {
      const query = typeof req.body?.query === "string" ? req.body.query : "";
      const limit = typeof req.body?.limit === "number" ? req.body.limit : 10;
      const offset = typeof req.body?.offset === "number" ? req.body.offset : 0;
      const excludeSrcs = Array.isArray(req.body?.excludeSrcs)
        ? req.body.excludeSrcs.filter((src: unknown): src is string => typeof src === "string") : [];
      const result = await searchReferenceImages(query, limit, { offset, excludeSrcs });
      res.json(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Reference search failed";
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/inspiration/references", (req, res) => {
    const group = typeof req.query.group === "string" ? req.query.group : undefined;
    const subcategory = typeof req.query.subcategory === "string" ? req.query.subcategory : undefined;
    const sourceSite = typeof req.query.sourceSite === "string" ? req.query.sourceSite : undefined;
    const limit = typeof req.query.limit === "string" ? Number(req.query.limit) : undefined;
    const offset = typeof req.query.offset === "string" ? Number(req.query.offset) : undefined;
    const verifiedPromptOnly = req.query.verifiedPromptOnly === "1" || req.query.verifiedPromptOnly === "true";
    res.json(getInspirationReferences({ group, subcategory, sourceSite, limit, offset, verifiedPromptOnly }));
  });

  app.get("/api/cross-border-commerce/markets", (req, res) => {
    const includeReview = req.query.includeReview === "true";
    res.json({
      version: CROSS_BORDER_COMMERCE_VERSION,
      markets: CROSS_BORDER_MARKETS.map(market => ({
        ...market,
        platforms: getAvailableCrossBorderPlatforms(market.id, includeReview),
      })),
      categories: CROSS_BORDER_CATEGORIES,
      templates: CROSS_BORDER_TEMPLATES,
      governance: {
        reviewCadence: "平台规格与政策每月复核；紧急变更立即标记运营复核。",
        disclaimer:
          "ArtX 仅提供创意风险提示，不构成法律、税务、商标或平台审核意见。",
      },
    });
  });

  app.post("/api/cross-border-commerce/risk-check", (req, res) => {
    try {
      res.json(
        evaluateCrossBorderCommerceRisk(req.body as CrossBorderComposeInput)
      );
    } catch (error) {
      res.status(400).json({
        error:
          error instanceof Error ? error.message : "电商创意风险检查失败",
      });
    }
  });

  app.post("/api/cross-border-commerce/compose", async (req, res) => {
    try {
      const request = req.body as CrossBorderComposeInput;
      const context = composeCrossBorderCommerceContext(request);
      const session = await getSessionUserFromAuthorization(
        req.headers.authorization
      );
      const sessionUser =
        session.status === 200 && session.body && "user" in session.body
          ? (session.body.user as { id?: string; username?: string })
          : null;
      const record = await recordCrossBorderCommerceGeneration({
        request,
        context,
        user:
          sessionUser?.id && sessionUser.username
            ? { id: sessionUser.id, username: sessionUser.username }
            : undefined,
      });
      res.json({ context, auditRecordId: record.id });
    } catch (error) {
      res.status(400).json({
        error:
          error instanceof Error ? error.message : "电商生成上下文组合失败",
      });
    }
  });

  app.post("/api/ai/orchestrate", async (req, res) => {
    const startedAt = Date.now();
    let user: SessionUser | null = null;
    let reservation: AiUsageReservation | undefined;
    let successRecorded = false;
    let trace: AiTaskTrace | undefined;
    const traceContext: AiTaskTraceContext = {};
    let providerStarted = false;
    // 提到 try 外面：catch 分支要复用它的 provider / model 归属，
    // 否则失败记录会退回到「按请求体猜」，与成功记录对不上号。
    let preflightTracking: AiRouteTracking | undefined;
    try {
      user = await requireSessionUser(req, res);
      if (!user) return;
      trace = await acceptAiTask(req, res, user);
      if (!trace) return;
      traceContext.traceTaskId = trace.taskId;
      traceContext.onProviderTrace = async (entry) => { await recordAiTaskProviderTrace(trace!.taskId, user!.id, [entry]); };
      traceContext.onProviderSubmission = async (entry) => { await recordAiTaskProviderSubmission(trace!.taskId, user!.id, entry); };
      const preflightCapabilityKey = requestedOrchestratorCapability(req.body);
      // 文本预检沿用原 tracking 型号；手选权限另按本次型号校验，实际执行可有序降级。
      const preflightModel = preflightCapabilityKey === "text_generation"
        ? DEFAULT_TEXT_MODEL
        : getRouteModel(req.body, "auto");
      preflightTracking = {
        capabilityKey: preflightCapabilityKey,
        capability: typeof req.body?.capability === "string" ? req.body.capability : "AI 编排",
        // 原来硬编码 "AI"，与健康度列表里任何一个厂商名都不相等，
        // 这些记录在后台成本分组里变成没有归属的孤儿。
        provider: resolveProviderByCapability(preflightCapabilityKey, preflightModel),
        model: preflightModel,
        failureMessage: "AI orchestration failed",
      };
      assertUserCanUseSelectableModel(user, resolveRequestAccessModel(req.body, preflightTracking.model, preflightTracking.capabilityKey), preflightTracking.capabilityKey);
      /*
       * ⚠️⚠️⚠️ orchestrate **不走** handleTrackedAiRequest，所以这里必须
       * 单独注入一次记忆。漏了这一处的后果是「画布对话有记忆、编排链路没有」，
       * 且零报错 —— 正是「同一份逻辑的多个出口」这个踩过十四次的坑。
       */
      if (req.body && typeof req.body === "object") {
        req.body = await withUserMemory(user, req.body as Record<string, unknown>, preflightTracking.capabilityKey);
      }
      reservation = await reserveAiRouteUsage({ user, tracking: preflightTracking, request: req.body, taskId: trace.taskId });
      providerStarted = true;
      const result = await runWithAiTaskTrace(traceContext, () => orchestrator.run(req.body));
      if (result.images?.length) {
        const images = await storeGeneratedImagesForUser(result.images, user.username, {
          providerTaskId: result.providerTaskId,
          providerTaskIds: result.providerTaskIds,
        });
        const storedResult = { ...result, images };
        await recordAiRouteUsage({
          user,
          tracking: {
            capabilityKey: capabilityFromOrchestrator(result.capability),
            capability: result.capability,
            // 同上：result.route 是流水线分类（image/text），不是厂商名。
            provider: resolveProviderByCapability(
              capabilityFromOrchestrator(result.capability),
              result.model,
            ),
            model: result.model,
            failureMessage: "AI orchestration failed",
          },
          startedAt,
          status: "success",
          result: storedResult,
          request: req.body,
          trace, traceContext,
        });
        successRecorded = true;
        await completeAiTrace(trace, traceContext, "completed");
        await rememberPromptQuietly(user, req.body);
        res.json(tracedAiResponse(trace, storedResult));
        return;
      }
      await recordAiRouteUsage({
        user,
        tracking: {
          capabilityKey: capabilityFromOrchestrator(result.capability),
          capability: result.capability,
          provider: resolveProviderByCapability(
            capabilityFromOrchestrator(result.capability),
            result.model,
          ),
          model: result.model,
          failureMessage: "AI orchestration failed",
          outputUnits: () => 1,
        },
        startedAt,
        status: "success",
        result,
        request: req.body,
        trace, traceContext,
      });
      successRecorded = true;
      await completeAiTrace(trace, traceContext, "completed");
      await rememberPromptQuietly(user, req.body);
      res.json(tracedAiResponse(trace, result));
    } catch (error) {
      const message = sanitizeAiTaskError(error instanceof Error ? error.message : "AI orchestration failed")!;
      if (trace && !successRecorded) await completeAiTrace(trace, traceContext, "failed", message, aiRequestErrorStatus(error), providerStarted);
      const billingError = error instanceof AiBillingError ? error : null;
      // 预检拒绝只写 trace，不污染供应商失败率与费用。
      if (user && providerStarted && !successRecorded && !billingError) {
        await recordAiRouteUsage({
          user,
          tracking: {
            capabilityKey: preflightTracking?.capabilityKey || "text_generation",
            capability: typeof req.body?.capability === "string" ? req.body.capability : "ai_orchestration",
            // 失败记录同样要有正确归属，否则「失败率」在厂商维度上永远是 0。
            provider: preflightTracking?.provider
              || resolveProviderByCapability("text_generation", DEFAULT_TEXT_MODEL),
            model: preflightTracking?.model || DEFAULT_TEXT_MODEL,
            failureMessage: "AI orchestration failed",
          },
          startedAt,
          status: "failed",
          error: message,
          trace, traceContext,
        });
      }
      if (!res.headersSent) {
        res.status(aiRequestErrorStatus(error)).json(tracedAiResponse(trace, billingError
          ? aiBillingErrorBody(billingError)
          : { error: message }));
      }
    } finally {
      if (user) await releaseAiRouteUsage(user, reservation);
    }
  });

  app.get("/api/brand-kits", async (_req, res) => {
    try {
      const kits = await listBrandKits();
      res.json({ kits });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Brand kit list failed";
      res.status(500).json({ error: message });
    }
  });

  app.post("/api/brand-kits", async (req, res) => {
    try {
      const kit = await createBrandKit(req.body);
      res.json({ kit });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Brand kit save failed";
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/brand-kits/:id", async (req, res) => {
    try {
      const kit = await getBrandKit(req.params.id);
      if (!kit) {
        res.status(404).json({ error: "Brand kit not found" });
        return;
      }
      res.json({ kit });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Brand kit read failed";
      res.status(500).json({ error: message });
    }
  });

  app.delete("/api/brand-kits/:id", async (req, res) => {
    try {
      const deleted = await deleteBrandKit(req.params.id);
      res.json({ deleted });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Brand kit delete failed";
      res.status(500).json({ error: message });
    }
  });

  /*
   * 工作台 / 画布的跨设备云端同步。
   *
   * ⚠️⚠️ 用户身份**恒取自会话**（requireSessionUser），
   *    绝不接受请求体里的 userId —— 否则任何登录用户都能读写别人的画布。
   *    这条与 /api/invite/toggle-accept 是同一条防线，
   *    server/credit-transfer-ban.test.ts 也在盯着这个写法。
   */
  app.get("/api/workspace/sync", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      const document = await getWorkspaceSyncDocument(user.id);
      res.json({ document });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Workspace sync read failed";
      res.status(500).json({ error: message });
    }
  });

  /*
   * 上行并合并。
   *
   * ⚠️ 语义是 **merge 而非 replace**：服务端把客户端载荷按条目 id
   *    逐项合并进云端文档（shared/workspace-sync.ts 的 mergeWorkspaceSync），
   *    并在同一条串行写队列里完成 load→merge→save。
   *    直接整份覆盖会让两台电脑互相抹掉对方的新建画布，且零报错。
   *
   * 返回合并后的完整文档，客户端据此回写本地 —— 一次往返同时完成上行与下行。
   */
  app.put("/api/workspace/sync", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      const document = await mergeWorkspaceSyncDocument(user.id, req.body);
      res.json({ document });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Workspace sync failed";
      res.status(500).json({ error: message });
    }
  });

  /*
   * 工作台项目封面上传（跨设备可见）。
   *
   * 客户端把 base64 缩略图传上来，落盘到 <uploadsRoot>/covers/<userId>/<projectId>/，
   * 返回 /uploads/covers/... 的 URL。该 URL 不是 data: 串，不会被
   * stripInlineImagesForSync 剥掉，随项目同步到同账号的其它设备。
   *
   * ⚠️ 用户身份恒取自会话（与 /api/workspace/sync 同一条防线）。
   */
  app.post("/api/workspace/project-cover", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      const result = await storeProjectCover({
        userId: user.id,
        projectId: req.body?.projectId,
        dataUrl: req.body?.dataUrl,
      });
      res.json(result);
    } catch (error) {
      if (error instanceof ProjectCoverError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : "Project cover upload failed";
      res.status(500).json({ error: message });
    }
  });

  /*
   * 按账号的长期记忆 / 上下文开关。
   *
   * ⚠️⚠️ 用户身份**恒取自会话**（requireSessionUser），绝不接受请求体里的 userId ——
   *    否则任何登录用户都能读写别人的设计习惯，还能借此往别人的
   *    出图提示词里注入内容。与 /api/workspace/sync 是同一条防线。
   */
  app.get("/api/user/memory", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      const document = await getUserMemoryDocument(user.id);
      const { planId, limits } = await memoryLimitsForUser(user.id);
      res.json({ document, ...memoryLimitsPayload(planId, limits) });
    } catch (error) {
      const message = error instanceof Error ? error.message : "User memory read failed";
      res.status(500).json({ error: message });
    }
  });

  /*
   * ⚠️ **patch 语义，不是整份替换。**
   *    个人中心只管长期记忆文本、画布开关只管开关，二者是两个独立界面。
   *    按整份替换的话，用户在个人中心按一次保存就会把项目记忆和
   *    历史提示词全部清空，且零报错。锁在 server/user-memory-store.test.ts。
   */
  app.put("/api/user/memory", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
      // Skill 超限直接拒收（413），不静默截断：截半的 Skill 会丢掉后半段规则且用户察觉不到。
      if (typeof body.skill === "string" && isSkillOversized(body.skill)) {
        res.status(413).json({
          error: `Skill 过大（${body.skill.trim().length} 字，上限 ${SKILL_DIMENSION_LIMIT} 字），请精简之后再上传`,
          code: "SKILL_TOO_LARGE",
        });
        return;
      }
      const { planId, limits } = await memoryLimitsForUser(user.id);
      const document = await updateUserMemorySettings(user.id, {
        ...(body.longTerm !== undefined ? { longTerm: body.longTerm } : {}),
        // 四维度长期记忆（长期记忆页 / 个人中心共用），逐字段 patch。
        ...(body.projectMemory !== undefined ? { projectMemory: body.projectMemory } : {}),
        ...(body.skill !== undefined ? { skill: body.skill } : {}),
        ...(body.generalRules !== undefined ? { generalRules: body.generalRules } : {}),
        ...(body.regularMemory !== undefined ? { regularMemory: body.regularMemory } : {}),
        ...(body.contextEnabled !== undefined ? { contextEnabled: body.contextEnabled } : {}),
        ...(body.ecommerceMemoryEnabled !== undefined ? { ecommerceMemoryEnabled: body.ecommerceMemoryEnabled } : {}),
      }, limits);
      res.json({ document, ...memoryLimitsPayload(planId, limits) });
    } catch (error) {
      const message = error instanceof Error ? error.message : "User memory save failed";
      res.status(500).json({ error: message });
    }
  });

  /** 记一条项目记忆（同 projectId 覆盖；note 为空等于删除）。 */
  app.put("/api/user/memory/project", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
      const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
      if (!projectId) {
        res.status(400).json({ error: "Missing projectId" });
        return;
      }
      const document = await saveProjectMemory(user.id, {
        projectId,
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        note: typeof body.note === "string" ? body.note : "",
        updatedAt: new Date().toISOString(),
      });
      res.json({ document });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Project memory save failed";
      res.status(500).json({ error: message });
    }
  });

  /*
   * 查询当前用户「即将过期」的生成图。
   *
   * 为什么需要它：图片落盘后没有任何元数据记录创建时间，前端手里只有
   * 一个 /uploads/... 的 URL 字符串，算不出这张图还能活多久。服务端读
   * mtime 是目前唯一的时间来源，也正是清理逻辑判定过期用的同一个字段 ——
   * 两边必须同源，否则会出现「提示还剩 3 天、今晚就被删」的错位。
   *
   * ⚠️ 只返回当前会话用户自己的图：用户名来自会话而不是 query 参数，
   *    否则任何人都能靠猜用户名枚举别人的文件列表。
   */
  app.get("/api/uploads/expiry", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      const { retentionDays, warningDays, entries } = await listExpiringUploadsForUser(user.username);
      res.json({
        retentionDays,
        warningDays,
        entries,
        warningCount: entries.length,
        minDaysLeft: entries.length > 0 ? entries[0].daysLeft : null,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Upload expiry query failed";
      res.status(500).json({ error: message });
    }
  });

  /**
   * 3D 画布模型文件（FBX / OBJ / GLB / GLTF）：上传 ≤60MB、只存 48 小时、仅本人可读、no-store 不留底。
   * 请求体是原始二进制（application/octet-stream），不会被上面的 express.json 消费，
   * 由 handleModel3DUpload 以流方式边写边计数。实现见 server/model3d-routes.ts。
   */
  app.post("/api/models3d", async (req, res) => {
    const user = await requireSessionUser(req, res);
    if (!user) return;
    await handleModel3DUpload(req, res, user.username);
  });

  app.get("/api/models3d/:modelId", async (req, res) => {
    const user = await requireSessionUser(req, res);
    if (!user) return;
    await handleModel3DGet(req, res, user.username, req.params.modelId);
  });

  app.delete("/api/models3d/:modelId", async (req, res) => {
    const user = await requireSessionUser(req, res);
    if (!user) return;
    await handleModel3DDelete(req, res, user.username, req.params.modelId);
  });

  // ─── 3D 生成任务 ───────────────────────────────────────────────────────────

  /**
   * POST /api/threed/generate
   * body: { prompt, model?, referenceImageUrl?, taskId? }
   * 立即返回 { taskId, status: "pending", ... }，后台异步生成。
   *
   * ⚠️ 不能用 handleTrackedAiRequest：那个函数是同步请求-响应模式，
   *    在 handler 返回后立即记录 success + 释放预扣费，
   *    而 3D 生成是后台异步任务，真正的成功/失败在几秒后才发生。
   *    正确模式完全参照 /api/images/tasks（第 1724 行）。
   */
  app.post("/api/threed/generate", async (req, res) => {
    const user = await requireSessionUser(req, res);
    if (!user) return;
    // 🔒 2026-11-18：AI 生成 3D 下架（shared/model3d.ts THREED_GENERATION_PUBLIC）。
    // ⚠️ 必须在预扣费之前拦截；只藏前端入口 = 接口仍能被直接调用并真实扣 2400 积分。
    if (!isThreeDGenerationEnabled(
      process.env.NODE_ENV !== "production" || process.env.THREED_GENERATION_ENABLED === "1",
    )) {
      res.status(403).json({ error: THREED_GENERATION_OFFLINE_NOTICE_ZH, code: "THREED_GENERATION_OFFLINE", status: "failed" });
      return;
    }

    const rawModel = String(req.body?.model ?? "hunyuan3d-2.5");
    const rawTaskId = typeof req.body?.taskId === "string" && req.body.taskId.trim()
      ? req.body.taskId.trim()
      : `threed-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    // 幂等：同一个 taskId 再次请求时直接返回已有任务
    const existing = await getThreeDTask(rawTaskId);
    if (existing) {
      if (existing.ownerUserId !== user.id) {
        res.status(404).json({ error: "3D task not found", taskId: rawTaskId, status: "failed" });
        return;
      }
      res.json(existing);
      return;
    }

    const threedTracking: AiRouteTracking = {
      capabilityKey: "text_to_3d",
      capability: "3D 生成",
      provider: resolveProviderByCapability("text_to_3d", rawModel),
      model: rawModel,
      failureMessage: "3D generation failed",
    };

    let reservation: AiUsageReservation;
    try {
      assertUserCanUseSelectableModel(user, threedTracking.model, threedTracking.capabilityKey);
      reservation = await reserveAiRouteUsage({
        user,
        tracking: threedTracking,
        request: req.body,
        taskId: rawTaskId,
      });
    } catch (error) {
      const billingError = error instanceof AiBillingError ? error : null;
      if (billingError) {
        res.status(402).json(aiBillingErrorBody(billingError));
        return;
      }
      const message = error instanceof Error ? error.message : "3D generation failed";
      res.status(aiRequestErrorStatus(error)).json({ error: message, taskId: rawTaskId, status: "failed" });
      return;
    }

    const startedAt = Date.now();

    // ⚠️ 先落库再 res.json：前端拿到 taskId 后立即开始轮询，
    //    先回包再写库会出现"刚创建就查不到 → 404"的窗口。
    let pendingTask: ThreeDGenerationTask;
    try {
      pendingTask = await handleThreeDGenerate(
        { ...req.body, taskId: rawTaskId },
        user.id,
        // onComplete：生成完成后才记录真实用量
        async (completed: ThreeDGenerationTask) => {
          try {
            await recordAiRouteUsage({
              user,
              tracking: { ...threedTracking, model: completed.model },
              startedAt,
              status: "success",
              result: completed,
              request: req.body,
            });
          } catch (recordErr) {
            console.warn("[ai-usage] 3D task success record failed", recordErr instanceof Error ? recordErr.message : "unknown");
          } finally {
            await releaseAiRouteUsage(user, reservation);
          }
        },
        // onFailed：记录失败用量
        async (failed: ThreeDGenerationTask) => {
          try {
            await recordAiRouteUsage({
              user,
              tracking: { ...threedTracking, model: failed.model },
              startedAt,
              status: "failed",
              error: failed.error,
            });
          } catch (recordErr) {
            console.warn("[ai-usage] 3D task failure record failed", recordErr instanceof Error ? recordErr.message : "unknown");
          } finally {
            await releaseAiRouteUsage(user, reservation);
          }
        },
        // persist：转存到用户 3D 模型存储，画布 3D 容器按 modelId 加载
        async (modelUrl: string, task: ThreeDGenerationTask) => {
          const baseName = (modelUrl.split("?")[0].split("/").pop() || "").trim();
          const ext = /\.(glb|gltf)$/i.exec(baseName)?.[1]?.toLowerCase() || "glb";
          const label = task.prompt.replace(/[\\/:*?"<>|\s]+/g, " ").trim().slice(0, 24) || "AI 3D 模型";
          const stored = await storeModel3DFromUrl({
            username: user.username,
            url: modelUrl,
            originalName: `${label}.${ext}`,
          });
          return {
            modelId: stored.modelId,
            modelName: stored.name,
            expiresAt: Date.parse(stored.expiresAt),
          };
        }
      );
    } catch (error) {
      await releaseAiRouteUsage(user, reservation);
      const message = error instanceof Error ? error.message : "3D generation failed";
      res.status(400).json({ error: message, taskId: rawTaskId, status: "failed" });
      return;
    }

    res.json(pendingTask);
  });

  /** GET /api/threed/tasks/:taskId — 轮询任务状态 */
  app.get("/api/threed/tasks/:taskId", async (req, res) => {
    const user = await requireSessionUser(req, res);
    if (!user) return;
    const task = await getThreeDTask(req.params.taskId);
    if (!task || task.ownerUserId !== user.id) {
      res.status(404).json({ error: "Task not found", taskId: req.params.taskId, status: "failed" });
      return;
    }
    res.json(task);
  });

  app.post("/api/brand-kits/parse", async (req, res) => {
    const imageSrc = req.body?.imageSrc || req.body?.image_url || (
      req.body?.image_base64 ? `data:image/png;base64,${req.body.image_base64}` : ""
    );
    // 参数缺失留在 400：它跟计费无关，进 handleTrackedAiRequest 会被打成 500。
    if (!imageSrc) {
      res.status(400).json({ error: "Missing image" });
      return;
    }
    /**
     * ⚠️ 这条路由原本连登录都不校验，直接拿 generateText 打 LLM ——
     * 匿名请求也能烧 token，且不记任何用量。
     * 品牌包解析就是一次多模态文本生成，按 text_generation 计价，
     * 因此统一走 handleTrackedAiRequest 与其他 AI 路由同口径。
     */
    await handleTrackedAiRequest(req, res, {
      capabilityKey: "text_generation",
      capability: "品牌包解析",
      provider: "AI_TEXT",
      model: DEFAULT_TEXT_MODEL,
      failureMessage: "Brand kit parse failed",
      outputUnits: () => 1,
    }, async () => {
      return { kit: await parseBrandKitFromImage(imageSrc, generateText) };
    });
  });

  // 本地测试免登录入口：仅在 ARTX_DEV_AUTO_LOGIN=true 且非生产环境下可用，
  // 否则返回 404，生产部署等同于该路由不存在。
  app.get("/api/auth/dev-session", async (_req, res) => {
    try {
      const result = await getDevAutoLoginSession();
      res.status(result.status).json(result.body);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Dev session failed";
      res.status(500).json({ error: message });
    }
  });

  app.post("/api/auth/:action", async (req, res) => {
    try {
      const action = req.params.action as AuthAction;
      // 透传注册来源信号，供反作弊留存（见 server/invite-rewards.ts）。
      // ⚠️ x-forwarded-for 可能是逗号分隔的代理链，取第一段（最接近真实客户端那个）。
      const forwarded = req.headers["x-forwarded-for"];
      const forwardedIp = Array.isArray(forwarded) ? forwarded[0] : forwarded;
      const clientIp = String(forwardedIp || "").split(",")[0].trim() || req.socket?.remoteAddress || "";
      const result = await handleAuthAction(action, req.body, {
        ip: clientIp || undefined,
        userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined,
      });
      /**
       * 注册成功后发放初始额度。
       *
       * ⚠️ 必须在这里发，而不是在 auth-store 的注册分支里：
       * 积分的唯一事实源是 AdminData（admin-store），auth 库没有余额字段。
       * 两个库各自持久化，跨库调用放在路由层衔接最干净。
       *
       * ⚠️ grantSignupInitialCredits 内部吞掉所有异常并返回 0 ——
       * 初始额度绝不能让注册失败。注册是漏斗最顶端，
       * 宁可少发一笔积分，也不能因为积分系统抖动就拦住一个真实用户。
       */
      if (action === "register" && result.status === 200) {
        const registeredUser = (result.body as { user?: { id?: string; username?: string } })?.user;
        if (registeredUser?.id && registeredUser.username) {
          await grantSignupInitialCredits({
            userId: registeredUser.id,
            username: registeredUser.username,
          });
        }
      }
      await notifyAuthAction(action, req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {}, result);
      res.status(result.status).json(result.body);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Auth request failed";
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/developer/api-keys", async (req, res) => {
    try {
      const result = await listApiKeysForAuthorization(req.headers.authorization);
      res.status(result.status).json(result.body);
    } catch (error) {
      const message = error instanceof Error ? error.message : "API key list failed";
      res.status(500).json({ error: message });
    }
  });

  app.post("/api/developer/api-keys", async (req, res) => {
    try {
      const result = await createApiKeyForAuthorization(req.headers.authorization, req.body);
      res.status(result.status).json(result.body);
    } catch (error) {
      const message = error instanceof Error ? error.message : "API key create failed";
      res.status(500).json({ error: message });
    }
  });

  // 社区路由
  app.use("/api/community", async (req, res, next) => {
    const authResult = await getSessionUserFromAuthorization(req.headers.authorization);
    if (authResult.status === 200 && "user" in authResult.body) {
      const fullUser = await findUserById(authResult.body.user.id);
      if (fullUser) {
        (req as any).user = fullUser;
      }
    }
    next();
  }, communityRoutes);

  app.post("/api/mcp", async (req, res) => {
    const request = req.body && typeof req.body === "object" ? req.body as McpJsonRpcRequest : {};
    const id = request.id ?? null;
    try {
      const auth = await getApiKeyUserFromAuthorization(req.headers.authorization);
      if (auth.status !== 200 || !("user" in auth.body)) {
        res.status(auth.status).json(mcpError(id, -32001, typeof auth.body.error === "string" ? auth.body.error : "Unauthorized"));
        return;
      }

      if (!request.method) {
        res.status(400).json(mcpError(id, -32600, "Invalid MCP request"));
        return;
      }

      if (request.method === "initialize") {
        res.json(mcpResult(id, {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "artx-image", version: "1.0.0" },
        }));
        return;
      }

      if (request.method === "notifications/initialized") {
        res.status(202).json({ ok: true });
        return;
      }

      if (request.method === "tools/list") {
        res.json(mcpResult(id, { tools: getMcpTools() }));
        return;
      }

      if (request.method === "tools/call") {
        const params = request.params || {};
        const toolName = typeof params.name === "string" ? params.name : "";
        const args = params.arguments && typeof params.arguments === "object"
          ? params.arguments as Record<string, unknown>
          : {};
        const user = {
          id: auth.body.user.id,
          username: auth.body.user.username,
          allowedAiModels: auth.body.user.allowedAiModels,
        };

        if (toolName === "artx_health") {
          res.json(mcpResult(id, {
            content: [{
              type: "text",
              text: JSON.stringify({
                ok: true,
                user: user.username,
                apiKeyPrefix: auth.body.apiKey.prefix,
                tools: getMcpTools().map(tool => tool.name),
              }, null, 2),
            }],
          }));
          return;
        }

        if (toolName === "artx_generate_image") {
          const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
          if (!prompt) {
            res.status(400).json(mcpError(id, -32602, "prompt is required"));
            return;
          }
          /**
           * 模型必须在扣费前解析成注册表 id。
           *
           * 2026-10-17 事故：调用方传展示名 "banana 2.1"，下游 resolveModelRoute
           * 不认识就静默回落 DEFAULT_IMAGE_MODEL_ID，用户以为在用 banana 2.1，
           * 实际出的是 image2.5 medium。MCP 调用方看不到界面上的模型选择器，
           * 静默回落等于欺骗 —— 认不出来就直接报错，并列出可用 id。
           */
          const rawModel = typeof args.model === "string" ? args.model.trim() : "";
          const resolvedModel = normalizeImageModelId(rawModel);
          if (rawModel && rawModel.toLowerCase() !== "auto" && !isSupportedImageModelId(resolvedModel)) {
            res.status(400).json(mcpError(
              id,
              -32602,
              `Unknown image model: ${rawModel}. Use one of: ${IMAGE_MODEL_PRIORITY_IDS.join(", ")}`,
              { supportedModels: [...IMAGE_MODEL_PRIORITY_IDS] },
            ));
            return;
          }
          const modelForRun = resolvedModel || undefined;
          const modelForTracking = resolvedModel || "auto";
          const startedAt = Date.now();
          let reservation: AiUsageReservation | undefined;
          let successRecorded = false;
          try {
            const tracking: AiRouteTracking = {
              capabilityKey: "text_to_image",
              capability: "MCP 图片生成",
              provider: resolveImageProviderLabel(modelForTracking),
              model: modelForTracking,
              failureMessage: "MCP image generation failed",
            };
            assertUserCanUseSelectableModel(user, tracking.model, tracking.capabilityKey);
            // MCP 出图和普通出图走同一套记忆和计费，不然会漏掉记忆成本。
            const mcpBody = {
              prompt: args.prompt,
              ...(typeof args.projectId === "string" && args.projectId.trim() ? { projectId: args.projectId } : {}),
            };
            const bodyWithMemory = await withUserMemory(user, mcpBody, "text_to_image");
            reservation = await reserveAiRouteUsage({
              user,
              tracking,
              request: { ...bodyWithMemory, count: Math.max(1, Math.min(9, Number(args.count || 1))) },
            });
            const result = await orchestrator.run({
              capability: "text_to_image",
              intent: "text_to_image",
              operation: "generate",
              prompt,
              userMemory: bodyWithMemory.userMemory,
              model: modelForRun,
              ratio: typeof args.ratio === "string" ? args.ratio : undefined,
              count: Math.max(1, Math.min(9, Number(args.count || 1))),
              skillId: typeof args.skillId === "string" ? args.skillId : undefined,
            });
            const storedResult = await storeImageResultForUser(result, user.username);
            await recordAiRouteUsage({
              user,
              tracking: {
                capabilityKey: capabilityFromOrchestrator(storedResult.capability),
                capability: storedResult.capability,
                // 同上：route 是流水线分类，厂商名要按模型重新判定。
                provider: resolveProviderByCapability(
                  capabilityFromOrchestrator(storedResult.capability),
                  storedResult.model,
                ),
                model: storedResult.model,
                failureMessage: "MCP image generation failed",
              },
              startedAt,
              status: "success",
              result: storedResult,
              request: bodyWithMemory,
            });
            successRecorded = true;
            await rememberPromptQuietly(user, mcpBody);
            const publicImages = (storedResult.images || []).map((image, index) => ({
              ...image,
              index,
              url: toPublicMcpImageUrl(image.src),
            }));
            res.json(mcpResult(id, {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ok: true,
                    type: storedResult.type,
                    capability: storedResult.capability,
                    model: storedResult.model,
                    route: storedResult.route,
                    images: publicImages,
                    providerTaskId: storedResult.providerTaskId,
                    providerTaskIds: storedResult.providerTaskIds,
                  }, null, 2),
                },
                ...publicImages.map(image => ({
                  type: "image_url",
                  image_url: {
                    url: image.url,
                  },
                })),
              ],
              structuredContent: {
                ok: true,
                type: storedResult.type,
                capability: storedResult.capability,
                model: storedResult.model,
                route: storedResult.route,
                images: publicImages,
                providerTaskId: storedResult.providerTaskId,
                providerTaskIds: storedResult.providerTaskIds,
              },
            }));
            return;
          } catch (error) {
            const message = error instanceof Error ? error.message : "MCP image generation failed";
            const billingError = error instanceof AiBillingError ? error : null;
            // 余额被拦同样不记用量，理由与 /api/ai/orchestrate 一致。
            if (!successRecorded && !billingError) {
              await recordAiRouteUsage({
                user,
                tracking: {
                  capabilityKey: "text_to_image",
                  capability: "MCP 图片生成",
                  provider: resolveImageProviderLabel(modelForTracking),
                  model: modelForTracking,
                  failureMessage: "MCP image generation failed",
                },
                startedAt,
                status: "failed",
                error: message,
              }).catch(recordError => {
                console.warn("[mcp] failed to record image generation failure", recordError instanceof Error ? recordError.message : recordError);
              });
            }
            // MCP 客户端拿不到那个弹窗，把同样的结构化信息塞进 error.data，
            // 让它至少能在自己的界面上说清「缺多少钱 / 去哪充值」。
            res.status(aiRequestErrorStatus(error)).json(
              mcpError(id, -32000, message, billingError ? aiBillingErrorBody(billingError) : undefined),
            );
            return;
          } finally {
            await releaseAiRouteUsage(user, reservation);
          }
        }

        res.status(404).json(mcpError(id, -32601, `Unknown tool: ${toolName || "unknown"}`));
        return;
      }

      res.status(404).json(mcpError(id, -32601, `Unknown MCP method: ${request.method}`));
    } catch (error) {
      const message = error instanceof Error ? error.message : "MCP request failed";
      res.status(500).json(mcpError(id, -32000, message));
    }
  });

  app.post("/api/feedback", async (req, res) => {
    try {
      const session = await getSessionUserFromAuthorization(req.headers.authorization);
      if (session.status !== 200 || !("user" in session.body)) {
        res.status(session.status).json(session.body);
        return;
      }
      const body = req.body as {
        content?: unknown;
        module?: unknown;
        attachments?: Array<{ name?: unknown; src?: unknown }>;
      };
      const attachments = Array.isArray(body.attachments)
        ? body.attachments.map((item) => ({
          name: typeof item.name === "string" ? item.name : "feedback-image.png",
          src: typeof item.src === "string" ? item.src : "",
        }))
        : [];
      const result = await submitUserFeedback({
        user: {
          id: session.body.user.id,
          username: session.body.user.username,
        },
        content: typeof body.content === "string" ? body.content : "",
        module: typeof body.module === "string" ? body.module : "帮助与反馈",
        attachments,
      });
      res.status(result.status).json(result.body);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Feedback submit failed";
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/billing/config", (_req, res) => {
    res.json(getWallytConfigStatus());
  });

  /**
   * 语音输入提示词：签发腾讯云实时 ASR 地址 + 结束时隐形计费。
   * 音频由浏览器直连腾讯云，不经过、不落地本服务器。实现见 server/voice-routes.ts。
   */
  app.post("/api/voice/session", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      const result = await startVoiceSession({ id: user.id, username: user.username });
      res.status(result.status).json(result.body);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "语音会话创建失败" });
    }
  });

  app.post("/api/voice/session/finish", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      const result = await finishVoiceSession({ id: user.id, username: user.username }, req.body);
      res.status(result.status).json(result.body);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "语音会话结算失败" });
    }
  });

  app.get("/api/billing/summary", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      const snapshot = await getBillingSnapshotForUser(user.id);
      res.json(snapshot || { balance: 0, frozenCredits: 0, expiredCredits: 0, orders: [], ledger: [] });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Billing summary failed";
      res.status(500).json({ error: message });
    }
  });

  /*
   * 邀请面板数据。
   *
   * 只读接口，不承担任何发放职责 —— 奖励的唯一发放点在订单支付成功链路里
   * （server/admin-store.ts 的 markBillingOrderPaid）。
   * ⚠️ 不要在这里加「领取奖励」之类的 POST：注册与浏览都是零成本动作，
   * 任何由用户主动触发的发放都会重新打开刷号缺口。
   */
  app.get("/api/invite/summary", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      // 已获积分取实际到账额（后台改过额度后「人数 × 当前额度」会算错）。
      const actualEarnedCredits = await getInviteEarnedCreditsForUser(user.id);
      const summary = await getInviteSummaryForUser(user.id, { actualEarnedCredits });
      if (!summary) {
        res.status(404).json({ error: "用户不存在" });
        return;
      }
      res.json(summary);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invite summary failed";
      res.status(500).json({ error: message });
    }
  });

  /*
   * 暂停 / 恢复接受新的邀请绑定。
   *
   * ⚠️ 这是「只读自己」的自助开关：目标用户恒为当前会话用户，
   * 绝不接受请求体传入的 userId —— 否则任何登录用户都能把别人的邀请码停掉。
   */
  app.post("/api/invite/toggle-accept", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      // 显式布尔校验：缺字段或传了别的类型一律 400，不做「宽容」推断。
      // 开关类接口静默吃掉脏值会让用户以为点了没反应。
      if (typeof req.body?.disabled !== "boolean") {
        res.status(400).json({ error: "参数 disabled 必须为布尔值" });
        return;
      }
      const summary = await setInviteAcceptDisabled(user.id, req.body.disabled);
      if (!summary) {
        res.status(404).json({ error: "用户不存在" });
        return;
      }
      res.json(summary);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invite toggle failed";
      res.status(500).json({ error: message });
    }
  });

  /*
   * 邀请邮件发送。
   *
   * ⚠️ 本接口会向站外真实投递邮件,必须带严格限频，详见 server/invite-email.ts 顶部说明。
   */
  app.post("/api/invite/send", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;

      const recipientEmail = typeof req.body?.email === "string" ? req.body.email.trim() : "";
      if (!recipientEmail || !recipientEmail.includes("@")) {
        res.status(400).json({ error: "请输入有效的邮箱地址" });
        return;
      }

      const summary = await getInviteSummaryForUser(user.id);
      if (!summary || !summary.inviteCode) {
        res.status(404).json({ error: "邀请码不存在" });
        return;
      }

      const authUsers = await listAuthUsers();

      // 防自发
      if (isSelfInvite(authUsers, user.id, recipientEmail)) {
        res.status(400).json({ error: "不能向自己发送邀请" });
        return;
      }

      // 收件人已注册
      if (isAlreadyRegistered(authUsers, recipientEmail)) {
        res.status(400).json({ error: "该邮箱已注册，无需邀请" });
        return;
      }

      // 先检查限频并记录日志（在发邮件之前，避免浪费邮件额度）
      const logResult = await sendInviteEmail({
        senderId: user.id,
        recipientEmail,
        inviteCode: summary.inviteCode,
        senderName: user.username || "用户",
      });

      if (!logResult.success) {
        res.status(429).json({ error: logResult.error || "发送失败" });
        return;
      }

      // 生成邀请链接（与前端 InviteDialog 保持一致）
      const origin = req.headers.origin || `${req.protocol}://${req.headers.host}`;
      const inviteLink = `${origin}/?invite=${encodeURIComponent(summary.inviteCode)}`;

      // 发送邮件
      const emailHtml = buildInviteEmailHtml({
        inviterName: user.username || "好友",
        inviteLink,
        // 取 summary 里的值（= 后台生效配置），与正文 text 同源，避免 HTML 写死代码常量。
        inviterCredits: summary.inviterCredits,
        inviteeCredits: summary.inviteeCredits,
      });

      const emailResult = await sendUserEmailNotification({
        to: recipientEmail,
        subject: `${user.username || "好友"} 邀请你加入 ArtX`,
        text: `${user.username || "好友"} 邀请你加入 ArtX。点击链接注册并完成首次付费，你将获得 ${summary.inviteeCredits} 积分奖励：${inviteLink}`,
        html: emailHtml,
      });

      if (!emailResult.sent) {
        console.error("[invite-send] email failed", emailResult.reason);
        res.status(500).json({ error: "邮件发送失败，请稍后重试" });
        return;
      }

      res.json({ success: true, email: recipientEmail });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invite send failed";
      console.error("[invite-send] error", message);
      res.status(500).json({ error: "邀请发送失败" });
    }
  });

  app.get("/api/billing/credit-notifications", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      res.json(await getCreditGiftNotificationsForUser(user.id));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Credit notifications failed";
      res.status(500).json({ error: message });
    }
  });

  app.post("/api/billing/credit-notifications/:notificationId/ack", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      const result = await acknowledgeCreditGiftNotification(user.id, req.params.notificationId);
      res.status(result.status).json(result.body);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Credit notification acknowledge failed";
      res.status(500).json({ error: message });
    }
  });

  app.post("/api/billing/orders", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      const paymentMethod = req.body?.paymentMethod === "alipay" ? "alipay" : "wechat";
      const result = req.body?.type === "recharge"
        ? await createCreditRechargeOrder({
          userId: user.id,
          username: user.username,
          amount: Number(req.body?.amount || 0),
          paymentMethod,
        })
        : await createBillingOrder({
          userId: user.id,
          username: user.username,
          planId: typeof req.body?.planId === "string" ? req.body.planId : "",
          cycleId: typeof req.body?.cycleId === "string" ? req.body.cycleId : "",
          paymentMethod,
        });
      res.status(result.status).json(result.body);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Billing order create failed";
      res.status(500).json({ error: message });
    }
  });

  app.post("/api/billing/orders/:orderId/pay", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      const order = await getBillingOrderForPayment(req.params.orderId);
      if (!order) {
        res.status(404).json({ error: "订单不存在" });
        return;
      }
      if (order.userId !== user.id) {
        res.status(403).json({ error: "不能支付其他用户的订单" });
        return;
      }
      if (order.status === "paid") {
        res.json({ order, paid: true });
        return;
      }
      if (order.latestPayment?.payUrl) {
        res.json({ order, payment: order.latestPayment, reused: true });
        return;
      }

      const paymentMethod = req.body?.paymentMethod === "alipay" || order.channel === "支付宝" ? "alipay" : "wechat";
      const mode = req.body?.mode === "wap" ? "wap" : "native";
      const payment = await createWallytPayment({
        orderId: order.id,
        body: order.paymentDisplayName || (order.packageName === "积分充值" ? "ArtX 积分充值" : `ArtX ${order.packageName} 会员服务`),
        amount: order.amount,
        paymentMethod,
        mode,
        callbackUrl: typeof req.body?.callbackUrl === "string" ? req.body.callbackUrl : undefined,
        clientIp: getClientIp(req.headers, req.socket.remoteAddress),
      });

      await recordBillingPaymentCreated({
        orderId: order.id,
        actorName: "wallyt",
        providerTransactionId: payment.transactionId,
        paymentMethod,
        payUrlType: payment.payUrlType,
        payUrl: payment.payUrl,
        service: payment.service,
        paymentDisplayName: order.paymentDisplayName || `${order.packageName} · ${order.userAccount || order.user}`,
      });
      scheduleWallytPaymentConfirmation(order.id);

      res.json({ order, payment });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Billing payment failed";
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/billing/orders/:orderId/status", async (req, res) => {
    try {
      const user = await requireSessionUser(req, res);
      if (!user) return;
      const order = await getBillingOrderForPayment(req.params.orderId);
      if (!order) {
        res.status(404).json({ error: "订单不存在" });
        return;
      }
      if (order.userId !== user.id) {
        res.status(403).json({ error: "不能查询其他用户的订单" });
        return;
      }

      if (order.status !== "paid") {
        await confirmWallytOrderPayment(order.id, "wallyt-query").catch((error) => {
          console.warn("[wallyt] order status query failed", order.id, error instanceof Error ? error.message : error);
          return null;
        });
      }

      const latest = await getBillingOrderForPayment(order.id);
      res.json({ order: latest || order });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Billing status failed";
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/admin/session", async (req, res) => {
    try {
      const result = await getAdminSessionFromAuthorization(req.headers.authorization);
      res.status(result.status).json(result.body);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Admin session check failed";
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/admin/image-provider-failures/download", async (req, res) => {
    try {
      const session = await getAdminSessionFromAuthorization(req.headers.authorization);
      if (session.status !== 200) {
        res.status(session.status).json(session.body);
        return;
      }
      const date = new Date().toISOString().slice(0, 10);
      res.type("application/x-ndjson");
      res.attachment(`artx-image-provider-failures-${date}.jsonl`);
      res.send(await exportImageProviderFailureLog());
    } catch (error) {
      const message = error instanceof Error ? error.message : "Image provider failure log export failed";
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/admin/ai-task-traces", async (req, res) => {
    try {
      const session = await getAdminSessionFromAuthorization(req.headers.authorization);
      if (session.status !== 200) { res.status(session.status).json(session.body); return; }
      const traces = await listAiTaskTraces(typeof req.query.query === "string" ? req.query.query : "");
      res.json({ traces, retention: "长期保留任务标识与状态；图片结果表保留 24 小时" });
    } catch (error) {
      res.status(500).json({ error: "任务追踪查询失败" });
    }
  });

  app.get("/api/admin/vod-events/status", (req, res, next) => vodEventStatusHandler(req, res, next));

  app.all("/api/admin/*", async (req, res) => {
    try {
      const result = await handleAdminApiRequest(req.method, req.path.replace(/^\/api\/admin\/?/, ""), req.headers.authorization, req.body);
      res.status(result.status).json(result.body);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Admin API request failed";
      res.status(500).json({ error: message });
    }
  });

  // Serve static files from dist/public in production
  const staticPath =
    process.env.NODE_ENV === "production"
      ? path.resolve(__dirname, "public")
      : path.resolve(__dirname, "..", "dist", "public");

  app.use("/uploads", express.static(getUploadsRoot(), {
    etag: true,
    fallthrough: false,
    immutable: true,
    maxAge: "30d",
  }));

  app.use(express.static(staticPath));

  // MCP manifest route (must come before SPA fallback)
  app.get("/api/mcp/manifest", (_req, res) => {
    res.json({
      name: "artx-image",
      version: "1.0.0",
      transport: "streamable-http",
      endpoint: "/api/mcp",
      tools: getMcpTools(),
    });
  });

  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");

  let vodEventWorker: ReturnType<typeof startVodEventWorker> | undefined;
  const vodEventStatusHandler: express.RequestHandler = async (req, res) => {
    try {
      const session = await getAdminSessionFromAuthorization(req.headers.authorization);
      if (session.status !== 200) { res.status(session.status).json(session.body); return; }
      res.setHeader("Cache-Control", "no-store");
      res.json({ worker: vodEventWorker?.getStatus() || { state: "starting" } });
    } catch { res.status(503).json({ error: "事件服务状态不可用" }); }
  };

  // SPA兜底必须在事件服务管理路由之后。
  app.get("*", (_req, res) => {
    res.sendFile(path.join(staticPath, "index.html"));
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // systemd停止预算20秒；超时退出不会ACK未提交事件，重启后由队列重投。
    const deadline = setTimeout(() => process.exit(0), 18_000);
    deadline.unref();
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    void Promise.all([closed, vodEventWorker?.stop()]).then(() => process.exit(0));
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);

  server.listen(port, host, () => {
    vodEventWorker = startVodEventWorker();
    console.log(`Server running on http://${host}:${port}/`);
    scheduleUploadCleanup();

    // ⚠️⚠️⚠️ 把上一次进程遗留的 pending 任务标记为失败。
    //
    // 出图任务的执行体活在进程内存的 async 调用栈里，进程一重启
    // （哪怕是正常部署触发的重启）就再也没人去写回结果了。
    // 不做这一步的话，任务会以 pending 永远挂在库里，用户要白等到
    // 前端轮询超时（8 分钟）才知道失败。
    void failInterruptedThreeDTasks()
      .then((count) => {
        if (count > 0) {
          console.log(`[threed-generation] 已把 ${count} 个被重启打断的 3D 生成任务标记为失败`);
        }
      })
      .catch((error) => {
        console.warn(
          "[threed-generation] 启动清理失败",
          error instanceof Error ? error.message : "unknown error"
        );
      });
  });
}

startServer().catch(console.error);
