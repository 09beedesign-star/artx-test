import { createHash, timingSafeEqual } from "node:crypto";
import express, { type RequestHandler, type ErrorRequestHandler } from "express";
import { callVodControlApi } from "./tencent-vod-aigc";
import { persistVodImageCompletion, type VodImageCompletion } from "./vod-event-store";

export type VodEventTransport = <T>(action: string, payload: Record<string, unknown>) => Promise<T>;
export type VodEventPersist = (completion: VodImageCompletion, source: "push" | "pull" | "reconcile") => Promise<{ outcome: "linked" | "quarantined"; duplicate: boolean }>;
export type VodEventDependencies = {
  transport?: VodEventTransport;
  persist?: VodEventPersist;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  warn?: (message: string) => void;
};
type JsonRecord = Record<string, unknown>;
const EVENT_TYPE = "AigcImageTaskComplete";
const MAX_BODY_BYTES = 256 * 1024;
const TASK_ID = /^[0-9]{1,20}-AigcImageTask-[A-Za-z0-9_-]{1,160}$/;
const defaultWarn = (message: string) => console.warn(`[vod-events] ${message}`);

class EventError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
function record(value: unknown): value is JsonRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function subAppId(env: NodeJS.ProcessEnv): number {
  const raw = env.TENCENT_VOD_SUB_APP_ID || "";
  const id = Number(raw);
  if (!/^[1-9][0-9]{0,15}$/.test(raw) || !Number.isSafeInteger(id)) throw new EventError(503, "vod_not_configured");
  return id;
}
function response(value: unknown): JsonRecord {
  if (!record(value) || !record(value.Response) || value.Response.Error) throw new EventError(503, "vod_control_failed");
  return value.Response;
}
function boundedText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value);
}
function completion(value: unknown, fallbackId?: string): VodImageCompletion {
  if (!record(value)) throw new EventError(400, "invalid_image_event");
  const id = value.TaskId === undefined ? fallbackId : value.TaskId;
  if (typeof id !== "string" || !TASK_ID.test(id)) throw new EventError(400, "invalid_task_id");
  if (fallbackId && id !== fallbackId) throw new EventError(409, "task_id_conflict");
  if (value.Status !== "FINISH") throw new EventError(409, "task_not_complete");
  if (value.SessionContext !== undefined && !boundedText(value.SessionContext, 1000)) throw new EventError(400, "invalid_session_context");
  if (value.ErrCode !== undefined && (typeof value.ErrCode !== "number" || !Number.isSafeInteger(value.ErrCode))) throw new EventError(400, "invalid_error_code");
  if (value.ErrCodeExt !== undefined && !boundedText(value.ErrCodeExt, 256)) throw new EventError(400, "invalid_error_code");
  if (value.Message !== undefined && !boundedText(value.Message, 4096)) throw new EventError(400, "invalid_error_message");
  return {
    taskId: id,
    sessionContext: (value.SessionContext as string | undefined) || "",
    status: value.Status,
    ...(value.ErrCode === undefined ? {} : { errCode: value.ErrCode as number }),
    ...(value.ErrCodeExt === undefined ? {} : { errCodeExt: value.ErrCodeExt as string }),
    ...(value.Message === undefined ? {} : { message: value.Message as string }),
  };
}
function validBody(body: unknown): body is JsonRecord {
  if (!record(body)) return false;
  let nodes = 0;
  function visit(value: unknown, depth: number): boolean {
    if (++nodes > 6000 || depth > 12) return false;
    if (value && typeof value === "object") return Object.values(value).every(item => visit(item, depth + 1));
    return true;
  }
  try { return visit(body, 0) && Buffer.byteLength(JSON.stringify(body), "utf8") <= MAX_BODY_BYTES; }
  catch { return false; }
}
function verifySignature(body: JsonRecord, key: string, now: number): boolean {
  const t = body.T;
  const sign = body.Sign;
  if ((typeof t !== "number" && typeof t !== "string") || !/^[0-9]{1,12}$/.test(String(t))) return false;
  const expiry = Number(t);
  const seconds = Math.floor(now / 1000);
  // 官方 T 是签名过期时间，不是签发时间。
  if (!Number.isSafeInteger(expiry) || expiry <= seconds || expiry > seconds + 600) return false;
  if (typeof sign !== "string" || !/^[a-fA-F0-9]{32}$/.test(sign)) return false;
  const expected = createHash("md5").update(key + String(t)).digest();
  return timingSafeEqual(expected, Buffer.from(sign, "hex"));
}

/** 必须在通用JSON解析器之前挂载，拒绝压缩/超大/畸形正文，不回显原文。 */
export function createVodCallbackRouter(deps: VodEventDependencies = {}) {
  const router = express.Router();
  router.post("/", express.json({ limit: MAX_BODY_BYTES, inflate: false, strict: true }), createVodCallbackHandler(deps));
  const onParseError: ErrorRequestHandler = (error, _req, res, _next) => {
    const status = error?.type === "entity.too.large" ? 413 : error?.type === "encoding.unsupported" ? 415 : 400;
    res.status(status).json({ code: "invalid_callback_body" });
  };
  router.use(onParseError);
  return router;
}

/** 通常通过受限的 createVodCallbackRouter 挂载。 */
export function createVodCallbackHandler(deps: VodEventDependencies = {}): RequestHandler {
  const transport = deps.transport || callVodControlApi;
  const persist = deps.persist || persistVodImageCompletion;
  const env = deps.env || process.env;
  const now = deps.now || Date.now;
  let windowStart = now();
  let requests = 0;
  let controlCalls = 0;
  let active = 0;
  return async (req, res) => {
    const reply = (status: number, code: string) => { res.status(status).json({ code }); };
    try {
      if (!env.TENCENT_VOD_CALLBACK_SIGN_KEY?.trim()) return reply(503, "callback_not_configured");
      if (!env.DATABASE_URL?.trim()) return reply(503, "persistence_not_configured");
      const time = now();
      if (time - windowStart >= 60_000 || time < windowStart) { windowStart = time; requests = 0; controlCalls = 0; }
      // 独立全局桶不信任代理头，也不创建可被伪造 IP 撑爆的桶。
      if (++requests > 120) return reply(429, "callback_rate_limited");
      const length = req.headers["content-length"];
      if (length !== undefined && (!/^[0-9]+$/.test(String(length)) || Number(length) > MAX_BODY_BYTES)) return reply(413, "callback_too_large");
      if (!validBody(req.body)) return reply(400, "invalid_callback");
      const body = req.body;
      const query = req.query || {};
      const hasQueryAuth = query.Sign !== undefined || query.T !== undefined;
      if (hasQueryAuth && ((body.Sign !== undefined && body.Sign !== query.Sign) || (body.T !== undefined && String(body.T) !== String(query.T)))) return reply(401, "ambiguous_signature");
      const auth = hasQueryAuth ? { Sign: query.Sign, T: query.T } : body;
      if (!verifySignature(auth, env.TENCENT_VOD_CALLBACK_SIGN_KEY, time)) return reply(401, "invalid_signature");
      if (typeof body.EventType !== "string" || !/^[A-Za-z][A-Za-z0-9]{0,79}$/.test(body.EventType)) return reply(400, "invalid_event_type");
      if (body.EventType !== EVENT_TYPE) return reply(422, "event_not_consumed");
      // 腾讯实际 PUSH 使用 AigcImageTaskCompleteEvent，PULL/SDK 使用 AigcImageCompleteEvent。
      // 允许 SDK 的 null 占位，但不能从两份载荷中任择其一，防止歧义与任务错绑。
      const payloads = [body.AigcImageCompleteEvent, body.AigcImageTaskCompleteEvent].filter(value => value !== null && value !== undefined);
      if (payloads.length > 1) return reply(400, "ambiguous_image_event");
      const event = payloads[0];
      if (!record(event) || typeof event.TaskId !== "string" || !TASK_ID.test(event.TaskId)) {
        // 仅记录结构，不记签名、正文、提示词或图片，便于发现供应商实际投递与SDK差异。
        const keys = (value: JsonRecord) => Object.keys(value).filter(key => value[key] !== null && value[key] !== undefined && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(key)).slice(0, 80);
        (deps.warn || defaultWarn)(`invalid image event shape ${JSON.stringify({ keys: keys(body), eventKeys: record(event) ? keys(event) : [], taskIdType: record(event) ? typeof event.TaskId : "missing" })}`);
        return reply(400, "invalid_task_id");
      }
      if (event.SessionContext !== undefined && !boundedText(event.SessionContext, 1000)) return reply(400, "invalid_session_context");
      const appId = subAppId(env);
      if (active >= 4 || controlCalls >= 60) return reply(429, "callback_control_rate_limited");
      controlCalls++;
      active++;
      try {
        const detail = response(await transport("DescribeTaskDetail", { SubAppId: appId, TaskId: event.TaskId }));
        if (detail.TaskType !== undefined && detail.TaskType !== "AigcImageTask") throw new EventError(409, "task_type_conflict");
        if (detail.TaskId !== undefined && detail.TaskId !== event.TaskId) throw new EventError(409, "task_id_conflict");
        const trusted = completion(detail.AigcImageTask, event.TaskId);
        if (event.SessionContext !== undefined && event.SessionContext !== trusted.sessionContext) throw new EventError(409, "session_context_conflict");
        const saved = await persist(trusted, "push");
        if (saved.outcome !== "linked" && saved.outcome !== "quarantined") throw new EventError(503, "persistence_failed");
        res.status(200).json({ code: 0 });
      } finally { active--; }
    } catch (error) {
      reply(error instanceof EventError ? error.status : 503, error instanceof EventError ? error.code : "callback_processing_failed");
    }
  };
}

export type VodEventPollResult = { received: number; persisted: number; confirmed: number; retained: number };
const pollFlights = new WeakMap<VodEventTransport, Map<number, Promise<VodEventPollResult>>>();

/** 同 transport/SubAppId 的并发调用复用同一批处理，不启动第二次 PullEvents。 */
export function runVodEventPollOnce(deps: VodEventDependencies = {}): Promise<VodEventPollResult> {
  const env = deps.env || process.env;
  if (!env.DATABASE_URL?.trim()) return Promise.reject(new EventError(503, "persistence_not_configured"));
  if (env.TENCENT_VOD_EVENTS_PULL_ENABLED !== "1") return Promise.reject(new EventError(503, "pull_disabled"));
  let appId: number;
  try { appId = subAppId(env); } catch (error) { return Promise.reject(error); }
  const transport = deps.transport || callVodControlApi;
  let flights = pollFlights.get(transport);
  if (!flights) { flights = new Map(); pollFlights.set(transport, flights); }
  const existing = flights.get(appId);
  if (existing) return existing;
  const persist = deps.persist || persistVodImageCompletion;
  const now = deps.now || Date.now;
  const warn = deps.warn || defaultWarn;
  const flight = (async () => {
    const config = response(await transport("DescribeEventConfig", { SubAppId: appId }));
    if (config.Mode !== "PULL") throw new EventError(409, config.Mode === "PUSH" ? "mode_push_not_consuming" : "mode_not_pull");
    const pulled = response(await transport("PullEvents", { SubAppId: appId }));
    const started = now();
    if (pulled.EventSet !== null && pulled.EventSet !== undefined && !Array.isArray(pulled.EventSet)) throw new EventError(503, "invalid_event_batch");
    const events: unknown[] = (pulled.EventSet as unknown[] | undefined | null) || [];
    if (events.length > 16) throw new EventError(503, "invalid_event_batch_size");
    const result = { received: events.length, persisted: 0, confirmed: 0, retained: events.length };
    // 并行逐条持久化与逐条确认，避免 16 条串行挤出 30 秒确认窗口。
    await Promise.all(events.map(async event => {
      try {
        if (!record(event) || event.EventType !== EVENT_TYPE) { warn("保留非生图事件，未确认；请配置独立应用或对应消费者"); return; }
        if (typeof event.EventHandle !== "string" || !/^[A-Za-z0-9_+\/=.-]{1,1024}$/.test(event.EventHandle)) throw new EventError(400, "invalid_event_handle");
        const trusted = completion(event.AigcImageCompleteEvent);
        const saved = await persist(trusted, "pull");
        if (saved.outcome !== "linked" && saved.outcome !== "quarantined") throw new EventError(503, "persistence_failed");
        result.persisted++;
        // 控制 API 的网络超时为 15 秒，预留该预算和 5 秒余量，不能临近 30 秒才发确认。
        if (now() - started >= 10_000) { warn("事件确认窗口不足，保留事件待重投"); return; }
        response(await transport("ConfirmEvents", { SubAppId: appId, EventHandles: [event.EventHandle] }));
        result.confirmed++;
        result.retained--;
      } catch { warn("事件持久化或确认失败，保留事件待重投"); }
    }));
    return result;
  })();
  flights.set(appId, flight);
  void flight.then(() => flights!.delete(appId), () => flights!.delete(appId));
  return flight;
}

export type VodEventWorkerStatus = {
  state: "disabled" | "missing_database" | "starting" | "running" | "push_mode" | "error" | "stopping" | "stopped";
  reason?: string;
  lastPoll?: VodEventPollResult;
};
export type VodEventWorkerOptions = VodEventDependencies & { intervalMs?: number; timeoutMs?: number; maxBackoffMs?: number };

export function startVodEventWorker(options: VodEventWorkerOptions = {}): { stop: () => Promise<void>; getStatus: () => VodEventWorkerStatus } {
  const env = options.env || process.env;
  const transport = options.transport || callVodControlApi;
  const warn = options.warn || defaultWarn;
  const interval = Math.max(100, options.intervalMs ?? 1000);
  const maxBackoff = Math.max(interval, options.maxBackoffMs ?? 60_000);
  const timeout = Math.max(100, options.timeoutMs ?? 25_000);
  let status: VodEventWorkerStatus = { state: "starting" };
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let current: Promise<void> | undefined;
  let failures = 0;
  let checked = false;
  const schedule = (delay: number) => {
    if (stopped) return;
    timer = setTimeout(launch, delay);
    timer.unref?.();
  };
  const tick = async () => {
    try {
      if (!checked) {
        const config = response(await transport("DescribeEventConfig", { SubAppId: subAppId(env) }));
        if (stopped) return;
        if (config.Mode !== "PULL") {
          status = { state: config.Mode === "PUSH" ? "push_mode" : "error", reason: "云端不是 PULL 模式，不消费事件；未修改云端配置" };
          warn(status.reason!);
          return;
        }
        checked = true;
      }
      if (stopped) return;
      const result = await runVodEventPollOnce({ ...options, transport, env });
      if (stopped) return;
      status = { state: "running", lastPoll: result };
      failures = result.retained > 0 ? failures + 1 : 0;
      schedule(Math.min(maxBackoff, interval * 2 ** Math.min(failures, 6)));
    } catch (error) {
      if (stopped) return;
      if (error instanceof EventError && error.code === "mode_push_not_consuming") {
        status = { state: "push_mode", reason: "云端已切换 PUSH，停止拉取" };
        warn(status.reason!);
        return;
      }
      status = { state: "error", reason: "事件服务不可用，等待退避重试" };
      warn(status.reason!);
      failures++;
      schedule(Math.min(maxBackoff, interval * 2 ** Math.min(failures, 6)));
    }
  };
  function launch() {
    timer = undefined;
    if (stopped) return;
    // 超时只报告异常，不释放单飞锁或启动第二个尚未结束的云请求。
    watchdog = setTimeout(() => {
      if (!stopped) { status = { state: "error", reason: "事件处理超时，等待当前请求结束，避免重叠消费" }; warn(status.reason!); }
    }, timeout);
    watchdog.unref?.();
    current = tick().finally(() => { if (watchdog) clearTimeout(watchdog); watchdog = undefined; });
  }
  if (env.TENCENT_VOD_EVENTS_PULL_ENABLED !== "1") status = { state: "disabled", reason: "未显式启用 PULL" };
  else if (!env.DATABASE_URL?.trim()) status = { state: "missing_database", reason: "缺少 DATABASE_URL，未启动拉取" };
  else schedule(0);
  return {
    getStatus: () => ({ ...status, ...(status.lastPoll ? { lastPoll: { ...status.lastPoll } } : {}) }),
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (watchdog) clearTimeout(watchdog);
      status = { state: "stopping" };
      await current;
      status = { state: "stopped" };
    },
  };
}
