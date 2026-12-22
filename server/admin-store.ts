import crypto from "node:crypto";
import { accessSync, constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { AI_BILLING_BLOCKED_MESSAGES, AI_CREDIT_GRACE_DAILY_CAP, AI_CREDIT_GRACE_LIMIT, AI_CREDIT_POLICIES, AI_IMAGE_MODEL_CREDIT_POLICIES, AI_IMAGE_RESOLUTION_POLICIES, AI_MARGIN_FLOOR, AI_PLAN_DISCOUNTS, AI_PRICING_CREDITS_PER_CNY, AI_THREED_MODEL_CREDIT_POLICIES, estimatedAiMargin, getAiImageModelCreditPolicy, quoteAiUsage, type AiQuoteInput, isHighQualityImageModel, isImageModelAllowedForFreePlan, resolveImageResolutionTier, type AiBillingCapability, type AiBillingPolicy, type AiPlanDiscountPolicy } from "../shared/ai-credit-policy";
import {
  BILLING_CYCLES,
  CREDIT_RECHARGE_TIERS,
  MEMBERSHIP_PLANS,
  FREE_PLAN,
  FREE_PLAN_ID,
  FREE_PLAN_DISPLAY_NAME,
  isFreePlanId,
  getPlanQuote,
  quoteCreditRecharge,
  FIRST_RECHARGE_BONUS,
  INVITE_REWARD_CONFIG,
  INVITE_REWARD_CONFIG_LIMITS,
  INVITE_REWARD_EDITABLE_KEYS,
  validateInviteRewardConfig,
  getWorstRechargeCreditsPerHkd,
  getCheapestMonthlyPlanPrice,
  type InviteRewardRuntimeConfig,
  SIGNUP_INITIAL_CREDITS,
  SIGNUP_INITIAL_CREDITS_LIMITS,
  SIGNUP_IP_RATE_LIMIT,
  SUBSCRIPTION_PLAN_IDS,
} from "../shared/billing-config";
import {
  ADMIN_CRITICAL_RISK_CREDIT_THRESHOLD,
  isHighRiskCreditAdjustment,
  isHighRiskCreditGift,
} from "../shared/admin-risk-policy";
import { createAuthUserForAdmin, getAdminSessionFromAuthorization, updateAuthUserCreditsSnapshot, listAuthUsers, listInviteRelationsForAdmin, type PublicAuthUser, revokeFirstPaymentForInvite, settleFirstPaymentForInvite, updateAuthUserAdmin } from "./auth-store";
import {
  buildInviteIdempotencyKey,
  buildInviteRewardReason,
  evaluateInviteRefundRate,
  INVITE_SOURCE_PREFIX,
  isBindingExpired,
  registerInviteRewardConfigProvider,
  resolveInviteClawbackAmount,
} from "./invite-rewards";
import { storeFeedbackImagesForUser, type FeedbackImageInput, type StoredFeedbackImage } from "./local-image-storage";
import { PostgresJsonDocumentStore } from "./postgres-json-store";

/**
 * ⚠️ CRITICAL: 同步 admin-data.users[].credits 到 auth-users.users[].credits
 * 
 * 背景：积分系统使用双文档存储（admin-data + auth-users），但前端读取的是 auth-users。
 * grantCredits 只更新 admin-data.users，导致用户看不到积分。
 * 
 * 调用时机：任何更新 admin-data.users[].credits 的操作后，必须调用此函数同步。
 * - 注册赠送积分（grantSignupInitialCredits）
 * - 手动赠送积分（POST /admin/credits/gift）
 * - 充值到账（markBillingOrderPaid）
 * - 其他任何修改用户积分的地方
 * 
 * @param userId - 需要同步的用户 ID
 * @param newCredits - 新的积分余额（从 admin-data.users 读取）
 */
async function syncUserCreditsToAuthStore(userId: string, newCredits: number): Promise<void> {
  /**
   * ⚠️⚠️⚠️ 必须走 auth-store 的 updateAuthUserCreditsSnapshot（带写锁）。
   * 历史两次事故都出在这里自己 new store 直接 save：
   * 1. 写回 `{ users }` 抹掉全站 apiKeys/sessions/auditLogs（0d4453e 修）；
   * 2. 绕过写锁，与登录/建 key 并发时互相覆盖（本次修）。
   * 仅 Postgres 后端同步，与原行为一致（JSON 后端 auth 与 admin 各存各的文件）。
   */
  if ((process.env.ARTX_AUTH_DATA_BACKEND || process.env.ARTX_ADMIN_DATA_BACKEND || "json") !== "postgres") return;
  try {
    await updateAuthUserCreditsSnapshot(userId, newCredits);
  } catch (error) {
    console.error("[sync-credits] auth-users 同步失败", {
      userId,
      newCredits,
      error: error instanceof Error ? error.message : String(error),
    });
    // 不抛出异常，避免阻断主流程
    // 积分已写入 admin-data，可以通过修复脚本手动同步
  }
}
import { isVodModelId } from "../shared/image-models";
import { getAllProviderBilling } from "./provider-billing";
import { DEFAULT_GIFT_EXPIRY_DAYS, GIFT_LEDGER_TYPE, grantCredits } from "./credit-gifting";
import { settleVoiceRemainder } from "../shared/voice-input";
import type { InviteEmailSendLog } from "./invite-email";

type AdminStatus = "normal" | "watch" | "blocked" | "cancelled";
type OrderStatus = "paid" | "pending" | "failed" | "refunded";
type FeedbackStatus = "new" | "processing" | "waiting_user" | "resolved" | "closed";
type AlertSeverity = "critical" | "warning" | "info";
type AlertCategory = "支付" | "报错" | "接口" | "积分" | "风控";
type AiTaskStatus = "queued" | "processing" | "success" | "failed" | "timeout" | "recoverable";
type RiskStatus = "open" | "reviewing" | "mitigated";

export type AdminActor = {
  id: string;
  username: string;
  role?: string;
};

type TestAccountProfile = {
  issuedAt: string;
  expiresAt: string;
  initialCredits: number;
  dailyCreditLimit: number;
  usageDate: string;
  reservedCredits: number;
  reservations?: Record<string, number>;
  /**
   * 无限额度 / 永久有效。为 true 时 reserveTestAccountAiUsage 跳过
   * 「到期时间」「余额是否够」「今日限额」三道闸，账号可以一直测下去。
   *
   * ⚠️ 为什么仍然写 expiresAt 而不是留空：老版本代码（以及任何直接读
   * expiresAt 的运维脚本）都按字符串比较判断过期，留空会算出 NaN 让判定
   * 变成薛定谔状态。这里统一落成 UNLIMITED_TEST_ACCOUNT_EXPIRES_AT，
   * 保证无论哪一代代码读到的都是「远未到期」。
   */
  unlimited?: boolean;
  cancelledAt?: string;
  cancelledBy?: string;
};

/** 永久有效测试账号的到期哨兵值。足够远，且是可被 Date.parse 正常解析的 ISO 串。 */
const UNLIMITED_TEST_ACCOUNT_EXPIRES_AT = "9999-12-31T23:59:59.999Z";

type AdminUserAccount = {
  id: string;
  name: string;
  email: string;
  account: string;
  registeredAt: string;
  loginMethod: string;
  role: string;
  status: AdminStatus;
  plan: string;
  // 会员到期时间。缺省表示"无到期概念"（Free 档、或管理员按角色派发的档位），
  // 只有真实付费订单才会写入。到期后由 expireMemberships() 把 plan 降回 Free。
  planExpiresAt?: string;
  // 记录降级前的档位，便于客服排查"我明明买过 Pro"这类申诉。
  previousPlan?: string;
  organization: string;
  credits: number;
  frozenCredits: number;
  expiredCredits: number;
  totalRecharge: number;
  totalConsumed: number;
  lastSeen: string;
  risk: string;
  accountType?: "regular" | "test";
  testProfile?: TestAccountProfile;
  allowedAiModels?: string[];
  /**
   * 会员订阅的按月发放进度。**只有付费会员才有**，Free 用户为 undefined。
   *
   * ⚠️ 为什么不能只存一个「到期日」就完事：年卡付一次钱要分 12 次发积分，
   * 而本项目**没有任何定时任务**（见 expireCreditBatches 的注释），
   * 发放只能在 loadAdminData() 里惰性补发。惰性补发必须知道
   * 「上次发到第几期」才能算出「现在欠几期」，所以 issuedPeriods 必须落库。
   */
  membership?: MembershipSubscription;
  /**
   * 语音输入未结算的小数积分（0 ≤ x < 1）。前端不可见，累计满 1 才真实扣 1 分。
   * 见 settleVoiceInputUsage。历史用户无此字段，按 0 处理。
   */
  voiceCreditRemainder?: number;
};

/**
 * 会员订阅发放进度。一次付费对应一条，续费时覆盖。
 */
type MembershipSubscription = {
  /** 订单号，用于对账与退款时按 source 扣回 */
  orderId: string;
  planId: string;
  /** 每月发放额度 */
  monthlyCredits: number;
  /** 计费周期总月数：月付 1 / 季付 3 / 年付 12 */
  totalPeriods: number;
  /** 已发放期数。1 表示首期已发。**惰性补发的基准，必须落库。** */
  issuedPeriods: number;
  /** 订阅起算时间，第 N 期发放时间 = startedAt + (N-1) 个月 */
  startedAt: string;
  /** 最近一次发放时间，仅用于后台展示与排查 */
  lastIssuedAt?: string;
};

type CreditBatchKind = "membership" | "recharge" | "gift" | "manual" | "test";
type CreditBatchStatus = "active" | "depleted" | "expired" | "refunded";

type CreditBatch = {
  id: string;
  userId: string;
  user: string;
  kind: CreditBatchKind;
  source: string;
  initialCredits: number;
  remainingCredits: number;
  status: CreditBatchStatus;
  reason: string;
  operator: string;
  createdAt: string;
  expiresAt?: string;
  updatedAt?: string;
};

type PaymentOrder = {
  id: string;
  userId: string;
  user: string;
  userAccount?: string;
  userEmail?: string;
  paymentDisplayName?: string;
  packageName: string;
  planId?: string;
  cycleId?: string;
  creditKind?: CreditBatchKind;
  channel: "微信支付" | "支付宝" | "Stripe" | "PayPal" | "第三方代收";
  amount: number;
  expectedCredits: number;
  issuedCredits: number;
  status: OrderStatus;
  createdAt: string;
  paidAt?: string;
  event: string;
  reconciliation: "matched" | "pending" | "mismatch";
  providerTransactionId?: string;
  refundAmount?: number;
  refundedCredits?: number;
  notes?: OrderNote[];
  paymentEvents?: PaymentEvent[];
  refundEvents?: RefundEvent[];
  notificationReadAt?: string;
  notificationDismissedAt?: string;
};

type PaymentEvent = {
  id: string;
  type: string;
  status: "success" | "failed" | "pending";
  providerTransactionId?: string;
  amount?: number;
  signatureValid?: boolean;
  payUrl?: string;
  payUrlType?: "qr" | "redirect";
  service?: string;
  channelType?: "WALLYT_WX_PAY" | "WALLYT_ALI_PAY" | "WX_WAP_PAY" | "ALI_WAP_PAY";
  message: string;
  createdAt: string;
};

type OrderNote = {
  id: string;
  actorId: string;
  actorName: string;
  content: string;
  createdAt: string;
};

type RefundEvent = {
  id: string;
  amount: number;
  creditsDeducted: number;
  reason: string;
  status: "requested" | "credits_deducted" | "submitted" | "processing" | "succeeded" | "failed";
  providerRefundId?: string;
  currentStep: string;
  flow: RefundFlowNode[];
  actorId: string;
  actorName: string;
  createdAt: string;
};

type RefundFlowNode = {
  id: string;
  label: string;
  status: "done" | "current" | "pending" | "failed";
  detail: string;
  createdAt?: string;
};

type CreditLedgerEntry = {
  id: string;
  userId: string;
  user: string;
  type: string;
  delta: number;
  reason: string;
  source: string;
  operator: string;
  createdAt: string;
};

type CreditGiftNotification = {
  id: string;
  userId: string;
  ledgerId: string;
  amount: number;
  balance: number;
  message: string;
  status: "unread" | "acknowledged";
  createdAt: string;
  acknowledgedAt?: string;
};

type AiTaskRecord = {
  id: string;
  generationId: string;
  backendTaskId: string;
  providerTaskId: string;
  /**
   * 一次任务可能调用多次上游（多图生成、失败重试换厂商），全部任务号都要留存，
   * 否则向供应商提工单时只能提供第一个。`providerTaskId` 是它的首项快照。
   *
   * ⚠️ 这个字段此前压根不存在于 AiTaskRecord（只存在于入参类型
   * AiUsageRecordInput），落库时自然也无从赋值 —— 生产实测 providerTaskIds
   * 恒为空。grep 到同名字段时务必确认是哪个类型。
   */
  providerTaskIds?: string[];
  providerRequestId?: string;
  providerRequestIds?: string[];
  parentTaskId?: string;
  source?: string;
  userId: string;
  user: string;
  capability: string;
  provider: string;
  model: string;
  status: AiTaskStatus;
  latencyMs: number;
  failureReason: string;
  inputUnits: number;
  outputUnits: number;
  /**
   * 出图分辨率档位（"1k" | "2k" | "4k" | "8k"）。
   *
   * 【2026-09-18 新增】分辨率分档计费上线前，这张表**没有任何分辨率字段**，
   * 导致既无法验证分档假设是否成立，也无法回算真实成本 ——
   * 后台看到的只有「收了多少积分」，却不知道这笔钱对应的是哪一档。
   *
   * ⚠️ 历史记录没有这个字段，读取时必须容忍 undefined（视作 "1k"）。
   */
  resolutionTier?: string;
  upstreamResolutionTier?: string;
  referenceImageCount?: number;
  includesOcr?: boolean;
  eraseStages?: AiQuoteInput["eraseStages"];
  deliverable?: "svg" | "gif";
  estimatedCost: number;
  chargedCredits: number;
  grossMargin: number;
  usage?: AiTaskUsage;
  /**
   * 【2026-09-19 新增】平台替用户垫付的积分（差一点时的容差，见 AI_CREDIT_GRACE_*）。
   *
   * ⚠️ 没这个字段时，垫付出去的钱在账面上完全不可见：既不知道这个月垫了多少、
   * 也不知道被谁薅走了，事后要复盘「容差到底值不值」根本没有数据。
   * 历史记录没有此字段，读取时按 undefined 视作 0。
   */
  platformSubsidizedCredits?: number;
  /**
   * 指令下发时间（调用上游之前）。
   * ⚠️ 历史记录没有这两个字段，读取时一律走 deriveTaskTimeline() 兜底，
   * 不要直接假设它们存在。
   */
  startedAt?: string;
  /** 结果返回时间（上游响应之后）。 */
  completedAt?: string;
  createdAt: string;
};

type AiTaskUsage = {
  usageKind: "tokens" | "images" | "credits";
  promptTokens?: number;
  completionTokens?: number;
  imageCount?: number;
};

type AiUsageRecordInput = {
  userId: string;
  username: string;
  capability: string;
  capabilityKey?: AiBillingCapability;
  provider: string;
  model: string;
  generationId?: string;
  backendTaskId?: string;
  providerTaskId?: string;
  providerTaskIds?: string[];
  providerRequestId?: string;
  providerRequestIds?: string[];
  parentTaskId?: string;
  source?: string;
  status: AiTaskStatus;
  latencyMs?: number;
  /**
   * 指令下发时刻的毫秒时间戳（`Date.now()`）。
   * 路由层本来就有这个值（用于算 latencyMs），传进来即可落库，
   * 不传则用 `createdAt - latencyMs` 反推。
   */
  startedAtMs?: number;
  failureReason?: string;
  inputUnits?: number;
  outputUnits?: number;
  inputTokens?: number;
  outputTokens?: number;
  /**
   * 出图分辨率档位，由路由层按最终输出像素判定后传入。
   * 不传视作 "1k"（与分档计费上线前的行为一致）。
   */
  resolutionTier?: string;
  upstreamResolutionTier?: string;
  referenceImageCount?: number;
  includesOcr?: boolean;
  eraseStages?: AiQuoteInput["eraseStages"];
  /** 用户开启记忆时的上下文，有内容时计费加收附加费。 */
  userMemoryContext?: string;
  /** image2.6 交付物（svg/gif），由路由层按 resolveImageDeliverable 裁决后传入。 */
  deliverable?: "svg" | "gif";
  estimatedCost?: number;
  chargedCredits?: number;
};

/**
 * 某家供应商「最近一次真实调用」的摘要，由 aiTasks 派生，不落库。
 * 之所以是派生而非存储：aiTasks 本身就是唯一事实源，
 * 存一份副本只会引入两边不一致的风险。
 */
type ProviderLastCall = {
  taskId: string;
  providerTaskId: string;
  capability: string;
  model: string;
  status: AiTaskStatus;
  latencyMs: number;
  failureReason: string;
  estimatedCost: number;
  chargedCredits: number;
  user: string;
  createdAt: string;
  /** 相对时间文案，如「3 分钟前」 */
  relativeTime: string;
};

/** 供应商结算入口。billingApi 为 true 表示我们能直接查到余额，否则只有控制台链接。 */
type ProviderSettlement = {
  /** 控制台 / 账单页深链 */
  consoleUrl: string;
  /** 入口按钮文案 */
  label: string;
  /** 是否存在可编程查询的余额/账单接口 */
  billingApi: boolean;
  /** 余额摘要，仅 billingApi 为 true 且查询成功时有值 */
  balanceSummary?: string;
  /** 查询失败原因 */
  balanceError?: string;
};

type ProviderHealth = {
  id: string;
  name: string;
  category: string;
  state: "在线" | "观察" | "异常" | "未配置";
  latencyMs: number;
  owner: string;
  configLocation: string;
  credentialStatus: "configured" | "missing" | "not_required";
  lastCheckedAt: string;
  /** 最近一次真实调用详情；从未被调用过时为 undefined */
  lastCall?: ProviderLastCall;
  /** 近 24 小时调用量统计 */
  recentStats?: {
    total: number;
    succeeded: number;
    failed: number;
    avgLatencyMs: number;
    totalCost: number;
  };
  /** 结算入口 */
  settlement?: ProviderSettlement;
};

type FeedbackTicket = {
  id: string;
  userId: string;
  user: string;
  title: string;
  content: string;
  module: string;
  status: FeedbackStatus;
  priority: "P0" | "P1" | "P2";
  attachments?: StoredFeedbackImage[];
  linkedOrderId?: string;
  linkedTaskId?: string;
  createdAt: string;
  updatedAt: string;
  notificationReadAt?: string;
  notificationDismissedAt?: string;
};

type OpsAlert = {
  id: string;
  category: AlertCategory;
  title: string;
  detail: string;
  severity: AlertSeverity;
  time: string;
  owner: string;
  unread: boolean;
  linkedSection: "orders" | "credits" | "integrations" | "risk" | "feedback" | "audit";
  notificationDismissedAt?: string;
};

type RiskEvent = {
  id: string;
  title: string;
  detail: string;
  status: RiskStatus;
  severity: "high" | "medium" | "low";
  target: string;
  createdAt: string;
  notificationReadAt?: string;
  notificationDismissedAt?: string;
  handledBy?: string;
  handledAt?: string;
  resolution?: string;
};

type RiskEventInput = {
  title: string;
  detail: string;
  target: string;
  severity: "high" | "medium" | "low";
  actorName?: string;
  alert?: boolean;
  linkedSection?: OpsAlert["linkedSection"];
};

type AuditLog = {
  id: string;
  actorId: string;
  actorName: string;
  action: string;
  target: string;
  reason?: string;
  before?: unknown;
  after?: unknown;
  ip?: string;
  createdAt: string;
};

type PricingPlan = {
  id: string;
  name: string;
  price: number;
  credits: number;
  channel: string;
  status: "active" | "draft";
};

type AdminAiPriceMatrixRow = {
  model: string;
  capability: AiBillingCapability;
  provider: string;
  costSource: "vod-list" | "estimate";
  inputCost: number;
  originalCredits: number;
  resolutions: Array<{
    tier: "1k" | "2k" | "4k" | "8k";
    label: string;
    nativeUpstream: boolean;
    estimatedCost: number;
    chargedCredits: number;
    margin: number;
  }>;
};

type AdminAiPricingSummary = {
  pricingCreditsPerCny: number;
  marginFloor: number;
  rechargeRates: Array<{ minAmount: number; creditsPerHkd: number; label: string }>;
  membershipRates: Array<{
    planId: string;
    cycleId: string;
    price: number;
    totalCredits: number;
    creditsPerPeriod: number;
    creditsPerYuan: number;
  }>;
  imageModels: AdminAiPriceMatrixRow[];
  threeDModels: Array<{
    model: string;
    capability: "text_to_3d";
    provider: string;
    estimatedCost: number;
    chargedCredits: number;
    margin: number;
  }>;
};

type AdminData = {
  users: AdminUserAccount[];
  orders: PaymentOrder[];
  credits: CreditLedgerEntry[];
  creditBatches: CreditBatch[];
  creditNotifications: CreditGiftNotification[];
  aiTasks: AiTaskRecord[];
  providers: ProviderHealth[];
  feedback: FeedbackTicket[];
  alerts: OpsAlert[];
  riskEvents: RiskEvent[];
  auditLogs: AuditLog[];
  plans: PricingPlan[];
  capabilityStatus: CapabilityStatusItem[];
  aiBillingPolicies?: AiBillingPolicy[];
  aiPlanDiscounts?: AiPlanDiscountPolicy[];
  inviteEmailLogs?: InviteEmailSendLog[];
  /**
   * 注册初始额度配置。**唯一一个后台可编辑且能持久化的配置**。
   * 与 plans / aiBillingPolicies 的区别见 normalizeDataAsync 里的说明：
   * 那两个是派生数据（无条件重算），这个是带版本号的可编辑配置。
   */
  signupInitialCredits?: SignupInitialCreditsConfig;
  /**
   * 邀请奖励配置（后台可编辑、带版本号），规则同 signupInitialCredits。
   * 读取一律走 resolveInviteRewardConfig(data.inviteRewardConfig)。
   */
  inviteRewardConfig?: StoredInviteRewardConfig;
};

type StoredInviteRewardConfig = InviteRewardRuntimeConfig & { configVersion: number };

type SignupInitialCreditsConfig = {
  enabled: boolean;
  credits: number;
  expiryDays: number;
  activeUntil?: string;
  configVersion: number;
};

type CapabilityStatusItem = {
  id: string;
  domain: string;
  status: "ready" | "partial" | "missing";
  summary: string;
  source: string;
};

type ProductionReadinessItem = {
  id: string;
  domain: string;
  status: "ready" | "partial" | "missing";
  summary: string;
  requiredKeys: string[];
  configuredKeys: string[];
  missingKeys: string[];
  action: string;
};

type ProductionCheckStatus = "ready" | "watch" | "partial" | "blocked";

type ProductionCheckItem = {
  id: "payment_reconciliation" | "credit_liability" | "secret_governance" | "privileged_access";
  title: string;
  status: ProductionCheckStatus;
  summary: string;
  metrics: Record<string, number>;
  metricLabels: Record<string, string>;
  evidence: string[];
  actionTarget: "orders" | "credits" | "integrations" | "audit";
};

type AiCostSummary = {
  totalEstimatedCost: number;
  totalChargedCredits: number;
  successCount: number;
  failedCount: number;
  avgGrossMargin: number;
};

type AiCostBreakdownRow = {
  key: string;
  label: string;
  estimatedCost: number;
  chargedCredits: number;
  successCount: number;
  failedCount: number;
  avgGrossMargin: number;
};

export type AdminApiResult = {
  status: number;
  body: unknown;
};

const DEMO_USER_IDS = new Set(["usr_1028", "usr_1071", "usr_1189", "usr_1220"]);
const DEMO_USER_NAMES = new Set(["林澈", "Mira Studio", "陈一鸣", "北辰增长"]);
const DEMO_RECORD_PREFIXES = ["ord_90", "cr_7", "task_8", "fb_2", "al_8", "al_9", "risk_0", "aud_00"];
/**
 * ⚠️ 门槛金额与赠送积分数已提升到 shared/billing-config.ts，
 * 因为前端积分规则页要展示同样的数字。**这里只做转引，不要再写字面量**，
 * 否则前后端两份常量会各自漂移（本项目已多次踩过「同一份数据两个出口」）。
 */
const FIRST_RECHARGE_BONUS_MIN_AMOUNT = FIRST_RECHARGE_BONUS.minAmount;
const FIRST_RECHARGE_BONUS_CREDITS = FIRST_RECHARGE_BONUS.credits;
const FIRST_RECHARGE_BONUS_VALID_DAYS = 30;

/**
 * 充值积分有效期：自购买之日起 366 天。
 *
 * 口径对齐 Lovart 官方 FAQ / pricing 页（"Top-up credits are valid for 366 days
 * from the date of purchase"）。366 而非 365 是为了覆盖闰年，避免用户在闰年
 * 少拿一天。**每笔充值独立计时，不合并也不因后续充值而续期。**
 */
const RECHARGE_CREDIT_VALID_DAYS = 366;

/**
 * 会员积分：按月发放 + 有限滚存。
 *
 * 【为什么不照抄 Lovart 的纯清零】
 * Lovart 是「当月不用即作废」。实测算过我方数据：Pro 年卡 HKD 1,187 换 336,000
 * 积分，按默认 medium 档 70 积分/张、成本 HKD 0.078 计，**即使 100% 用满毛利率
 * 仍有 68.5%** —— 也就是说我们并不靠「用户用不完」赚钱，纯清零带不来真实增收，
 * 却会砍掉月均用量超 28,000 的重度用户（恰恰是续费意愿最高的那批）。
 *
 * 【真正要解决的问题：价格倒挂导致的无限囤积】
 * 会员积分单价（Pro 年卡 283 积分/HKD）远低于充值（130-170 积分/HKD），
 * 而旧实现里会员积分「续费顺延、余额保留」→ 只要一直续费就永不清零。
 * 结果是**便宜的积分永不过期、贵的积分 366 天清零**，理性用户的最优解变成
 * 「永远别充值，只买年卡囤」。滚存封顶就是为了堵死这条路。
 *
 * 【最终规则】每月发放 monthlyCredits；上月余额可结转，但**任一时刻会员积分
 * 余额上限 = 2 个月额度**（当月 + 最多结转 1 个月）。超出部分立即过期。
 * 既拿到约 85% 的递延负债封顶，又避免「1 月忙 2 月闲」的脉冲式用量被误伤。
 */
const MEMBERSHIP_ROLLOVER_PERIODS = 1;

/**
 * 会员积分批次有效期：每期发放后 2 个月失效。
 *
 * ⚠️ 必须是 2 个月不是 1 个月。滚存上限 1 个月意味着第 N 期的积分要能活到
 * 第 N+1 期结束，写 1 个月会让积分在下期发放的同一刻就死掉，滚存等于没实现。
 */
const MEMBERSHIP_BATCH_VALID_MONTHS = MEMBERSHIP_ROLLOVER_PERIODS + 1;

/**
 * creditBatches 保留条数。**注意这是全局上限，不是按用户。**
 * 截断时只淘汰已结束的批次，详见 createCreditBatch 内的说明。
 */
const CREDIT_BATCH_RETENTION = 2000;

/**
 * orders 保留条数。
 *
 * ⚠️ 这里存的是**财务数据**，被截断掉的订单是真丢了，不可恢复。
 * 原值 200 是原型期随手写的，三处创建订单的地方各自硬编码了一遍
 * （会员单 / 充值单 / 代收单），改的时候容易漏掉其中一处。
 *
 * 提到 3000 的直接原因：订阅统计（summarizeSubscriptionOrders）要按
 * 「本月新增」「本周新增」分桶，一旦订单量超过保留上限，早期订单被挤掉，
 * **统计结果会静默偏小** —— 不报错、不告警，数字看着正常只是少了。
 * 这类错误在财务口径上最难发现，所以宁可多留。
 *
 * 为什么不干脆不截断：admin-data.json 是单文件全量读写，
 * 无上限会随订单量线性膨胀，最终拖垮每次 loadAdminData。
 * 3000 单按当前量级够用数年，等真到量级了应该换数据库而不是调大这个数。
 */
const ORDER_RETENTION = 3000;

const DATA_DIR = process.env.ARTX_DATA_DIR || path.join(process.cwd(), ".artx-data");
const DATA_FILE = path.join(DATA_DIR, "admin-data.json");
const ADMIN_DATA_BACKEND = process.env.ARTX_ADMIN_DATA_BACKEND || "json";

type AdminDataRepository = {
  load(): Promise<Partial<AdminData> | null>;
  save(data: AdminData): Promise<void>;
};

class JsonAdminDataRepository implements AdminDataRepository {
  constructor(private readonly dataDir: string, private readonly dataFile: string) {}

  async load() {
    await fs.mkdir(this.dataDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.dataFile, "utf-8");
      return JSON.parse(raw) as Partial<AdminData>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async save(data: AdminData) {
    await fs.mkdir(this.dataDir, { recursive: true });
    const tmpFile = `${this.dataFile}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpFile, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
    await fs.rename(tmpFile, this.dataFile);
  }
}

class PostgresAdminDataRepository implements AdminDataRepository {
  private readonly store: PostgresJsonDocumentStore<AdminData>;

  constructor(databaseUrl: string) {
    this.store = new PostgresJsonDocumentStore<AdminData>(databaseUrl, "admin-data");
  }

  load() {
    return this.store.load();
  }

  save(data: AdminData) {
    return this.store.save(data);
  }
}

function createAdminDataRepository(): AdminDataRepository {
  if (ADMIN_DATA_BACKEND === "postgres") {
    return new PostgresAdminDataRepository(process.env.DATABASE_URL || "");
  }
  if (ADMIN_DATA_BACKEND !== "json") {
    throw new Error(`Unsupported ARTX_ADMIN_DATA_BACKEND=${ADMIN_DATA_BACKEND}. Use json or postgres.`);
  }
  return new JsonAdminDataRepository(DATA_DIR, DATA_FILE);
}

const adminDataRepository = createAdminDataRepository();

function nowIso() {
  return new Date().toISOString();
}

function addDaysIso(input: string, days: number) {
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return undefined;
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString();
}

function addMonthsIso(input: string, months: number) {
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return undefined;
  date.setUTCMonth(date.getUTCMonth() + months);
  return date.toISOString();
}

function getBillingCycleMonths(cycleId?: string) {
  return BILLING_CYCLES.find((cycle) => cycle.id === cycleId)?.months || 1;
}

function createCreditBatch(data: AdminData, input: {
  user: AdminUserAccount;
  kind: CreditBatchKind;
  amount: number;
  source: string;
  reason: string;
  operator: string;
  createdAt: string;
  expiresAt?: string;
}) {
  const amount = Math.max(0, Math.round(input.amount));
  if (amount <= 0) return null;
  const batch: CreditBatch = {
    id: `cb_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
    userId: input.user.id,
    user: input.user.name,
    kind: input.kind,
    source: input.source,
    initialCredits: amount,
    remainingCredits: amount,
    status: "active",
    reason: input.reason,
    operator: input.operator,
    createdAt: input.createdAt,
    expiresAt: input.expiresAt,
  };
  /**
   * ⚠️ 这里的上限是**全局**的，不是按用户。
   *
   * 改成按月发放后批次产生速度涨了约 12 倍（年卡从 1 条变 12 条），
   * 原来的无条件 slice(0, 1000) 会把最老的批次直接截掉 —— 而被截掉的批次
   * 若仍是 active，用户的 credits 余额还在、对应批次却没了，
   * 后续扣费找不到批次、过期也不会触发，**积分凭空变成永不过期的游离额度，
   * 且全程零报错**（生产上 866 分游离积分就是同类问题）。
   *
   * 因此截断必须**只淘汰已结束的批次**（depleted/expired/refunded 且余额为 0），
   * active 批次一律保留，宁可数组超过 1000 条。
   */
  const nextBatches = [batch, ...(data.creditBatches || [])];
  if (nextBatches.length > CREDIT_BATCH_RETENTION) {
    const settled = nextBatches.filter((item) => item.status !== "active" && item.remainingCredits <= 0);
    const excess = nextBatches.length - CREDIT_BATCH_RETENTION;
    const dropped = new Set(settled.slice(-Math.min(excess, settled.length)).map((item) => item.id));
    data.creditBatches = dropped.size ? nextBatches.filter((item) => !dropped.has(item.id)) : nextBatches;
  } else {
    data.creditBatches = nextBatches;
  }
  return batch;
}

/**
 * 会员每期批次的 source。
 *
 * ⚠️ 必须带期数后缀，不能所有期共用 order.id。退款走
 * deductCreditBatchesBySource(source) 按 source 扣回，若各期同 source，
 * 退一期会把所有期一起扣光。后缀同时让「第几期发过没」可以直接查库验证。
 */
function membershipPeriodSource(orderId: string, period: number) {
  return `${orderId}:m${period}`;
}

/**
 * 一笔订单**在支付当下真正应该入账**的积分数 —— 全站唯一口径。
 *
 * ⚠️⚠️ 这是 `5e84fc7`（会员改按月发放）留下的半截改造的收口点。
 *
 * 那次只改了批次侧（createCreditBatchForPaidOrder 只发第一期），
 * 但 `user.credits`、`order.issuedCredits`、退款扣回、经营看板全都还在用
 * `order.expectedCredits`（= monthlyCredits × 周期月数）。后果：
 *
 *   - Pro 年卡：批次只发 28,000，user.credits 却 +336,000 → **虚增 308,000**
 *     （Business 年卡虚增 2,860,000）；
 *   - 虚增部分**可以被正常消费** —— getUserCreditBatchBalance() 的 legacyBalance
 *     兜底会在「批次合计 < user.credits」时放行，静默按 user.credits 扣；
 *   - 退款时按 expectedCredits 扣回，把用户**其他来源**的积分一起扣走。
 *
 * 会员订单 = 只算首期；充值/其他订单 = 全额（本就一次性到账）。
 * 该函数必须与 createCreditBatchForPaidOrder 的发放口径保持一致，
 * 两者由 server/membership-credit-consistency.test.ts 锁死。
 */
function resolveOrderCreditsIssuedAtPayment(order: PaymentOrder) {
  const plan = getMembershipPlanFromName(order.packageName);
  if (!plan) return Math.max(0, Math.round(order.expectedCredits || 0));
  const totalPeriods = getBillingCycleMonths(order.cycleId);
  return resolveMembershipMonthlyCredits(order, totalPeriods);
}

/**
 * 每期应发额度。
 *
 * 优先用套餐表的 monthlyCredits；取不到时退回「订单总额度 ÷ 期数」，
 * 保证历史订单或自定义套餐也能正确分摊，不会因为查不到套餐而发 0。
 */
function resolveMembershipMonthlyCredits(order: PaymentOrder, totalPeriods: number) {
  const plan = MEMBERSHIP_PLANS.find((item) => item.name === order.packageName || item.shortName === order.packageName);
  if (plan?.monthlyCredits) return plan.monthlyCredits;
  const periods = Math.max(1, totalPeriods);
  return Math.max(0, Math.round((order.expectedCredits || 0) / periods));
}

/**
 * 会员积分批次的到期日 —— **全站唯一口径，三个调用点都必须走这里**。
 *
 * 【为什么是 min 而不是二选一】
 * 两条规则同时成立，各自守着一个方向，谁都不能被丢掉：
 *
 *   A. 滚存规则：每期积分发放后 MEMBERSHIP_BATCH_VALID_MONTHS 个月失效。
 *      ——防止会员积分变成「单价最低且永不过期」的囤积工具。
 *   B. 规则三：会员到期后，订阅赠送的积分同步失效。
 *      ——防止「会员都没了，积分还能用」。
 *
 * 只取 A：年卡用户每期积分都能活满 2 个月，但会员中途退款/降级后
 *         积分仍然有效，规则三失效。
 * 只取 B：所有批次被拉齐到账号会员到期日（年卡 = 一年后），
 *         滚存封顶形同虚设，A 失效。
 *
 * 取两者**较早**者，A 和 B 就同时成立 —— 这就是「各对一半」的融合点。
 *
 * ⚠️ membershipExpiresAt 缺失时**只用 A**，不要退回「永不过期」。
 * 取不到会员到期日的情况有二：账号从没有过会员（不该走到这里），
 * 或会员已被 expireMemberships 清掉 planExpiresAt。后者若退回永不过期，
 * 会精确复现生产环境那 866 个游离积分的成因。
 */
function resolveMembershipBatchExpiry(issuedAt: string, membershipExpiresAt?: string) {
  /*
   * ⚠️ addMonthsIso 对非法日期返回 undefined，这里必须显式承接。
   * 强转成 string 会让下游 Date.parse 拿到 undefined 得出 NaN，
   * 最终写进批次的 expiresAt 变成 "Invalid Date" —— 该批次从此
   * 既不过期也扣不动，正是游离积分的经典成因。
   */
  const rolloverExpiry = addMonthsIso(issuedAt, MEMBERSHIP_BATCH_VALID_MONTHS);
  if (!rolloverExpiry) return membershipExpiresAt;
  if (!membershipExpiresAt) return rolloverExpiry;
  const rolloverMs = Date.parse(rolloverExpiry);
  const membershipMs = Date.parse(membershipExpiresAt);
  if (!Number.isFinite(membershipMs)) return rolloverExpiry;
  if (!Number.isFinite(rolloverMs)) return membershipExpiresAt;
  return membershipMs < rolloverMs ? membershipExpiresAt : rolloverExpiry;
}

/**
 * 惰性补发到期的会员积分，并执行滚存封顶。
 *
 * ⚠️ 为什么是惰性而不是定时任务：本项目**没有部署任何 cron / 定时器**，
 * expireCreditBatches() 同样是在 loadAdminData() 里被动触发的。
 * 这里沿用同一模式，并**与 expireCreditBatches 共用同一个时间戳**，
 * 否则会出现「补发了新一期但旧一期还没过期」的瞬时超额。
 *
 * 补发用 while 循环而不是只补一期：用户可能几个月没登录，
 * 一次要补多期。每期批次的 createdAt 用**该期应发时刻**而非当前时刻，
 * 否则到期日会被不断推迟，滚存封顶形同虚设。
 */
function issueDueMembershipCredits(data: AdminData, now: string) {
  const cutoff = Date.parse(now);
  if (!Number.isFinite(cutoff)) return false;
  let changed = false;

  for (const user of data.users) {
    const subscription = user.membership;
    if (!subscription || subscription.issuedPeriods >= subscription.totalPeriods) continue;

    while (subscription.issuedPeriods < subscription.totalPeriods) {
      const nextPeriod = subscription.issuedPeriods + 1;
      const dueAt = addMonthsIso(subscription.startedAt, nextPeriod - 1);
      if (!dueAt || Date.parse(dueAt) > cutoff) break;

      // 幂等闸门：同期批次已存在就只推进计数，绝不重复发放。
      const source = membershipPeriodSource(subscription.orderId, nextPeriod);
      const existed = (data.creditBatches || []).some((batch) => batch.source === source);
      if (!existed) {
        const batch = createCreditBatch(data, {
          user,
          kind: "membership",
          amount: subscription.monthlyCredits,
          source,
          reason: `会员套餐积分入账（第 ${nextPeriod}/${subscription.totalPeriods} 期）`,
          operator: "系统",
          createdAt: dueAt,
          /*
           * ⚠️ 补发路径同样要受会员到期日约束。
           * 只在这里用滚存有效期，会让第 2 期之后的批次突破会员到期日 ——
           * 首期守住了、后续期漏出去，是最难查的那种半对半错。
           */
          expiresAt: resolveMembershipBatchExpiry(dueAt, user.planExpiresAt),
        });
        if (batch) {
          user.credits += subscription.monthlyCredits;
          /*
           * ⚠️ 必须把本期额度累加进订单的 issuedCredits。
           *
           * issuedCredits 的语义是「这笔订单**截至目前累计实发**多少积分」，
           * 退款扣回（orderCreditsToDeduct）和经营看板的「已发放积分」都读它。
           * 只在支付当下写首期、后续期不累加的话：
           *   - 年卡用了 5 个月后退款，只扣回 1 个月的量，白送 4 个月；
           *   - 看板「已发放」长期低报，递延负债看着比实际小。
           * 订单可能已被截断/清理，找不到就跳过（批次侧才是真账本）。
           */
          const sourceOrder = data.orders.find((item) => item.id === subscription.orderId);
          if (sourceOrder) {
            sourceOrder.issuedCredits = Math.max(0, sourceOrder.issuedCredits) + subscription.monthlyCredits;
          }
          data.credits = [
            {
              id: `cr_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
              userId: user.id,
              user: user.name,
              type: "会员月度发放",
              delta: subscription.monthlyCredits,
              reason: batch.reason,
              source: batch.id,
              operator: "系统",
              createdAt: dueAt,
            },
            ...data.credits,
          ].slice(0, 500);
        }
      }
      subscription.issuedPeriods = nextPeriod;
      subscription.lastIssuedAt = dueAt;
      changed = true;
    }
  }

  return changed;
}

/**
 * 滚存封顶：会员积分余额超过「上限期数 × 月额度」的部分立即过期。
 *
 * ⚠️ 只清 kind==="membership" 的批次。充值和赠送有各自独立的有效期规则，
 * 混在一起清会把用户真金白银买的充值积分误伤掉。
 *
 * 从**最早到期的批次**开始清（与 FIFO 扣费同序），保证用户留下的是
 * 有效期最长的那部分，符合直觉且对用户最有利。
 */
function enforceMembershipRolloverCap(data: AdminData, now: string) {
  const expiredEntries: CreditLedgerEntry[] = [];
  let changed = false;

  for (const user of data.users) {
    const subscription = user.membership;
    if (!subscription?.monthlyCredits) continue;
    const cap = subscription.monthlyCredits * (MEMBERSHIP_ROLLOVER_PERIODS + 1);

    const batches = (data.creditBatches || [])
      .filter((batch) => batch.userId === user.id && batch.kind === "membership" && batch.status === "active" && batch.remainingCredits > 0)
      .sort(sortCreditBatchesForDeduction);
    const balance = batches.reduce((sum, batch) => sum + batch.remainingCredits, 0);
    let overflow = balance - cap;
    if (overflow <= 0) continue;

    for (const batch of batches) {
      if (overflow <= 0) break;
      const forfeited = Math.min(batch.remainingCredits, overflow);
      overflow -= forfeited;
      batch.remainingCredits -= forfeited;
      if (batch.remainingCredits <= 0) batch.status = "expired";
      batch.updatedAt = now;
      const applied = Math.min(forfeited, Math.max(0, Math.round(user.credits)));
      if (applied > 0) {
        user.credits = Math.max(0, user.credits - applied);
        expiredEntries.push({
          id: `cr_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
          userId: user.id,
          user: user.name,
          type: "积分过期",
          delta: -applied,
          reason: `会员积分结转上限 ${cap.toLocaleString("zh-CN")}，超出部分失效`,
          source: batch.id,
          operator: "系统",
          createdAt: now,
        });
      }
      changed = true;
    }
  }

  if (expiredEntries.length) {
    data.credits = [...expiredEntries, ...data.credits].slice(0, 500);
  }
  return changed;
}

function createCreditBatchForPaidOrder(
  data: AdminData,
  user: AdminUserAccount,
  order: PaymentOrder,
  paidAt: string,
  operator: string,
  // 会员到期时间由调用方算好后传入，不在这里重算。
  // 调用方此时已经把 user.planExpiresAt 更新为新到期日，
  // 若这里再调一次 resolveMembershipExpiry 会在新到期日上再加一个周期（月卡变两个月）。
  membershipExpiresAt?: string
) {
  const paidMembershipPlan = getMembershipPlanFromName(order.packageName);
  if (paidMembershipPlan) {
    /**
     * ⚠️ 这里**只发第一期**，不是 order.expectedCredits 的全部。
     *
     * 旧实现一次性把全周期额度塞进一个批次（年卡 = monthlyCredits × 12，
     * Pro 年卡 336,000 积分），既让递延负债长期挂在最高点，也让会员积分
     * 成了「单价最低且永不过期」的囤积工具。
     *
     * 现在改为按月发放：首期在此发放，后续期由 issueDueMembershipCredits()
     * 在 loadAdminData() 里惰性补发。**剩余期数记在 user.membership 上，
     * 不落库就补发不了**（本项目没有定时任务）。
     */
    const totalPeriods = getBillingCycleMonths(order.cycleId);
    const monthlyCredits = resolveMembershipMonthlyCredits(order, totalPeriods);
    user.membership = {
      orderId: order.id,
      planId: paidMembershipPlan.id,
      monthlyCredits,
      totalPeriods,
      issuedPeriods: 1,
      startedAt: paidAt,
      lastIssuedAt: paidAt,
    };
    return createCreditBatch(data, {
      user,
      kind: "membership",
      amount: monthlyCredits,
      source: membershipPeriodSource(order.id, 1),
      reason: `会员套餐积分入账（第 1/${totalPeriods} 期）`,
      operator,
      createdAt: paidAt,
      // 滚存有效期与会员到期日取较早者，详见 resolveMembershipBatchExpiry。
      expiresAt: resolveMembershipBatchExpiry(paidAt, membershipExpiresAt),
    });
  }
  if (order.creditKind === "recharge" || order.packageName === "积分充值" || order.id.startsWith("rch_")) {
    return createCreditBatch(data, {
      user,
      kind: "recharge",
      amount: order.expectedCredits,
      source: order.id,
      reason: "充值积分入账",
      operator,
      createdAt: paidAt,
      // 每笔充值从本次付款日起独立计时，不与既有批次合并、不续期。
      expiresAt: addDaysIso(paidAt, RECHARGE_CREDIT_VALID_DAYS),
    });
  }
  return createCreditBatch(data, {
    user,
    kind: order.creditKind || "manual",
    amount: order.expectedCredits,
    source: order.id,
    reason: "订单积分入账",
    operator,
    createdAt: paidAt,
  });
}

function isRechargeOrder(order: Pick<PaymentOrder, "creditKind" | "packageName" | "id">) {
  return order.creditKind === "recharge" || order.packageName === "积分充值" || order.id.startsWith("rch_");
}

function firstRechargeBonusSource(orderId: string) {
  return `${orderId}:first-recharge-bonus`;
}

function qualifiesForFirstRechargeBonus(data: AdminData, order: PaymentOrder) {
  if (!isRechargeOrder(order) || order.amount < FIRST_RECHARGE_BONUS_MIN_AMOUNT) return false;
  const paidRechargeOrders = data.orders.filter((item) => item.userId === order.userId && item.id !== order.id && item.status === "paid" && isRechargeOrder(item));
  const existingBonus = (data.creditBatches || []).some((batch) => batch.userId === order.userId && batch.source.endsWith(":first-recharge-bonus"));
  return paidRechargeOrders.length === 0 && !existingBonus;
}

function getUserCreditBatchBalance(data: AdminData, userId: string, options?: { excludeKinds?: CreditBatchKind[] }) {
  const excludeKinds = new Set(options?.excludeKinds || []);
  const batches = (data.creditBatches || []).filter((batch) => batch.userId === userId && batch.status === "active" && batch.remainingCredits > 0);
  const user = data.users.find((item) => item.id === userId);
  const userBalance = Math.max(0, Math.round(user?.credits || 0));
  if (!batches.length) return userBalance;
  const totalBatchBalance = batches.reduce((sum, batch) => sum + batch.remainingCredits, 0);
  const legacyBalance = Math.max(0, userBalance - totalBatchBalance);
  return legacyBalance + batches.reduce((sum, batch) => sum + (excludeKinds.has(batch.kind) ? 0 : batch.remainingCredits), 0);
}

function sortCreditBatchesForDeduction(left: CreditBatch, right: CreditBatch) {
  const leftExpiry = left.expiresAt ? Date.parse(left.expiresAt) : Number.POSITIVE_INFINITY;
  const rightExpiry = right.expiresAt ? Date.parse(right.expiresAt) : Number.POSITIVE_INFINITY;
  if (leftExpiry !== rightExpiry) return leftExpiry - rightExpiry;
  return Date.parse(left.createdAt) - Date.parse(right.createdAt);
}

/**
 * 按 source 扣回积分（退款用）。
 *
 * ⚠️ 匹配规则是「全等 **或** 以 `source:m` 开头」，不能只用全等。
 * 会员改按月发放后，一个订单会产生 `ord_x:m1` … `ord_x:m12` 多条批次，
 * 只按 order.id 全等匹配会**一条都匹配不到**，退款时积分扣不回来且零报错。
 * 用 `:m` 而不是裸 `:` 前缀，避免误伤 `ord_x:first-recharge-bonus`
 * 这类同前缀但语义不同的 source。
 */
function isRefundableBatchSource(batchSource: string, source: string) {
  return batchSource === source || batchSource.startsWith(`${source}:m`);
}

function deductCreditBatchesBySource(data: AdminData, source: string, amount: number, updatedAt: string) {
  let remaining = Math.max(0, Math.round(amount));
  if (remaining <= 0) return;
  const nextBatches = [...(data.creditBatches || [])];
  for (const batch of nextBatches.filter((item) => isRefundableBatchSource(item.source, source) && item.remainingCredits > 0).sort(sortCreditBatchesForDeduction)) {
    if (remaining <= 0) break;
    const deducted = Math.min(batch.remainingCredits, remaining);
    remaining -= deducted;
    batch.remainingCredits -= deducted;
    batch.status = batch.remainingCredits <= 0 ? "refunded" : batch.status;
    batch.updatedAt = updatedAt;
  }
  data.creditBatches = nextBatches;
}

function getRemainingCreditBatchBalanceBySource(data: AdminData, source: string) {
  return (data.creditBatches || [])
    .filter((batch) => batch.source === source && batch.remainingCredits > 0)
    .reduce((sum, batch) => sum + batch.remainingCredits, 0);
}

/**
 * 按「用户 + source」读剩余可扣额。
 *
 * ⚠️ 与上面那个不带 userId 的版本必须分开用：邀请奖励的**两份批次 source 完全相同**
 * （都是 `rule/invite/<inviteeId>`，见 admin-store.ts:4370 与 :4380，
 * 区分邀请人/被邀请人只靠 grantCredits 的幂等键，批次上留的是业务 source）。
 * 不带 userId 去查会把邀请人和被邀请人的余额加在一起，
 * 进而在退款时从其中一方身上扣掉本该由另一方承担的额度。
 */
function getRemainingCreditBatchBalanceByUserSource(data: AdminData, userId: string, source: string) {
  return (data.creditBatches || [])
    .filter((batch) => batch.userId === userId && batch.source === source && batch.remainingCredits > 0)
    .reduce((sum, batch) => sum + batch.remainingCredits, 0);
}

/**
 * 某用户在某 source 下**当初实际发放**的积分总额（initialCredits 之和）。
 *
 * ⚠️ 邀请奖励额度可在后台改之后，退款扣回必须按「当时发了多少」扣，
 * 不能按「现在配置是多少」扣：否则 300 发出、后台改成 500，退款时会记
 * 一笔 200 的假短缺；反向改小则会少扣。
 */
function getGrantedCreditsByUserSource(data: AdminData, userId: string, source: string) {
  return (data.creditBatches || [])
    .filter((batch) => batch.userId === userId && batch.source === source)
    .reduce((sum, batch) => sum + Math.max(0, Number(batch.initialCredits) || 0), 0);
}

/**
 * 按「用户 + source」扣回积分，返回**实际扣掉的数量**。
 *
 * 与 deductCreditBatchesBySource 的三点不同，每一点都是必须的：
 *   1. **限定 userId** —— 理由同上，邀请奖励两份批次同 source 不同人。
 *   2. **返回实际扣减额** —— 调用方要用它写台账与调整 user.credits。
 *      原函数没有返回值，扣不完的部分被静默丢弃，调用方只能自己先算一遍余额，
 *      两处口径容易漂移。
 *   3. **全等匹配 source** —— 邀请奖励不存在 `:m1` 分期批次，
 *      用前缀匹配反而会误伤将来可能出现的 `rule/invite/<id>:xxx` 类来源。
 *
 * ⭐ 扣到零即止：只遍历 remainingCredits > 0 的批次，每批次扣 min(剩余, 待扣)，
 * 因此**永远不会把批次扣成负数**；用户已经把奖励花掉时就少扣甚至扣不到，
 * 这正是用户要的「余额为零时停止扣款」。差额由调用方记为短缺供人工复核。
 */
function deductCreditBatchesByUserSource(
  data: AdminData,
  userId: string,
  source: string,
  amount: number,
  updatedAt: string
): number {
  let remaining = Math.max(0, Math.round(amount));
  if (remaining <= 0) return 0;
  let deductedTotal = 0;
  const nextBatches = [...(data.creditBatches || [])];
  for (const batch of nextBatches
    .filter((item) => item.userId === userId && item.source === source && item.remainingCredits > 0)
    .sort(sortCreditBatchesForDeduction)) {
    if (remaining <= 0) break;
    const deducted = Math.min(batch.remainingCredits, remaining);
    remaining -= deducted;
    deductedTotal += deducted;
    batch.remainingCredits -= deducted;
    batch.status = batch.remainingCredits <= 0 ? "refunded" : batch.status;
    batch.updatedAt = updatedAt;
  }
  data.creditBatches = nextBatches;
  return deductedTotal;
}

function deductCreditBatchesForUsage(
  data: AdminData,
  userId: string,
  amount: number,
  updatedAt: string,
  options?: { excludeKinds?: CreditBatchKind[] }
) {
  let remaining = Math.max(0, Math.round(amount));
  if (remaining <= 0) return 0;
  const excludeKinds = new Set(options?.excludeKinds || []);
  const nextBatches = [...(data.creditBatches || [])];
  for (const batch of nextBatches
    .filter((item) => item.userId === userId && item.status === "active" && item.remainingCredits > 0 && !excludeKinds.has(item.kind))
    .sort(sortCreditBatchesForDeduction)) {
    if (remaining <= 0) break;
    const deducted = Math.min(batch.remainingCredits, remaining);
    remaining -= deducted;
    batch.remainingCredits -= deducted;
    batch.status = batch.remainingCredits <= 0 ? "depleted" : batch.status;
    batch.updatedAt = updatedAt;
  }
  data.creditBatches = nextBatches;
  return remaining;
}

function expireCreditBatches(data: AdminData, expiredAt: string) {
  const cutoff = Date.parse(expiredAt);
  if (!Number.isFinite(cutoff)) return false;
  const nextBatches = [...(data.creditBatches || [])];
  const expiredEntries: CreditLedgerEntry[] = [];
  let changed = false;
  for (const batch of nextBatches) {
    if (batch.status !== "active" || batch.remainingCredits <= 0 || !batch.expiresAt || Date.parse(batch.expiresAt) > cutoff) continue;
    const user = data.users.find((item) => item.id === batch.userId);
    const expiredCredits = Math.min(Math.max(0, Math.round(batch.remainingCredits)), Math.max(0, Math.round(user?.credits || 0)));
    if (user && expiredCredits > 0) {
      user.credits = Math.max(0, user.credits - expiredCredits);
      expiredEntries.push({
        id: `cr_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
        userId: user.id,
        user: user.name,
        type: "积分过期",
        delta: -expiredCredits,
        reason: batch.reason,
        source: batch.id,
        operator: "系统",
        createdAt: expiredAt,
      });
    }
    batch.remainingCredits = 0;
    batch.status = "expired";
    batch.updatedAt = expiredAt;
    changed = true;
  }
  if (expiredEntries.length) {
    data.credits = [...expiredEntries, ...data.credits].slice(0, 500);
  }
  data.creditBatches = nextBatches;
  return changed || expiredEntries.length > 0;
}

/**
 * 计算本次会员订单生效后的到期时间。
 *
 * 【续费语义：顺延 —— 产品已定案，勿改】
 * 用户当前会员若尚未到期，新周期从**原到期日**往后接，而不是从付款日重算。
 * 否则提前续费的用户会平白损失剩余天数，等于惩罚续费意愿最强的那批人，
 * 也会诱导用户拖到最后一天才付款（对我们的现金流与留存都更差）。
 * 若已过期或从未有过会员，则从付款日起算。
 *
 * ⚠️ 语义由 server/admin-membership-expiry.test.ts 的「续费语义锁」用例守护。
 * 改成「从付款日重算」会直接让那条用例失败 —— 那不是测试写错了，
 * 是你正在推翻一个已确认的产品决策，请先找产品确认。
 */
function resolveMembershipExpiry(user: AdminUserAccount, paidAt: string, months: number) {
  const paidAtMs = Date.parse(paidAt);
  const currentExpiryMs = user.planExpiresAt ? Date.parse(user.planExpiresAt) : Number.NaN;
  // 仅当原到期日晚于付款时间才顺延，过期账号一律从付款日重新起算。
  const base = Number.isFinite(currentExpiryMs) && Number.isFinite(paidAtMs) && currentExpiryMs > paidAtMs
    ? user.planExpiresAt as string
    : paidAt;
  return addMonthsIso(base, months);
}

/**
 * 续费时把尚未用完的会员积分批次顺延，但**不得突破各自的滚存有效期**。
 *
 * 【这里曾经是个语义陷阱】
 * 早期实现把所有批次无条件拉齐到新的会员到期日。在「一次性发全周期额度」
 * 的旧模型下这是对的（本来就只有一个批次）。但改成**按月发放**后，
 * 无条件拉齐会让第 1 期的积分跟着年卡一路活到一年后 ——
 * 滚存封顶 enforceMembershipRolloverCap 立刻形同虚设，
 * 用户只要按月续费就能无限囤积会员积分。
 *
 * 正确语义是**两个上界同时生效**：
 *   - 不早于原到期日（续费不该让用户损失已有天数）
 *   - 不晚于该批次自己的滚存有效期（发放日 + MEMBERSHIP_BATCH_VALID_MONTHS）
 *   - 也不晚于新的会员到期日（会员没了积分不能还在）
 *
 * 所以目标 = min(新会员到期日, 该批次滚存有效期)，再与当前值取较晚者。
 * 后一步保证**只向后延、绝不缩短**已发放批次的有效期。
 */
function extendMembershipBatchesExpiry(data: AdminData, userId: string, nextExpiresAt: string, updatedAt: string) {
  const nextExpiryMs = Date.parse(nextExpiresAt);
  if (!Number.isFinite(nextExpiryMs)) return 0;
  let extended = 0;
  for (const batch of data.creditBatches || []) {
    if (batch.userId !== userId || batch.kind !== "membership") continue;
    if (batch.status !== "active" || batch.remainingCredits <= 0) continue;
    /*
     * 以批次自己的发放时刻为基准重算上界，而不是拿会员到期日直接盖。
     * createdAt 缺失时退回 updatedAt，宁可保守也不要算出 NaN 把批次改坏。
     */
    const target = resolveMembershipBatchExpiry(batch.createdAt || updatedAt, nextExpiresAt);
    // 算不出合法上界时**跳过该批次**，保持原样不动 —— 绝不写入非法日期。
    if (!target) continue;
    const targetMs = Date.parse(target);
    if (!Number.isFinite(targetMs)) continue;
    const currentMs = batch.expiresAt ? Date.parse(batch.expiresAt) : Number.NaN;
    // 只向后延，绝不缩短已发放批次的有效期。
    if (Number.isFinite(currentMs) && currentMs >= targetMs) continue;
    batch.expiresAt = target;
    batch.updatedAt = updatedAt;
    extended += 1;
  }
  return extended;
}

/**
 * 由角色自动派发档位的后台角色（见 mapRoleToPlan）。
 *
 * ⚠️ 这些账号的付费档**不是买来的**，天然没有 planExpiresAt、没有订单、
 * 没有 membership —— 完全符合下面「孤儿付费档」的特征。必须显式豁免，
 * 否则一次惰性维护就能把运营和客服的后台档位全刷成 Free。
 */
const ROLE_GRANTED_PLAN_ROLES = new Set(["super_admin", "admin", "finance", "support"]);

function isRoleGrantedPlanUser(user: AdminUserAccount) {
  return ROLE_GRANTED_PLAN_ROLES.has(String(user.role || "").trim());
}

/** 把用户降回 Free 并留审计痕迹。previousPlan 供客服回答「我明明买过 Pro」。 */
function downgradeUserToFreePlan(
  data: AdminData,
  user: AdminUserAccount,
  action: string,
  currentPlan: string,
) {
  user.previousPlan = currentPlan;
  user.plan = FREE_PLAN_DISPLAY_NAME;
  appendAuditLog(data, { id: "system", username: "系统" }, {
    action,
    target: user.id,
    before: { plan: currentPlan, planExpiresAt: user.planExpiresAt },
    after: { plan: FREE_PLAN_DISPLAY_NAME },
  });
}

/**
 * 会员档位校正 —— 三步，顺序不可调整。
 *
 *   1. 补算缺失的 planExpiresAt（有 membership 但到期日丢了）
 *   2. 到期降级（planExpiresAt 已过）
 *   3. 孤儿付费档降级（挂着付费档但**拿不出任何凭据**）
 *
 * 与 expireCreditBatches 分开处理 —— 积分批次按自己的 expiresAt 过期，
 * 这里只负责账号档位，避免「积分清零了但账号还挂着 Pro」的错位状态。
 *
 * 【为什么必须有第 3 步】
 * 原实现循环第一行就是 `if (!user.planExpiresAt) continue;`，于是
 * **任何没有到期日的付费档永远不会被降级**。生产库实测：14 个账号的
 * planExpiresAt 全是 undefined，包括唯一一个真实订阅者 —— 降级逻辑
 * 上线至今一次都没生效过，付费档一旦挂上就是终身。
 *
 * 孤儿的两个来源：
 *   a. 展示层归一化 normalizePlanDisplayName 曾被塞进落库路径，把充值
 *      用户的 "Free" 永久改写成 "Lite 入门版"（见该函数注释）。
 *   b. 早期支付路径没写 planExpiresAt，付费档就此永不过期。
 * 两者都表现为「付费档 + 无到期日 + 无进行中订阅」。
 *
 * 【判定口径：付费档必须拿得出凭据】
 * 凭据只有两种 —— 角色派发（ROLE_GRANTED_PLAN_ROLES）或进行中的订阅
 * （user.membership）。两样都没有就是孤儿，降回 Free。
 * ⚠️ 刻意**不**把「付过钱」当凭据：充值（rch_ 订单）买的是积分不是会员，
 * 恰恰就是 a 类脏数据的来源，认它等于把 bug 供成事实。
 */
function expireMemberships(data: AdminData, expiredAt: string) {
  const cutoff = Date.parse(expiredAt);
  if (!Number.isFinite(cutoff)) return false;
  let changed = false;
  for (const user of data.users) {
    // 步骤 1：membership 在但到期日丢了，先补算，
    // 否则订阅进行中的用户会在步骤 3 被当成孤儿误降。
    if (!user.planExpiresAt && user.membership) {
      const repaired = addMonthsIso(user.membership.startedAt, user.membership.totalPeriods);
      if (repaired) {
        user.planExpiresAt = repaired;
        changed = true;
      }
    }

    const currentPlan = normalizePlanDisplayName(user.plan);

    if (user.planExpiresAt) {
      // 步骤 2：到期降级。
      const expiryMs = Date.parse(user.planExpiresAt);
      if (!Number.isFinite(expiryMs) || expiryMs > cutoff) continue;
      // 已经是 Free 的只需清掉到期时间，不重复写降级日志。
      if (currentPlan !== FREE_PLAN_DISPLAY_NAME) {
        downgradeUserToFreePlan(data, user, "会员到期降级", currentPlan);
      }
      user.planExpiresAt = undefined;
      changed = true;
      continue;
    }

    // 步骤 3：孤儿付费档降级。
    if (currentPlan === FREE_PLAN_DISPLAY_NAME) continue;
    if (isRoleGrantedPlanUser(user)) continue;
    downgradeUserToFreePlan(data, user, "无有效订阅降级", currentPlan);
    changed = true;
  }
  return changed;
}

function formatGiftCredits(amount: number) {
  return amount.toLocaleString("zh-CN");
}

function buildCreditGiftMessage(amount: number) {
  return `您好，您已收到系统为您赠送的 ${formatGiftCredits(amount)} 积分作为感谢。`;
}

function createCreditGiftNotification(
  data: AdminData,
  user: AdminUserAccount,
  entry: CreditLedgerEntry,
  amount: number
) {
  if (amount <= 0) return;
  data.creditNotifications = [
    {
      id: `cgn_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
      userId: user.id,
      ledgerId: entry.id,
      amount,
      balance: user.credits,
      message: buildCreditGiftMessage(amount),
      status: "unread" as const,
      createdAt: entry.createdAt,
    },
    ...data.creditNotifications,
  ].slice(0, 500);
}

const adminTimeZone = "Asia/Shanghai";

function parseAdminTimestamp(input: string) {
  const absoluteMatch = input.match(/^(\d{4})\/(\d{2})\/(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (absoluteMatch) {
    const [, year, month, day, hour, minute, second = "00"] = absoluteMatch;
    return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour) - 8, Number(minute), Number(second));
  }
  return Date.parse(input);
}

function formatAbsoluteSecondTime(input?: string) {
  if (!input) return input;
  const timestamp = parseAdminTimestamp(input);
  if (!Number.isFinite(timestamp)) return input;

  const parts = new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZone: adminTimeZone,
  }).formatToParts(new Date(timestamp));
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value || "00";
  return `${value("year")}/${value("month")}/${value("day")} ${value("hour")}:${value("minute")}:${value("second")}`;
}

function resolveOrderCreatedAt(order: PaymentOrder) {
  if (Number.isFinite(parseAdminTimestamp(order.createdAt))) return order.createdAt;

  const qrCreatedAt = (order.paymentEvents || [])
    .filter((event) => event.type === "wallyt_payment_created")
    .map((event) => event.createdAt)
    .filter((createdAt) => Number.isFinite(parseAdminTimestamp(createdAt)))
    .sort((left, right) => parseAdminTimestamp(left) - parseAdminTimestamp(right))[0];

  return qrCreatedAt || order.createdAt;
}

function formatRelativeTime(input: string) {
  const timestamp = parseAdminTimestamp(input);
  if (!Number.isFinite(timestamp)) return input;

  const diff = Date.now() - timestamp;
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;

  if (diff < minute) return "刚刚";
  if (diff < hour) return `${Math.max(1, Math.floor(diff / minute))} 分钟前`;
  if (diff < day) return `${Math.max(1, Math.floor(diff / hour))} 小时前`;
  if (diff < 2 * day) return "昨天";
  return `${Math.max(1, Math.floor(diff / day))} 天前`;
}

function formatDateTime(input: string) {
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return input;
  const formatter = new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: adminTimeZone,
  });
  return formatter.format(date).replace(/\//g, "-");
}

function envStatus(keys: string[], mode: "any" | "all" = "any") {
  const check = (key: string) => Boolean(process.env[key]);
  return (mode === "all" ? keys.every(check) : keys.some(check)) ? "configured" : "missing";
}

function canWriteDirectory(directory: string) {
  try {
    accessSync(directory, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function buildTencentCloudBackendHealth(): ProviderHealth {
  const host = process.env.HOST || "127.0.0.1";
  const port = process.env.PORT || "";
  const dataDir = process.env.ARTX_DATA_DIR || "";
  const uploadsDir = process.env.ARTX_UPLOADS_DIR || (dataDir ? path.join(dataDir, "uploads") : "");
  const publicUrl =
    process.env.PUBLIC_APP_URL ||
    process.env.APP_PUBLIC_URL ||
    process.env.SITE_URL ||
    process.env.OAUTH_PUBLIC_BASE_URL ||
    "";
  const dataDirWritable = Boolean(dataDir) && canWriteDirectory(dataDir);
  const uploadsDirWritable = Boolean(uploadsDir) && canWriteDirectory(uploadsDir);
  const runtimeConfigured = Boolean(port && dataDir && uploadsDir);
  const state: ProviderHealth["state"] = runtimeConfigured && dataDirWritable && uploadsDirWritable
    ? "在线"
    : runtimeConfigured
      ? "观察"
      : "未配置";
  const runtimeBits = [
    `HOST=${host}`,
    `PORT=${port || "unset"}`,
    `ARTX_DATA_DIR=${dataDir || "unset"}`,
    `ARTX_UPLOADS_DIR=${uploadsDir || "unset"}`,
    `PUBLIC_URL=${publicUrl || "unset"}`,
    `dataWritable=${dataDirWritable ? "yes" : "no"}`,
    `uploadsWritable=${uploadsDirWritable ? "yes" : "no"}`,
  ];

  return {
    id: "infra_tencent_cloud",
    name: "腾讯云后端",
    category: "部署与日志",
    state,
    latencyMs: 1,
    owner: "Infra",
    configLocation: `current runtime: ${runtimeBits.join(", ")}`,
    credentialStatus: "not_required",
    lastCheckedAt: "当前进程",
  };
}

function mapRoleToPlan(role?: string) {
  if (role === "super_admin" || role === "admin") return "Studio 工作室版";
  if (role === "finance" || role === "support") return "Pro 专业版";
  // 普通 viewer 默认 Free —— 付费档只能由真实订单赋予。
  return FREE_PLAN_DISPLAY_NAME;
}

function getPlanIdFromUserPlan(planName?: string) {
  const normalized = String(planName || "").trim().toLowerCase();
  if (
    !normalized
    || normalized === "free"
    || normalized === "starter"
    || normalized === "demo"
    || normalized.includes("免费")
  ) {
    return FREE_PLAN_ID;
  }
  const matched = MEMBERSHIP_PLANS.find((plan) => (
    normalized.includes(plan.id.toLowerCase())
    || normalized.includes(plan.shortName.toLowerCase())
    || normalized.includes(plan.name.toLowerCase())
  ));
  // 认不出来时落 Free，不再默认给 creator 档权益。
  return matched?.id || FREE_PLAN_ID;
}

function getHighQualityImageMonthlyLimit(planId?: string) {
  if (planId === "pro") return 6;
  if (planId === "studio") return 12;
  if (planId === "business") return 60;
  return 0;
}

function isInCurrentMonth(isoDate: string) {
  const value = Date.parse(isoDate);
  if (!Number.isFinite(value)) return false;
  const date = new Date(value);
  const now = new Date();
  return date.getUTCFullYear() === now.getUTCFullYear()
    && date.getUTCMonth() === now.getUTCMonth();
}

function countHighQualityImageUsageThisMonth(data: AdminData, userId: string) {
  return data.aiTasks.reduce((sum, task) => {
    if (
      task.userId === userId
      && task.status === "success"
      && isHighQualityImageModel(task.model)
      && isInCurrentMonth(task.createdAt)
    ) {
      return sum + Math.max(1, Math.round(task.outputUnits || 1));
    }
    return sum;
  }, 0);
}

/** 免费版锁模型的报错文案。index.ts 的 aiRequestErrorStatus 按前缀映射成 403。 */
export const FREE_PLAN_MODEL_LOCK_MESSAGE =
  `免费版仅可使用默认模型 image2.5 medium（1K 无参考图单张 ${quoteAiUsage({ capability: "text_to_image", model: "auto" }).chargedCredits} 积分），升级套餐即可解锁全部模型。`;

/**
 * Free 用户文生图锁定默认档（70 积分/张）。
 *
 * 仅对可选生图模型限制权限，编辑内部路由按成本计价，不改变免费版的工具权限。
 * ⚠️ 测试账号放行（与 assertUserCanAffordAiUsage 同口径）。
 */
function assertFreePlanImageModelLock(
  user: { plan?: string; testProfile?: unknown; accountType?: string } | undefined,
  model: string | undefined,
  capabilityKey: string | undefined,
) {
  if (capabilityKey && capabilityKey !== "text_to_image") return;
  if (user?.testProfile && user.accountType === "test") return;
  if (!isFreePlanId(getPlanIdFromUserPlan(user?.plan))) return;
  if (isImageModelAllowedForFreePlan(model)) return;
  throw new Error(FREE_PLAN_MODEL_LOCK_MESSAGE);
}

export async function assertCanUseAiImageModel(input: {
  userId: string;
  model?: string;
  outputCount?: number;
  capabilityKey?: AiBillingCapability;
  referenceImageCount?: number;
  includesOcr?: boolean;
  eraseStages?: AiQuoteInput["eraseStages"];
  resolutionTier?: string;
  userMemoryContext?: string;
  deliverable?: "svg" | "gif";
}) {
  const needsFreeLockCheck = !isImageModelAllowedForFreePlan(input.model);
  if (!needsFreeLockCheck && !isHighQualityImageModel(input.model)) return;
  const data = await loadAdminData();
  const user = data.users.find((item) => item.id === input.userId);
  assertFreePlanImageModelLock(user, input.model, input.capabilityKey);
  if (!isHighQualityImageModel(input.model)) return;
  const planId = getPlanIdFromUserPlan(user?.plan);
  const limit = getHighQualityImageMonthlyLimit(planId);
  if (limit <= 0) {
    throw new Error("高质量图片模型仅限 Pro 和 Studio 会员使用");
  }
  const chargedCredits = quoteAiUsage({
    capability: input.capabilityKey || "text_to_image",
    resolutionTier: input.resolutionTier,
    referenceImageCount: input.referenceImageCount,
    includesOcr: input.includesOcr,
    eraseStages: input.eraseStages,
    userMemoryContext: input.userMemoryContext,
    deliverable: input.deliverable,
    outputCount: input.outputCount || 1,
    planId,
    model: input.model,
  }).chargedCredits;
  const eligibleBalance = getUserCreditBatchBalance(data, input.userId, { excludeKinds: ["gift"] });
  if (eligibleBalance < chargedCredits) {
    /**
     * ⚠️ 必须是 AiBillingError（HTTP 402），不能是普通 Error（HTTP 500）。
     *
     * 前端靠 402 的 code 决定弹「去订阅」还是「去充值」，并且据此把画布上
     * 已经插进去的占位框撤掉。写成普通 Error 时用户看到的是「服务器出错」，
     * 画布上还留一个空白失败节点 —— 明明只是没钱。
     *
     * 📌 这一条比 assertUserCanAffordAiUsage 更严：**不吃容差垫付**
     *    （high 模型差额再小也直接拦）。两处口径将来若要统一，
     *    正确做法是删掉这里的余额判断、交给统一入口，而不是在这里再补一份容差。
     */
    throw new AiBillingError({
      code: resolveAiBillingErrorCode(planId, eligibleBalance),
      requiredCredits: chargedCredits,
      availableCredits: eligibleBalance,
      planId,
    });
  }
  const used = countHighQualityImageUsageThisMonth(data, input.userId);
  const requested = Math.max(1, Math.round(input.outputCount || 1));
  if (used + requested > limit) {
    throw new Error("本月高质量图片模型权益已使用完，请切换标准模型继续创作或升级套餐。");
  }
}

export type AiBillingErrorCode = "NO_SUBSCRIPTION" | "INSUFFICIENT_BALANCE";

/**
 * AI 计费前置拦截专用错误。
 *
 * 【为什么要有独立的错误类，而不是 throw new Error("积分不足")】
 * 前端要靠它区分两条完全不同的引导路径，光有一段中文文案是做不到的：
 *   NO_SUBSCRIPTION     → 从没订过阅，引导去订阅页
 *   INSUFFICIENT_BALANCE → 有订阅但这个月的额度用完了，引导去充值页
 * 而且 index.ts 要据此返回 402 而不是 500 —— 余额不足是业务分支，不是服务器故障。
 */
export class AiBillingError extends Error {
  code: AiBillingErrorCode;
  status = 402;
  requiredCredits: number;
  availableCredits: number;
  planId: string;

  constructor(input: {
    code: AiBillingErrorCode;
    requiredCredits: number;
    availableCredits: number;
    planId: string;
  }) {
    /**
     * 文案取自 shared 常量 —— 客户端的画布要按这句话反查「本次失败是没钱」，
     * 并据此撤掉已经插进画布的占位节点。两边必须是同一个字符串。
     */
    super(AI_BILLING_BLOCKED_MESSAGES[input.code]);
    this.name = "AiBillingError";
    this.code = input.code;
    this.requiredCredits = input.requiredCredits;
    this.availableCredits = input.availableCredits;
    this.planId = input.planId;
  }
}

/**
 * AI 能力的**事前**余额校验 —— 在请求真正打到上游之前跑。
 *
 * 【为什么必须存在】
 * 此前的链路是「先出图、事后 recordAiUsage 扣账」，而扣账那一步写的是
 * `user.credits = Math.max(0, user.credits - x)` —— 余额不足时扣到 0 就 clamp 住，
 * 既不报错也不拒绝。结果是 **0 积分账号可以无限调用全站 12 条 AI 路由**，
 * 每成功一次平台照付上游费用。这个函数补上的就是缺了的那道门。
 *
 * 【⚠️ 余额口径必须与 recordAiUsage 逐字保持一致】
 * 实际扣费用的是 `getUserCreditBatchBalance(data, userId, { excludeKinds })`，
 * 且高质量模型会把赠送批次排除在外。这里若改用 `user.credits` 字段，
 * 两者在「赠送/注册积分已过期」时会算出不同的数字 ——
 * 表现为用户看到的余额够、请求却被拒，或反过来放行扣不到的账。
 * 改任一处都必须回头核对另一处。
 *
 * 【为什么测试账号直接放行】
 * 测试账号有自己的日限额机制（reserveTestAccountAiUsage 里的 dailyCreditLimit），
 * 且 reserve 发生在本函数之后。在这里再按通用余额卡一次，等于给同一笔
 * 消费套两套互不相干的规则，测试账号会被自己那份额度挡住却报「余额不足」，
 * 排查时极易误判成通用计费 bug。
 */
export async function assertUserCanAffordAiUsage(input: {
  userId: string;
  capabilityKey?: AiBillingCapability;
  outputCount?: number;
  model?: string;
  resolutionTier?: string;
  referenceImageCount?: number;
  includesOcr?: boolean;
  eraseStages?: AiQuoteInput["eraseStages"];
  /** 用户选的目标像素；有则按真实档位估价，无则按 1K 保底。 */
  targetWidth?: number;
  targetHeight?: number;
  /** 用户记忆上下文，有值时报价会加收附加费。 */
  userMemoryContext?: string;
  /** image2.6 交付物（svg/gif）。 */
  deliverable?: "svg" | "gif";
}) {
  const data = await loadAdminData();
  const user = data.users.find((item) => item.id === input.userId);

  if (user?.testProfile && user.accountType === "test") return;

  const quote = quoteAiUsage({
    capability: input.capabilityKey || "text_to_image",
    outputCount: input.outputCount || 1,
    planId: getPlanIdFromUserPlan(user?.plan),
    model: input.model,
    userMemoryContext: input.userMemoryContext,
    deliverable: input.deliverable,
    referenceImageCount: input.referenceImageCount,
    includesOcr: input.includesOcr,
    eraseStages: input.eraseStages,
    resolutionTier: input.resolutionTier ?? resolveImageResolutionTier(input.targetWidth, input.targetHeight, input.model),
  });

  const requiredCredits = quote.chargedCredits;
  const excludeKinds: CreditBatchKind[] = isHighQualityImageModel(input.model) ? ["gift"] : [];
  const availableCredits = getUserCreditBatchBalance(data, input.userId, { excludeKinds });
  if (availableCredits >= requiredCredits) return;

  /**
   * 【容差垫付】余额差一点点时由平台补足（策略见 AI_CREDIT_GRACE_*）。
   *
   * ⚠️ `availableCredits > 0` 这一条不能删。
   * text_generation 恰好 20 积分 = AI_CREDIT_GRACE_LIMIT，
   * 一旦允许全额垫付，0 余额用户就能无限反推提示词 ——
   * 上面那道「0 积分不可用」的门等于自己给自己开了个后门。
   */
  const shortfall = requiredCredits - availableCredits;
  const subsidizedToday = countSubsidizedCreditsToday(data, input.userId);
  const withinDailyCap = subsidizedToday + shortfall <= AI_CREDIT_GRACE_DAILY_CAP;
  const canSubsidize = availableCredits > 0 && shortfall <= AI_CREDIT_GRACE_LIMIT && withinDailyCap;
  if (canSubsidize) return;

  const planId = getPlanIdFromUserPlan(user?.plan);
  throw new AiBillingError({
    code: resolveAiBillingErrorCode(planId, availableCredits),
    requiredCredits,
    availableCredits,
    planId,
  });
}

/**
 * 402 的 code 必须看**余额**，不能只看套餐。
 *
 * 2026-09-30 事故：新注册用户（Free）手里有注册赠送积分，只是不够本次消耗，
 * 却因为「Free 一律 NO_SUBSCRIPTION」收到「当前未订阅套餐，暂无可用创作积分」
 * ——用户明明看得到自己有积分，这句话是错的。
 * 只有「Free 且余额为 0」才是真正的「还没有积分」；有余额就是「积分不足」。
 */
export function resolveAiBillingErrorCode(planId: string | undefined, availableCredits: number): AiBillingErrorCode {
  return isFreePlanId(planId) && availableCredits <= 0 ? "NO_SUBSCRIPTION" : "INSUFFICIENT_BALANCE";
}

/**
 * 当日该用户已被平台垫付的积分总额。
 *
 * ⚠️ 数据源是 aiTasks（上限 3000 条全局），所以这是**软上限**：
 * 流量足够大时最早的记录会被挤出统计窗口。日封顶是用来挡并发薅羊毛的，
 * 不需要精确到分；真要精确得另起一张按用户聚合的表。
 */
function countSubsidizedCreditsToday(data: AdminData, userId: string) {
  const day = shanghaiDay();
  return (data.aiTasks || [])
    .filter((task) => task.userId === userId
      && task.platformSubsidizedCredits
      && shanghaiDay(task.createdAt) === day)
    .reduce((sum, task) => sum + (task.platformSubsidizedCredits || 0), 0);
}

/**
 * 按 userId 取会员档位 id —— 长期记忆容量分级用（与 getAiModelEntitlementsForUser 同口径）。
 * 测试账号与付费档同待遇：按其 plan 字段解析，不额外放行。
 */
export async function getPlanIdForUser(userId: string) {
  const data = await loadAdminData();
  const user = data.users.find((item) => item.id === userId);
  return getPlanIdFromUserPlan(user?.plan);
}

export async function getAiModelEntitlementsForUser(userId: string) {
  const data = await loadAdminData();
  const user = data.users.find((item) => item.id === userId);
  const planId = getPlanIdFromUserPlan(user?.plan);
  const plan = isFreePlanId(planId)
    ? FREE_PLAN
    : MEMBERSHIP_PLANS.find((item) => item.id === planId);
  const highLimit = getHighQualityImageMonthlyLimit(planId);
  const highUsed = countHighQualityImageUsageThisMonth(data, userId);
  // 与 assertFreePlanImageModelLock 同口径（测试账号放行），保证「前端置灰」与「后端拦截」一致。
  const freeLocked = isFreePlanId(planId) && !(user?.testProfile && user.accountType === "test");

  return {
    planId,
    planName: plan?.name || user?.plan || FREE_PLAN_DISPLAY_NAME,
    imageModels: AI_IMAGE_MODEL_CREDIT_POLICIES.map((policy) => {
      if (freeLocked && !isImageModelAllowedForFreePlan(policy.model)) {
        return {
          model: policy.model,
          status: "unavailable" as const,
          label: "升级解锁",
          used: 0,
          limit: 0,
          remaining: 0,
          creditsPerImage: policy.creditsPerImage,
          message: "免费版仅可用默认模型，升级套餐解锁",
        };
      }
      if (!isHighQualityImageModel(policy.model)) {
        return {
          model: policy.model,
          status: "standard" as const,
          label: "标准模型",
          used: 0,
          limit: null,
          remaining: null,
          creditsPerImage: policy.creditsPerImage,
          message: `${policy.creditsPerImage} 积分/张`,
        };
      }
      if (highLimit <= 0) {
        return {
          model: policy.model,
          status: "unavailable" as const,
          label: "Pro / Studio 专属",
          used: highUsed,
          limit: highLimit,
          remaining: 0,
          creditsPerImage: policy.creditsPerImage,
          message: "升级 Pro 或 Studio 后可用于关键交付。",
        };
      }
      const remaining = Math.max(0, highLimit - highUsed);
      return {
        model: policy.model,
        status: remaining > 0 ? "available" as const : "exhausted" as const,
        label: remaining > 0 ? "关键交付权益可用" : "权益已用完",
        used: highUsed,
        limit: highLimit,
        remaining,
        creditsPerImage: policy.creditsPerImage,
        message: remaining > 0
          ? "适合最终稿、商单交付和重点项目。"
          : "可切换标准模型继续创作，或升级套餐。",
      };
    }),
  };
}

function getMembershipPlanFromName(planName?: string) {
  const normalized = String(planName || "").trim().toLowerCase();
  if (!normalized) return undefined;
  return MEMBERSHIP_PLANS.find((plan) => (
    normalized === plan.id.toLowerCase()
    || normalized === plan.shortName.toLowerCase()
    || normalized === plan.name.toLowerCase()
    || normalized.includes(plan.shortName.toLowerCase())
    || normalized.includes(plan.name.toLowerCase())
  ));
}

function normalizePlanDisplayName(planName?: string | null) {
  const raw = String(planName || "").trim();
  // 空值默认落在 Free，而不是白送一个 Lite。
  if (!raw) return FREE_PLAN_DISPLAY_NAME;
  const normalized = raw.toLowerCase();

  // Free 系别名必须先于 Lite 分支判定，否则会被吞成付费档。
  if (
    normalized === "free"
    || normalized === "starter"
    || normalized === "demo"
    || normalized === FREE_PLAN_DISPLAY_NAME.toLowerCase()
    || normalized.includes("免费")
  ) {
    return FREE_PLAN_DISPLAY_NAME;
  }

  // 「积分充值 / recharge」必须先于所有付费档判定落到 Free。
  // 充值是买积分（rch_ 订单），不是买会员（ord_ 订单）——两者是两门生意。
  // 这里曾把它映射成 Lite，叠加上「展示层函数被塞进落库路径」的老毛病，
  // 结果零订阅用户被永久写成付费档。哪怕现在落库路径已经不调用本函数，
  // 只要这条映射还在，任何残留的 "积分充值" 字面量都会在读取侧再造一次付费档。
  if (normalized.includes("积分充值") || normalized.includes("recharge")) {
    return FREE_PLAN_DISPLAY_NAME;
  }

  // creator / 创作者 是历史付费档名，与充值无关，保留原映射。
  if (normalized.includes("creator") || normalized.includes("创作者")) {
    return "Lite 入门版";
  }

  if (
    normalized.includes("studio")
    || normalized.includes("business")
    || normalized.includes("enterprise")
    || normalized.includes("工作室")
    || normalized.includes("团队")
    || normalized.includes("企业")
  ) {
    return "Studio 工作室版";
  }

  if (normalized.includes("pro") || normalized.includes("专业")) {
    return "Pro 专业版";
  }

  if (normalized.includes("lite") || normalized.includes("入门")) {
    return "Lite 入门版";
  }

  // 兜底落 Free：认不出来的档位名不应该被升级成付费档。
  return FREE_PLAN_DISPLAY_NAME;
}

function displayNameFromUsername(username: string) {
  return username.split("@")[0] || username;
}

/**
 * 账号隔离：用户名不是邮箱时邮箱字段留空，**禁止合成 `${username}@example.com`**。
 * 合成邮箱会让「abc」与「abc@example.com」这类账号在按邮箱匹配的地方撞到一起。
 */
function userEmailFromUsername(username: string) {
  return username.includes("@") ? username : "";
}

function ensureBillingUser(data: AdminData, params: {
  userId: string;
  username: string;
}) {
  let user = data.users.find((item) => item.id === params.userId);
  if (!user) {
    user = {
      id: params.userId,
      name: displayNameFromUsername(params.username),
      email: userEmailFromUsername(params.username),
      account: params.username,
      registeredAt: formatAbsoluteSecondTime(nowIso()) || nowIso(),
      loginMethod: params.username.includes("@artx.social") ? "social" : "email",
      role: "viewer",
      status: "normal",
      plan: "Free",
      organization: "个人",
      credits: 0,
      frozenCredits: 0,
      expiredCredits: 0,
      totalRecharge: 0,
      totalConsumed: 0,
      lastSeen: "刚刚",
      risk: "低",
    };
    data.users = [user, ...data.users];
    return user;
  }

  user.account = user.account || params.username;
  user.email = user.email || userEmailFromUsername(params.username);
  user.name = user.name || displayNameFromUsername(params.username);
  return user;
}

/** 注册初始额度的发放来源前缀。用它反查「这个人领过没有」。 */
const SIGNUP_BONUS_SOURCE_PREFIX = "rule/signup-bonus";

/**
 * 发放注册初始额度。**幂等**：同一用户重复调用只会入账一次。
 *
 * 为什么放在 admin-store 而不是 auth-store：积分的唯一事实源是 AdminData，
 * auth 库里根本没有余额字段。注册时 admin 库通常还没有这个用户，
 * 所以先 ensureBillingUser 懒创建再发。
 *
 * ⚠️ 失败不抛异常，只返回 0 并记日志：
 * 初始额度是锦上添花，**绝不能因为它挂掉而让用户注册失败**。
 * 注册是漏斗最顶端，宁可少发一笔积分也不能拦住一个真实用户。
 */
export async function grantSignupInitialCredits(params: {
  userId: string;
  username: string;
  now?: Date;
}): Promise<number> {
  const now = params.now || new Date();

  try {
    const data = await loadAdminData();
    /**
     * 配置读**库**不读常量 —— 后台改的值要能立刻生效。
     * loadAdminData → normalizeDataAsync 已做过版本化补齐与类型兜底，
     * 所以这里拿到的一定是完整且合法的对象，无需再防 undefined。
     *
     * ⚠️ 因此活动截止判断必须挪到 loadAdminData **之后**
     * （改造前它在函数开头、读的是常量）。
     */
    const config = data.signupInitialCredits || SIGNUP_INITIAL_CREDITS;

    // 总开关关闭 → 回到「注册余额为 0」的状态。
    if (!config.enabled) return 0;

    // 活动已过期就不再发放。activeUntil 为空表示永久有效。
    if (config.activeUntil) {
      // 截止日当天仍然发放，所以比较的是当天的 23:59:59。
      const deadline = new Date(`${config.activeUntil}T23:59:59.999Z`);
      if (Number.isFinite(deadline.getTime()) && now.getTime() > deadline.getTime()) {
        return 0;
      }
    }

    const user = ensureBillingUser(data, {
      userId: params.userId,
      username: params.username,
    });

    /**
     * 幂等判定用**两条线**，任一命中即视为已发过。
     *
     * ⚠️ 单靠扫 creditBatches 不够：批次有全局 2000 条上限
     * （CREDIT_BATCH_RETENTION），且截断时会淘汰已结束的批次 ——
     * 初始额度只有 3 天有效期，过期即结束，正是最先被淘汰的那一批。
     * 一旦批次被淘汰，老用户重新登录就会被判定为「没领过」，
     * 于是无限续杯，且完全无声。
     *
     * ledger 流水是更长久的记录，grantCredits 内部按 idempotencyKey 查它，
     * 这里对齐同一个 key 作为主判据，批次扫描只作为补充。
     *
     * ⚠️ 两个易错点（都踩过）：
     *   1. 流水数组叫 `data.credits`，不叫 creditLedger；
     *   2. 幂等键**落在流水的 `source` 字段上**，不是独立的 idempotencyKey 字段
     *      （见 credit-gifting.ts:250 `source: input.idempotencyKey || input.source`）。
     *   按错的字段查会恒为 false —— 幂等静默失效，用户可无限领取。
     */
    const idempotencyKey = `signup-bonus:${user.id}`;
    const grantedInLedger = data.credits?.some(
      (entry) => entry.userId === user.id && entry.source === idempotencyKey,
    );
    const grantedInBatches = data.creditBatches?.some(
      (batch) => batch.userId === user.id && batch.source.startsWith(SIGNUP_BONUS_SOURCE_PREFIX),
    );
    if (grantedInLedger || grantedInBatches) return 0;

    const result = grantCredits(data, {
      user,
      amount: config.credits,
      reason: "新用户注册初始额度",
      source: `${SIGNUP_BONUS_SOURCE_PREFIX}/${user.id}`,
      operator: "系统",
      createdAt: now.toISOString(),
      expiryDays: config.expiryDays,
      idempotencyKey: `signup-bonus:${user.id}`,
    });

    if (!result.success) {
      console.warn("[signup-bonus] 发放失败", { userId: params.userId, error: result.error });
      return 0;
    }

    await saveAdminData(data);

    // ⚠️ CRITICAL: 同步用户余额到 auth-users（前端读取的是 auth-users.credits）
    const userAfterGrant = data.users.find((u) => u.id === params.userId);
    if (userAfterGrant) {
      await syncUserCreditsToAuthStore(params.userId, userAfterGrant.credits);
    }

    return config.credits;
  } catch (error) {
    console.warn("[signup-bonus] 发放异常", {
      userId: params.userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

function getPaymentDisplayName(order: PaymentOrder) {
  return order.paymentDisplayName || `${order.packageName} · ${order.userAccount || order.user}`;
}

function getRegisteredNameForOrder(order: PaymentOrder, users: AdminUserAccount[]) {
  const linkedUser = users.find((user) => user.id === order.userId);
  return linkedUser?.account || linkedUser?.email || order.userAccount || order.user;
}

async function buildUserAccounts(seedUsers: AdminUserAccount[] = []) {
  const authUsers = await listAuthUsers();
  const merged = new Map<string, AdminUserAccount>();

  // 账号隔离：只按 userId 关联。用户名 / 邮箱 / `@example.com` 都不能作为合并依据，
  // 否则「abc」和「abc@qq.com」这类两个独立账号会被合并成一行、互相覆盖角色与模型权限。
  seedUsers.forEach((user) => {
    merged.set(user.id, user);
  });

  for (const authUser of authUsers) {
    const existing = merged.get(authUser.id);

    if (existing) {
      existing.role = authUser.role || existing.role;
      existing.account = authUser.username;
      existing.email = existing.email || userEmailFromUsername(authUser.username);
      existing.allowedAiModels = authUser.allowedAiModels;
      continue;
    }

    const syntheticUser: AdminUserAccount = {
      id: authUser.id,
      name: authUser.username.split("@")[0],
      email: userEmailFromUsername(authUser.username),
      account: authUser.username,
      registeredAt: formatAbsoluteSecondTime(authUser.createdAt) || formatAbsoluteSecondTime(nowIso()) || nowIso(),
      loginMethod: authUser.username.includes("@artx.social") ? "social" : "email",
      role: authUser.role || "viewer",
      status: authUser.isAdmin ? "watch" : "normal",
      plan: mapRoleToPlan(authUser.role),
      organization: authUser.isAdmin ? "后台账号" : "个人",
      credits: 0,
      frozenCredits: 0,
      expiredCredits: 0,
      totalRecharge: 0,
      totalConsumed: 0,
      lastSeen: "刚刚",
      risk: authUser.isAdmin ? "低" : "低",
      allowedAiModels: authUser.allowedAiModels,
    };
    merged.set(syntheticUser.id, syntheticUser);
  }

  return Array.from(new Set(Array.from(merged.values())));
}

/**
 * 后台「套餐/金额配置」的展示数据，**每次都从 shared/billing-config.ts 现算**。
 *
 * ⚠️⚠️ 绝对不要把结果写回 admin-data.plans 做持久化。
 * 历史事故：这份数据曾被当成可持久化字段存进数据库，而 buildPricingPlans()
 * 本身从未被调用（死代码）。结果后台长期显示一份被冻结的旧快照 ——
 * Lite 月付显示 HKD 19 / 247 积分（实际 39 / 8,000）、Pro 显示 89 / 1,157
 * （实际 129 / 28,000），还列着前端早已下架的 Creator 与 Business 两档。
 * 价格是派生数据，唯一事实源是 billing-config，存一份副本必然漂移。
 *
 * ⚠️ 只渲染 SUBSCRIPTION_PLAN_IDS 里的档位：MEMBERSHIP_PLANS 是「定价表」，
 * 与「货架上在卖什么」不是一回事（Creator/Business 仍在定价表里但订阅页不售卖）。
 * 后台展示必须跟货架走，否则运营会对着买不到的套餐做决策。
 */
function buildPricingPlans(): PricingPlan[] {
  const sellablePlans = MEMBERSHIP_PLANS.filter((plan) =>
    SUBSCRIPTION_PLAN_IDS.includes(plan.id),
  );
  return sellablePlans.flatMap((plan) =>
    BILLING_CYCLES.map((cycle) => {
      const quote = getPlanQuote(plan, cycle);
      /**
       * ⚠️ credits 展示的是**每期到账额度**而非周期累计。
       * 自「按月发放」上线后，年卡的 336,000 是分 12 期到账的，
       * 把 totalCredits 摆在后台会让运营误判用户余额（前端同样的坑已踩过）。
       * 累计数放进 name 后缀里，明确标注「全年累计」。
       */
      const cycleSuffix =
        cycle.months > 1
          ? `（${cycle.months} 期 · 累计 ${formatCreditsPlain(quote.totalCredits)}）`
          : "";
      return {
        id: `${plan.id}_${cycle.id}`,
        name: `${plan.shortName} · ${cycle.label}${cycleSuffix}`,
        price: quote.price,
        credits: quote.creditsPerPeriod,
        channel: "微信支付 / 支付宝",
        // 在售即 active。草稿态留给未来真正未上线的套餐，
        // 不再用 recommended 当上架开关 —— 那会让非推荐档误显示为「草稿」。
        status: "active",
      } satisfies PricingPlan;
    }),
  );
}

function formatCreditsPlain(value: number) {
  return value.toLocaleString("en-US");
}

function buildCapabilityStatus(): CapabilityStatusItem[] {
  return [
    { id: "cap_admin_auth", domain: "管理员认证与权限", status: "ready", summary: "已具备管理员登录、session 校验、admin:access 权限拦截", source: "server/auth-store.ts + /api/auth/* + /api/admin/session" },
    { id: "cap_users", domain: "用户与账户", status: "ready", summary: "已接入现有 auth 用户库，并与后台账户视图合并展示", source: ".artx-data/auth-users.json + /api/admin/users" },
    { id: "cap_plans", domain: "套餐与金额配置", status: "ready", summary: "已复用测试环境真实套餐/周期/积分配置作为后台展示来源", source: "shared/billing-config.ts + /api/admin/plans" },
    { id: "cap_ai", domain: "AI 任务与供应商", status: "ready", summary: "已具备 generationId / backendTaskId / providerTaskId 追踪和供应商配置状态展示", source: "server/ai-orchestrator.ts + server/image-generation.ts + /api/admin/ai-tasks" },
    { id: "cap_alerts", domain: "告警与消息提醒", status: "ready", summary: "后台可读写敏捷处理消息，并支持已读与审计", source: "/api/admin/alerts*" },
    { id: "cap_feedback", domain: "反馈与工单", status: "ready", summary: "已支持反馈列表与状态流转，且能写审计日志", source: "/api/admin/feedback*" },
    { id: "cap_audit", domain: "审计日志", status: "ready", summary: "后台写操作已统一写入 audit log", source: "/api/admin/audit-logs" },
    { id: "cap_orders", domain: "支付订单", status: "ready", summary: "已通过威富通接入微信/支付宝下单、回调验签、主动查询、异常告警和后台订单对账", source: "server/wallyt-payment.ts + /api/billing/* + /api/admin/orders" },
    { id: "cap_credits", domain: "积分", status: "ready", summary: "支付入账、退款扣回、人工调整、AI 成功消耗和失败不扣款已统一进入积分余额与流水账本", source: "/api/billing/* + /api/admin/credits + recordAiUsage" },
    { id: "cap_risk", domain: "风控事件", status: "ready", summary: "已接入支付异常、AI 失败、登录/短信异常、大额积分调整等真实风控规则输入", source: "/api/admin/risk-events + server/admin-store.ts" },
  ];
}

function configuredKeys(keys: string[]) {
  return keys.filter((key) => Boolean(process.env[key]));
}

function readinessStatus(requiredKeys: string[]): "ready" | "partial" | "missing" {
  const configured = configuredKeys(requiredKeys);
  if (configured.length === requiredKeys.length) return "ready";
  if (configured.length > 0) return "partial";
  return "missing";
}

function readinessItem(input: {
  id: string;
  domain: string;
  requiredKeys: string[];
  summary: string;
  action: string;
}): ProductionReadinessItem {
  const configured = configuredKeys(input.requiredKeys);
  return {
    id: input.id,
    domain: input.domain,
    status: readinessStatus(input.requiredKeys),
    summary: input.summary,
    requiredKeys: input.requiredKeys,
    configuredKeys: configured,
    missingKeys: input.requiredKeys.filter((key) => !configured.includes(key)),
    action: input.action,
  };
}

function mailReadinessItem() {
  const resendKeys = ["RESEND_API_KEY", "RESEND_FROM"];
  const smtpKeys = ["SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD"];
  const resendConfigured = configuredKeys(resendKeys);
  const smtpConfigured = configuredKeys(smtpKeys);
  const requiredKeys = resendConfigured.length > 0 || smtpConfigured.length === 0 ? resendKeys : smtpKeys;
  const configured = configuredKeys(requiredKeys);
  return {
    id: "mail_sms",
    domain: "邮件/短信通知",
    status: configured.length === requiredKeys.length ? "ready" : configured.length > 0 ? "partial" : "missing",
    summary: "用于邮箱注册/登录验证、找回密码、支付异常、工单通知和管理员告警。",
    requiredKeys,
    configuredKeys: configured,
    missingKeys: requiredKeys.filter((key) => !configured.includes(key)),
    action: "已支持 Resend API 或 SMTP；生产环境优先使用 RESEND_API_KEY + RESEND_FROM。",
  } satisfies ProductionReadinessItem;
}

function buildProductionReadiness(): ProductionReadinessItem[] {
  return [
    readinessItem({ id: "payment_wallyt", domain: "威富通支付", requiredKeys: ["WALLYT_DOMAIN_URL", "WALLYT_MCH_ID", "WALLYT_SIGNATURE_KEY", "WALLYT_NOTIFY_URL"], summary: "用于创建支付单、接收支付回调、主动查询订单状态，并把订单/积分/审计串起来。", action: "保持凭据只在服务器环境变量中；上线前用真实小额支付验证 paid + 积分入账。" }),
    readinessItem({ id: "admin_auth", domain: "管理员认证", requiredKeys: ["ADMIN_SESSION_SECRET"], summary: "用于后台 session 安全、登录令牌签发和防止默认测试令牌长期暴露。", action: "配置强随机 ADMIN_SESSION_SECRET，并下线 URL admin_token 直通入口。" }),
    readinessItem({ id: "database", domain: "正式数据库", requiredKeys: ["DATABASE_URL"], summary: "用于替代 JSON 文件存储，承载用户、订单、积分流水、AI 任务和审计日志。", action: "准备 PostgreSQL/MySQL 连接串，执行正式迁移和备份策略。" }),
    readinessItem({ id: "object_storage", domain: "对象存储", requiredKeys: ["STORAGE_ENDPOINT", "STORAGE_BUCKET", "STORAGE_ACCESS_KEY_ID", "STORAGE_SECRET_ACCESS_KEY", "PUBLIC_ASSET_BASE_URL"], summary: "用于保存用户生成图片、画板素材、下载文件和长期可访问资产。", action: "建议接腾讯云 COS 或 S3 兼容存储，并配置 CDN/私有读写策略。" }),
    readinessItem({ id: "ai_openai", domain: "OpenAI 能力", requiredKeys: ["OPENAI_API_KEY"], summary: "用于文本/图像模型能力和后台供应商健康判断。", action: "配置服务端 API Key，并跑一笔真实 AI 任务确认扣积分和成本记录。" }),
    readinessItem({ id: "ai_bkeel", domain: "BKEEL 图片生成", requiredKeys: ["AI_IMAGE_API_KEY", "AI_IMAGE_BASE_URL", "AI_IMAGE_MODEL"], summary: "用于第三方图片生成任务、providerTaskId 追踪和失败告警。", action: "配置 AI_IMAGE_* 接口凭据，验证异步 task_id 轮询、失败告警和成本入账。" }),
    readinessItem({ id: "ai_tencent_vod", domain: "腾讯云 VOD 图片生成", requiredKeys: ["TENCENT_VOD_SID", "TENCENT_VOD_SKEY", "TENCENT_VOD_SUB_APP_ID"], summary: "全站默认出图链路（vod-og25 / vod-gem / vod-jimeng 等），承载 auto 模式全部兜底。", action: "配置 TENCENT_VOD_* 凭据，跑一笔真实出图确认 providerTaskId 和成本进入 AI 任务明细。" }),
    readinessItem({ id: "ai_picwish", domain: "PicWish/佐糖图像处理", requiredKeys: ["PICWISH_API_KEY"], summary: "用于抠图、高清、去水印、橡皮擦等图像处理能力。", action: "配置接口凭据，验证 providerTaskId 进入后台 AI 任务明细。" }),
    mailReadinessItem(),
    readinessItem({ id: "sms_tencent", domain: "腾讯云短信验证码", requiredKeys: ["TENCENTCLOUD_SECRET_ID", "TENCENTCLOUD_SECRET_KEY", "TENCENT_SMS_SDK_APP_ID", "TENCENT_SMS_SIGN_NAME", "TENCENT_SMS_TEMPLATE_ID"], summary: "用于手机号验证码登录/注册，验证码只保存哈希并有过期、重发和次数限制。", action: "配置腾讯云短信应用、签名和模板；模板参数第 1 个必须是 6 位验证码。" }),
    readinessItem({ id: "ops_alerting", domain: "运行告警", requiredKeys: ["ALERT_WEBHOOK_URL"], summary: "用于把支付失败、AI 失败率升高、服务器异常等推送到飞书/钉钉/企业微信。", action: "配置告警 webhook，并把 P0/P1 告警接入右上角消息提醒。" }),
    readinessItem({ id: "backup", domain: "备份与恢复", requiredKeys: ["BACKUP_LOCAL_DIR", "BACKUP_RETENTION_DAYS", "BACKUP_CRON_SECRET"], summary: "用于数据库、订单流水、用户资产的定期备份和灾难恢复。", action: "当前启用服务器本地每日备份；接入对象存储后再补 BACKUP_REMOTE_BUCKET 做异地容灾。" }),
  ];
}

function productionCheckStatus(blockers: number, warnings = 0): ProductionCheckStatus {
  if (blockers > 0) return "blocked";
  if (warnings > 0) return "watch";
  return "ready";
}

function buildProductionChecks(data: AdminData): ProductionCheckItem[] {
  const totalOrders = data.orders.length;
  const pendingReconciliation = data.orders.filter((order) => order.reconciliation === "pending").length;
  const mismatchedOrders = data.orders.filter((order) => order.reconciliation === "mismatch" || order.status === "failed").length;
  /*
   * ⚠️ 判据是「实发 < **当下应发**」，不能拿 expectedCredits 当分母。
   *
   * expectedCredits 是订单总额度（年卡 = 月额度 × 12），而会员订单按月发放，
   * 付款当天本来就只发第 1 期。用总额度比，**每一笔正常的年卡/季卡都会被
   * 判成「已付款未到账」**，这个本用来抓真实事故的指标会永久告警、失去意义。
   * 正确分母是 resolveOrderCreditsIssuedAtPayment()（与实际发放同源）；
   * 后续期补发时 issuedCredits 会一起累加，所以这个比较对存量订单同样成立。
   */
  const paidWithoutCredits = data.orders.filter(
    (order) => order.status === "paid" && order.issuedCredits < resolveOrderCreditsIssuedAtPayment(order)
  ).length;
  const wallytConfigured = envStatus(["WALLYT_MCH_ID", "WALLYT_SIGNATURE_KEY", "WALLYT_NOTIFY_URL"], "all") === "configured";

  const activeUserCredits = data.users.reduce((sum, user) => sum + Math.max(0, user.credits), 0);
  const frozenCredits = data.users.reduce((sum, user) => sum + Math.max(0, user.frozenCredits), 0);
  const expiredCredits = data.users.reduce((sum, user) => sum + Math.max(0, user.expiredCredits), 0);
  const paidIssuedCredits = data.orders
    .filter((order) => order.status === "paid")
    .reduce((sum, order) => sum + Math.max(0, order.issuedCredits), 0);
  const totalConsumedCredits = data.users.reduce((sum, user) => sum + Math.max(0, user.totalConsumed), 0);
  const paidUnconsumedCredits = Math.max(0, paidIssuedCredits - totalConsumedCredits);
  const creditLedgerEntries = data.credits.length;

  const criticalSecretGroups = [
    { label: "支付", keys: ["WALLYT_MCH_ID", "WALLYT_SIGNATURE_KEY", "WALLYT_NOTIFY_URL"] },
    { label: "后台会话", keys: ["ADMIN_SESSION_SECRET"] },
    { label: "AI 文本/图像", keys: ["OPENAI_API_KEY", "AI_IMAGE_API_KEY", "AI_IMAGE_BASE_URL", "AI_IMAGE_MODEL"] },
    { label: "PicWish 图像处理", keys: ["PICWISH_API_KEY"] },
    { label: "备份", keys: ["BACKUP_LOCAL_DIR", "BACKUP_RETENTION_DAYS", "BACKUP_CRON_SECRET"] },
    { label: "告警", keys: ["ALERT_WEBHOOK_URL"] },
  ];
  const configuredSecretGroups = criticalSecretGroups.filter((group) => configuredKeys(group.keys).length === group.keys.length).length;
  const partialSecretGroups = criticalSecretGroups.filter((group) => {
    const count = configuredKeys(group.keys).length;
    return count > 0 && count < group.keys.length;
  }).length;
  const missingSecretGroups = criticalSecretGroups.length - configuredSecretGroups - partialSecretGroups;

  const activeUsers = data.users.filter((user) => user.status !== "blocked");
  const superAdminCount = activeUsers.filter((user) => user.role === "super_admin").length;
  const adminCount = activeUsers.filter((user) => user.role === "admin" || user.role === "super_admin").length;
  const financeCount = activeUsers.filter((user) => user.role === "finance").length;
  const privilegedUserCount = activeUsers.filter((user) => ["support", "finance", "admin", "super_admin"].includes(user.role)).length;
  const highRiskOpenEvents = data.riskEvents.filter((event) => event.severity === "high" && event.status !== "mitigated").length;
  const recentPermissionAuditCount = data.auditLogs.filter((log) =>
    /role|权限|管理员|admin\.user\.update/i.test(`${log.action} ${log.reason || ""}`)
  ).length;

  return [
    {
      id: "payment_reconciliation",
      title: "支付对账",
      status: productionCheckStatus(mismatchedOrders + paidWithoutCredits, pendingReconciliation + (wallytConfigured ? 0 : 1)),
      summary: wallytConfigured
        ? "已接入第三方支付状态、金额一致性、入账积分一致性检查。"
        : "支付凭据未完整配置，无法满足正式对账要求。",
      metrics: {
        totalOrders,
        pendingReconciliation,
        mismatchedOrders,
        paidWithoutCredits,
      },
      metricLabels: {
        totalOrders: "订单总数",
        pendingReconciliation: "待对账订单",
        mismatchedOrders: "异常订单",
        paidWithoutCredits: "已支付未足额入账",
      },
      evidence: [
        `订单总数 ${totalOrders}`,
        `待对账 ${pendingReconciliation}`,
        `异常订单 ${mismatchedOrders}`,
        `已支付未足额入账 ${paidWithoutCredits}`,
        `威富通配置 ${wallytConfigured ? "完整" : "缺失"}`,
      ],
      actionTarget: "orders",
    },
    {
      id: "credit_liability",
      title: "积分负债",
      status: productionCheckStatus(0, activeUserCredits + frozenCredits > 0 && creditLedgerEntries === 0 ? 1 : 0),
      summary: "已按真实用户余额、冻结积分、过期积分和充值消耗差额计算平台未消耗积分。",
      metrics: {
        activeUserCredits,
        frozenCredits,
        expiredCredits,
        paidUnconsumedCredits,
        creditLedgerEntries,
      },
      metricLabels: {
        activeUserCredits: "用户可用积分",
        frozenCredits: "冻结积分",
        expiredCredits: "过期积分",
        paidUnconsumedCredits: "已发放未消耗积分",
        creditLedgerEntries: "积分流水记录",
      },
      evidence: [
        `用户可用积分 ${activeUserCredits.toLocaleString("zh-CN")}`,
        `冻结积分 ${frozenCredits.toLocaleString("zh-CN")}`,
        `过期积分 ${expiredCredits.toLocaleString("zh-CN")}`,
        `充值未消耗积分 ${paidUnconsumedCredits.toLocaleString("zh-CN")}`,
      ],
      actionTarget: "credits",
    },
    {
      id: "secret_governance",
      title: "密钥治理",
      status: missingSecretGroups > 0 ? "partial" as ProductionCheckStatus : partialSecretGroups > 0 ? "watch" : "ready",
      summary: "后台只返回配置状态、配置位置和缺失项，不返回任何密钥明文。",
      metrics: {
        requiredGroups: criticalSecretGroups.length,
        configuredGroups: configuredSecretGroups,
        partialGroups: partialSecretGroups,
        missingGroups: missingSecretGroups,
      },
      metricLabels: {
        requiredGroups: "需检查配置组",
        configuredGroups: "已完整配置",
        partialGroups: "部分配置",
        missingGroups: "缺失配置",
      },
      evidence: criticalSecretGroups.map((group) => {
        const configured = configuredKeys(group.keys).length;
        return `${group.label} ${configured}/${group.keys.length}`;
      }),
      actionTarget: "integrations",
    },
    {
      id: "privileged_access",
      title: "高危权限",
      status: productionCheckStatus(superAdminCount === 0 || highRiskOpenEvents > 0 ? 1 : 0, superAdminCount > 2 ? 1 : 0),
      summary: "已统计超级管理员、管理员、财务账号和开放高危事件，权限变更进入审计日志。",
      metrics: {
        superAdminCount,
        adminCount,
        financeCount,
        privilegedUserCount,
        highRiskOpenEvents,
        recentPermissionAuditCount,
      },
      metricLabels: {
        superAdminCount: "超级管理员",
        adminCount: "管理员",
        financeCount: "财务账号",
        privilegedUserCount: "高权限账号",
        highRiskOpenEvents: "未处理高危事件",
        recentPermissionAuditCount: "权限审计记录",
      },
      evidence: [
        `超级管理员 ${superAdminCount}`,
        `管理员 ${adminCount}`,
        `财务 ${financeCount}`,
        `未缓解高危事件 ${highRiskOpenEvents}`,
        `权限审计记录 ${recentPermissionAuditCount}`,
      ],
      actionTarget: "audit",
    },
  ];
}

/**
 * 补齐任务的起止时间。
 *
 * 历史记录（改造前写入的）只有 `createdAt` 和 `latencyMs`，
 * 没有 `startedAt`/`completedAt`。这里统一按
 * 「完成时间 = createdAt，开始时间 = createdAt - latencyMs」反推，
 * 让前端不必关心记录是新是旧。
 *
 * ⚠️ 反推值是**估算**，仅当真实字段缺失时使用；
 * `derived` 标记为 true 时前端会注明「推算」。
 */
function deriveTaskTimeline(task: AiTaskRecord): {
  startedAt: string;
  completedAt: string;
  derived: boolean;
} {
  if (task.startedAt && task.completedAt) {
    return { startedAt: task.startedAt, completedAt: task.completedAt, derived: false };
  }
  const completedAt = task.completedAt || task.createdAt;
  const completedMs = new Date(completedAt).getTime();
  const startedAt = task.startedAt
    || (Number.isFinite(completedMs)
      ? new Date(completedMs - (Number(task.latencyMs) || 0)).toISOString()
      : completedAt);
  return { startedAt, completedAt, derived: true };
}

/**
 * 供应商 id → 结算入口配置。
 *
 * `billingApi` 标记是否存在**可编程**的余额/账单查询接口（2026-09-12 实测）：
 * - PicWish/佐糖：GET https://techsz.aoscdn.com/api/customers/package-credits
 *   ⚠️ 官方文档写的 `/tech/customers/package-credits` 是错的，实测 404。
 * - 腾讯云：DescribeAccountBalance（billing.tencentcloudapi.com，Version 2018-07-09）。
 *   VOD 的 TENCENT_VOD_SID/SKEY 就是标准云 API 密钥，可直接复用。
 * - 威富通/微信/支付宝：对账走各自商户后台，不在本模块范围内。
 *
 * 2026-09-13：美图条目随通道整体下线一并移除（账号已被上游停用）。
 */
const PROVIDER_SETTLEMENT_CONFIG: Record<string, Omit<ProviderSettlement, "balanceSummary" | "balanceError">> = {
  ai_picwish: {
    consoleUrl: "https://picwish.com/my-account",
    label: "佐糖账户中心",
    billingApi: true,
  },
  ai_tencent_vod: {
    consoleUrl: "https://console.cloud.tencent.com/expense/bill/summary",
    label: "腾讯云费用中心",
    billingApi: true,
  },
  ai_openai: {
    consoleUrl: "https://platform.openai.com/usage",
    label: "OpenAI 用量",
    billingApi: false,
  },
  ai_bkeel: {
    consoleUrl: "",
    label: "中转站后台",
    billingApi: false,
  },
  pay_wallyt: {
    consoleUrl: "https://mch.swiftpass.cn/",
    label: "威富通商户后台",
    billingApi: false,
  },
  sms_tencent: {
    consoleUrl: "https://console.cloud.tencent.com/smsv2",
    label: "腾讯云短信控制台",
    billingApi: false,
  },
};

/**
 * 把 aiTasks[].provider 字符串归一化到 ProviderHealth.id。
 *
 * ⚠️ 不能用全等匹配：路由里存在带后缀的变体，
 * 例如 `"PicWish/佐糖 r-background"`（见 server/index.ts）。
 * 用前缀匹配才能把这些变体正确归到 ai_picwish 名下，
 * 否则它们会变成「有数据但没归属」的孤儿记录。
 */
function matchProviderId(taskProvider: string, providerName: string): boolean {
  const task = (taskProvider || "").trim();
  const name = (providerName || "").trim();
  if (!task || !name) return false;
  if (task === name) return true;
  // 带后缀的变体，如 "PicWish/佐糖 r-background"
  return task.startsWith(`${name} `);
}

/**
 * 用真实的 aiTasks 数据填充每家供应商的「最近一次调用」和近 24h 统计。
 *
 * 这一步之前，面板里的 latencyMs 和 lastCheckedAt 全是**硬编码常量**
 * （220/260/812/1450 和「刚刚」），看着像实时数据其实从来没变过。
 * 现在有真实调用时用真实值覆盖，没有调用时才回落到静态基线。
 */
function enrichProvidersWithUsage(
  providers: ProviderHealth[],
  aiTasks: AiTaskRecord[]
): ProviderHealth[] {
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;

  return providers.map((provider) => {
    const related = aiTasks.filter((task) => matchProviderId(task.provider, provider.name));
    const settlementBase = PROVIDER_SETTLEMENT_CONFIG[provider.id];
    const settlement = settlementBase ? { ...settlementBase } : undefined;

    if (!related.length) {
      return { ...provider, settlement };
    }

    const sorted = [...related].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    const newest = sorted[0];

    const recent = sorted.filter((task) => new Date(task.createdAt).getTime() >= dayAgo);
    const succeeded = recent.filter((task) => task.status === "success").length;
    const failed = recent.filter(
      (task) => task.status === "failed" || task.status === "timeout"
    ).length;
    const latencySamples = recent.filter((task) => Number(task.latencyMs) > 0);
    const avgLatencyMs = latencySamples.length
      ? Math.round(
          latencySamples.reduce((sum, task) => sum + Number(task.latencyMs || 0), 0) /
            latencySamples.length
        )
      : 0;
    const totalCost = recent.reduce((sum, task) => sum + Number(task.estimatedCost || 0), 0);

    return {
      ...provider,
      // 有真实延迟样本时用真实均值，否则保留静态基线
      latencyMs: avgLatencyMs > 0 ? avgLatencyMs : provider.latencyMs,
      lastCheckedAt: formatRelativeTime(newest.createdAt),
      lastCall: {
        taskId: newest.id,
        providerTaskId: newest.providerTaskId || "-",
        capability: newest.capability || "-",
        model: newest.model || "-",
        status: newest.status,
        latencyMs: Number(newest.latencyMs || 0),
        failureReason: newest.failureReason || "",
        estimatedCost: Number(newest.estimatedCost || 0),
        chargedCredits: Number(newest.chargedCredits || 0),
        user: newest.user || "-",
        createdAt: newest.createdAt,
        relativeTime: formatRelativeTime(newest.createdAt),
      },
      recentStats: {
        total: recent.length,
        succeeded,
        failed,
        avgLatencyMs,
        totalCost,
      },
      settlement,
    };
  });
}

/**
 * 组装供应商面板的完整数据：健康度 + 最近调用详情 + 余额。
 *
 * 余额查询走真实上游接口，失败/超时会降级成 balanceError，
 * **不会**让整个接口挂掉 —— 后台面板的可用性优先于余额这一个字段。
 */
async function buildEnrichedProviders(data: AdminData): Promise<ProviderHealth[]> {
  const enriched = enrichProvidersWithUsage(data.providers, data.aiTasks);

  let billingList: Awaited<ReturnType<typeof getAllProviderBilling>> = [];
  try {
    billingList = await getAllProviderBilling();
  } catch (error) {
    console.error("[admin-store] provider billing query failed:", error);
  }

  return enriched.map((provider) => {
    if (!provider.settlement?.billingApi) return provider;
    const billing = billingList.find((item) => item.provider === provider.name);
    if (!billing) return provider;
    return {
      ...provider,
      settlement: {
        ...provider.settlement,
        balanceSummary: billing.summary,
        balanceError: billing.error,
      },
    };
  });
}

function buildProviderHealth(): ProviderHealth[] {
  const wallytStatus = envStatus(["WALLYT_MCH_ID", "WALLYT_SIGNATURE_KEY", "WALLYT_NOTIFY_URL"], "all");
  const wallytConfigured = wallytStatus === "configured";
  const wechatDirectStatus = envStatus(["WECHAT_PAY_MCH_ID", "WECHAT_PAY_PRIVATE_KEY"], "all");
  const alipayDirectStatus = envStatus(["ALIPAY_APP_ID", "ALIPAY_PRIVATE_KEY"], "all");
  const aggregateStatus = wallytConfigured ? "configured" : "missing";
  const aggregateState = wallytConfigured ? "在线" : "未配置";
  const tencentVodStatus = envStatus(["TENCENT_VOD_SID", "TENCENT_VOD_SKEY", "TENCENT_VOD_SUB_APP_ID"], "all");
  const tencentVodConfigured = tencentVodStatus === "configured";
  /**
   * 2026-09-13 移除了「MEITU / 美图开放平台」条目：账号被上游停用
   * （403，内层 `{"code":1003,"message":"access key is disabled"}`），通道整体下线。
   *
   * 📌 留一条给后来人的经验（别再重新踩）：美图那套凭据的键名是**裸的**
   * `ACCESS_KEY` / `SECRET_KEY`，**没有 `MEITU_` 前缀**。`MEITU_*` 那批变量
   * 全是网关地址、配方 ID、超时和蒙版参数，没有一个是凭据。所以当年按
   * `MEITU_API_KEY` 去探测会恒判「未配置」—— 接任何供应商前先去实现里确认
   * 它到底读哪个 env 键，不要照着供应商名字想当然加前缀。
   */

  return [
    { id: "pay_wallyt", name: "威富通", category: "聚合支付", state: wallytConfigured ? "在线" : "未配置", latencyMs: 220, owner: "Finance", configLocation: "server env: WALLYT_*", credentialStatus: wallytStatus, lastCheckedAt: "刚刚" },
    { id: "sms_tencent", name: "腾讯云短信", category: "通知验证", state: envStatus(["TENCENTCLOUD_SECRET_ID", "TENCENTCLOUD_SECRET_KEY", "TENCENT_SMS_SDK_APP_ID", "TENCENT_SMS_SIGN_NAME", "TENCENT_SMS_TEMPLATE_ID"], "all") === "configured" ? "在线" : "未配置", latencyMs: 260, owner: "Auth Ops", configLocation: "server env: TENCENT_SMS_*", credentialStatus: envStatus(["TENCENTCLOUD_SECRET_ID", "TENCENTCLOUD_SECRET_KEY", "TENCENT_SMS_SDK_APP_ID", "TENCENT_SMS_SIGN_NAME", "TENCENT_SMS_TEMPLATE_ID"], "all"), lastCheckedAt: "刚刚" },
    { id: "pay_wechat", name: "微信支付", category: "国内支付", state: wechatDirectStatus === "configured" ? "在线" : aggregateState, latencyMs: 226, owner: "Finance", configLocation: wechatDirectStatus === "configured" ? "server env: WECHAT_PAY_*" : "via Wallyt aggregate payment", credentialStatus: wechatDirectStatus === "configured" ? wechatDirectStatus : aggregateStatus, lastCheckedAt: "刚刚" },
    { id: "pay_alipay", name: "支付宝", category: "国内支付", state: alipayDirectStatus === "configured" ? "在线" : aggregateState, latencyMs: 194, owner: "Finance", configLocation: alipayDirectStatus === "configured" ? "server env: ALIPAY_*" : "via Wallyt aggregate payment", credentialStatus: alipayDirectStatus === "configured" ? alipayDirectStatus : aggregateStatus, lastCheckedAt: "刚刚" },
    { id: "ai_openai", name: "OpenAI", category: "模型供应商", state: envStatus(["OPENAI_API_KEY"]) === "configured" ? "在线" : "未配置", latencyMs: 438, owner: "AI Ops", configLocation: "server env: OPENAI_*", credentialStatus: envStatus(["OPENAI_API_KEY"]), lastCheckedAt: "刚刚" },
    { id: "ai_bkeel", name: "BKEEL", category: "图片生成", state: envStatus(["AI_IMAGE_API_KEY", "AI_IMAGE_BASE_URL", "AI_IMAGE_MODEL"], "all") === "configured" ? "观察" : "未配置", latencyMs: 1240, owner: "AI Ops", configLocation: "server env: AI_IMAGE_*", credentialStatus: envStatus(["AI_IMAGE_API_KEY", "AI_IMAGE_BASE_URL", "AI_IMAGE_MODEL"], "all"), lastCheckedAt: "刚刚" },
    { id: "ai_tencent_vod", name: "腾讯云 VOD", category: "图片生成", state: tencentVodConfigured ? "在线" : "未配置", latencyMs: 960, owner: "AI Ops", configLocation: "server env: TENCENT_VOD_*", credentialStatus: tencentVodStatus, lastCheckedAt: "刚刚" },
    { id: "ai_picwish", name: "PicWish/佐糖", category: "图像处理", state: envStatus(["PICWISH_API_KEY"]) === "configured" ? "在线" : "未配置", latencyMs: 812, owner: "AI Ops", configLocation: "server env: PICWISH_*", credentialStatus: envStatus(["PICWISH_API_KEY"]), lastCheckedAt: "刚刚" },
    buildTencentCloudBackendHealth(),
  ];
}

async function seedAdminData(): Promise<AdminData> {
  return {
    users: await buildUserAccounts([]),
    orders: [],
    credits: [],
    creditBatches: [],
    creditNotifications: [],
    aiTasks: [],
    providers: buildProviderHealth(),
    feedback: [],
    alerts: [],
    riskEvents: [],
    auditLogs: [],
    plans: buildPricingPlans(),
    capabilityStatus: buildCapabilityStatus(),
    /**
     * ⚠️ 必须在这里也给出初值。
     * loadAdminData 的 seed 分支（首次初始化）**不经过 normalizeDataAsync**
     * 就直接 saveAdminData，seed 里缺什么字段，落库就缺什么字段。
     * 漏掉的后果是：首次建库后配置字段为空，后台面板读不到当前值、
     * 也无法据此判断版本，直到某次写操作偶然补上 —— 典型的偶发不一致。
     */
    signupInitialCredits: resolveSignupInitialCreditsConfig(undefined),
    inviteRewardConfig: resolveInviteRewardConfig(undefined),
  };
}

function normalizeData(value: Partial<AdminData>): AdminData {
  throw new Error("normalizeData is async-only");
}

function isDemoRecord(record: { id?: string; userId?: string; user?: string; name?: string; email?: string; account?: string; actorName?: string; target?: string }) {
  const id = String(record.id || "");
  const userId = String(record.userId || "");
  const user = String(record.user || record.name || "");
  const account = String(record.email || record.account || "");
  const target = String(record.target || "");
  if (DEMO_USER_IDS.has(id) || DEMO_USER_IDS.has(userId) || DEMO_USER_IDS.has(target)) return true;
  if (DEMO_USER_NAMES.has(user)) return true;
  if (["lin@example.com", "ops@mira.ai", "chen@example.com", "finance@beichen.co"].includes(account)) return true;
  return DEMO_RECORD_PREFIXES.some((prefix) => id.startsWith(prefix));
}

function removeDemoData(data: AdminData): AdminData {
  data.users = data.users.filter((item) => !isDemoRecord(item));
  data.orders = data.orders.filter((item) => !isDemoRecord(item));
  data.credits = data.credits.filter((item) => !isDemoRecord(item));
  data.creditBatches = data.creditBatches.filter((item) => !isDemoRecord(item));
  data.creditNotifications = data.creditNotifications.filter((item) => !isDemoRecord(item));
  data.aiTasks = data.aiTasks.filter((item) => !isDemoRecord(item));
  data.feedback = data.feedback.filter((item) => !isDemoRecord(item));
  data.alerts = data.alerts.filter((item) => !isDemoRecord(item));
  data.riskEvents = data.riskEvents.filter((item) => !isDemoRecord(item));
  data.auditLogs = data.auditLogs.filter((item) => !isDemoRecord(item));
  return data;
}

function hasDemoData(data: Partial<AdminData>) {
  return [
    data.users,
    data.orders,
    data.credits,
    data.creditBatches,
    data.creditNotifications,
    data.aiTasks,
    data.feedback,
    data.alerts,
    data.riskEvents,
    data.auditLogs,
  ].some((items) => Array.isArray(items) && items.some((item) => isDemoRecord(item)));
}

async function normalizeDataAsync(value: Partial<AdminData>): Promise<AdminData> {
  const seed = await seedAdminData();
  return removeDemoData({
    users: await buildUserAccounts(Array.isArray(value.users) ? value.users : seed.users),
    orders: Array.isArray(value.orders) ? value.orders : seed.orders,
    credits: Array.isArray(value.credits) ? value.credits : seed.credits,
    creditBatches: Array.isArray(value.creditBatches) ? value.creditBatches : seed.creditBatches,
    creditNotifications: Array.isArray(value.creditNotifications) ? value.creditNotifications : seed.creditNotifications,
    aiTasks: Array.isArray(value.aiTasks) ? value.aiTasks : seed.aiTasks,
    providers: buildProviderHealth(),
    feedback: Array.isArray(value.feedback) ? value.feedback : seed.feedback,
    alerts: Array.isArray(value.alerts) ? value.alerts : seed.alerts,
    riskEvents: Array.isArray(value.riskEvents) ? value.riskEvents : seed.riskEvents,
    auditLogs: Array.isArray(value.auditLogs) ? value.auditLogs : seed.auditLogs,
    /**
     * ⚠️ 刻意**无条件重算**，不像其他字段那样「库里有就用库里的」。
     * plans 是纯派生数据（唯一事实源 shared/billing-config.ts），不是业务记录。
     * 沿用库里的值会让历史快照永远盖住真实定价 —— 这正是后台长期显示
     * Lite 月付 HKD 19 / 247 积分的原因（实际 39 / 8,000）。
     * 同理 providers / capabilityStatus 也是每次重建。
     */
    plans: buildPricingPlans(),
    capabilityStatus: Array.isArray(value.capabilityStatus) ? value.capabilityStatus : seed.capabilityStatus,
    /**
     * ⚠️⚠️ 同 plans，**必须无条件重算**，绝不能写成
     * `Array.isArray(value.aiBillingPolicies) ? value.aiBillingPolicies : AI_CREDIT_POLICIES`。
     *
     * 【2026-09-13 线上事故复盘】上面那个写法正是事故本体，代价如下：
     *   2026-07-01（e12973e）库里还没有这两个字段，于是本函数拿**当时的**
     *   AI_CREDIT_POLICIES 填了进去，随后任意一次后台写操作调用 saveAdminData()
     *   就把那份快照**固化进了生产库**。此后 shared/ai-credit-policy.ts 经历
     *   3a0e6a5、c626de5 两轮涨价，而 `value.aiBillingPolicies` 一直是非空数组，
     *   三元表达式永远走左边 —— **代码里的新价格一次都没生效过**。
     *
     *   扩图端到端验证实测：代码写 200 积分，实际只扣 16。按最坏充值档
     *   170 积分/元换算，10 项能力里 7 项每次调用都在亏钱
     *   （text_to_image 收 0.059 元 / 成本 0.400 元，单次净亏 0.341 元）。
     *
     * 【为什么是"派生数据"而不是"业务记录"】
     *   计费策略的唯一事实源是 shared/ai-credit-policy.ts，和 plans 一样属于
     *   配置的投影，不是用户产生的数据。业务记录（orders/credits/aiTasks）丢了
     *   不可复原，所以必须沿用库里的；派生数据沿用库里的只会让历史快照
     *   永久盖住真实配置，且**全程零报错**——这是本项目第二次踩同一个坑。
     *
     * 【代价与取舍】后台「AI 扣分策略配置」面板
     *   （AdminPrototypePage.tsx:2025）的改动不再能持久化生效。这是刻意的：
     *   改价必须走代码评审，不能由后台随手改掉全站毛利且无人复核
     *   （生产审计日志里这两个字段的修改记录为 0 条，说明该面板从未被真正使用）。
     *   真要恢复可编辑，得先补上"库值必须能被代码版本号判定为过期"的机制。
     */
    aiBillingPolicies: AI_CREDIT_POLICIES,
    aiPlanDiscounts: AI_PLAN_DISCOUNTS,
    signupInitialCredits: resolveSignupInitialCreditsConfig(value.signupInitialCredits),
    inviteRewardConfig: resolveInviteRewardConfig(value.inviteRewardConfig),
  });
}

/**
 * 邀请奖励配置的版本化补齐，口径与 resolveSignupInitialCreditsConfig 相同：
 *   库里没有 / 库值版本 < 代码版本 → 用代码值
 *   库值版本 >= 代码版本            → 用库值（逐字段兜底）
 *
 * ⚠️ 额外一步：库值整体必须再过一次 validateInviteRewardConfig。
 * 库里的值可能是被手改的、或是旧版约束下合法的；只要现在不合法，
 * 一律回落代码值 —— 宁可按默认额度发，也不能按一份越界配置发钱。
 *
 * 退款率阈值 / 最小样本**永远取代码值**，不开放后台编辑（命中即封号，属风控参数）。
 */
export function resolveInviteRewardConfig(stored: unknown): StoredInviteRewardConfig {
  const fallback: StoredInviteRewardConfig = {
    inviterCredits: INVITE_REWARD_CONFIG.inviterCredits,
    inviteeCredits: INVITE_REWARD_CONFIG.inviteeCredits,
    maxRewardedInvitesPerUser: INVITE_REWARD_CONFIG.maxRewardedInvitesPerUser,
    bindingValidDays: INVITE_REWARD_CONFIG.bindingValidDays,
    rewardCreditValidDays: INVITE_REWARD_CONFIG.rewardCreditValidDays,
    minPaidAmountHkd: INVITE_REWARD_CONFIG.minPaidAmountHkd,
    refundRateAlertThreshold: INVITE_REWARD_CONFIG.refundRateAlertThreshold,
    refundRateMinSamples: INVITE_REWARD_CONFIG.refundRateMinSamples,
    configVersion: INVITE_REWARD_CONFIG.configVersion,
  };
  if (!stored || typeof stored !== "object") return fallback;
  const value = stored as Partial<StoredInviteRewardConfig>;
  const storedVersion = Number(value.configVersion);
  if (!Number.isFinite(storedVersion) || storedVersion < INVITE_REWARD_CONFIG.configVersion) {
    return fallback;
  }
  const merged: StoredInviteRewardConfig = { ...fallback, configVersion: storedVersion };
  for (const key of INVITE_REWARD_EDITABLE_KEYS) {
    const n = Number(value[key]);
    if (Number.isInteger(n) && n > 0) merged[key] = n;
  }
  if (validateInviteRewardConfig(merged).length > 0) return fallback;
  return merged;
}

/**
 * 把后台配置注册给 invite-rewards，让 auth-store（注册绑定 / 邀请面板）也读到它。
 * 见 invite-rewards.ts registerInviteRewardConfigProvider 的循环依赖说明。
 */
registerInviteRewardConfigProvider(async () => {
  const stored = await adminDataRepository.load();
  return resolveInviteRewardConfig((stored as Partial<AdminData> | null)?.inviteRewardConfig);
});

/**
 * 注册初始额度配置的**版本化补齐** —— 本文件里唯一「库值可以赢过代码值」的字段。
 *
 * 上面 plans / aiBillingPolicies 的做法是无条件用代码值，代价是后台面板失效
 * （见 :2602 的事故复盘）。那段注释末尾写着恢复可编辑的前提条件：
 * 「得先补上『库值必须能被代码版本号判定为过期』的机制」。这个函数就是那个机制。
 *
 * 判定规则：
 *   库里没有          → 用代码值
 *   库值版本 <  代码版本 → **丢弃库值**用代码值（代码改动能顶掉历史快照）
 *   库值版本 >= 代码版本 → 用库值（后台改动能持久化生效）
 *
 * 📌 所以改 SIGNUP_INITIAL_CREDITS 的默认值时必须同步 +1 configVersion，
 *    否则生产库里的旧快照会继续赢，你的改动一次都不会生效 —— 且零报错。
 *
 * 另：字段逐个做类型兜底而不是整体 `?? 默认值`，
 * 因为库里可能是被手改过的半残对象（只有 credits 没有 expiryDays），
 * 整体兜底会在这种情况下漏掉缺失字段，读出 undefined 再参与算术 → NaN 积分。
 */
export function resolveSignupInitialCreditsConfig(
  stored: unknown,
): SignupInitialCreditsConfig {
  const fallback: SignupInitialCreditsConfig = {
    enabled: SIGNUP_INITIAL_CREDITS.enabled,
    credits: SIGNUP_INITIAL_CREDITS.credits,
    expiryDays: SIGNUP_INITIAL_CREDITS.expiryDays,
    activeUntil: SIGNUP_INITIAL_CREDITS.activeUntil,
    configVersion: SIGNUP_INITIAL_CREDITS.configVersion,
  };

  if (!stored || typeof stored !== "object") return fallback;
  const value = stored as Partial<SignupInitialCreditsConfig>;

  const storedVersion = Number(value.configVersion);
  if (!Number.isFinite(storedVersion) || storedVersion < SIGNUP_INITIAL_CREDITS.configVersion) {
    return fallback;
  }

  const credits = Number(value.credits);
  const expiryDays = Number(value.expiryDays);
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : fallback.enabled,
    credits: Number.isFinite(credits) && credits > 0 ? credits : fallback.credits,
    expiryDays: Number.isFinite(expiryDays) && expiryDays > 0 ? expiryDays : fallback.expiryDays,
    // 空串/null 都表示「永久发放」，必须能和「没配过」区分开，所以不用 ?? 兜底。
    activeUntil: typeof value.activeUntil === "string" && value.activeUntil.trim()
      ? value.activeUntil.trim()
      : undefined,
    configVersion: storedVersion,
  };
}

async function loadAdminData(): Promise<AdminData> {
  const stored = await adminDataRepository.load();
  if (stored) {
    const shouldPersistCleanup = hasDemoData(stored);
    const data = await normalizeDataAsync(stored);
    const orderCreatedAtBeforeNormalization = new Map(data.orders.map((order) => [order.id, order.createdAt]));
    /**
     * 会员/积分的惰性维护链 —— **四步共用同一个 now，顺序不可调整**。
     *
     *   1. issueDueMembershipCredits  补发到期期数
     *   2. expireCreditBatches        按各自 expiresAt 过期
     *   3. expireMemberships          会员到期降级（清 planExpiresAt）
     *   4. enforceMembershipRolloverCap 滚存封顶
     *
     * 【为什么必须共用同一个 now】
     * 各自调 nowIso() 会有毫秒级漂移，出现「第 1 步刚补发的批次，
     * 第 4 步算余额时还没进来」这类漏网，表现为封顶时灵时不灵。
     *
     * 【为什么降级(3)必须夹在过期(2)和封顶(4)之间】
     * - 放在 2 之前：expireMemberships 会把 planExpiresAt 清空，
     *   而 resolveMembershipBatchExpiry 依赖它算上界 ——
     *   先降级会让第 2 步拿不到会员到期日，本该失效的批次逃过一劫。
     * - 放在 4 之后：封顶按 subscription.monthlyCredits 算上限，
     *   此时账号已经该降级却还挂着旧档位，会按**错误的档位额度**封顶，
     *   高档位用户降级后反而留下更多积分。
     * 夹在中间，2 拿得到到期日、4 面对的是已经修正过的档位状态。
     */
    const now = nowIso();
    const issuedMembership = issueDueMembershipCredits(data, now);
    const shouldPersistCreditExpiry = expireCreditBatches(data, now);
    const shouldPersistMembershipExpiry = expireMemberships(data, now);
    const cappedMembership = enforceMembershipRolloverCap(data, now);
    ensureBillingConsistency(data);
    const shouldPersistOrderTimestampRepair = data.orders.some((order) => orderCreatedAtBeforeNormalization.get(order.id) !== order.createdAt);
    if (
      shouldPersistCleanup
      || shouldPersistOrderTimestampRepair
      || shouldPersistCreditExpiry
      || shouldPersistMembershipExpiry
      || issuedMembership
      || cappedMembership
    ) {
      await saveAdminData(data);
    }
    return data;
  }
  const seeded = await seedAdminData();
  // 与上面 stored 分支保持**完全相同的四步顺序与共用时间戳**。
  // 两条路径行为不一致会造成「首次初始化与后续加载结果不同」的偶发差异。
  const seededExpiryCheckedAt = nowIso();
  issueDueMembershipCredits(seeded, seededExpiryCheckedAt);
  expireCreditBatches(seeded, seededExpiryCheckedAt);
  expireMemberships(seeded, seededExpiryCheckedAt);
  enforceMembershipRolloverCap(seeded, seededExpiryCheckedAt);
  ensureBillingConsistency(seeded);
  await saveAdminData(seeded);
  return seeded;
}

async function saveAdminData(data: AdminData) {
  ensureBillingConsistency(data);
  await adminDataRepository.save(data);
}

function buildFeedbackTitle(content: string, attachmentCount: number) {
  const firstLine = content.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (firstLine) return firstLine.length > 40 ? `${firstLine.slice(0, 40)}...` : firstLine;
  return attachmentCount > 0 ? `用户上传了 ${attachmentCount} 张问题截图` : "用户反馈";
}

export async function submitUserFeedback(input: {
  user: { id: string; username: string };
  content?: string;
  module?: string;
  attachments?: FeedbackImageInput[];
}) {
  const content = typeof input.content === "string" ? input.content.trim() : "";
  const rawAttachments = (input.attachments || []).filter((item) => item && typeof item.src === "string" && item.src.trim());
  if (!content && rawAttachments.length === 0) {
    return jsonError(400, "请先填写反馈内容或上传问题截图");
  }
  if (rawAttachments.length > 4) {
    return jsonError(400, "最多只能上传 4 张反馈图片");
  }

  const data = await loadAdminData();
  // 账号隔离：只按 userId 找人，禁止按用户名 / 邮箱兜底匹配（会把反馈挂到同名的另一个账号上）。
  const user = data.users.find((item) => item.id === input.user.id);
  const username = user?.account || user?.email || input.user.username;
  const feedbackId = `fb_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
  let attachments: StoredFeedbackImage[] = [];
  if (rawAttachments.length > 0) {
    attachments = await storeFeedbackImagesForUser(rawAttachments, username, feedbackId);
  }

  const createdAt = nowIso();
  const feedback: FeedbackTicket = {
    id: feedbackId,
    userId: user?.id || input.user.id,
    user: username,
    title: buildFeedbackTitle(content, attachments.length),
    content,
    module: typeof input.module === "string" && input.module.trim() ? input.module.trim() : "帮助与反馈",
    status: "new",
    priority: "P1",
    attachments,
    createdAt,
    updatedAt: createdAt,
  };

  data.feedback = [feedback, ...data.feedback].slice(0, 500);
  appendAuditLog(data, {
    id: input.user.id,
    username,
    role: "viewer",
  }, {
    action: "提交用户反馈",
    target: feedback.id,
    reason: attachments.length > 0 ? `${content || "图片反馈"} · ${attachments.length} 张图片` : content,
    after: { status: feedback.status, attachmentCount: attachments.length },
  });
  await saveAdminData(data);
  return { status: 200 as const, body: { feedback } };
}

function appendAuditLog(
  data: AdminData,
  actor: AdminActor,
  log: Omit<AuditLog, "id" | "actorId" | "actorName" | "createdAt">
) {
  data.auditLogs = [
    {
      id: `aud_${crypto.randomUUID().slice(0, 8)}`,
      actorId: actor.id,
      actorName: actor.username,
      createdAt: nowIso(),
      ...log,
    },
    ...data.auditLogs,
  ].slice(0, 500);
}

function toActor(sessionBody: unknown): AdminActor {
  const user = (sessionBody as { user?: { id?: string; username?: string; role?: string } })?.user;
  return {
    id: user?.id || "unknown",
    username: user?.username || "admin",
    role: user?.role,
  };
}

function requireSuperAdmin(actor: AdminActor): AdminApiResult | null {
  return actor.role === "super_admin" ? null : jsonError(403, "只有 super_admin 可以管理测试账号");
}

/* ────────────────────────────────────────────────────────────────────────────
 * 支付订单分类统计（订阅 / 充值）
 * ────────────────────────────────────────────────────────────────────────── */

/** 订单品类。三类互斥，判定顺序见 classifyOrderKind。 */
type OrderKind = "subscription" | "recharge" | "other";

type OrderKindSummary = {
  kind: OrderKind;
  label: string;
  /** 已支付订单数（不含 pending/failed/refunded）。 */
  paidCount: number;
  /** 已支付订单总金额（HKD）。 */
  paidAmount: number;
  /** 已退款订单数。 */
  refundedCount: number;
  /** 已退款金额，正数。 */
  refundedAmount: number;
  /** 待支付订单数，用于判断转化漏斗。 */
  pendingCount: number;
  /** 本月已支付订单数。 */
  monthPaidCount: number;
  /** 本月已支付金额。 */
  monthPaidAmount: number;
  /** 最近一笔支付时间，无则 undefined。 */
  lastPaidAt?: string;
};

type SubscriptionMemberRow = {
  userId: string;
  /** 展示名，取 user.account/name，找不到用户时回退成订单里的 user 字段。 */
  username: string;
  planName: string;
  /** 首次订阅支付时间（该用户最早一笔已支付订阅单）。 */
  firstPaidAt?: string;
  /** 最近一次订阅支付时间。 */
  latestPaidAt?: string;
  /** 会员到期时间，来自 user.planExpiresAt。 */
  expiresAt?: string;
};

type SubscriptionSummary = {
  /** 统计基准时刻（ISO），前端用它说明"截至什么时候"。 */
  generatedAt: string;
  /** 当前有效订阅用户数。口径见 summarizeSubscriptionOrders 注释。 */
  activeSubscriberCount: number;
  /** 到期未续费用户数（= 审计日志里的会员到期降级，去重到人）。 */
  churnedSubscriberCount: number;
  /** 本周新增订阅用户数（按周一 00:00 UTC+8 起算）。 */
  weeklyNewSubscriberCount: number;
  /** 本月新增订阅用户数。 */
  monthlyNewSubscriberCount: number;
  /** 本月新增订阅的用户 ID 列表，按首次支付时间升序。 */
  monthlyNewSubscriberIds: string[];
  /** 本月新增订阅用户明细，UI 直接渲染这个，不必再去 join users。 */
  monthlyNewSubscribers: SubscriptionMemberRow[];
  /** 当前有效订阅用户明细。 */
  activeSubscribers: SubscriptionMemberRow[];
  /** 按品类拆的订单汇总，顺序固定：订阅套餐、充值、其他。 */
  byKind: OrderKindSummary[];
  /** 本周起始时刻（UTC+8 周一零点）的展示串，用于 UI 标注口径。 */
  weekStartLabel: string;
  /** 本月起始时刻的展示串。 */
  monthStartLabel: string;
  /** 订单保留上限，前端据此提示"是否可能已截断"。 */
  orderRetention: number;
  /** 当前订单总条数，等于 orderRetention 时说明已经在丢历史单了。 */
  orderCount: number;
};

/**
 * 判定订单品类。
 *
 * ⚠️ **判定顺序不可调换：先排除充值，再判订阅。**
 * getMembershipPlanFromName 用的是 includes 模糊匹配，
 * 代收单如果被运营命名成「Pro 用户专属充值包」会被误判成 Pro 订阅单。
 * 先用 isRechargeOrder 挡掉充值，能避免大部分误伤。
 *
 * ⚠️ 不能只看 creditKind：该字段是后加的，历史订单（如生产库里的
 * ord_test_001）完全没有这个字段。isRechargeOrder 内部已经做了
 * creditKind / packageName / id 前缀三重兜底，这里沿用同一套。
 *
 * 「其他」= 第三方代收单（ext_ 前缀、creditKind=manual）。
 * 它既不是订阅也不是标准充值，单独一类，不要硬塞进前两类里。
 */
export function classifyOrderKind(order: PaymentOrder): OrderKind {
  if (isRechargeOrder(order)) return "recharge";
  // planId 是会员单创建时写死的（createBillingOrder），最可靠，优先级高于名称匹配。
  if (order.planId) return "subscription";
  if (order.creditKind === "membership") return "subscription";
  if (getMembershipPlanFromName(order.packageName)) return "subscription";
  return "other";
}

/**
 * 取订单的"支付时间"毫秒值。
 *
 * ⚠️ 必须走 parseAdminTimestamp，**不能用 Date.parse**。
 * 落库路径 ensureBillingConsistency 会把 paidAt 改写成
 * "2026/09/13 10:00:00" 这种 UTC+8 本地串，Date.parse 会按本地时区解析，
 * 在非 UTC+8 的服务器上**整整差 8 小时** —— 跨月/跨周的订单会被分错桶，
 * 而且错得很隐蔽：月初月末各错几单，总数看着还挺正常。
 *
 * paidAt 缺失时回退到 createdAt：代收单等特殊路径可能只有创建时间。
 */
function resolveOrderPaidMs(order: PaymentOrder) {
  const paid = order.paidAt ? parseAdminTimestamp(order.paidAt) : Number.NaN;
  if (Number.isFinite(paid)) return paid;
  const created = parseAdminTimestamp(resolveOrderCreatedAt(order));
  return Number.isFinite(created) ? created : Number.NaN;
}

/**
 * 求 UTC+8 时区下「本月 1 号 00:00:00」与「本周一 00:00:00」对应的 UTC 毫秒。
 *
 * 为什么要自己算而不用 Date 的本地方法：服务器时区不确定
 * （容器里通常是 UTC），用 getMonth()/getDay() 拿到的是服务器时区的结果，
 * 和后台展示用的 Asia/Shanghai 对不上。这里统一先偏移 +8 小时到"北京时间轴"
 * 上取年月日，再把边界换算回 UTC。
 */
function resolveAdminPeriodBounds(nowMs: number) {
  const offsetMs = 8 * 60 * 60 * 1000;
  const shifted = new Date(nowMs + offsetMs);

  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  const date = shifted.getUTCDate();
  // getUTCDay(): 0=周日。转成"周一为一周之首"的 0..6 偏移量。
  const weekdayFromMonday = (shifted.getUTCDay() + 6) % 7;

  const monthStartMs = Date.UTC(year, month, 1) - offsetMs;
  const todayStartMs = Date.UTC(year, month, date) - offsetMs;
  const weekStartMs = todayStartMs - weekdayFromMonday * 24 * 60 * 60 * 1000;

  return { monthStartMs, weekStartMs };
}

/**
 * 订阅 / 充值分类统计。
 *
 * 【三个口径必须先说清楚，否则数字会被误读】
 *
 * 1. **activeSubscriberCount（订阅用户）** = 有 planExpiresAt 且未过期的用户。
 *    刻意**不**用 `user.membership` 是否存在来判 —— expireMemberships 到期降级时
 *    只清 planExpiresAt，**membership 对象会留在原地**（见 :1380），
 *    拿 membership 判会把所有历史订阅者都算成"当前订阅中"。
 *    也刻意**不**用 plan !== Free 来判 —— super_admin 等角色账号是白给的档位
 *    （ROLE_GRANTED_PLAN_ROLES），不是买来的，算进去等于虚报付费用户数。
 *
 * 2. **churnedSubscriberCount（退订用户）** = 审计日志里 action 为
 *    「会员到期降级」的记录，按 target 去重。
 *    ⚠️ 本系统是**一次性买断**（买 N 个月，无自动续费、无代扣签约），
 *    用户**没有"退订"这个动作可做**，所以这个数的真实含义是
 *    **「到期未续费」**，不是"主动取消"。UI 上必须照实标注。
 *    ⚠️ 另外刻意排除「无有效订阅降级」—— 那是脏数据修复
 *    （孤儿付费档，见 :1388），不是真实流失，混进来会虚高。
 *    ⚠️ auditLogs 只留 500 条（:2882），久远的流失记录会被截断。
 *
 * 3. **weekly/monthlyNew（新增订阅）** = 该用户**首次**已支付订阅单
 *    落在本周/本月。按"首单"而非"任意单"判定，否则续费会被重复计入新增。
 *
 * 【为什么只认 status === "paid"】
 * pending 单随时可能失败，refunded 单钱已经退了。对账状态 reconciliation
 * 不参与判定 —— markBillingOrderPaid 成功时会强制置 matched（:4853），
 * 再判一次是冗余的。
 */
export function summarizeSubscriptionOrders(data: AdminData, nowMs = Date.now()): SubscriptionSummary {
  const { monthStartMs, weekStartMs } = resolveAdminPeriodBounds(nowMs);
  const userById = new Map(data.users.map((user) => [user.id, user]));

  // ── 1. 按品类汇总订单 ────────────────────────────────────────────────
  const kindLabels: Record<OrderKind, string> = {
    subscription: "订阅套餐",
    recharge: "积分充值",
    other: "第三方代收",
  };
  const kindOrder: OrderKind[] = ["subscription", "recharge", "other"];
  const buckets = new Map<OrderKind, PaymentOrder[]>(kindOrder.map((kind) => [kind, []]));
  for (const order of data.orders) {
    buckets.get(classifyOrderKind(order))!.push(order);
  }

  const byKind: OrderKindSummary[] = kindOrder.map((kind) => {
    const orders = buckets.get(kind)!;
    const paid = orders.filter((order) => order.status === "paid");
    const refunded = orders.filter((order) => order.status === "refunded");
    const monthPaid = paid.filter((order) => {
      const ms = resolveOrderPaidMs(order);
      return Number.isFinite(ms) && ms >= monthStartMs;
    });
    const lastPaidMs = paid
      .map(resolveOrderPaidMs)
      .filter((ms) => Number.isFinite(ms))
      .sort((left, right) => right - left)[0];

    return {
      kind,
      label: kindLabels[kind],
      paidCount: paid.length,
      paidAmount: Number(paid.reduce((sum, order) => sum + order.amount, 0).toFixed(2)),
      refundedCount: refunded.length,
      // refundAmount 可能缺失（老数据），回退到订单原始金额。
      refundedAmount: Number(refunded.reduce((sum, order) => sum + (order.refundAmount ?? order.amount), 0).toFixed(2)),
      pendingCount: orders.filter((order) => order.status === "pending").length,
      monthPaidCount: monthPaid.length,
      monthPaidAmount: Number(monthPaid.reduce((sum, order) => sum + order.amount, 0).toFixed(2)),
      lastPaidAt: Number.isFinite(lastPaidMs) ? formatAbsoluteSecondTime(new Date(lastPaidMs).toISOString()) : undefined,
    };
  });

  // ── 2. 按用户归集订阅单，算首次/最近支付时间 ──────────────────────────
  const paidSubscriptionOrders = buckets.get("subscription")!
    .filter((order) => order.status === "paid")
    .map((order) => ({ order, paidMs: resolveOrderPaidMs(order) }))
    .filter((item) => Number.isFinite(item.paidMs))
    .sort((left, right) => left.paidMs - right.paidMs);

  const firstPaidMsByUser = new Map<string, number>();
  const latestPaidMsByUser = new Map<string, number>();
  const planNameByUser = new Map<string, string>();
  for (const { order, paidMs } of paidSubscriptionOrders) {
    if (!firstPaidMsByUser.has(order.userId)) firstPaidMsByUser.set(order.userId, paidMs);
    latestPaidMsByUser.set(order.userId, paidMs);
    planNameByUser.set(order.userId, order.packageName || "订阅套餐");
  }

  const toMemberRow = (userId: string): SubscriptionMemberRow => {
    const user = userById.get(userId);
    const firstMs = firstPaidMsByUser.get(userId);
    const latestMs = latestPaidMsByUser.get(userId);
    const iso = (ms?: number) => (Number.isFinite(ms) ? formatAbsoluteSecondTime(new Date(ms!).toISOString()) : undefined);
    return {
      userId,
      username: user?.account || user?.name || "未知账号",
      planName: user ? normalizePlanDisplayName(user.plan) : (planNameByUser.get(userId) || "订阅套餐"),
      firstPaidAt: iso(firstMs),
      latestPaidAt: iso(latestMs),
      expiresAt: user?.planExpiresAt ? formatAbsoluteSecondTime(user.planExpiresAt) : undefined,
    };
  };

  // ── 3. 当前有效订阅用户 ──────────────────────────────────────────────
  // 口径见函数头注释第 1 条：planExpiresAt 存在且未过期。
  const activeSubscribers = data.users
    .filter((user) => {
      if (!user.planExpiresAt) return false;
      const expiryMs = parseAdminTimestamp(user.planExpiresAt);
      return Number.isFinite(expiryMs) && expiryMs > nowMs;
    })
    .map((user) => toMemberRow(user.id))
    .sort((left, right) => String(left.expiresAt || "").localeCompare(String(right.expiresAt || "")));

  // ── 4. 到期未续费（"退订"）────────────────────────────────────────────
  // 只认「会员到期降级」，排除「无有效订阅降级」（脏数据修复，非真实流失）。
  const churnedUserIds = new Set(
    data.auditLogs
      .filter((log) => log.action === "会员到期降级")
      .map((log) => log.target)
  );

  // ── 5. 本周 / 本月新增订阅（按首单落桶）──────────────────────────────
  const monthlyNewEntries = Array.from(firstPaidMsByUser.entries())
    .filter(([, firstMs]) => firstMs >= monthStartMs)
    .sort((left, right) => left[1] - right[1]);
  const weeklyNewCount = Array.from(firstPaidMsByUser.values()).filter((firstMs) => firstMs >= weekStartMs).length;

  const monthlyNewSubscribers = monthlyNewEntries.map(([userId]) => toMemberRow(userId));

  return {
    generatedAt: formatAbsoluteSecondTime(new Date(nowMs).toISOString()) || new Date(nowMs).toISOString(),
    activeSubscriberCount: activeSubscribers.length,
    churnedSubscriberCount: churnedUserIds.size,
    weeklyNewSubscriberCount: weeklyNewCount,
    monthlyNewSubscriberCount: monthlyNewEntries.length,
    monthlyNewSubscriberIds: monthlyNewEntries.map(([userId]) => userId),
    monthlyNewSubscribers,
    activeSubscribers,
    byKind,
    weekStartLabel: formatAbsoluteSecondTime(new Date(weekStartMs).toISOString()) || "",
    monthStartLabel: formatAbsoluteSecondTime(new Date(monthStartMs).toISOString()) || "",
    orderRetention: ORDER_RETENTION,
    orderCount: data.orders.length,
  };
}

function buildAdminAiPricingSummary(): AdminAiPricingSummary {
  const imageModels = AI_IMAGE_MODEL_CREDIT_POLICIES.map((policy) => ({
    model: policy.model,
    capability: "text_to_image" as const,
    provider: isVodModelId(policy.model) ? "腾讯云 VOD" : "BKEEL",
    costSource: policy.costSource,
    inputCost: policy.inputCost,
    originalCredits: policy.originalCredits,
    resolutions: AI_IMAGE_RESOLUTION_POLICIES.map((resolution) => {
      const quote = quoteAiUsage({
        capability: "text_to_image",
        model: policy.model,
        resolutionTier: resolution.tier,
        outputCount: 1,
      });
      return {
        tier: resolution.tier,
        label: resolution.label,
        nativeUpstream: resolution.nativeUpstream,
        estimatedCost: quote.estimatedCost,
        chargedCredits: quote.chargedCredits,
        margin: estimatedAiMargin(quote.chargedCredits, quote.estimatedCost),
      };
    }),
  }));
  const threeDModels = AI_THREED_MODEL_CREDIT_POLICIES.map((policy) => ({
    model: policy.model,
    capability: "text_to_3d" as const,
    provider: "腾讯云 VOD",
    estimatedCost: policy.estimatedCostPerGeneration,
    chargedCredits: policy.creditsPerGeneration,
    margin: estimatedAiMargin(policy.creditsPerGeneration, policy.estimatedCostPerGeneration),
  }));
  return {
    pricingCreditsPerCny: AI_PRICING_CREDITS_PER_CNY,
    marginFloor: AI_MARGIN_FLOOR,
    rechargeRates: CREDIT_RECHARGE_TIERS.map((tier) => ({
      minAmount: tier.minAmount,
      creditsPerHkd: tier.creditsPerHkd,
      label: tier.label,
    })),
    membershipRates: MEMBERSHIP_PLANS
      .filter((plan) => SUBSCRIPTION_PLAN_IDS.includes(plan.id))
      .flatMap((plan) => BILLING_CYCLES.map((cycle) => {
        const quote = getPlanQuote(plan, cycle);
        return {
          planId: plan.id,
          cycleId: cycle.id,
          price: quote.price,
          totalCredits: quote.totalCredits,
          creditsPerPeriod: quote.creditsPerPeriod,
          creditsPerYuan: quote.creditsPerYuan,
        };
      })),
    imageModels,
    threeDModels,
  };
}

function dashboard(data: AdminData) {
  const paidOrders = data.orders.filter((order) => order.status === "paid");
  const paymentExceptions = data.orders.filter((order) => order.status === "failed" || order.reconciliation !== "matched").length;
  const totalRevenue = paidOrders.reduce((sum, order) => sum + order.amount, 0);
  const issuedCredits = data.orders.reduce((sum, order) => sum + order.issuedCredits, 0);
  const consumedCredits = data.users.reduce((sum, user) => sum + user.totalConsumed, 0);
  const remainingCredits = data.users.reduce((sum, user) => sum + user.credits, 0);
  const successfulAiTasks = data.aiTasks.filter((task) => task.status === "success").length;
  const aiSuccessRate = data.aiTasks.length ? Math.round((successfulAiTasks / data.aiTasks.length) * 1000) / 10 : 0;
  const costSummary = summarizeAiCost(data);

  return {
    metrics: {
      todayRevenue: totalRevenue,
      paymentExceptions,
      issuedCredits,
      consumedCredits,
      remainingCredits,
      aiSuccessRate,
      pendingFeedback: data.feedback.filter((item) => item.status === "new" || item.status === "processing").length,
      highRiskEvents: data.riskEvents.filter((event) => event.severity === "high" && event.status !== "mitigated").length,
    },
    aiCostSummary: costSummary,
    aiPricingSummary: buildAdminAiPricingSummary(),
    operationsQueue: data.alerts.map((alert) => ({
      title: alert.title,
      body: alert.detail,
      priority: alert.severity === "critical" ? "P0" : "P1",
      section: alert.linkedSection,
    })),
    maturity: [
      { label: "账户管理", value: 88 },
      { label: "支付订单", value: 76 },
      { label: "积分流水", value: 92 },
      { label: "AI 任务追踪", value: 74 },
      { label: "风控审计", value: 66 },
    ],
    // 兼容旧版后台的 capability 投影；真实模型价格见 aiPricingSummary，直接来自 quoteAiUsage。
    aiBillingPolicies: AI_CREDIT_POLICIES.map((item) => ({
      capability: item.label,
      capabilityKey: item.capability,
      unit: item.billingUnit === "per_image" ? "按张" : "按次",
      baseCredits: item.baseCredits,
      estimatedCostPerUnit: item.estimatedCostPerUnit,
      provider: item.providerDefault,
    })),
    planDiscounts: data.aiPlanDiscounts || AI_PLAN_DISCOUNTS,
    /**
     * 注册初始额度配置 + 它的上限与配套风控，一并下发给后台面板。
     * 上限下发是为了让前端能在输入框上直接标出「最大 1000」，
     * 而不是等用户填了 5000 点保存才被 400 打回来。
     */
    signupInitialCredits: data.signupInitialCredits,
    signupInitialCreditsLimits: SIGNUP_INITIAL_CREDITS_LIMITS,
    inviteRewardConfig: resolveInviteRewardConfig(data.inviteRewardConfig),
    inviteRewardConfigLimits: {
      ...INVITE_REWARD_CONFIG_LIMITS,
      worstCreditsPerHkd: getWorstRechargeCreditsPerHkd(),
      cheapestMonthlyPlanHkd: getCheapestMonthlyPlanPrice(),
      maxRewardCreditValidDays: 30,
    },
    signupIpRateLimit: SIGNUP_IP_RATE_LIMIT,
    /**
     * 支付订单的订阅/充值分类统计。
     * 走 overview 主接口下发，前端不必再发一次请求 —— 这些数全部
     * 由 data.orders / data.users / data.auditLogs 现算，没有额外存储，
     * 所以天然与订单列表同源，不存在"列表和统计对不上"的问题。
     */
    subscriptionSummary: summarizeSubscriptionOrders(data),
    aiCostBreakdownByProvider: summarizeAiCostBreakdown(data, "provider"),
    aiCostBreakdownByModel: summarizeAiCostBreakdown(data, "model"),
    productionReadiness: buildProductionReadiness(),
    productionChecks: buildProductionChecks(data),
  };
}

function summarizeAiCost(data: AdminData): AiCostSummary {
  const successTasks = data.aiTasks.filter((task) => task.status === "success");
  const failedTasks = data.aiTasks.filter((task) => task.status !== "success");
  const totalEstimatedCost = Number(successTasks.reduce((sum, task) => sum + task.estimatedCost, 0).toFixed(2));
  const totalChargedCredits = successTasks.reduce((sum, task) => sum + task.chargedCredits, 0);
  const avgGrossMargin = successTasks.length
    ? Number((successTasks.reduce((sum, task) => sum + task.grossMargin, 0) / successTasks.length).toFixed(2))
    : 0;
  return {
    totalEstimatedCost,
    totalChargedCredits,
    successCount: successTasks.length,
    failedCount: failedTasks.length,
    avgGrossMargin,
  };
}

function summarizeAiCostBreakdown(data: AdminData, groupBy: "provider" | "model"): AiCostBreakdownRow[] {
  const grouped = new Map<string, AiTaskRecord[]>();
  for (const task of data.aiTasks) {
    const key = groupBy === "provider" ? task.provider : task.model;
    grouped.set(key, [...(grouped.get(key) || []), task]);
  }

  return Array.from(grouped.entries()).map(([key, tasks]) => {
    const successTasks = tasks.filter((task) => task.status === "success");
    const failedTasks = tasks.filter((task) => task.status !== "success");
    const estimatedCost = Number(successTasks.reduce((sum, task) => sum + task.estimatedCost, 0).toFixed(2));
    const chargedCredits = successTasks.reduce((sum, task) => sum + task.chargedCredits, 0);
    const avgGrossMargin = successTasks.length
      ? Number((successTasks.reduce((sum, task) => sum + task.grossMargin, 0) / successTasks.length).toFixed(2))
      : 0;
    return {
      key,
      label: key,
      estimatedCost,
      chargedCredits,
      successCount: successTasks.length,
      failedCount: failedTasks.length,
      avgGrossMargin,
    };
  }).sort((left, right) => right.chargedCredits - left.chargedCredits);
}

function recalculateUserBilling(data: AdminData) {
  const totalRechargeMap = new Map<string, number>();
  const totalConsumedMap = new Map<string, number>();
  const frozenMap = new Map<string, number>();
  const expiredMap = new Map<string, number>();

  for (const order of data.orders) {
    if (order.status === "paid") {
      totalRechargeMap.set(order.userId, (totalRechargeMap.get(order.userId) || 0) + order.amount);
    }
  }

  for (const entry of data.credits) {
    if (entry.delta >= 0) continue;
    const amount = Math.abs(entry.delta);
    if (entry.type.includes("冻结")) {
      frozenMap.set(entry.userId, (frozenMap.get(entry.userId) || 0) + amount);
      continue;
    }
    if (entry.type.includes("过期")) {
      expiredMap.set(entry.userId, (expiredMap.get(entry.userId) || 0) + amount);
      continue;
    }
    totalConsumedMap.set(entry.userId, (totalConsumedMap.get(entry.userId) || 0) + amount);
  }

  data.users = data.users.map((user) => ({
    ...user,
    totalRecharge: totalRechargeMap.get(user.id) ?? user.totalRecharge,
    totalConsumed: totalConsumedMap.get(user.id) ?? user.totalConsumed,
    frozenCredits: frozenMap.get(user.id) ?? user.frozenCredits,
    expiredCredits: expiredMap.get(user.id) ?? user.expiredCredits,
  }));
}

function ensureBillingConsistency(data: AdminData) {
  // 注意：这里刻意不再改写 user.plan。
  // normalizePlanDisplayName 是展示层归一化函数，此处位于落库路径上，
  // 曾导致注册时写入的 "Free" 被持久化改写成 "Lite 入门版"，
  // 让零充值用户凭空获得付费档权益。展示归一化交给读取侧处理。
  data.users = data.users.map((user) => ({
    ...user,
    registeredAt: formatAbsoluteSecondTime(user.registeredAt) || user.registeredAt,
  }));
  data.alerts = data.alerts.map((alert) => ({
    ...alert,
    time: formatAbsoluteSecondTime(alert.time) || alert.time,
  }));
  data.orders = data.orders.map((order) => ({
    ...order,
    user: getRegisteredNameForOrder(order, data.users),
    userAccount: order.userAccount || getRegisteredNameForOrder(order, data.users),
    createdAt: formatAbsoluteSecondTime(resolveOrderCreatedAt(order)) || order.createdAt,
    paidAt: formatAbsoluteSecondTime(order.paidAt),
    notes: order.notes?.map((note) => ({
      ...note,
      createdAt: formatAbsoluteSecondTime(note.createdAt) || note.createdAt,
    })),
    paymentEvents: order.paymentEvents?.map((event) => ({
      ...event,
      createdAt: formatAbsoluteSecondTime(event.createdAt) || event.createdAt,
    })),
    refundEvents: order.refundEvents?.map((event) => ({
      ...event,
      createdAt: formatAbsoluteSecondTime(event.createdAt) || event.createdAt,
      flow: event.flow.map((node) => ({
        ...node,
        createdAt: formatAbsoluteSecondTime(node.createdAt),
      })),
    })),
  }));
  // ⚠️ 这里**刻意不再**把 credits[].createdAt 改写成相对时间。
  // ensureBillingConsistency 位于 saveAdminData 的落库路径上，
  // 原先的 formatRelativeTime() 会把 ISO 时间戳持久化成「刚刚」，
  // 导致积分流水的真实时间**永久丢失**、再次加载无法解析，
  // 也让任何基于流水时间的统计（单日赠送额度、按日对账）全部失效。
  // 与 user.plan 同款教训：展示层归一化只在读取侧做，绝不回写。
  // 相对时间改由 toDisplayCredits() 在出口投影。
  data.auditLogs = data.auditLogs.map((log) => ({
    ...log,
    createdAt: formatAbsoluteSecondTime(log.createdAt) || log.createdAt,
  }));
  recalculateUserBilling(data);
}

/**
 * 读取侧展示投影：积分流水的相对时间。
 *
 * 存储里保留 ISO 原值，只在出口转成「刚刚 / 3 分钟前」。
 * ⚠️ 历史数据里可能已经存着被旧逻辑写坏的「刚刚」这类字符串，
 * formatRelativeTime 解析不了时按原样透传，不要再二次加工。
 */
function toDisplayCredits(credits: AdminData["credits"]) {
  return credits.map((entry) => ({
    ...entry,
    createdAt: formatRelativeTime(entry.createdAt) || entry.createdAt,
  }));
}

/**
 * 读取侧展示投影：把存储的原始 plan 字段归一化成账单页档位名。
 * 归一化只在出口做，不回写数据库 —— 避免重演「Free 被持久化成 Lite」。
 */
function toDisplayUsers(users: AdminData["users"]) {
  const now = Date.now();
  return users.map((user) => {
    const expiryMs = user.planExpiresAt ? Date.parse(user.planExpiresAt) : Number.NaN;
    const hasExpiry = Number.isFinite(expiryMs);
    return {
      ...user,
      plan: normalizePlanDisplayName(user.plan),
      // 展示用派生字段，不落库。planExpiresAt 缺省代表 Free 或按角色派发的档位，
      // 这类账号没有到期概念，剩余天数返回 undefined 而不是 0。
      planExpiresAt: user.planExpiresAt,
      planRemainingDays: hasExpiry ? Math.max(0, Math.ceil((expiryMs - now) / 86400000)) : undefined,
      planExpiringSoon: hasExpiry ? expiryMs - now <= 7 * 86400000 : false,
    };
  });
}

/**
 * 给 aiTasks 补上时间轴字段。
 *
 * ⚠️ 历史记录（2026-09-12 部署前）没有 startedAt/completedAt，
 * 必须统一走 deriveTaskTimeline() 兜底，否则前端只能显示「无」。
 *
 * ⚠️ **凡是对外返回 aiTasks 的地方都要用这个函数**。曾经只在
 * `GET /api/admin/ai-tasks` 路由里做了兜底，而前端主面板读的是
 * `GET /api/admin/overview`（走 fullPayload），于是时间列全空 ——
 * 两条路径返回同一份数据却只有一条做了加工，且不报任何错。
 */
function withTaskTimeline(tasks: AiTaskRecord[]) {
  return tasks.map((task) => {
    const timeline = deriveTaskTimeline(task);
    return {
      ...task,
      startedAt: timeline.startedAt,
      completedAt: timeline.completedAt,
      timelineDerived: timeline.derived,
    };
  });
}

/**
 * 给订单补上品类字段（订阅 / 充值 / 其他）。
 *
 * ⚠️ **凡是对外返回 orders 的地方都要用这个函数。**
 * 判定逻辑（classifyOrderKind）只能有一份实现 —— 如果让前端自己再判一遍，
 * 两边的兜底规则迟早漂移，表现为「统计说是订阅单，列表里却显示充值」。
 * 这个坑 aiTasks 已经踩过一次（见 withTaskTimeline 的注释）：
 * 两条路径返回同一份数据，只有一条做了加工，且不报任何错。
 */
function withOrderKind(orders: PaymentOrder[]) {
  return orders.map((order) => ({ ...order, kind: classifyOrderKind(order) }));
}

function fullPayload(data: AdminData) {
  return {
    overview: dashboard(data),
    users: toDisplayUsers(data.users),
    orders: withOrderKind(data.orders),
    credits: toDisplayCredits(data.credits),
    creditBatches: data.creditBatches,
    aiTasks: withTaskTimeline(data.aiTasks),
    providers: data.providers,
    feedback: data.feedback,
    alerts: data.alerts,
    riskEvents: data.riskEvents,
    auditLogs: data.auditLogs,
    plans: data.plans,
    capabilityStatus: buildCapabilityStatus(),
    productionReadiness: buildProductionReadiness(),
    productionChecks: buildProductionChecks(data),
  };
}

function parsePath(pathname: string) {
  return pathname.replace(/^\/api\/admin\/?/, "").replace(/^\/+/, "").split("?")[0] || "overview";
}

function jsonError(status: number, error: string): AdminApiResult {
  return { status, body: { error } };
}

function getProviderTaskId(input: Pick<AiUsageRecordInput, "providerTaskId" | "providerTaskIds">) {
  return input.providerTaskId || input.providerTaskIds?.[0] || "provider-task-missing";
}

function hasConfirmation(body: Record<string, unknown>, expected: string) {
  return typeof body.confirmation === "string" && body.confirmation.trim() === expected;
}

function buildPaymentTimeline(order: PaymentOrder, credits: CreditLedgerEntry[], auditLogs: AuditLog[]) {
  return [
    {
      id: `${order.id}:created`,
      type: "订单创建",
      status: "pending",
      message: order.event || "订单已创建",
      createdAt: order.createdAt,
    },
    ...(order.paymentEvents || []).map((event) => ({
      id: event.id,
      type: event.type,
      status: event.status,
      message: event.message,
      createdAt: event.createdAt,
    })),
    ...credits.map((entry) => ({
      id: entry.id,
      type: entry.type,
      status: entry.delta >= 0 ? "success" : "pending",
      message: `${entry.reason} · ${entry.delta > 0 ? "+" : ""}${entry.delta} 积分`,
      createdAt: entry.createdAt,
    })),
    ...(order.refundEvents || []).map((event) => ({
      id: event.id,
      type: "退款处理",
      status: event.status === "failed" ? "failed" : event.status === "succeeded" ? "success" : "pending",
      message: `${event.currentStep || "退款处理中"} · ${event.reason} · 退款 ${event.amount} · 扣回 ${event.creditsDeducted} 积分`,
      createdAt: event.createdAt,
    })),
    ...auditLogs.map((log) => ({
      id: log.id,
      type: "审计",
      status: "success",
      message: `${log.actorName} · ${log.action}`,
      createdAt: log.createdAt,
    })),
  ].sort((left, right) => parseAdminTimestamp(right.createdAt) - parseAdminTimestamp(left.createdAt));
}

function buildOrderDetail(data: AdminData, orderId: string) {
  const order = data.orders.find((item) => item.id === orderId);
  if (!order) return null;
  const creditEntries = data.credits.filter((entry) => entry.source === order.id);
  const auditEntries = data.auditLogs.filter((entry) => entry.target === order.id);
  const feedbackEntries = data.feedback.filter((entry) => entry.linkedOrderId === order.id);
  const user = data.users.find((item) => item.id === order.userId);

  return {
    order,
    user,
    creditEntries,
    auditEntries,
    feedbackEntries,
    notes: order.notes || [],
    paymentEvents: order.paymentEvents || [],
    refundEvents: order.refundEvents || [],
    timeline: buildPaymentTimeline(order, creditEntries, auditEntries),
  };
}

function buildAccountDetail(data: AdminData, userId: string) {
  const user = data.users.find((item) => item.id === userId);
  if (!user) return null;

  const orders = data.orders
    .filter((order) => order.userId === user.id)
    .sort((left, right) => parseAdminTimestamp(right.createdAt) - parseAdminTimestamp(left.createdAt));
  const orderIds = new Set(orders.map((order) => order.id));
  const creditEntries = data.credits
    .filter((entry) => entry.userId === user.id || orderIds.has(entry.source))
    .sort((left, right) => parseAdminTimestamp(right.createdAt) - parseAdminTimestamp(left.createdAt));
  const auditEntries = data.auditLogs
    .filter((entry) => entry.target === user.id || orderIds.has(entry.target))
    .sort((left, right) => parseAdminTimestamp(right.createdAt) - parseAdminTimestamp(left.createdAt));
  const feedbackEntries = data.feedback
    .filter((entry) => entry.userId === user.id || (entry.linkedOrderId ? orderIds.has(entry.linkedOrderId) : false))
    .sort((left, right) => parseAdminTimestamp(right.createdAt) - parseAdminTimestamp(left.createdAt));
  const aiTasks = withTaskTimeline(
    data.aiTasks
      .filter((task) => task.userId === user.id)
      .sort((left, right) => parseAdminTimestamp(right.createdAt) - parseAdminTimestamp(left.createdAt))
  );
  const paymentEvents = orders.flatMap((order) => (order.paymentEvents || []).map((event) => ({
    ...event,
    orderId: order.id,
    orderLabel: order.packageName,
  }))).sort((left, right) => parseAdminTimestamp(right.createdAt) - parseAdminTimestamp(left.createdAt));
  const refundEvents = orders.flatMap((order) => (order.refundEvents || []).map((event) => ({
    ...event,
    orderId: order.id,
    orderLabel: order.packageName,
  }))).sort((left, right) => parseAdminTimestamp(right.createdAt) - parseAdminTimestamp(left.createdAt));
  const notes = orders.flatMap((order) => (order.notes || []).map((note) => ({
    ...note,
    orderId: order.id,
    orderLabel: order.packageName,
  }))).sort((left, right) => parseAdminTimestamp(right.createdAt) - parseAdminTimestamp(left.createdAt));
  const timeline = [
    ...orders.flatMap((order) => buildPaymentTimeline(
      order,
      creditEntries.filter((entry) => entry.source === order.id),
      auditEntries.filter((entry) => entry.target === order.id),
    ).map((item) => ({
      ...item,
      orderId: order.id,
      orderLabel: order.packageName,
    }))),
    ...creditEntries
      .filter((entry) => !orderIds.has(entry.source))
      .map((entry) => ({
        id: entry.id,
        type: entry.type,
        status: entry.delta >= 0 ? "success" : "pending",
        message: `${entry.reason} · ${entry.delta > 0 ? "+" : ""}${entry.delta} 积分`,
        createdAt: entry.createdAt,
      })),
    ...auditEntries
      .filter((entry) => entry.target === user.id)
      .map((entry) => ({
        id: entry.id,
        type: "审计",
        status: "success",
        message: `${entry.actorName} · ${entry.action}`,
        createdAt: entry.createdAt,
      })),
  ].sort((left, right) => parseAdminTimestamp(right.createdAt) - parseAdminTimestamp(left.createdAt));

  return {
    user: {
      ...user,
      plan: normalizePlanDisplayName(user.plan),
      spent: user.totalRecharge ?? 0,
    },
    orders: withOrderKind(orders),
    creditEntries,
    aiTasks,
    auditEntries,
    feedbackEntries,
    paymentEvents,
    refundEvents,
    notes,
    timeline,
  };
}

type InviteRelationRow = {
  id: string;
  username: string;
  createdAt?: string;
  status?: string;
  inviteCode: string;
  invitedBy: string;
  invitedAt: string;
  hasPaid: boolean;
  inviteAcceptDisabled: boolean;
};

/**
 * 后台「邀请管理」报表：邀请人 → 其**直接**邀请的账号名单。
 *
 * 🔒🔒🔒 合规红线：**只统计一层**。
 * 《禁止传销条例》第七条把「以下线的销售业绩为依据计算和给付上线报酬」
 * （团队计酬）列为传销；多级（常说的「三级及以上」）分成是典型形态。
 * 本报表只按 `invitee.invitedBy === inviter.id` 做一次分组，
 * **绝不递归**去找「被邀请人又邀请了谁」，也不把下线的下线计入任何数字。
 * 被邀请人自己再去邀请别人时，他是一个**独立的邀请人**，单独成行，
 * 与他的上线之间没有任何金额或人数上的传递。
 * invite-relations-report.test.ts 专门锁住这条（改成递归会被打挂）。
 *
 * 分成依据字段：每个被邀请人的 `netPaidHkd`（已付 - 已退），
 * 汇总为邀请人的 `directNetPaidHkd`。奖励积分取 creditBatches 上的实际发放额，
 * 而非「人数 × 当前额度」（后台改过额度后后者会算错历史）。
 */
export function buildInviteRelationsReport(data: AdminData, relations: InviteRelationRow[], now = new Date()) {
  const config = resolveInviteRewardConfig(data.inviteRewardConfig);
  const byId = new Map(relations.map((row) => [row.id, row]));

  const netPaidByUser = new Map<string, { paid: number; refunded: number; orders: number }>();
  for (const order of data.orders || []) {
    if (order.status !== "paid" && order.status !== "refunded") continue;
    const entry = netPaidByUser.get(order.userId) || { paid: 0, refunded: 0, orders: 0 };
    entry.paid += Number(order.amount) || 0;
    entry.refunded += Number(order.refundAmount) || 0;
    entry.orders += 1;
    netPaidByUser.set(order.userId, entry);
  }

  const inviteBatches = (data.creditBatches || []).filter((batch) =>
    batch.source.startsWith(`${INVITE_SOURCE_PREFIX}/`)
  );
  // key = `${userId}|${inviteeId}`
  const rewardByUserInvitee = new Map<string, { granted: number; refunded: boolean }>();
  for (const batch of inviteBatches) {
    const inviteeId = batch.source.slice(INVITE_SOURCE_PREFIX.length + 1);
    const key = `${batch.userId}|${inviteeId}`;
    const entry = rewardByUserInvitee.get(key) || { granted: 0, refunded: false };
    entry.granted += Math.max(0, Number(batch.initialCredits) || 0);
    if (batch.status === "refunded") entry.refunded = true;
    rewardByUserInvitee.set(key, entry);
  }

  const groups = new Map<string, InviteRelationRow[]>();
  for (const row of relations) {
    // 只看直接上线这一个字段，单层分组。
    if (!row.invitedBy) continue;
    const list = groups.get(row.invitedBy) || [];
    list.push(row);
    groups.set(row.invitedBy, list);  }

  const round2 = (n: number) => Math.round(n * 100) / 100;

  const inviters = Array.from(groups.entries()).map(([inviterId, invitees]) => {
    const inviter = byId.get(inviterId);
    const rows = invitees
      .map((invitee) => {
        const pay = netPaidByUser.get(invitee.id) || { paid: 0, refunded: 0, orders: 0 };
        const inviterReward = rewardByUserInvitee.get(`${inviterId}|${invitee.id}`);
        const inviteeReward = rewardByUserInvitee.get(`${invitee.id}|${invitee.id}`);
        const rewarded = Boolean(inviterReward && inviterReward.granted > 0);
        const state = rewarded
          ? (inviterReward!.refunded ? "refunded" : "rewarded")
          : invitee.hasPaid
            ? "paid_no_reward"
            : isBindingExpired({ id: invitee.id, username: invitee.username, invitedAt: invitee.invitedAt }, now, config)
              ? "expired"
              : "pending";
        return {
          id: invitee.id,
          username: invitee.username,
          registeredAt: invitee.createdAt || "",
          invitedAt: invitee.invitedAt,
          status: invitee.status || "active",
          hasPaid: invitee.hasPaid,
          state,
          paidOrders: pay.orders,
          paidHkd: round2(pay.paid),
          refundedHkd: round2(pay.refunded),
          netPaidHkd: round2(Math.max(0, pay.paid - pay.refunded)),
          inviterRewardCredits: inviterReward?.granted || 0,
          inviteeRewardCredits: inviteeReward?.granted || 0,
        };
      })
      .sort((a, b) => String(b.invitedAt).localeCompare(String(a.invitedAt)));

    const rewardedCount = rows.filter((row) => row.state === "rewarded").length;
    return {
      inviterId,
      inviterName: inviter?.username || inviterId,
      inviteCode: inviter?.inviteCode || "",
      inviterStatus: inviter?.status || "unknown",
      acceptDisabled: inviter?.inviteAcceptDisabled === true,
      /** 直接邀请注册成功的账号数（分成计数口径） */
      directInviteCount: rows.length,
      paidInviteCount: rows.filter((row) => row.netPaidHkd > 0).length,
      rewardedCount,
      pendingCount: rows.filter((row) => row.state === "pending").length,
      remainingQuota: Math.max(0, config.maxRewardedInvitesPerUser - rewardedCount),
      /** 直接邀请用户的净付费合计（分成金额的计算基数） */
      directNetPaidHkd: round2(rows.reduce((sum, row) => sum + row.netPaidHkd, 0)),
      earnedRewardCredits: rows.reduce((sum, row) => sum + (row.state === "rewarded" ? row.inviterRewardCredits : 0), 0),
      invitees: rows,
    };
  }).sort((a, b) => b.directInviteCount - a.directInviteCount || b.directNetPaidHkd - a.directNetPaidHkd);

  return {
    /** 标注给前端：本报表只含一层关系 */
    levels: 1 as const,
    config,
    totals: {
      inviterCount: inviters.length,
      inviteeCount: inviters.reduce((sum, row) => sum + row.directInviteCount, 0),
      paidInviteeCount: inviters.reduce((sum, row) => sum + row.paidInviteCount, 0),
      netPaidHkd: round2(inviters.reduce((sum, row) => sum + row.directNetPaidHkd, 0)),
      rewardCreditsGranted: inviteBatches
        .filter((batch) => batch.status !== "refunded")
        .reduce((sum, batch) => sum + Math.max(0, Number(batch.initialCredits) || 0), 0),
    },
    inviters,
  };
}

/** 某用户作为**邀请人**实际到账、且未被退款扣回的邀请奖励总额。 */
export async function getInviteEarnedCreditsForUser(userId: string): Promise<number> {
  const data = await loadAdminData();
  return (data.creditBatches || [])
    .filter((batch) =>
      batch.userId === userId
      && batch.status !== "refunded"
      && batch.source.startsWith(`${INVITE_SOURCE_PREFIX}/`)
      // 排除自己作为被邀请人拿到的那份（source 末段 = 自己的 id）
      && batch.source !== `${INVITE_SOURCE_PREFIX}/${userId}`)
    .reduce((sum, batch) => sum + Math.max(0, Number(batch.initialCredits) || 0), 0);
}

export async function handleAdminApiRequest(
  method: string,
  pathname: string,
  authorization: unknown,
  payload: unknown = {}
): Promise<AdminApiResult> {
  const session = await getAdminSessionFromAuthorization(authorization);
  if (session.status !== 200) return session;

  const actor = toActor(session.body);
  const data = await loadAdminData();
  const route = parsePath(pathname);
  const body = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};

  if (method === "GET" && route === "session") {
    return session;
  }
  if (method === "GET" && (route === "overview" || route === "dashboard")) {
    return { status: 200, body: fullPayload(data) };
  }
  if (method === "GET" && route === "users") return { status: 200, body: { users: toDisplayUsers(data.users) } };
  const userDetailMatch = route.match(/^users\/([^/]+)\/detail$/);
  if (method === "GET" && userDetailMatch) {
    const detail = buildAccountDetail(data, userDetailMatch[1]);
    if (!detail) return jsonError(404, "用户不存在");
    return { status: 200, body: detail };
  }
  if (method === "GET" && route === "orders") return { status: 200, body: { orders: withOrderKind(data.orders) } };
  /**
   * 订阅/充值分类统计的独立只读入口。
   * overview 里已经带了同一份数据（dashboard().subscriptionSummary），
   * 这个路由是给「只要统计不要全量 payload」的场景用的 ——
   * 比如财务定期拉数、外部监控轮询，避免为了几个数字拖一整个 fullPayload。
   */
  if (method === "GET" && route === "orders/subscription-summary") {
    return { status: 200, body: summarizeSubscriptionOrders(data) };
  }
  if (method === "POST" && route === "orders/external-collection") {
    const amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) return jsonError(400, "收款金额必须大于 0");
    const expectedCredits = Math.max(0, Math.round(Number(body.expectedCredits || 0)));
    const userId = typeof body.userId === "string" && body.userId.trim() ? body.userId.trim() : data.users[0]?.id;
    const user = data.users.find((item) => item.id === userId) || data.users[0];
    if (!user) return jsonError(404, "未找到可关联的用户账户");
    const packageName = typeof body.packageName === "string" && body.packageName.trim() ? body.packageName.trim() : "接口方代收确认";
    const collector = typeof body.collector === "string" && body.collector.trim() ? body.collector.trim() : "AI 接口方商户";
    const merchantOrderId = typeof body.merchantOrderId === "string" ? body.merchantOrderId.trim() : "";
    const providerTransactionId = typeof body.providerTransactionId === "string" ? body.providerTransactionId.trim() : "";
    const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : "接口方确认已收到款项";
    const issueCredits = body.issueCredits === true;
    const recordedAt = nowIso();
    const order: PaymentOrder = {
      id: merchantOrderId || `ext_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
      userId: user.id,
      user: user.name,
      packageName,
      creditKind: "manual",
      channel: "第三方代收",
      amount,
      expectedCredits,
      issuedCredits: issueCredits ? expectedCredits : 0,
      status: "paid",
      createdAt: recordedAt,
      paidAt: recordedAt,
      event: issueCredits ? "接口方代收确认并入账" : "接口方代收确认，待发积分",
      reconciliation: providerTransactionId || merchantOrderId ? "matched" : "pending",
      providerTransactionId: providerTransactionId || undefined,
      paymentEvents: [
        {
          id: `payevt_${Date.now().toString(36)}`,
          type: "external_collection_confirmed",
          status: "success",
          providerTransactionId: providerTransactionId || undefined,
          amount,
          signatureValid: undefined,
          message: `${collector} 确认收款：${note}`,
          createdAt: recordedAt,
        },
      ],
      notes: [
        {
          id: `note_${Date.now().toString(36)}`,
          actorId: actor.id,
          actorName: actor.username,
          content: `代收方：${collector}；${note}`,
          createdAt: recordedAt,
        },
      ],
    };

    data.orders = [order, ...data.orders].slice(0, ORDER_RETENTION);
    if (issueCredits && expectedCredits > 0) {
      user.credits += expectedCredits;
      user.totalRecharge += amount;
      user.lastSeen = "刚刚";
      data.credits = [
        {
          id: `cr_${Date.now().toString(36)}`,
          userId: user.id,
          user: user.name,
          type: "代收积分入账",
          delta: expectedCredits,
          reason: "接口方代收确认",
          source: order.id,
          operator: actor.username,
          createdAt: recordedAt,
        },
        ...data.credits,
      ].slice(0, 500);
      createCreditBatch(data, {
        user,
        kind: "manual",
        amount: expectedCredits,
        source: order.id,
        reason: "接口方代收确认",
        operator: actor.username,
        createdAt: recordedAt,
      });
    }
    const alert: OpsAlert = {
      id: `al_${crypto.randomUUID().slice(0, 8)}`,
      category: "支付",
      title: "接口方代收记录已登记",
      detail: `${order.id} · ${collector} 确认收款 ${amount}，${issueCredits ? "已发积分" : "待发积分/对账"}`,
      severity: providerTransactionId || merchantOrderId ? "info" : "warning",
      time: formatAbsoluteSecondTime(recordedAt) || recordedAt,
      owner: "Finance",
      unread: true,
      linkedSection: "orders",
    };
    data.alerts = [
      alert,
      ...data.alerts,
    ].slice(0, 50);
    appendAuditLog(data, actor, {
      action: "登记接口方代收记录",
      target: order.id,
      reason: note,
      after: {
        amount,
        expectedCredits,
        issueCredits,
        collector,
        merchantOrderId,
        providerTransactionId,
      },
    });
    await saveAdminData(data);

    // ⚠️ CRITICAL: 如果发放了积分，同步用户余额到 auth-users
    if (issueCredits && expectedCredits > 0) {
      await syncUserCreditsToAuthStore(user.id, user.credits);
    }

    return { status: 200, body: buildOrderDetail(data, order.id) };
  }
  const orderDetailMatch = route.match(/^orders\/([^/]+)$/);
  if (method === "GET" && orderDetailMatch) {
    const detail = buildOrderDetail(data, orderDetailMatch[1]);
    if (!detail) return jsonError(404, "订单不存在");
    return { status: 200, body: detail };
  }
  if (method === "GET" && route === "credits") return { status: 200, body: { credits: toDisplayCredits(data.credits), creditBatches: data.creditBatches, users: toDisplayUsers(data.users) } };
  /**
   * 赠送记录与汇总。
   * 从 credits 流水里按 type 过滤派生，不额外落库（流水是唯一事实源）。
   */
  if (method === "GET" && route === "credits/gift-records") {
    const giftEntries = data.credits.filter((entry) => entry.type === GIFT_LEDGER_TYPE);
    const batchBySource = new Map(data.creditBatches.map((batch) => [batch.source, batch]));
    const records = giftEntries.map((entry) => {
      // 批次的 source 是业务 source，流水的 source 可能是幂等键，
      // 因此按 userId + createdAt 兜底关联，拿有效期展示。
      const batch = batchBySource.get(entry.source)
        || data.creditBatches.find(
          (item) => item.userId === entry.userId && item.createdAt === entry.createdAt
        );
      return {
        ...entry,
        expiresAt: batch?.expiresAt,
        remainingCredits: batch?.remainingCredits,
        batchStatus: batch?.status,
      };
    });
    const totalGifted = giftEntries.reduce((sum, entry) => sum + entry.delta, 0);
    return {
      status: 200,
      body: {
        // 出口投影展示时间，与 fullPayload 对齐。
        records: toDisplayCredits(records),
        summary: {
          totalGifted,
          totalRecords: giftEntries.length,
          uniqueUsers: new Set(giftEntries.map((entry) => entry.userId)).size,
        },
      },
    };
  }
  if (method === "GET" && route === "ai-tasks") {
    // 历史记录缺 startedAt/completedAt，统一在出口补齐，
    // 前端不用区分新旧数据。
    const aiTasks = withTaskTimeline(data.aiTasks);
    return { status: 200, body: { aiTasks, providers: await buildEnrichedProviders(data) } };
  }
  if (method === "GET" && route === "providers") return { status: 200, body: { providers: await buildEnrichedProviders(data) } };
  if (method === "GET" && route === "production-readiness") return { status: 200, body: { productionReadiness: buildProductionReadiness() } };
  if (method === "GET" && route === "production-checks") return { status: 200, body: { productionChecks: buildProductionChecks(data) } };
  if (method === "GET" && route === "feedback") return { status: 200, body: { feedback: data.feedback } };
  if (method === "GET" && route === "alerts") return { status: 200, body: { alerts: data.alerts } };
  if (method === "GET" && route === "audit-logs") return { status: 200, body: { auditLogs: data.auditLogs } };
  if (method === "GET" && route === "risk-events") return { status: 200, body: { riskEvents: data.riskEvents } };
  if (method === "GET" && route === "plans") return { status: 200, body: { plans: data.plans } };
  if (method === "GET" && route === "ai-billing-policies") {
    return {
      status: 200,
      body: {
        policies: AI_CREDIT_POLICIES,
        planDiscounts: AI_PLAN_DISCOUNTS,
        pricing: buildAdminAiPricingSummary(),
      },
    };
  }

  if (method === "POST" && route === "test-accounts") {
    const denied = requireSuperAdmin(actor);
    if (denied) return denied;
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const initialCredits = Math.max(0, Math.round(Number(body.initialCredits)));
    const dailyCreditLimit = Math.max(1, Math.round(Number(body.dailyCreditLimit)));
    const unlimited = body.unlimited === true;
    const expiresAt = typeof body.expiresAt === "string" ? body.expiresAt : "";
    if (!email || !Number.isFinite(initialCredits) || !Number.isFinite(dailyCreditLimit) || (!unlimited && !Number.isFinite(Date.parse(expiresAt)))) {
      return jsonError(400, "测试账号邮箱、额度、日限额和到期时间无效");
    }
    if (!unlimited && Date.parse(expiresAt) <= Date.now()) return jsonError(400, "测试账号到期时间必须晚于当前时间");

    const created = await createAuthUserForAdmin({
      actorId: actor.id,
      actorName: actor.username,
      username: email,
    });
    if (created.status !== 201) return created;
    const authUser = created.body.user;
    const issuedAt = nowIso();
    const testProfile: TestAccountProfile = {
      issuedAt,
      expiresAt: unlimited ? UNLIMITED_TEST_ACCOUNT_EXPIRES_AT : new Date(expiresAt).toISOString(),
      initialCredits,
      dailyCreditLimit,
        usageDate: "",
        reservedCredits: 0,
        reservations: {},
        ...(unlimited ? { unlimited: true } : {}),
    };
    const user: AdminUserAccount = {
      id: authUser.id,
      name: email.split("@")[0] || email,
      email,
      account: email,
      registeredAt: formatDateTime(issuedAt),
      loginMethod: "email",
      role: "viewer",
      status: "normal",
      plan: "Free",
      organization: "测试账号",
      credits: initialCredits,
      frozenCredits: 0,
      expiredCredits: 0,
      totalRecharge: 0,
      totalConsumed: 0,
      lastSeen: "未登录",
      risk: "低",
      accountType: "test",
      testProfile,
    };
    data.users = [user, ...data.users];
    if (initialCredits > 0) {
      data.credits = [{
        id: `cr_${Date.now().toString(36)}`,
        userId: user.id,
        user: user.name,
        type: "测试账号额度发放",
        delta: initialCredits,
        reason: "后台发放测试账号",
        source: "admin/test-account-issue",
        operator: actor.username,
        createdAt: issuedAt,
      }, ...data.credits].slice(0, 500);
      createCreditBatch(data, {
        user,
        kind: "test",
        amount: initialCredits,
        source: "admin/test-account-issue",
        reason: "后台发放测试账号",
        operator: actor.username,
        createdAt: issuedAt,
        expiresAt: testProfile.expiresAt,
      });
    }
    appendAuditLog(data, actor, {
      action: "发放测试账号",
      target: user.id,
      after: { initialCredits, dailyCreditLimit, expiresAt: testProfile.expiresAt, unlimited: unlimited === true },
    });
    await saveAdminData(data);
    return {
      status: 201,
      body: { ...fullPayload(data), user, temporaryPassword: created.body.temporaryPassword },
    };
  }

  const testProfileMatch = route.match(/^users\/([^/]+)\/test-profile$/);
  if (method === "POST" && testProfileMatch) {
    const denied = requireSuperAdmin(actor);
    if (denied) return denied;
    const user = data.users.find((item) => item.id === testProfileMatch[1]);
    if (!user?.testProfile || user.status === "cancelled") return jsonError(404, "测试账号不存在或已注销");
    const creditDelta = Number(body.creditDelta || 0);
    const dailyCreditLimit = Math.round(Number(body.dailyCreditLimit));
    const unlimited = body.unlimited === true;
    const expiresAt = typeof body.expiresAt === "string" ? body.expiresAt : "";
    if (!Number.isFinite(creditDelta) || !Number.isFinite(dailyCreditLimit) || dailyCreditLimit < 1 || (!unlimited && !Number.isFinite(Date.parse(expiresAt)))) {
      return jsonError(400, "测试账号调整参数无效");
    }
    user.credits = Math.max(0, user.credits + creditDelta);
    user.testProfile.dailyCreditLimit = dailyCreditLimit;
    if (unlimited) {
      user.testProfile.unlimited = true;
      user.testProfile.expiresAt = UNLIMITED_TEST_ACCOUNT_EXPIRES_AT;
    } else {
      // 显式关掉：不写 undefined，避免老代码读到 undefined 后判断失真。
      user.testProfile.unlimited = false;
      user.testProfile.expiresAt = new Date(expiresAt).toISOString();
    }
    const adjustedAt = nowIso();
    if (creditDelta !== 0) data.credits = [{
      id: `cr_${Date.now().toString(36)}`,
      userId: user.id,
      user: user.name,
      type: creditDelta > 0 ? "测试账号额度调整" : "测试账号额度扣减",
      delta: creditDelta,
      reason: "后台调整测试账号额度",
      source: "admin/test-account-adjustment",
      operator: actor.username,
      createdAt: adjustedAt,
    }, ...data.credits].slice(0, 500);
    if (creditDelta > 0) {
      createCreditBatch(data, {
        user,
        kind: "test",
        amount: creditDelta,
        source: "admin/test-account-adjustment",
        reason: "后台调整测试账号额度",
        operator: actor.username,
        createdAt: adjustedAt,
        expiresAt: user.testProfile.expiresAt,
      });
    }
    appendAuditLog(data, actor, { action: "调整测试账号", target: user.id, after: { creditDelta, dailyCreditLimit, expiresAt: user.testProfile.expiresAt, unlimited } });
    await saveAdminData(data);
    return { status: 200, body: { ...fullPayload(data), user } };
  }

  const cancelTestAccountMatch = route.match(/^users\/([^/]+)\/test-account\/cancel$/);
  if (method === "POST" && cancelTestAccountMatch) {
    const denied = requireSuperAdmin(actor);
    if (denied) return denied;
    if (body.confirm !== true) return jsonError(409, "注销测试账号需要二次确认");
    const user = data.users.find((item) => item.id === cancelTestAccountMatch[1]);
    if (!user?.testProfile) return jsonError(404, "测试账号不存在");
    const disabled = await updateAuthUserAdmin({ actorId: actor.id, actorName: actor.username, userId: user.id, status: "disabled" });
    if (disabled.status !== 200) return disabled;
    const cancelledAt = nowIso();
    user.credits = 0;
    user.status = "cancelled";
    user.name = "已注销测试账号";
    user.email = `cancelled-${user.id}@invalid.local`;
    user.account = user.email;
    user.testProfile.reservedCredits = 0;
    user.testProfile.cancelledAt = cancelledAt;
    user.testProfile.cancelledBy = actor.id;
    appendAuditLog(data, actor, { action: "注销测试账号", target: user.id, after: { status: user.status, cancelledAt } });
    await saveAdminData(data);
    return { status: 200, body: { ...fullPayload(data), user } };
  }

  const userRoleMatch = route.match(/^users\/([^/]+)\/role$/);
  if (method === "POST" && userRoleMatch) {
    const userId = userRoleMatch[1];
    const role = typeof body.role === "string" ? body.role : "";
    const result = await updateAuthUserAdmin({
      actorId: actor.id,
      actorName: actor.username,
      userId,
      role: role as "viewer" | "support" | "finance" | "admin" | "super_admin",
    });
    if (result.status !== 200) return result;
    const updatedUser = result.body.user;
    const localUser = data.users.find((item) => item.id === userId);
    if (localUser) {
      localUser.role = updatedUser.role;
      localUser.plan = mapRoleToPlan(updatedUser.role);
    }
    await saveAdminData(data);
    return { status: 200, body: fullPayload(data) };
  }

  const userStatusMatch = route.match(/^users\/([^/]+)\/status$/);
  if (method === "POST" && userStatusMatch) {
    const userId = userStatusMatch[1];
    const status = typeof body.status === "string" ? body.status : "";
    const authStatus = status === "blocked" ? "disabled" : "active";
    const result = await updateAuthUserAdmin({
      actorId: actor.id,
      actorName: actor.username,
      userId,
      status: authStatus,
    });
    if (result.status !== 200) return result;
    const localUser = data.users.find((item) => item.id === userId);
    if (localUser) {
      localUser.status = status === "blocked" ? "blocked" : status === "watch" ? "watch" : "normal";
    }
    appendAuditLog(data, actor, {
      action: "更新用户状态",
      target: userId,
      after: { status: localUser?.status },
    });
    await saveAdminData(data);
    return { status: 200, body: fullPayload(data) };
  }

  const userModelAccessMatch = route.match(/^users\/([^/]+)\/model-access$/);
  if (method === "POST" && userModelAccessMatch) {
    const denied = requireSuperAdmin(actor);
    if (denied) return denied;
    if (!Array.isArray(body.allowedAiModels) || !body.allowedAiModels.every((model) => typeof model === "string")) {
      return jsonError(400, "模型权限必须是模型标识数组");
    }
    const result = await updateAuthUserAdmin({
      actorId: actor.id,
      actorName: actor.username,
      userId: userModelAccessMatch[1],
      allowedAiModels: body.allowedAiModels,
    });
    if (result.status !== 200) return result;
    const localUser = data.users.find((user) => user.id === userModelAccessMatch[1]);
    if (localUser) localUser.allowedAiModels = result.body.user.allowedAiModels;
    appendAuditLog(data, actor, {
      action: "更新用户模型权限",
      target: userModelAccessMatch[1],
      after: { allowedAiModels: result.body.user.allowedAiModels },
    });
    await saveAdminData(data);
    return {
      status: 200,
      body: { user: { ...(localUser || {}), ...result.body.user } },
    };
  }

  const orderNoteMatch = route.match(/^orders\/([^/]+)\/notes$/);
  if (method === "POST" && orderNoteMatch) {
    const order = data.orders.find((item) => item.id === orderNoteMatch[1]);
    if (!order) return jsonError(404, "订单不存在");
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!content) return jsonError(400, "处理备注不能为空");
    const existingNote = order.notes?.[0];
    const note: OrderNote = existingNote
      ? {
        ...existingNote,
        actorId: actor.id,
        actorName: actor.username,
        content,
        createdAt: nowIso(),
      }
      : {
        id: `note_${Date.now().toString(36)}`,
        actorId: actor.id,
        actorName: actor.username,
        content,
        createdAt: nowIso(),
      };
    order.notes = [note];
    appendAuditLog(data, actor, {
      action: existingNote ? "覆盖订单处理备注" : "新增订单处理备注",
      target: order.id,
      reason: content,
    });
    await saveAdminData(data);
    return { status: 200, body: buildOrderDetail(data, order.id) };
  }

  if (method === "DELETE" && orderNoteMatch) {
    const order = data.orders.find((item) => item.id === orderNoteMatch[1]);
    if (!order) return jsonError(404, "订单不存在");
    if (!order.notes?.length) return jsonError(404, "订单备注不存在");
    order.notes = [];
    appendAuditLog(data, actor, {
      action: "删除订单处理备注",
      target: order.id,
    });
    await saveAdminData(data);
    return { status: 200, body: buildOrderDetail(data, order.id) };
  }

  const orderReissueMatch = route.match(/^orders\/([^/]+)\/reissue$/);
  if (method === "POST" && orderReissueMatch) {
    const order = data.orders.find((item) => item.id === orderReissueMatch[1]);
    if (!order) return jsonError(404, "订单不存在");
    if (!hasConfirmation(body, "CONFIRM_REISSUE_ORDER")) return jsonError(409, "人工补单需要二次确认");
    const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "后台人工补单";
    const before = { status: order.status, issuedCredits: order.issuedCredits, reconciliation: order.reconciliation };
    const paid = await markBillingOrderPaid({ orderId: order.id, actorName: `${actor.username} / 人工补单` });
    if (paid.status !== 200) return paid;
    const refreshed = await loadAdminData();
    const updatedOrder = refreshed.orders.find((item) => item.id === order.id);
    if (updatedOrder) {
      const paymentEvent: PaymentEvent = {
        id: `payevt_${Date.now().toString(36)}`,
        type: "manual_reissue",
        status: "success",
        amount: updatedOrder.amount,
        message: reason,
        createdAt: nowIso(),
      };
      updatedOrder.paymentEvents = [
        paymentEvent,
        ...(updatedOrder.paymentEvents || []),
      ].slice(0, 50);
      updatedOrder.event = "后台人工补单并入账";
      appendAuditLog(refreshed, actor, {
        action: "人工补单并入账",
        target: updatedOrder.id,
        reason,
        before,
        after: { status: updatedOrder.status, issuedCredits: updatedOrder.issuedCredits, reconciliation: updatedOrder.reconciliation },
      });
      await saveAdminData(refreshed);
      return { status: 200, body: buildOrderDetail(refreshed, updatedOrder.id) };
    }
    return jsonError(404, "订单不存在");
  }

  const orderRefundMatch = route.match(/^orders\/([^/]+)\/refund$/);
  if (method === "POST" && orderRefundMatch) {
    const order = data.orders.find((item) => item.id === orderRefundMatch[1]);
    if (!order) return jsonError(404, "订单不存在");
    if (!hasConfirmation(body, "CONFIRM_REFUND_ORDER")) return jsonError(409, "退款处理需要二次确认");
    if (order.status !== "paid") return jsonError(409, "只有已支付订单可以标记退款");
    const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "后台人工退款";
    const user = data.users.find((item) => item.id === order.userId);
    if (!user) return jsonError(404, "订单关联用户不存在");
    const before = { status: order.status, credits: user.credits, issuedCredits: order.issuedCredits };
    /**
     * 邀请奖励扣回（2026-09-13 按用户决策接入）。
     *
     * ## 为什么要单独一段，而不是复用上面订单/首充那套
     *
     * 1. **奖励发给了两个人**（邀请人 + 被邀请人），而退款订单只属于其中一个。
     *    订单积分与首充赠送都只动 order.userId 这一个人，那套代码没有"另一个人"的概念。
     * 2. **两份批次的 source 完全相同**（`rule/invite/<inviteeId>`，见 :4370 / :4380），
     *    区分靠的是 grantCredits 的幂等键，批次上留的是业务 source。
     *    所以必须按 **userId + source** 定位，用现成的 deductCreditBatchesBySource
     *    会把两人的批次混在一起，从先创建的那个人身上扣掉双份。
     * 3. **扣到零即止**：用户可能已经把奖励花掉了。用户明确要求不扣成负数，
     *    实际扣减额由 deductCreditBatchesByUserSource 返回，差额记短缺。
     *
     * ## 判定"这一单该不该触发回收"
     *
     * 奖励发放时没有记录触发它的订单号（StoredUser 里只有 hasPaid / invitedBy），
     * 因此无法直接反查。这里用**存在性**判定：只要该用户名下还有
     * `rule/invite/<userId>` 的奖励批次，就说明这条邀请关系已经发过奖。
     * 配合下面 revokeFirstPaymentForInvite 复位 hasPaid，一条邀请一生只发一次，
     * 也就只会被回收一次 —— 幂等键保证了不会有第二份等着被扣。
     */
    const inviteRewardSource = `${INVITE_SOURCE_PREFIX}/${user.id}`;
    const inviteeRewardRemaining = getRemainingCreditBatchBalanceByUserSource(data, user.id, inviteRewardSource);
    const inviterBatch = (data.creditBatches || []).find(
      (batch) => batch.source === inviteRewardSource && batch.userId !== user.id
    );
    const inviterRewardRemaining = inviterBatch
      ? getRemainingCreditBatchBalanceByUserSource(data, inviterBatch.userId, inviteRewardSource)
      : 0;
    const bonusSource = firstRechargeBonusSource(order.id);
    const bonusCreditsRemaining = getRemainingCreditBatchBalanceBySource(data, bonusSource);
    const orderCreditsToDeduct = Math.min(user.credits, order.issuedCredits);
    const bonusCreditsToDeduct = Math.min(Math.max(0, user.credits - orderCreditsToDeduct), bonusCreditsRemaining);
    const creditsToDeduct = orderCreditsToDeduct + bonusCreditsToDeduct;
    const clawbackShortfall = Math.max(0, order.issuedCredits + bonusCreditsRemaining - creditsToDeduct);
    const refundedAt = nowIso();
    order.status = "refunded";
    order.reconciliation = "matched";
    order.event = "后台标记退款";
    order.refundAmount = (order.refundAmount || 0) + order.amount;
    order.refundedCredits = (order.refundedCredits || 0) + creditsToDeduct;
    const refundFlow: RefundFlowNode[] = [
      {
        id: "request",
        label: "后台发起退款",
        status: "done",
        detail: `${actor.username} 已确认退款原因：${reason}`,
        createdAt: refundedAt,
      },
      {
        id: "credit_clawback",
        label: "平台积分扣回",
        status: clawbackShortfall > 0 ? "failed" : "done",
        detail: creditsToDeduct > 0
          ? `已从用户余额扣回 ${creditsToDeduct} 积分（含首充赠送扣回 ${bonusCreditsToDeduct} 积分）`
          : "用户可用余额不足，未扣回积分，需人工复核",
        createdAt: refundedAt,
      },
      {
        id: "provider_submit",
        label: "提交支付渠道退款",
        status: "current",
        detail: "等待接入微信/支付宝/威富通真实退款接口后提交渠道退款",
        createdAt: refundedAt,
      },
      {
        id: "provider_processing",
        label: "渠道退款处理中",
        status: "pending",
        detail: "等待第三方支付渠道返回处理状态",
      },
      {
        id: "refund_completed",
        label: "用户资金到账",
        status: "pending",
        detail: "等待渠道确认退款成功并记录到账时间",
      },
    ];
    const refundEvent: RefundEvent = {
      id: `refund_${Date.now().toString(36)}`,
      amount: order.amount,
      creditsDeducted: creditsToDeduct,
      reason,
      status: "submitted",
      currentStep: "提交支付渠道退款",
      flow: refundFlow,
      actorId: actor.id,
      actorName: actor.username,
      createdAt: refundedAt,
    };
    order.refundEvents = [
      refundEvent,
      ...(order.refundEvents || []),
    ].slice(0, 50);
    /**
     * ⚠️ 退款必须**同时终止后续期数的发放**，否则 issueDueMembershipCredits()
     * 会在下个月继续给已退款的订阅发积分 —— 用户拿回了钱还在持续收积分。
     * 置为 totalPeriods 而不是删除整个 membership，是为了保留发放历史供对账。
     */
    if (user.membership?.orderId === order.id) {
      user.membership.issuedPeriods = user.membership.totalPeriods;
    }
    if (creditsToDeduct > 0) {
      user.credits = Math.max(0, user.credits - creditsToDeduct);
      deductCreditBatchesBySource(data, order.id, orderCreditsToDeduct, refundedAt);
      deductCreditBatchesBySource(data, bonusSource, bonusCreditsToDeduct, refundedAt);
      const refundEntries: CreditLedgerEntry[] = [];
      if (orderCreditsToDeduct > 0) {
        refundEntries.push({
          id: `cr_${Date.now().toString(36)}`,
          userId: user.id,
          user: user.name,
          type: "退款扣回",
          delta: -orderCreditsToDeduct,
          reason,
          source: order.id,
          operator: actor.username,
          createdAt: refundedAt,
        });
      }
      if (bonusCreditsToDeduct > 0) {
        refundEntries.push({
          id: `cr_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
          userId: user.id,
          user: user.name,
          type: "首充赠送扣回",
          delta: -bonusCreditsToDeduct,
          reason,
          source: bonusSource,
          operator: actor.username,
          createdAt: refundedAt,
        });
      }
      data.credits = [...refundEntries, ...data.credits].slice(0, 500);
    }
    /**
     * ⚠️ 邀请奖励扣回放在 `if (creditsToDeduct > 0)` **之外**。
     * 那个条件说的是"订单本身有积分可扣"，而邀请奖励是独立的一笔：
     * 用户完全可能把订单积分花光（订单侧扣不到）却还留着奖励积分，
     * 放进去会让这种情况下的奖励一分都收不回来。
     */
    // 按批次上记录的**实际发放额**扣回，而不是当前配置（后台可能已改过额度）。
    const inviteeGranted = getGrantedCreditsByUserSource(data, user.id, inviteRewardSource);
    const inviterGranted = inviterBatch
      ? getGrantedCreditsByUserSource(data, inviterBatch.userId, inviteRewardSource)
      : 0;
    const inviteeClawback = resolveInviteClawbackAmount(inviteeGranted, inviteeRewardRemaining);
    const inviterClawback = inviterBatch
      ? resolveInviteClawbackAmount(inviterGranted, inviterRewardRemaining)
      : 0;
    if (inviteeClawback > 0 || inviterClawback > 0) {
      const inviteEntries: CreditLedgerEntry[] = [];
      if (inviteeClawback > 0) {
        const deducted = deductCreditBatchesByUserSource(
          data,
          user.id,
          inviteRewardSource,
          inviteeClawback,
          refundedAt
        );
        user.credits = Math.max(0, user.credits - deducted);
        inviteEntries.push({
          id: `cr_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
          userId: user.id,
          user: user.name,
          type: "邀请奖励扣回",
          delta: -deducted,
          reason,
          source: inviteRewardSource,
          operator: actor.username,
          createdAt: refundedAt,
        });
      }
      if (inviterClawback > 0 && inviterBatch) {
        // 邀请人是另一个账号，必须单独取他的 billing 记录来调整余额，
        // 不能复用上面的 user（那是被邀请人）。
        const inviterUser = data.users.find((item) => item.id === inviterBatch.userId);
        const deducted = deductCreditBatchesByUserSource(
          data,
          inviterBatch.userId,
          inviteRewardSource,
          inviterClawback,
          refundedAt
        );
        if (inviterUser) {
          inviterUser.credits = Math.max(0, inviterUser.credits - deducted);
        }
        inviteEntries.push({
          id: `cr_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
          userId: inviterBatch.userId,
          user: inviterUser?.name || inviterBatch.user,
          type: "邀请奖励扣回",
          delta: -deducted,
          reason: `${reason}（被邀请人 ${user.name} 的订单已退款）`,
          source: inviteRewardSource,
          operator: actor.username,
          createdAt: refundedAt,
        });
      }
      data.credits = [...inviteEntries, ...data.credits].slice(0, 500);
    }
    /*
     * 复位 hasPaid：释放邀请人被这条已撤销的邀请长期占用的配额。
     * 失败不能阻断退款主流程 —— 退款是资金动作，跨库写失败只记风控事件。
     */
    let inviteRevokeNote: string | undefined;
    if (inviteeRewardRemaining > 0 || inviterRewardRemaining > 0 || inviterBatch) {
      try {
        await revokeFirstPaymentForInvite(user.id);
      } catch (error) {
        inviteRevokeNote = `邀请付费标记复位失败：${error instanceof Error ? error.message : String(error)}`;
      }
    }
    /*
     * 邀请渠道退款率风控。
     *
     * 统计口径刻意用 **creditBatches** 而不是 auth 库的 invitedBy：
     *   - 分母 = 该邀请人名下所有 `rule/invite/*` 批次数 = 他实际拿到过几次奖励；
     *   - 分子 = 其中已被扣回（status === "refunded"）的条数。
     * 这样两边都来自同一张表，不会因为跨库状态不同步而算出 >1 的比率。
     */
    if (inviterBatch) {
      const inviterRewardBatches = (data.creditBatches || []).filter(
        (batch) => batch.userId === inviterBatch.userId && batch.source.startsWith(`${INVITE_SOURCE_PREFIX}/`)
      );
      const refundedCount = inviterRewardBatches.filter((batch) => batch.status === "refunded").length;
      const verdict = evaluateInviteRefundRate({
        rewardedInvites: inviterRewardBatches.length,
        refundedInvites: refundedCount,
      }, resolveInviteRewardConfig(data.inviteRewardConfig));
      if (verdict.abnormal) {
        /*
         * 命中即自动封禁邀请人（用户决策 09-13，此前是只告警）。
         *
         * ## 为什么封禁失败绝不能让异常冒泡
         *
         * 退款是资金动作。走到这里时订单状态、积分扣减、流水、邀请奖励扣回
         * **都已经改在 data 对象上了，但还没 saveAdminData**。
         * 封禁是跨库写（auth 库），一旦异常冒泡整个退款请求 500，
         * 前面那些改动全部丢失，运营看到的是「退款失败」从而重试 ——
         * 而订单此刻仍是 paid，重试会完整再走一遍退款。
         * 所以这里必须吞异常、降级成风控事件，让退款本身照常落库。
         *
         * ## 为什么必须区分「封禁成功」和「封禁被拒」
         *
         * updateAuthUserAdmin 有三道内置拒绝（最后一个 super_admin、
         * 自己停用自己、非 super_admin 动 super_admin），它们**返回非 200
         * 而不是抛错**。不看返回码就写「已封禁」，等于给运营一条谎报事件：
         * 以为止损了，实际那个账号还在刷。两种结果必须写成不同 title。
         *
         * ## 解封出口（改这段前必读）
         *
         * 后台用户列表「恢复账号」按钮（AdminPrototypePage.tsx:1798）
         * → POST users/:id/status {status:"normal"} → 本文件 users/:id/status 分支，
         * 把 auth 侧置回 active、admin 侧置回 normal。
         * ⚠️ 自动封禁必须**同步写 admin 侧 status**，否则后台列表仍显示「正常」、
         * 那个按钮会渲染成「停用账号」，运营根本点不到解封 —— 等于单向门。
         */
        let banOutcome: "banned" | "rejected" | "failed" = "failed";
        let banNote = "";
        try {
          const banned = await updateAuthUserAdmin({
            actorId: actor.id,
            actorName: actor.username,
            userId: inviterBatch.userId,
            status: "disabled",
          });
          if (banned.status === 200) {
            banOutcome = "banned";
            const inviterAccount = data.users.find((item) => item.id === inviterBatch.userId);
            if (inviterAccount) {
              inviterAccount.status = "blocked";
            }
          } else {
            banOutcome = "rejected";
            banNote = (banned.body as { error?: string })?.error || `状态码 ${banned.status}`;
          }
        } catch (error) {
          banOutcome = "failed";
          banNote = error instanceof Error ? error.message : String(error);
        }
        const banSuffix =
          banOutcome === "banned"
            ? "已自动封禁该账号，如需解除请在后台用户列表点「恢复账号」。"
            : banOutcome === "rejected"
              ? `自动封禁被拒绝（${banNote}），请人工处置。`
              : `自动封禁失败（${banNote}），请人工处置。`;
        data.riskEvents = [
          {
            id: `risk_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
            title: banOutcome === "banned" ? "邀请渠道退款率异常（已自动封禁）" : "邀请渠道退款率异常（封禁未生效）",
            detail: `邀请人 ${inviterBatch.user}（${inviterBatch.userId}）已获奖励 ${inviterRewardBatches.length} 次，其中 ${refundedCount} 次因退款被扣回，退款率 ${(verdict.rate * 100).toFixed(0)}%，达到 ${(resolveInviteRewardConfig(data.inviteRewardConfig).refundRateAlertThreshold * 100).toFixed(0)}% 阈值。${banSuffix}`,
            status: "open",
            severity: "high",
            target: inviterBatch.userId,
            createdAt: refundedAt,
          } as RiskEvent,
          ...data.riskEvents,
        ].slice(0, 500);
        appendAuditLog(data, actor, {
          action: banOutcome === "banned" ? "邀请退款率异常自动封禁" : "邀请退款率异常封禁未生效",
          target: inviterBatch.userId,
          reason: `退款率 ${(verdict.rate * 100).toFixed(0)}% 达到阈值（${refundedCount}/${inviterRewardBatches.length}）`,
          after: { status: banOutcome === "banned" ? "blocked" : "unchanged", note: banNote || undefined },
        });
      }
    }
    const inviteClawbackShortfall =
      Math.max(0, inviteeGranted - inviteeClawback) +
      (inviterBatch ? Math.max(0, inviterGranted - inviterClawback) : 0);
    if (inviteRevokeNote || (inviteClawbackShortfall > 0 && (inviteeClawback > 0 || inviterClawback > 0))) {
      data.riskEvents = [
        {
          id: `risk_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
          title: inviteRevokeNote ? "邀请付费标记复位失败" : "邀请奖励扣回短缺",
          detail: inviteRevokeNote
            || `${order.id} 退款应扣回邀请奖励 ${inviteeGranted + inviterGranted} 积分，实际扣回 ${inviteeClawback + inviterClawback} 积分，短缺 ${inviteClawbackShortfall} 积分（奖励已被消费，按规则不扣成负数）。`,
          status: "open",
          severity: "medium",
          target: order.id,
          createdAt: refundedAt,
        } as RiskEvent,
        ...data.riskEvents,
      ].slice(0, 500);
    }
    if (clawbackShortfall > 0) {
      const refundShortfallRiskEvent: RiskEvent = {
        id: `risk_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
        title: "退款积分扣回短缺",
        detail: `${order.id} 退款应扣回 ${order.issuedCredits + bonusCreditsRemaining} 积分，实际扣回 ${creditsToDeduct} 积分，短缺 ${clawbackShortfall} 积分。`,
        status: "open",
        severity: "medium",
        target: order.id,
        createdAt: refundedAt,
      };
      data.riskEvents = [
        refundShortfallRiskEvent,
        ...data.riskEvents,
      ].slice(0, 500);
    }
    appendAuditLog(data, actor, {
      action: "订单退款处理",
      target: order.id,
      reason,
      before,
      after: { status: order.status, credits: user.credits, refundAmount: order.refundAmount, refundedCredits: order.refundedCredits },
    });
    await saveAdminData(data);
    return { status: 200, body: buildOrderDetail(data, order.id) };
  }

  if (method === "POST" && route === "credits/adjust") {
    const userId = typeof body.userId === "string" ? body.userId : "";
    const delta = Number(body.delta);
    const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "后台人工积分调整";
    const user = data.users.find((item) => item.id === userId);
    if (!user) return jsonError(404, "用户不存在");
    if (!Number.isFinite(delta) || delta === 0) return jsonError(400, "调整积分必须是非零数字");
    // ⚠️ 这道闸门只有在前端「不替操作员自动确认」时才有意义。
    // 详见 shared/admin-risk-policy.ts 的铁律说明。
    if (isHighRiskCreditAdjustment(delta) && body.confirmHighRisk !== true) {
      return jsonError(409, "大额积分调整需要二次确认");
    }

    const before = { credits: user.credits };
    const adjustedAt = nowIso();
    user.credits = Math.max(0, user.credits + delta);
    const entry: CreditLedgerEntry = {
      id: `cr_${Date.now()}`,
      userId: user.id,
      user: user.name,
      type: delta > 0 ? "人工补偿" : "人工扣减",
      delta,
      reason,
      source: "admin/manual-adjustment",
      operator: actor.username,
      createdAt: adjustedAt,
    };
    data.credits = [entry, ...data.credits].slice(0, 500);
    if (delta > 0) {
      createCreditBatch(data, {
        user,
        kind: "gift",
        amount: delta,
        source: "admin/manual-adjustment",
        reason,
        operator: actor.username,
        createdAt: adjustedAt,
        expiresAt: addDaysIso(adjustedAt, 30),
      });
    }
    createCreditGiftNotification(data, user, entry, delta);
    appendAuditLog(data, actor, {
      action: delta > 0 ? "人工增加积分" : "人工扣减积分",
      target: user.id,
      reason,
      before,
      after: { credits: user.credits, delta },
    });
    if (isHighRiskCreditAdjustment(delta)) {
      const riskEvent: RiskEvent = {
        id: `risk_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
        title: "管理员大额人工调整",
        detail: `${actor.username} 对 ${user.name} 调整 ${delta.toLocaleString("zh-CN")} 积分，需复核原因：${reason}`,
        status: "open",
        severity: Math.abs(delta) >= ADMIN_CRITICAL_RISK_CREDIT_THRESHOLD ? "high" : "medium",
        target: user.id,
        createdAt: adjustedAt,
      };
      data.riskEvents = [riskEvent, ...data.riskEvents].slice(0, 500);
      data.alerts = [{
        id: `al_${Date.now()}`,
        category: "积分",
        title: "管理员大额人工调整",
        detail: `${actor.username} 对 ${user.name} 调整 ${delta.toLocaleString("zh-CN")} 积分，需复核原因：${reason}`,
        severity: "warning",
        time: formatAbsoluteSecondTime(adjustedAt) || adjustedAt,
        owner: "Risk",
        unread: true,
        linkedSection: "audit",
      }, ...data.alerts];
    }
    await saveAdminData(data);
    return { status: 200, body: fullPayload(data) };
  }

  /**
   * 批量赠送积分。
   *
   * 与 credits/adjust 的区别：
   * - adjust 是「人工补偿/扣减」，单人、可正可负、语义是修正账目
   * - gift 是「运营赠送」，可批量、只增不减、语义是发放权益
   * 两者都会产生 kind=gift 批次，但来源与审计动作不同，报表要能分开统计。
   */
  if (method === "POST" && route === "credits/gift") {
    const rawUserIds = Array.isArray(body.userIds) ? body.userIds : [];
    const userIds = rawUserIds.filter((id): id is string => typeof id === "string" && Boolean(id));
    const amount = Number(body.amount);
    const reason = typeof body.reason === "string" && body.reason.trim()
      ? body.reason.trim()
      : "";
    const expiryDays = body.expiryDays === undefined
      ? DEFAULT_GIFT_EXPIRY_DAYS
      : Number(body.expiryDays);

    if (userIds.length === 0) return jsonError(400, "请至少选择一个赠送对象");
    if (!Number.isFinite(amount) || amount <= 0) return jsonError(400, "赠送积分必须是正数");
    if (!reason) return jsonError(400, "请填写赠送理由，便于审计追溯");
    if (!Number.isFinite(expiryDays) || expiryDays <= 0) {
      return jsonError(400, "有效期天数必须是正数");
    }
    // 批量大额需要二次确认，口径与 credits/adjust 对齐。
    if (isHighRiskCreditGift(amount, userIds.length) && body.confirmHighRisk !== true) {
      return jsonError(409, "大额批量赠送需要二次确认");
    }

    const grantedAt = nowIso();
    // 批次号：同一次批量操作共用，便于按批撤销与对账。
    const giftBatchNo = `gift_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
    const succeeded: Array<{ userId: string; user: string; ledgerId: string }> = [];
    const failed: Array<{ userId: string; user: string; error: string }> = [];

    for (const userId of userIds) {
      const user = data.users.find((item) => item.id === userId);
      if (!user) {
        failed.push({ userId, user: userId, error: "用户不存在" });
        continue;
      }
      const result = grantCredits(data, {
        user,
        amount,
        reason,
        source: `admin/gift/${giftBatchNo}`,
        operator: actor.username,
        createdAt: grantedAt,
        expiryDays,
        // 幂等键带上批次号与用户，重放整批不会重复入账。
        idempotencyKey: `${giftBatchNo}:${user.id}`,
      });
      if (result.success) {
        succeeded.push({ userId: user.id, user: user.name, ledgerId: result.ledgerId });
      } else {
        failed.push({ userId: user.id, user: user.name, error: result.error });
      }
    }

    // 全部失败时不留审计噪音，直接回错误。
    if (succeeded.length === 0) {
      return jsonError(400, failed[0]?.error || "赠送失败");
    }

    appendAuditLog(data, actor, {
      action: "批量赠送积分",
      target: giftBatchNo,
      reason,
      after: {
        amountPerUser: amount,
        expiryDays,
        succeeded: succeeded.length,
        failed: failed.length,
        totalCredits: amount * succeeded.length,
      },
    });

    await saveAdminData(data);

    // ⚠️ CRITICAL: 同步所有成功赠送的用户余额到 auth-users
    for (const { userId } of succeeded) {
      const user = data.users.find((u) => u.id === userId);
      if (user) {
        await syncUserCreditsToAuthStore(userId, user.credits);
      }
    }

    return {
      status: 200,
      body: {
        ...fullPayload(data),
        giftResult: { giftBatchNo, amount, expiryDays, succeeded, failed },
      },
    };
  }

  const feedbackMatch = route.match(/^feedback\/([^/]+)\/status$/);
  if (method === "POST" && feedbackMatch) {
    const id = feedbackMatch[1];
    const nextStatus = body.status;
    if (!["new", "processing", "waiting_user", "resolved", "closed"].includes(String(nextStatus))) {
      return jsonError(400, "反馈状态不合法");
    }
    const item = data.feedback.find((feedback) => feedback.id === id);
    if (!item) return jsonError(404, "反馈不存在");
    const before = { status: item.status };
    item.status = nextStatus as FeedbackStatus;
    item.updatedAt = nowIso();
    appendAuditLog(data, actor, {
      action: "更新反馈工单状态",
      target: id,
      reason: typeof body.reason === "string" ? body.reason : undefined,
      before,
      after: { status: item.status },
    });
    await saveAdminData(data);
    return { status: 200, body: fullPayload(data) };
  }

  const alertMatch = route.match(/^alerts\/([^/]+)\/read$/);
  if (method === "POST" && alertMatch) {
    const id = alertMatch[1];
    const item = data.alerts.find((alert) => alert.id === id);
    if (!item) return jsonError(404, "消息不存在");
    item.unread = false;
    appendAuditLog(data, actor, { action: "标记告警已处理", target: id });
    await saveAdminData(data);
    return { status: 200, body: fullPayload(data) };
  }

  const riskEventMatch = route.match(/^risk-events\/([^/]+)\/status$/);
  if (method === "POST" && riskEventMatch) {
    const item = data.riskEvents.find((riskEvent) => riskEvent.id === riskEventMatch[1]);
    if (!item) return jsonError(404, "风险事件不存在");
    const nextStatus = typeof body.status === "string" ? body.status : "";
    if (nextStatus !== "reviewing" && nextStatus !== "mitigated") {
      return jsonError(400, "风险状态仅支持处理中或已缓解");
    }
    const handledAt = nowIso();
    const reason = typeof body.reason === "string" && body.reason.trim()
      ? body.reason.trim()
      : nextStatus === "mitigated" ? "已缓解" : "正在处理";
    const before = { status: item.status, resolution: item.resolution };
    item.status = nextStatus;
    item.handledBy = actor.username;
    item.handledAt = handledAt;
    item.notificationReadAt = handledAt;
    item.resolution = reason;
    appendAuditLog(data, actor, {
      action: nextStatus === "reviewing" ? "开始处理风控事件" : "关闭风控事件",
      target: item.id,
      reason,
      before,
      after: { status: item.status, handledBy: item.handledBy, handledAt: item.handledAt, resolution: item.resolution },
    });
    await saveAdminData(data);
    return { status: 200, body: fullPayload(data) };
  }

  const notificationReadMatch = route.match(/^notifications\/(order|alert|feedback|risk)\/([^/]+)\/read$/);
  if (method === "POST" && notificationReadMatch) {
    const [, source, id] = notificationReadMatch;
    const readAt = nowIso();
    const item = source === "order"
      ? data.orders.find((order) => order.id === id)
      : source === "alert"
        ? data.alerts.find((alert) => alert.id === id)
        : source === "feedback"
          ? data.feedback.find((feedback) => feedback.id === id)
          : data.riskEvents.find((riskEvent) => riskEvent.id === id);
    if (!item) return jsonError(404, "消息不存在");
    if ("unread" in item) item.unread = false;
    if (source !== "alert") {
      (item as PaymentOrder | FeedbackTicket | RiskEvent).notificationReadAt = readAt;
    }
    await saveAdminData(data);
    return { status: 200, body: fullPayload(data) };
  }

  const notificationDismissMatch = route.match(/^notifications\/(order|alert|feedback|risk)\/([^/]+)\/dismiss$/);
  if (method === "POST" && notificationDismissMatch) {
    const [, source, id] = notificationDismissMatch;
    const dismissedAt = nowIso();
    const item = source === "order"
      ? data.orders.find((order) => order.id === id)
      : source === "alert"
        ? data.alerts.find((alert) => alert.id === id)
        : source === "feedback"
          ? data.feedback.find((feedback) => feedback.id === id)
          : data.riskEvents.find((riskEvent) => riskEvent.id === id);
    if (!item) return jsonError(404, "消息不存在");
    item.notificationDismissedAt = dismissedAt;
    if ("unread" in item) item.unread = false;
    if (source !== "alert") {
      (item as PaymentOrder | FeedbackTicket | RiskEvent).notificationReadAt = dismissedAt;
    }
    appendAuditLog(data, actor, { action: "解除紧急消息警报", target: `${source}:${id}` });
    await saveAdminData(data);
    return { status: 200, body: fullPayload(data) };
  }
  if (method === "POST" && route === "alerts/read-all") {
    const readAt = nowIso();
    data.alerts = data.alerts.map((alert) => ({ ...alert, unread: false }));
    data.orders = data.orders.map((order) => ({ ...order, notificationReadAt: readAt }));
    data.feedback = data.feedback.map((feedback) => ({ ...feedback, notificationReadAt: readAt }));
    data.riskEvents = data.riskEvents.map((riskEvent) => ({ ...riskEvent, notificationReadAt: readAt }));
    appendAuditLog(data, actor, { action: "全部标记消息已读", target: "notifications" });
    await saveAdminData(data);
    return { status: 200, body: fullPayload(data) };
  }

  if (method === "POST" && route === "ai-billing-policies/save") {
    // AI 价格是 shared/ai-credit-policy.ts 的代码事实源，不接受后台覆盖。
    // 保留旧路由仅为给旧客户端明确失败，不让“保存成功但实际不生效”继续存在。
    return jsonError(409, "AI 价格与成本由共享计价事实源管理，后台仅支持只读查看");
  }

  if (method === "GET" && route === "invites") {
    const relations = await listInviteRelationsForAdmin();
    return { status: 200, body: buildInviteRelationsReport(data, relations) };
  }

  if (method === "POST" && route === "invite-reward-config/save") {
    /**
     * 邀请奖励配置保存。校验三道：二次确认 → 经济性硬约束 → 审计留痕。
     * 经济性约束与 invite-reward-economics.test.ts 同源（validateInviteRewardConfig），
     * 测试只能守代码常量，库里的值只能靠这里守。
     */
    if (!hasConfirmation(body, "CONFIRM_INVITE_REWARD_CONFIG")) {
      return jsonError(409, "更新邀请奖励配置需要二次确认");
    }
    const before = resolveInviteRewardConfig(data.inviteRewardConfig);
    const next: StoredInviteRewardConfig = {
      ...before,
      // 保存时对齐代码当前版本，理由同 signup-initial-credits/save。
      configVersion: INVITE_REWARD_CONFIG.configVersion,
    };
    for (const key of INVITE_REWARD_EDITABLE_KEYS) {
      if (body[key] === undefined || body[key] === "") continue;
      next[key] = Number(body[key]);
    }
    const errors = validateInviteRewardConfig(next);
    if (errors.length > 0) {
      return jsonError(400, `邀请奖励配置不合规：${errors.join("；")}`);
    }
    data.inviteRewardConfig = next;
    appendAuditLog(data, actor, {
      action: "更新邀请奖励配置",
      target: "invite-reward-config",
      before,
      after: next,
    });
    await saveAdminData(data);
    return { status: 200, body: fullPayload(data) };
  }

  if (method === "POST" && route === "signup-initial-credits/save") {
    /**
     * 注册初始额度配置保存。
     *
     * ⚠️ 这是全站**唯一**一个「后台改了能真正落库生效」的配置，
     * 而它控制的又恰好是「谁来注册就给谁发钱」，所以校验比别处严：
     *   1. 二次确认  —— 防误点
     *   2. 硬上限    —— 防多打一个 0（350 → 3500 就是十倍提款机）
     *   3. 审计日志记录 before/after —— 出事能查是谁改的、从多少改到多少
     */
    if (!hasConfirmation(body, "CONFIRM_SIGNUP_INITIAL_CREDITS")) {
      return jsonError(409, "更新注册初始额度需要二次确认");
    }

    const before = data.signupInitialCredits;
    const credits = Number(body.credits);
    const expiryDays = Number(body.expiryDays);

    if (!Number.isFinite(credits) || credits < 0) {
      return jsonError(400, "初始额度必须是非负数字");
    }
    if (credits > SIGNUP_INITIAL_CREDITS_LIMITS.maxCredits) {
      return jsonError(
        400,
        `初始额度不得超过 ${SIGNUP_INITIAL_CREDITS_LIMITS.maxCredits} 积分。注册链路没有手机号验证，额度越高越接近提款机；确需调高请先补注册门槛并修改代码上限。`,
      );
    }
    if (!Number.isFinite(expiryDays) || expiryDays < 1) {
      return jsonError(400, "有效期至少为 1 天");
    }
    if (expiryDays > SIGNUP_INITIAL_CREDITS_LIMITS.maxExpiryDays) {
      return jsonError(
        400,
        `有效期不得超过 ${SIGNUP_INITIAL_CREDITS_LIMITS.maxExpiryDays} 天，否则失去「限时体验」的紧迫感。`,
      );
    }

    const rawActiveUntil = typeof body.activeUntil === "string" ? body.activeUntil.trim() : "";
    if (rawActiveUntil && !/^\d{4}-\d{2}-\d{2}$/.test(rawActiveUntil)) {
      return jsonError(400, "活动截止日期格式应为 YYYY-MM-DD，留空表示永久发放");
    }

    data.signupInitialCredits = {
      enabled: body.enabled !== false,
      credits,
      expiryDays,
      activeUntil: rawActiveUntil || undefined,
      /**
       * 保存时对齐**代码当前版本**，而不是沿用库里的旧版本号。
       * 否则后台存一次之后版本号永远停在旧值，
       * 下次代码升级版本时这份后台配置会被静默丢弃。
       */
      configVersion: SIGNUP_INITIAL_CREDITS.configVersion,
    };

    appendAuditLog(data, actor, {
      action: "更新注册初始额度",
      target: "signup-initial-credits",
      before,
      after: data.signupInitialCredits,
    });
    await saveAdminData(data);
    return { status: 200, body: fullPayload(data) };
  }

  return jsonError(404, "Unknown admin API route");
}

export async function getBillingSnapshotForUser(userId: string) {
  const data = await loadAdminData();
  const user = data.users.find((item) => item.id === userId);
  if (!user) return null;

  return {
    balance: user.credits,
    frozenCredits: user.frozenCredits,
    expiredCredits: user.expiredCredits,
    plan: normalizePlanDisplayName(user.plan),
    creditBatches: data.creditBatches.filter((item) => item.userId === userId).slice(0, 50),
    orders: data.orders.filter((item) => item.userId === userId).slice(0, 20).map((order) => ({
      id: order.id,
      planName: order.packageName,
      cycleLabel: "",
      paymentMethod: order.channel === "微信支付" ? "wechat" : "alipay",
      amount: order.amount,
      credits: order.expectedCredits,
      bonusCredits: getRemainingCreditBatchBalanceBySource(data, firstRechargeBonusSource(order.id)),
      status: order.status === "paid" ? "paid" : "pending",
      createdAt: order.createdAt,
      paidAt: order.paidAt,
    })),
    ledger: data.credits.filter((item) => item.userId === userId).slice(0, 50),
  };
}

export async function getCreditGiftNotificationsForUser(userId: string) {
  const data = await loadAdminData();
  const user = data.users.find((item) => item.id === userId);

  return {
    balance: user?.credits ?? 0,
    notifications: data.creditNotifications
      .filter((item) => item.userId === userId && item.status === "unread")
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .map((item) => ({
        id: item.id,
        amount: item.amount,
        balance: item.balance,
        message: item.message,
        createdAt: item.createdAt,
      })),
  };
}

export async function acknowledgeCreditGiftNotification(userId: string, notificationId: string) {
  const data = await loadAdminData();
  const notification = data.creditNotifications.find((item) => item.id === notificationId && item.userId === userId);
  const user = data.users.find((item) => item.id === userId);
  if (!notification) {
    return {
      status: 404,
      body: {
        error: "积分通知不存在或已处理",
        balance: user?.credits ?? 0,
      },
    };
  }

  notification.status = "acknowledged";
  notification.acknowledgedAt = nowIso();
  await saveAdminData(data);
  return {
    status: 200,
    body: {
      ok: true,
      balance: user?.credits ?? notification.balance,
    },
  };
}

export async function createBillingOrder(params: {
  userId: string;
  username: string;
  planId: string;
  cycleId: string;
  paymentMethod: "wechat" | "alipay";
}) {
  const plan = MEMBERSHIP_PLANS.find((item) => item.id === params.planId);
  const cycle = BILLING_CYCLES.find((item) => item.id === params.cycleId);
  if (!plan || !cycle) {
    return { status: 400, body: { error: "套餐或周期不存在" } };
  }

  const quote = getPlanQuote(plan, cycle);
  const data = await loadAdminData();
  const user = ensureBillingUser(data, params);

  const orderCreatedAt = nowIso();
  const order: PaymentOrder = {
    id: `ord_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
    userId: user.id,
    user: user.account || params.username,
    userAccount: user.account || params.username,
    userEmail: user.email,
    paymentDisplayName: `${plan.shortName} · ${user.account || params.username}`,
    packageName: plan.shortName,
    planId: plan.id,
    cycleId: cycle.id,
    creditKind: "membership",
    channel: params.paymentMethod === "wechat" ? "微信支付" : "支付宝",
    amount: quote.price,
    expectedCredits: quote.totalCredits,
    issuedCredits: 0,
    status: "pending",
    createdAt: orderCreatedAt,
    event: "订单已创建，等待支付",
    reconciliation: "pending",
  };

  data.orders = [order, ...data.orders].slice(0, ORDER_RETENTION);
  await saveAdminData(data);

  return {
    status: 200,
    body: {
      order: {
        id: order.id,
        planId: params.planId,
        cycleId: params.cycleId,
        planName: plan.shortName,
        cycleLabel: cycle.label,
        paymentMethod: params.paymentMethod,
        amount: quote.price,
        credits: quote.totalCredits,
        bonusCredits: quote.bonusCredits,
        status: "pending",
        createdAt: orderCreatedAt,
      },
    },
  };
}

export async function createCreditRechargeOrder(params: {
  userId: string;
  username: string;
  amount: number;
  paymentMethod: "wechat" | "alipay";
}) {
  const amount = Math.round(Number(params.amount));
  if (!Number.isFinite(amount) || amount < 10) {
    return { status: 400, body: { error: "充值金额不能低于 HKD 10" } };
  }
  if (amount % 5 !== 0) {
    return { status: 400, body: { error: "充值金额必须以 0 或 5 结尾" } };
  }

  const quote = quoteCreditRecharge(amount);
  const data = await loadAdminData();
  const user = ensureBillingUser(data, params);

  const orderCreatedAt = nowIso();
  const order: PaymentOrder = {
    id: `rch_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
    userId: user.id,
    user: user.account || params.username,
    userAccount: user.account || params.username,
    userEmail: user.email,
    paymentDisplayName: `积分充值 · ${user.account || params.username}`,
    packageName: "积分充值",
    creditKind: "recharge",
    channel: params.paymentMethod === "wechat" ? "微信支付" : "支付宝",
    amount: quote.amount,
    expectedCredits: quote.credits,
    issuedCredits: 0,
    status: "pending",
    createdAt: orderCreatedAt,
    event: "充值订单已创建，等待支付",
    reconciliation: "pending",
  };

  data.orders = [order, ...data.orders].slice(0, ORDER_RETENTION);
  await saveAdminData(data);

  return {
    status: 200,
    body: {
      order: {
        id: order.id,
        planName: order.packageName,
        paymentMethod: params.paymentMethod,
        amount: quote.amount,
        credits: quote.credits,
        bonusCredits: 0,
        status: "pending",
        createdAt: orderCreatedAt,
      },
    },
  };
}

export async function getBillingOrderForPayment(orderId: string) {
  const data = await loadAdminData();
  const order = data.orders.find((item) => item.id === orderId);
  if (!order) return null;
  const latestPaymentEvent = (order.paymentEvents || [])
    .filter((event) =>
      event.type === "wallyt_payment_created" &&
      event.status === "pending" &&
      typeof event.payUrl === "string" &&
      event.payUrl.trim() &&
      Date.now() - Date.parse(event.createdAt) < 15 * 60 * 1000
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];

  return {
    id: order.id,
    userId: order.userId,
    user: order.user,
    userAccount: order.userAccount,
    userEmail: order.userEmail,
    paymentDisplayName: getPaymentDisplayName(order),
    packageName: order.packageName,
    channel: order.channel,
    amount: order.amount,
    amountCents: Math.max(1, Math.round(order.amount * 100)),
    expectedCredits: order.expectedCredits,
    status: order.status,
    createdAt: order.createdAt,
    paidAt: order.paidAt,
    latestPayment: latestPaymentEvent
      ? {
          provider: "wallyt" as const,
          payUrl: latestPaymentEvent.payUrl,
          payUrlType: latestPaymentEvent.payUrlType || "qr",
          channelType: latestPaymentEvent.channelType || (order.channel === "支付宝" ? "WALLYT_ALI_PAY" : "WALLYT_WX_PAY"),
          service: latestPaymentEvent.service || (order.channel === "支付宝" ? "pay.alipay.native.intl" : "pay.weixin.native.intl"),
          transactionId: latestPaymentEvent.providerTransactionId,
        }
      : undefined,
  };
}

export async function markBillingOrderPaid(params: {
  orderId: string;
  actorName: string;
  expectedAmountCents?: number;
  providerTransactionId?: string;
  eventType?: string;
}) {
  const data = await loadAdminData();
  const order = data.orders.find((item) => item.id === params.orderId);
  if (!order) {
    return { status: 404, body: { error: "订单不存在" } };
  }

  if (typeof params.expectedAmountCents === "number") {
    const actualAmountCents = Math.max(1, Math.round(order.amount * 100));
    if (actualAmountCents !== params.expectedAmountCents) {
      order.reconciliation = "mismatch";
      order.event = "支付金额与本地订单不一致";
      await saveAdminData(data);
      return { status: 409, body: { error: "支付金额与本地订单不一致" } };
    }
  }

  const user = data.users.find((item) => item.id === order.userId);
  if (!user) {
    return { status: 404, body: { error: "订单关联用户不存在" } };
  }

  // 记录邀请人 ID，用于后续同步到 auth-users（需要在条件块外声明）
  let inviterId: string | undefined;

  if (order.status !== "paid") {
    const paidAt = nowIso();
    // ⚠️ 会员订单在支付当下只发首期，不是 expectedCredits 全额。
    // issuedCredits 是「实发」字段（前台"实发积分"、退款扣回、经营看板都读它），
    // 写成全额会让它和真实批次对不上，且退款时按全额倒扣。
    const creditsIssuedNow = resolveOrderCreditsIssuedAtPayment(order);
    order.status = "paid";
    order.issuedCredits = creditsIssuedNow;
    order.reconciliation = "matched";
    order.event = "支付成功并入账";
    order.paidAt = paidAt;
    order.providerTransactionId = params.providerTransactionId || order.providerTransactionId;
    const paymentEvent: PaymentEvent = {
      id: `payevt_${Date.now().toString(36)}`,
      type: params.eventType || "payment_success",
      status: "success",
      providerTransactionId: params.providerTransactionId,
      amount: order.amount,
      signatureValid: true,
      message: `${params.actorName} 确认支付成功`,
      createdAt: paidAt,
    };
    order.paymentEvents = [
      paymentEvent,
      ...(order.paymentEvents || []),
    ].slice(0, 50);

    user.credits += creditsIssuedNow;
    const paidMembershipPlan = getMembershipPlanFromName(order.packageName);
    // 到期时间必须在改写 user.planExpiresAt 之前算好：resolveMembershipExpiry
    // 以"当前到期日"为顺延基准，先赋值会导致基准被污染。
    let membershipExpiresAt: string | undefined;
    if (paidMembershipPlan) {
      user.plan = paidMembershipPlan.name;
      membershipExpiresAt = resolveMembershipExpiry(user, paidAt, getBillingCycleMonths(order.cycleId));
      if (membershipExpiresAt) {
        user.planExpiresAt = membershipExpiresAt;
        // 续费顺延：把上一周期没用完的会员积分一起延到新到期日，
        // 否则老批次会在会员仍有效期间提前过期。
        extendMembershipBatchesExpiry(data, user.id, membershipExpiresAt, paidAt);
      }
      // ⚠️ 付费档**必须**带到期日，否则 expireMemberships() 永远降不了它，
      // 付费档变成终身。addMonthsIso 在 paidAt 不可解析时返回 undefined，
      // 那种订单宁可不给档位，也不能留下一个不会过期的付费档。
      // 生产库里唯一的真实订阅者就是这么变成「永久 Pro」的。
      if (!user.planExpiresAt) {
        user.plan = FREE_PLAN_DISPLAY_NAME;
        order.event = "支付成功但会员到期时间无法计算，档位未生效";
      }
    } else if (!user.plan || String(user.plan).trim() === "积分充值") {
      /*
       * 非会员订单（充值等）**只修脏值，绝不主动改写档位**。
       *
       * ⚠️ 别在这里加 `|| isRechargeOrder(order)` 顺手把档位刷成 Free ——
       * 我写第一版时就踩了：Pro 会员再充一笔积分，档位当场被降成 Free。
       * 「充值不授予档位」的正确实现是**什么都不做**，
       * 而不是「充值就把档位设成 Free」。
       */
      user.plan = FREE_PLAN_DISPLAY_NAME;
    }
    user.lastSeen = "刚刚";

    data.credits = [
      {
        id: `cr_${Date.now().toString(36)}`,
        userId: user.id,
        user: user.name,
        type: "购买入账",
        // 与 user.credits 的增量严格相等：会员订单只记首期，后续期由
        // issueDueMembershipCredits() 各自补一条「会员月度发放」流水。
        delta: creditsIssuedNow,
        reason: paidMembershipPlan
          ? `订单支付成功（第 1/${getBillingCycleMonths(order.cycleId)} 期）`
          : "订单支付成功",
        source: order.id,
        operator: params.actorName,
        createdAt: paidAt,
      },
      ...data.credits,
    ].slice(0, 500);
    createCreditBatchForPaidOrder(data, user, order, paidAt, params.actorName, membershipExpiresAt);
    let firstRechargeBonusCredits = 0;
    if (qualifiesForFirstRechargeBonus(data, order)) {
      firstRechargeBonusCredits = FIRST_RECHARGE_BONUS_CREDITS;
      user.credits += firstRechargeBonusCredits;
      const bonusEntry: CreditLedgerEntry = {
        id: `cr_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
        userId: user.id,
        user: user.name,
        type: "首充赠送",
        delta: firstRechargeBonusCredits,
        reason: `首充满 HKD ${FIRST_RECHARGE_BONUS_MIN_AMOUNT} 赠送`,
        source: order.id,
        operator: params.actorName,
        createdAt: paidAt,
      };
      data.credits = [bonusEntry, ...data.credits].slice(0, 500);
      createCreditBatch(data, {
        user,
        kind: "gift",
        amount: firstRechargeBonusCredits,
        source: firstRechargeBonusSource(order.id),
        reason: bonusEntry.reason,
        operator: params.actorName,
        createdAt: paidAt,
        expiresAt: addDaysIso(paidAt, FIRST_RECHARGE_BONUS_VALID_DAYS),
      });
      createCreditGiftNotification(data, user, bonusEntry, firstRechargeBonusCredits);
    }

    /*
     * 邀请奖励结算。
     *
     * ⚠️ 这里是整套邀请防刷设计的**落点**：奖励只挂在「被邀请人首次真实付费」上，
     * 绝不能移到注册链路。本项目注册零成本（无邮箱验证 / 无手机号 / 无验证码），
     * 一旦注册即发，用 plus 地址就能无限派生账号刷积分。详见 server/invite-rewards.ts。
     *
     * settleFirstPaymentForInvite 跨到 auth 库读判定并原子写下 hasPaid；
     * 这里只负责在 admin 库把积分发出去，两侧靠 buildInviteIdempotencyKey 二次兜底。
     */
    let inviteRewardCredits = 0;
    let inviteRewardNote: string | undefined;
    // 后台配置的额度 —— 判定（auth 侧）与发放（这里）必须用**同一份**，否则会出现
    // 「按新门槛判定通过、按旧额度发放」这类两端不一致。
    const inviteConfig = resolveInviteRewardConfig(data.inviteRewardConfig);
    try {
      const settlement = await settleFirstPaymentForInvite({
        userId: user.id,
        paidAmountHkd: order.amount,
        now: new Date(paidAt),
        config: inviteConfig,
      });
      if (settlement.reward) {
        const { inviterId: rewardInviterId, inviterName, inviteeId, inviteeName } = settlement.reward;
        inviterId = rewardInviterId; // 保存邀请人 ID
        // 邀请人可能从未下过单，admin 库里还没有他的记录，懒创建一条。
        const inviterUser = ensureBillingUser(data, { userId: rewardInviterId, username: inviterName });
        const inviterResult = grantCredits(data, {
          user: inviterUser,
          amount: inviteConfig.inviterCredits,
          reason: buildInviteRewardReason("inviter", inviteeName),
          source: `${INVITE_SOURCE_PREFIX}/${inviteeId}`,
          operator: "系统",
          createdAt: paidAt,
          expiryDays: inviteConfig.rewardCreditValidDays,
          idempotencyKey: buildInviteIdempotencyKey(inviteeId, "inviter"),
        });
        const inviteeResult = grantCredits(data, {
          user,
          amount: inviteConfig.inviteeCredits,
          reason: buildInviteRewardReason("invitee", inviterName),
          source: `${INVITE_SOURCE_PREFIX}/${inviteeId}`,
          operator: "系统",
          createdAt: paidAt,
          expiryDays: inviteConfig.rewardCreditValidDays,
          idempotencyKey: buildInviteIdempotencyKey(inviteeId, "invitee"),
        });
        if (inviterResult.success) {
          inviteRewardCredits += inviteConfig.inviterCredits;
        }
        if (inviteeResult.success) {
          inviteRewardCredits += inviteConfig.inviteeCredits;
        }
        if (!inviterResult.success || !inviteeResult.success) {
          inviteRewardNote = [
            inviterResult.success ? undefined : `邀请人未入账：${inviterResult.error}`,
            inviteeResult.success ? undefined : `被邀请人未入账：${inviteeResult.error}`,
          ].filter(Boolean).join("；");
        }
      } else if (settlement.rejectedReason) {
        inviteRewardNote = settlement.rejectedReason;
      }
    } catch (error) {
      /*
       * 邀请奖励失败**绝不能**让订单入账整体失败。
       * 用户已经付过钱，主流程（积分到账、档位生效）必须成立；
       * 奖励只是附加价值，异常留痕给运营人工补发即可。
       */
      inviteRewardNote = `邀请奖励结算异常：${error instanceof Error ? error.message : String(error)}`;
    }

    appendAuditLog(data, {
      id: "billing",
      username: params.actorName,
    }, {
      action: "订单支付成功并入账",
      target: order.id,
      after: {
        issuedCredits: order.issuedCredits,
        firstRechargeBonusCredits,
        inviteRewardCredits,
        inviteRewardNote,
        balance: user.credits,
      },
    });
  }

  await saveAdminData(data);

  // ⚠️ CRITICAL: 同步用户余额到 auth-users
  // 充值到账可能同时修改多个用户的积分：
  // 1. 付款用户（购买积分 + 首充赠送 + 被邀请人奖励）
  // 2. 邀请人（邀请奖励）
  await syncUserCreditsToAuthStore(user.id, user.credits);
  if (inviterId) {
    const inviterUser = data.users.find((u) => u.id === inviterId);
    if (inviterUser) {
      await syncUserCreditsToAuthStore(inviterId, inviterUser.credits);
    }
  }

  return {
    status: 200,
    body: {
      orderId: order.id,
      balance: user.credits,
      credits: order.expectedCredits,
      paidAt: order.paidAt,
    },
  };
}

export async function recordBillingPaymentCreated(params: {
  orderId: string;
  actorName: string;
  providerTransactionId?: string;
  paymentMethod: "wechat" | "alipay";
  payUrlType: "qr" | "redirect";
  payUrl?: string;
  service: string;
  paymentDisplayName?: string;
}) {
  const data = await loadAdminData();
  const order = data.orders.find((item) => item.id === params.orderId);
  if (!order) {
    return { status: 404, body: { error: "订单不存在" } };
  }

  const occurredAt = nowIso();
  const paymentDisplayName = params.paymentDisplayName?.trim() || getPaymentDisplayName(order);
  const paymentEvent: PaymentEvent = {
    id: `payevt_${Date.now().toString(36)}`,
    type: "wallyt_payment_created",
    status: "pending",
    providerTransactionId: params.providerTransactionId,
    amount: order.amount,
    payUrl: params.payUrl,
    payUrlType: params.payUrlType,
    service: params.service,
    channelType: params.paymentMethod === "wechat"
      ? params.payUrlType === "redirect" ? "WX_WAP_PAY" : "WALLYT_WX_PAY"
      : params.payUrlType === "redirect" ? "ALI_WAP_PAY" : "WALLYT_ALI_PAY",
    message: `${params.actorName} 已创建${params.paymentMethod === "wechat" ? "微信" : "支付宝"}支付链接（${params.payUrlType === "qr" ? "扫码" : "跳转"}）：${paymentDisplayName}`,
    createdAt: occurredAt,
  };

  order.event = "已创建威富通支付链接，等待用户支付";
  order.providerTransactionId = params.providerTransactionId || order.providerTransactionId;
  order.paymentDisplayName = paymentDisplayName;
  order.paymentEvents = [
    paymentEvent,
    ...(order.paymentEvents || []),
  ].slice(0, 50);

  appendAuditLog(data, {
    id: "billing",
    username: params.actorName,
  }, {
    action: "创建威富通支付链接",
    target: order.id,
    after: {
      service: params.service,
      payUrlType: params.payUrlType,
      paymentDisplayName,
      userId: order.userId,
      userAccount: order.userAccount,
    },
  });

  await saveAdminData(data);
  return { status: 200, body: { orderId: order.id } };
}

export async function recordRiskEvent(input: RiskEventInput) {
  const data = await loadAdminData();
  const createdAt = nowIso();
  const riskEvent: RiskEvent = {
    id: `risk_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
    title: input.title,
    detail: input.detail,
    status: "open",
    severity: input.severity,
    target: input.target,
    createdAt,
  };
  data.riskEvents = [riskEvent, ...data.riskEvents].slice(0, 500);

  if (input.alert !== false) {
    const alert: OpsAlert = {
      id: `al_${crypto.randomUUID().slice(0, 8)}`,
      category: "风控",
      title: input.title,
      detail: input.detail,
      severity: input.severity === "high" ? "critical" : "warning",
      time: formatAbsoluteSecondTime(createdAt) || createdAt,
      owner: "Risk",
      unread: true,
      linkedSection: input.linkedSection || "risk",
    };
    data.alerts = [alert, ...data.alerts].slice(0, 50);
  }

  appendAuditLog(data, {
    id: "risk",
    username: input.actorName || "risk-engine",
  }, {
    action: "记录风控事件",
    target: input.target,
    reason: input.title,
    after: riskEvent,
  });

  await saveAdminData(data);
  return riskEvent;
}

export async function recordBillingPaymentFailure(params: {
  orderId?: string;
  actorName: string;
  message: string;
  expectedAmountCents?: number;
  providerTransactionId?: string;
  signatureValid?: boolean;
  eventType?: string;
}) {
  const data = await loadAdminData();
  const order = params.orderId ? data.orders.find((item) => item.id === params.orderId) : undefined;
  const occurredAt = nowIso();
  const paymentEvent: PaymentEvent = {
    id: `payevt_${Date.now().toString(36)}`,
    type: params.eventType || "payment_failed",
    status: "failed",
    providerTransactionId: params.providerTransactionId,
    amount: typeof params.expectedAmountCents === "number" ? params.expectedAmountCents / 100 : order?.amount,
    signatureValid: params.signatureValid,
    message: params.message,
    createdAt: occurredAt,
  };

  if (order) {
    if (order.status !== "paid" && order.status !== "refunded") {
      order.status = "failed";
    }
    order.reconciliation = "mismatch";
    order.event = params.message;
    order.providerTransactionId = params.providerTransactionId || order.providerTransactionId;
    order.notificationReadAt = undefined;
    order.paymentEvents = [
      paymentEvent,
      ...(order.paymentEvents || []),
    ].slice(0, 50);
  }

  const alert: OpsAlert = {
    id: `al_${crypto.randomUUID().slice(0, 8)}`,
    category: "支付",
    title: order ? "威富通支付异常" : "威富通未知支付回调",
    detail: order ? `${order.id}：${params.message}` : params.message,
    severity: "critical",
    time: formatAbsoluteSecondTime(occurredAt) || occurredAt,
    owner: "Finance",
    unread: true,
    linkedSection: "orders",
  };
  data.alerts = [
    alert,
    ...data.alerts,
  ].slice(0, 50);
  const paymentRiskEvent: RiskEvent = {
    id: `risk_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
    title: order ? "支付订单异常" : "未知支付回调异常",
    detail: order ? `${order.id}：${params.message}` : params.message,
    status: "open",
    severity: params.signatureValid === false || !order ? "high" : "medium",
    target: order?.id || params.orderId || "unknown-payment",
    createdAt: occurredAt,
  };
  data.riskEvents = [
    paymentRiskEvent,
    ...data.riskEvents,
  ].slice(0, 500);

  appendAuditLog(data, {
    id: "billing",
    username: params.actorName,
  }, {
    action: order ? "订单支付异常" : "未知支付回调异常",
    target: order?.id || params.orderId || "unknown",
    reason: params.message,
    after: {
      providerTransactionId: params.providerTransactionId,
      signatureValid: params.signatureValid,
      expectedAmountCents: params.expectedAmountCents,
    },
  });

  await saveAdminData(data);
  return { status: order ? 200 : 404, body: order ? { order, paymentEvent } : { paymentEvent } };
}

export async function quoteAdminAiUsage(input: AiQuoteInput) {
  // 不读持久化的旧价格快照，所有报价、余额校验和 AI 消耗共用唯一公式。
  return quoteAiUsage(input);
}

function shanghaiDay(iso = nowIso()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(iso));
  const value = (type: string) => parts.find((part) => part.type === type)?.value || "00";
  return `${value("year")}-${value("month")}-${value("day")}`;
}

export async function reserveTestAccountAiUsage(input: {
  userId: string;
  taskId: string;
  estimatedCredits: number;
}): Promise<{ status: "not_test" | "reserved" }> {
  const data = await loadAdminData();
  const user = data.users.find((item) => item.id === input.userId);
  if (!user?.testProfile || user.accountType !== "test") return { status: "not_test" };
  const profile = user.testProfile;
  // 注销是运营开关，不受额度策略影响 —— unlimited 也一样会被拦。
  if (user.status === "cancelled" || profile.cancelledAt) throw new Error("测试账号已注销");

  // 日切重置属于「预约账本」，无论是否 unlimited 都要走：后台面板靠它显示今日用量。
  const day = shanghaiDay();
  if (profile.usageDate !== day) {
    profile.usageDate = day;
    profile.reservedCredits = 0;
    profile.reservations = {};
  }
  const estimatedCredits = Math.max(1, Math.round(input.estimatedCredits));

  /**
   * 无限额度测试账号：跳过到期、余额、日限额三道闸。
   * 预约记录照写，所以后台依然能看到它今天实际烧了多少积分。
   */
  if (!profile.unlimited) {
    if (Date.parse(profile.expiresAt) <= Date.now()) throw new Error("测试账号已过期");
    if (user.credits < estimatedCredits) throw new Error("测试账号额度不足");
    const consumed = data.aiTasks
      .filter((task) => task.userId === user.id && task.status === "success" && shanghaiDay(task.createdAt) === day)
      .reduce((sum, task) => sum + task.chargedCredits, 0);
    profile.reservations ||= {};
    const currentReservation = profile.reservations[input.taskId] || 0;
    if (consumed + profile.reservedCredits - currentReservation + estimatedCredits > profile.dailyCreditLimit) {
      throw new Error("测试账号今日 AI 限额已用尽");
    }
  }
  profile.reservations ||= {};
  profile.reservations[input.taskId] = estimatedCredits;
  profile.reservedCredits = Object.values(profile.reservations).reduce((sum, value) => sum + value, 0);
  await saveAdminData(data);
  return { status: "reserved" };
}

export async function releaseTestAccountAiUsage(input: { userId: string; taskId: string }) {
  const data = await loadAdminData();
  const profile = data.users.find((item) => item.id === input.userId)?.testProfile;
  if (!profile?.reservations?.[input.taskId]) return;
  delete profile.reservations[input.taskId];
  profile.reservedCredits = Object.values(profile.reservations).reduce((sum, value) => sum + value, 0);
  await saveAdminData(data);
}

function isImageOutputCapability(capability?: AiBillingCapability) {
  return capability === "text_to_image"
    || capability === "background_removal"
    || capability === "image_enhance"
    || capability === "watermark_removal"
    || capability === "smart_background"
    || capability === "image_edit"
    || capability === "image_erase"
    || capability === "image_expansion";
}

export async function recordAiUsage(input: AiUsageRecordInput) {
  const data = await loadAdminData();
  let user = data.users.find((item) => item.id === input.userId);
  if (!user) {
    user = {
      id: input.userId,
      name: input.username.split("@")[0] || input.username,
      email: userEmailFromUsername(input.username),
      account: input.username,
      registeredAt: formatDateTime(nowIso()),
      loginMethod: input.username.includes("@artx.social") ? "social" : "email",
      role: "viewer",
      status: "normal",
      plan: "Free",
      organization: "个人",
      credits: 0,
      frozenCredits: 0,
      expiredCredits: 0,
      totalRecharge: 0,
      totalConsumed: 0,
      lastSeen: "刚刚",
      risk: "低",
    };
    data.users = [user, ...data.users];
  }

  const createdAt = nowIso();
  const quote = input.capabilityKey
    ? quoteAiUsage({
      capability: input.capabilityKey,
      outputCount: input.outputUnits || 1,
      planId: getPlanIdFromUserPlan(user.plan),
      model: input.model,
      resolutionTier: input.resolutionTier,
      upstreamResolutionTier: input.upstreamResolutionTier,
      referenceImageCount: input.referenceImageCount,
      includesOcr: input.includesOcr,
      eraseStages: input.eraseStages,
      userMemoryContext: input.userMemoryContext,
      deliverable: input.deliverable,
    })
    : null;
  const chargedCredits = input.status === "success"
    ? quote?.chargedCredits || Math.max(1, Math.round(input.chargedCredits || 0))
    : 0;
  const estimatedCost = input.status === "success" ? quote?.estimatedCost ?? input.estimatedCost ?? 0 : 0;
  const hasProviderTokenUsage = Number.isFinite(input.inputTokens) || Number.isFinite(input.outputTokens);
  const usage: AiTaskUsage | undefined = hasProviderTokenUsage
    ? {
      usageKind: "tokens",
      ...(Number.isFinite(input.inputTokens) ? { promptTokens: Math.max(0, Math.round(input.inputTokens!)) } : {}),
      ...(Number.isFinite(input.outputTokens) ? { completionTokens: Math.max(0, Math.round(input.outputTokens!)) } : {}),
    }
    : input.status === "success" && isImageOutputCapability(input.capabilityKey)
      ? { usageKind: "images", imageCount: Math.max(0, Math.round(input.outputUnits || 0)) }
      : input.status === "success"
        ? { usageKind: "credits" }
        : undefined;
  const record: AiTaskRecord = {
    id: `task_${Date.now().toString(36)}`,
    generationId: input.generationId || `gen_${Date.now().toString(36)}`,
    backendTaskId: input.backendTaskId || `backend_${Date.now().toString(36)}`,
    providerRequestId: input.providerRequestId,
    providerRequestIds: input.providerRequestIds,
    parentTaskId: input.parentTaskId,
    source: input.source,
    providerTaskId: getProviderTaskId(input),
    // ⚠️ 数组也要落库。此前 AiTaskRecord 只有单数的 providerTaskId，
    // 复数字段仅存在于入参类型 AiUsageRecordInput —— 于是一次任务调用多次上游
    // （多图生成、失败重试换厂商）时，除第一个以外的任务号全部丢失，
    // 前端 ids 标签组恒为空，且全程零报错。
    providerTaskIds: input.providerTaskIds?.length
      ? Array.from(new Set(input.providerTaskIds.filter((item) => typeof item === "string" && item.trim())))
      : undefined,
    userId: user.id,
    user: user.name,
    capability: input.capability,
    provider: input.provider,
    model: input.model,
    status: input.status,
    latencyMs: input.latencyMs || 0,
    failureReason: input.failureReason || "",
    inputUnits: input.inputUnits ?? input.inputTokens ?? 0,
    outputUnits: input.outputUnits || 0,
    upstreamResolutionTier: input.upstreamResolutionTier,
    referenceImageCount: input.referenceImageCount,
    includesOcr: input.includesOcr,
    eraseStages: input.eraseStages,
    deliverable: quote?.deliverable,
    resolutionTier: input.capabilityKey === "text_to_image" || input.capabilityKey === "image_edit"
      ? (quote?.resolutionPolicy.tier || input.resolutionTier || "1k")
      : undefined,
    estimatedCost,
    chargedCredits,
    grossMargin: 0,
    usage,
    // 指令下发时间：优先用路由层传进来的真实时间戳，
    // 没传就用「结束时间 - 耗时」反推，保证字段一定有值。
    startedAt: input.startedAtMs
      ? new Date(input.startedAtMs).toISOString()
      : new Date(new Date(createdAt).getTime() - (input.latencyMs || 0)).toISOString(),
    // 结果返回时间：recordAiUsage 是在上游返回后才调用的，所以就是此刻。
    completedAt: createdAt,
    createdAt,
  };

  /**
   * 保留上限 500 → 3000。
   *
   * 500 是**全站合计**（不是每人 500），分辨率分档计费上线后要靠这张表
   * 回算各档真实占比与毛利，500 条样本在有一定流量后可能只覆盖不到一天，
   * 根本不足以支撑定价复盘。3000 条在内存占用与分析价值之间取平衡。
   */
  data.aiTasks = [record, ...data.aiTasks].slice(0, 3000);

  if (record.status === "success" && record.chargedCredits > 0) {
    const excludeKinds: CreditBatchKind[] = isHighQualityImageModel(record.model) ? ["gift"] : [];
    const eligibleBalance = getUserCreditBatchBalance(data, user.id, { excludeKinds });
    /**
     * ⚠️ 必须两条 discriminate 模型**统一取 min**。
     * 旧代码只有 high 模型走 min，medium 直接全量扣 —— 于是 medium 路径
     * 扣到一半就没了（`user.credits` 被 `Math.max(0, …)` 钳住），
     * 差额凭空蒸发，`deductionShortfall` 恒为 0，
     * 结果就是「平台垫了多少」这件事既没账也报不出来。
     */
    const creditsToDeduct = Math.min(record.chargedCredits, eligibleBalance);
    const subsidizedCredits = Math.max(0, record.chargedCredits - creditsToDeduct);
    record.platformSubsidizedCredits = subsidizedCredits || undefined;
    // 只按实际扣回的积分估算本次毛利，排除平台垫付，不回写历史账目。
    record.grossMargin = Number(estimatedAiMargin(creditsToDeduct, estimatedCost).toFixed(6));
    deductCreditBatchesForUsage(data, user.id, creditsToDeduct, createdAt, { excludeKinds });
    user.credits = Math.max(0, user.credits - creditsToDeduct);
    if (creditsToDeduct > 0) {
      data.credits = [
        {
          id: `cr_${Date.now().toString(36)}`,
          userId: user.id,
          user: user.name,
          type: "AI 消耗",
          delta: -creditsToDeduct,
          reason: `${record.capability} 成功执行`,
          source: record.generationId,
          operator: "系统",
          createdAt,
        },
        ...data.credits,
      ].slice(0, 500);
    }
    /**
     * ⚠️ 容差内的垫付**不进风控面板**。
     * 它是策略允许的正常让利，每笔都发一条 medium 事件，用不了几天风控列表
     * 就全是这种噪音，真正需要人看的「扣费异常」会被淹没。
     *
     * 超过容差上限才说明事前校验被绕过了 —— 并发请求叠加、或事前按 1K 估价
     * 而实际交付 4K（2K ×2.14 / 4K ×2.71 的差额），这两种需要人工复核。
     */
    if (subsidizedCredits > AI_CREDIT_GRACE_LIMIT) {
      const aiDeductionShortfallRiskEvent: RiskEvent = {
        id: `risk_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
        title: "AI 扣费短缺",
        detail: `${record.user} 的 ${record.model} 任务应扣 ${record.chargedCredits} 积分，实际扣回 ${creditsToDeduct} 积分，`
          + `平台垫付 ${subsidizedCredits} 积分（超出 ${AI_CREDIT_GRACE_LIMIT} 容差上限，`
          + `可能是并发叠加或分辨率估价差），需复核。`,
        status: "open",
        severity: "medium",
        target: record.id,
        createdAt,
      };
      data.riskEvents = [
        aiDeductionShortfallRiskEvent,
        ...data.riskEvents,
      ].slice(0, 500);
    }
  } else if (record.status !== "success") {
    const failureAlert: OpsAlert = {
        id: `al_${Date.now().toString(36)}`,
        category: "报错",
        title: `AI 任务失败 · ${record.capability}`,
        detail: `${record.user} 的 ${record.model} 任务失败：${record.failureReason || record.status}`,
        severity: "warning",
        time: createdAt,
        owner: "AI Ops",
        unread: true,
        linkedSection: "integrations",
      };
    data.alerts = [failureAlert, ...data.alerts].slice(0, 50);
    const aiFailureRiskEvent: RiskEvent = {
      id: `risk_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
      title: `AI 任务失败 · ${record.capability}`,
      detail: `${record.user} 的 ${record.model} 任务失败：${record.failureReason || record.status}`,
      status: "open",
      severity: /无权访问|signature|token|credential|not configured|未配置|overloaded|No available/i.test(record.failureReason)
        ? "high"
        : "medium",
      target: record.id,
      createdAt,
    };
    data.riskEvents = [
      aiFailureRiskEvent,
      ...data.riskEvents,
    ].slice(0, 500);
  }

  await saveAdminData(data);
  return record;
}

/**
 * 发送邀请邮件 —— 供 /api/invite/send 调用
 *
 * ⚠️ 包含完整的限频校验与日志记录。
 */
export async function sendInviteEmail(input: {
  senderId: string;
  recipientEmail: string;
  inviteCode: string;
  senderName: string;
}): Promise<{ success: boolean; error?: string }> {
  const data = await loadAdminData();
  const logs = data.inviteEmailLogs || [];

  // 导入限频检查函数（这些在 invite-email.ts 里，需要在这里重新引用或内联）
  // 但为了避免循环依赖，直接在这里内联简化版的检查
  
  // 单用户每日上限 10 封
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const todayCount = logs.filter(
    log => log.senderId === input.senderId && new Date(log.sentAt) >= todayStart
  ).length;
  if (todayCount >= 10) {
    return { success: false, error: "今日邀请次数已达上限，请明天再试" };
  }

  // 同一收件人 7 天内只发 1 次
  const cooldownStart = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const normalized = input.recipientEmail.toLowerCase();
  const recentToSame = logs.find(
    log => log.recipientEmail.toLowerCase() === normalized && new Date(log.sentAt) >= cooldownStart
  );
  if (recentToSame) {
    return { success: false, error: "该邮箱最近已收到邀请，请 7 天后再试" };
  }

  const log: InviteEmailSendLog = {
    id: `invlog_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
    senderId: input.senderId,
    recipientEmail: normalized,
    sentAt: new Date().toISOString(),
  };

  data.inviteEmailLogs = [...logs, log];
  await saveAdminData(data);

  return { success: true };
}

// =============================================================================
// 语音输入提示词 · 隐形计费（ericbi 2026-10-28 拍板）
//   - 付费会员免费，只记用量；Free 用户按时长累计小数积分，满 1 才真实扣 1。
//   - 前端不展示语音扣费；真实扣分时返回新余额，顶栏随之刷新。
//   - 赠送积分（gift 批次）在有效期内可抵扣：不传 excludeKinds，按到期先扣。
// =============================================================================

/**
 * 语音结算专用串行队列。
 * admin-data 是「整份读 → 改 → 整份写」，两次语音结算并发会互相覆盖余数。
 * 生产为单实例 fork，进程内串行即可保证语音这条路径不丢账。
 */
let voiceSettlementQueue: Promise<unknown> = Promise.resolve();
function runVoiceSettlementExclusive<T>(task: () => Promise<T>): Promise<T> {
  const next = voiceSettlementQueue.then(task, task);
  voiceSettlementQueue = next.catch(() => undefined);
  return next;
}

function isVoiceFreeUser(user: AdminUserAccount | undefined) {
  if (!user) return false;
  if (user.testProfile && user.accountType === "test") return true;
  return !isFreePlanId(getPlanIdFromUserPlan(user.plan));
}

/** 开始录音前的余额闸门：Free 用户可用余额（含有效赠送积分）+ 未结余数 < 1 时拦截，不开麦克风。 */
export async function assertCanStartVoiceInput(userId: string) {
  const data = await loadAdminData();
  const user = data.users.find((item) => item.id === userId);
  if (isVoiceFreeUser(user)) return;
  const balance = getUserCreditBatchBalance(data, userId);
  if (balance < 1) {
    throw new AiBillingError({
      code: resolveAiBillingErrorCode(getPlanIdFromUserPlan(user?.plan), balance),
      requiredCredits: 1,
      availableCredits: balance,
      planId: getPlanIdFromUserPlan(user?.plan),
    });
  }
}

export async function settleVoiceInputUsage(input: {
  userId: string;
  username: string;
  sessionId: string;
  durationMs: number;
  recognized: boolean;
}): Promise<{ chargedCredits: number; balance: number; remainder: number; free: boolean }> {
  return runVoiceSettlementExclusive(async () => {
    const data = await loadAdminData();
    const user = data.users.find((item) => item.id === input.userId);
    const createdAt = nowIso();
    const durationMs = Math.max(0, Math.round(input.durationMs));
    if (!user) return { chargedCredits: 0, balance: 0, remainder: 0, free: false };

    const free = isVoiceFreeUser(user);
    // 识别为空（没说话 / 立刻取消）不计费；会员不计费。
    const billable = input.recognized && !free && durationMs > 0;
    const previous = Number(user.voiceCreditRemainder) || 0;
    const settled = billable
      ? settleVoiceRemainder(previous, durationMs)
      : { cost: 0, whole: 0, remainder: previous };

    let chargedCredits = 0;
    if (settled.whole > 0) {
      const available = getUserCreditBatchBalance(data, user.id);
      chargedCredits = Math.min(settled.whole, available);
      if (chargedCredits > 0) {
        deductCreditBatchesForUsage(data, user.id, chargedCredits, createdAt);
        user.credits = Math.max(0, user.credits - chargedCredits);
        user.totalConsumed = (Number(user.totalConsumed) || 0) + chargedCredits;
        data.credits = [
          {
            id: `cr_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 4)}`,
            userId: user.id,
            user: user.name,
            type: "AI 消耗",
            delta: -chargedCredits,
            reason: "语音输入 累计时长结算",
            source: input.sessionId,
            operator: "系统",
            createdAt,
          },
          ...data.credits,
        ].slice(0, 500);
      }
    }
    // 余额不够扣时余数清零而不是继续挂账：用户已被开始闸门拦住，不会持续欠费。
    user.voiceCreditRemainder = chargedCredits < settled.whole ? 0 : settled.remainder;

    if (durationMs > 0) {
      const record: AiTaskRecord = {
        id: `task_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 4)}`,
        generationId: input.sessionId,
        backendTaskId: input.sessionId,
        providerTaskId: input.sessionId,
        userId: user.id,
        user: user.name,
        capability: "语音输入",
        provider: "tencent-asr",
        model: "asr-realtime",
        status: "success",
        latencyMs: durationMs,
        failureReason: free ? "会员免费" : input.recognized ? "" : "识别为空，不计费",
        inputUnits: Math.round(durationMs / 1000),
        outputUnits: 0,
        // 成本：约 0.017 元/分钟，estimatedCost 沿用 aiTasks 的「元」口径。
        estimatedCost: Number(((durationMs / 60_000) * 0.017).toFixed(5)),
        chargedCredits,
        grossMargin: 0,
        usage: { usageKind: "credits" },
        startedAt: new Date(Date.parse(createdAt) - durationMs).toISOString(),
        completedAt: createdAt,
        createdAt,
      };
      data.aiTasks = [record, ...data.aiTasks].slice(0, 3000);
    }

    await saveAdminData(data);
    if (chargedCredits > 0) await syncUserCreditsToAuthStore(user.id, user.credits);
    return { chargedCredits, balance: user.credits, remainder: user.voiceCreditRemainder, free };
  });
}
