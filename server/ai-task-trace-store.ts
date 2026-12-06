import { randomUUID } from "node:crypto";
import { PostgresJsonDocumentStore } from "./postgres-json-store";
import type { ProviderSubmission, ProviderTrace } from "./ai-task-context";

export type AiTaskProviderCompletion = {
  attemptId: string;
  taskId: string;
  source: "push" | "pull" | "reconcile";
  sources: Array<"push" | "pull" | "reconcile">;
  status: "FINISH";
  errCode?: number;
  errCodeExt?: string;
  message?: string;
  receivedAt: number;
};

export type AiTaskTrace = {
  taskId: string;
  generationId: string;
  ownerUserId: string;
  parentTaskId?: string;
  source?: string;
  route: string;
  status: "pending" | "completed" | "failed";
  phase: "start" | "provider" | "complete" | "failure" | "interrupted" | "preflight" | "unknown";
  providerStarted?: boolean;
  providerResponseStatus?: "not_started" | "unknown" | "observed";
  error?: string;
  httpStatus?: number;
  providerTaskId?: string;
  providerTaskIds: string[];
  providerRequestId?: string;
  providerRequestIds: string[];
  providerTraces: ProviderTrace[];
  providerSubmissions?: ProviderSubmission[];
  providerCompletions?: AiTaskProviderCompletion[];
  clientEvents: Array<{ phase?: string; status?: string; error?: string; createdAt: number }>;
  createdAt: number;
  updatedAt: number;
};

type Database = { tasks: Record<string, AiTaskTrace> };
const databaseUrl = process.env.DATABASE_URL?.trim();
const store = databaseUrl
  ? new PostgresJsonDocumentStore<Database>(databaseUrl, "ai-task-traces")
  : null;
let memory: Database = { tasks: {} };
let memoryVodInbox: object | null = null;
let chain: Promise<unknown> = Promise.resolve();

function assertMemoryStorageAllowed() {
  if (process.env.NODE_ENV !== "test" && process.env.NODE_ENV !== "development") {
    throw new Error("DATABASE_URL is required for durable AI task/VOD event storage; memory storage is development/test only");
  }
}

/** 仅开发/测试使用内存；生产中两个文档必须在同一数据库事务里提交。 */
export async function withAiTaskTraceInboxTransaction<TInbox extends object, TResult>(
  fn: (traces: Database, inbox: Partial<TInbox> | null) => {
    result: TResult; traceChanged: boolean; inbox?: TInbox;
  },
): Promise<TResult> {
  if (store) return store.transactionDocuments(["ai-task-traces", "vod-event-inbox"], async (tx) => {
    const loaded = await tx.load<Database>("ai-task-traces");
    const traces: Database = { tasks: loaded?.tasks || {} };
    const output = fn(traces, await tx.load<TInbox>("vod-event-inbox"));
    if (output.traceChanged) await tx.save("ai-task-traces", traces);
    if (output.inbox) await tx.save("vod-event-inbox", output.inbox);
    return clone(output.result);
  });
  assertMemoryStorageAllowed();
  const pending = chain.then(() => {
    const traces = clone(memory);
    const output = fn(traces, clone(memoryVodInbox) as Partial<TInbox> | null);
    if (output.traceChanged) memory = traces;
    if (output.inbox) memoryVodInbox = clone(output.inbox);
    return clone(output.result);
  });
  chain = pending.catch(() => undefined);
  return pending;
}

export class AiTaskTraceError extends Error {
  constructor(message: string, public readonly status: number) { super(message); }
}

function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)); }

async function write<T>(fn: (db: Database) => T | Promise<T>): Promise<T> {
  if (store) return store.transaction(async (tx) => {
    const loaded = await tx.load();
    const db: Database = { tasks: loaded?.tasks || {} };
    const result = await fn(db);
    await tx.save(db);
    return clone(result);
  });
  assertMemoryStorageAllowed();
  const result = chain.then(async () => {
    const db = clone(memory);
    const output = await fn(db);
    memory = db;
    return clone(output);
  });
  chain = result.catch(() => undefined);
  return result;
}

export function aiTaskIdentifier(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > 180 || !new RegExp("^[\\p{L}\\p{N}_.:-]+$", "u").test(value) || ["__proto__", "prototype", "constructor"].includes(value)) {
    throw new AiTaskTraceError("任务 ID 格式无效", 400);
  }
  return value;
}

export function sanitizeAiTaskError(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value
    .replace(/data:[^\s,]*;base64,[a-zA-Z0-9+/=]+/gi, "[图片数据已隐藏]")
    .replace(/(bearer\s+)[^\s,;]+/gi, "$1[已隐藏]")
    .replace(/((?:api[-_]?key|token|secret|authorization)[\s\"']*[:=][\s\"']*)[^\s\"',;}]+/gi, "$1[已隐藏]")
    .replace(/\bsk-[a-zA-Z0-9_-]+/g, "[密钥已隐藏]")
    .replace(/[a-zA-Z0-9+/=]{200,}/g, "[长数据已隐藏]")
    .slice(0, 800);
}

function own(db: Database, taskId: string, userId: string): AiTaskTrace {
  const trace = Object.hasOwn(db.tasks, taskId) ? db.tasks[taskId] : undefined;
  if (!trace || trace.ownerUserId !== userId) throw new AiTaskTraceError("任务不存在", 404);
  return trace;
}

/** trace 长期保留，不跟随 24 小时结果表清理；仅存 ID、状态及脱敏错误，不存提示词、图片或密钥。 */
export async function beginAiTaskTrace(input: {
  ownerUserId: string; taskId?: unknown; generationId?: unknown; parentTaskId?: unknown; source?: unknown; route: string;
}): Promise<{ trace: AiTaskTrace; created: boolean }> {
  const requestedId = aiTaskIdentifier(input.taskId);
  const generationId = aiTaskIdentifier(input.generationId);
  const parentTaskId = aiTaskIdentifier(input.parentTaskId);
  const source = typeof input.source === "string" ? input.source.replace(/[^a-zA-Z0-9_.:/-]/g, "").slice(0, 100) : undefined;
  return write((db) => {
    const taskId = requestedId || generationId || `ai-task-${randomUUID()}`;
    const existing = Object.hasOwn(db.tasks, taskId) ? db.tasks[taskId] : undefined;
    const previous = existing ? own(db, taskId, input.ownerUserId)
      : generationId ? Object.values(db.tasks).find((item) => item.generationId === generationId && item.ownerUserId === input.ownerUserId) : undefined;
    if (previous && (previous.route !== "client-event" || input.route === "client-event")) return { trace: previous, created: false };
    if (parentTaskId && Object.hasOwn(db.tasks, parentTaskId)) own(db, parentTaskId, input.ownerUserId);
    if (previous) {
      // 客户端先到只保留观测；真实请求在同一事务内取得唯一执行权。
      previous.generationId = generationId || previous.generationId;
      previous.parentTaskId = parentTaskId;
      previous.source = source;
      previous.route = input.route;
      previous.status = "pending";
      previous.phase = "start";
      delete previous.error;
      delete previous.httpStatus;
      delete previous.providerStarted;
      delete previous.providerResponseStatus;
      previous.updatedAt = Date.now();
      return { trace: previous, created: true };
    }
    const now = Date.now();
    const trace: AiTaskTrace = {
      taskId, generationId: generationId || taskId, ownerUserId: input.ownerUserId,
      parentTaskId, source, route: input.route, status: "pending", phase: "start",
      providerTaskIds: [], providerRequestIds: [], providerTraces: [], clientEvents: [], createdAt: now, updatedAt: now,
    };
    db.tasks[taskId] = trace;
    return { trace, created: true };
  });
}

export async function getAiTaskTrace(taskId: string, ownerUserId?: string): Promise<AiTaskTrace | undefined> {
  const loaded = store ? await store.load() : clone(memory);
  const tasks = loaded?.tasks || {};
  const trace = Object.hasOwn(tasks, taskId) ? tasks[taskId] : undefined;
  return trace && (!ownerUserId || trace.ownerUserId === ownerUserId) ? clone(trace) : undefined;
}

export async function listAiTaskTraces(query = ""): Promise<AiTaskTrace[]> {
  const loaded = store ? await store.load() : clone(memory);
  const needle = query.trim().toLowerCase().slice(0, 180);
  return Object.values(loaded?.tasks || {}).filter((trace) => !needle || [
    trace.taskId, trace.generationId, trace.parentTaskId, trace.source, trace.ownerUserId,
    ...trace.providerTaskIds, ...trace.providerRequestIds,
    ...(trace.providerSubmissions || []).flatMap((submission) => [submission.attemptId, submission.providerTaskId, submission.provider, submission.phase]),
  ].some((value) => value?.toLowerCase().includes(needle))).sort((a, b) => b.createdAt - a.createdAt).slice(0, 500);
}

export async function recordAiTaskProviderTrace(taskId: string, ownerUserId: string, entries: ProviderTrace[]) {
  return write((db) => {
    const trace = own(db, taskId, ownerUserId);
    for (const entry of entries) {
      const clean = (value?: string) => typeof value === "string" ? value.replace(/[^a-zA-Z0-9_.:/ -]/g, "").slice(0, 180) : undefined;
      const safe = { providerTaskId: clean(entry.providerTaskId), providerRequestId: clean(entry.providerRequestId), provider: clean(entry.provider), phase: clean(entry.phase) };
      if (!safe.providerTaskId && !safe.providerRequestId) continue;
      if (!trace.providerTraces.some((previous) =>
        previous.providerTaskId === safe.providerTaskId && previous.providerRequestId === safe.providerRequestId &&
        previous.provider === safe.provider && previous.phase === safe.phase,
      )) trace.providerTraces.push(safe);
      if (safe.providerTaskId && !trace.providerTaskIds.includes(safe.providerTaskId)) trace.providerTaskIds.push(safe.providerTaskId);
      if (safe.providerRequestId && !trace.providerRequestIds.includes(safe.providerRequestId)) trace.providerRequestIds.push(safe.providerRequestId);
    }
    trace.providerTaskId = trace.providerTaskIds[0];
    trace.providerRequestId = trace.providerRequestIds[0];
    if (trace.providerTraces.length) {
      trace.providerStarted = true;
      trace.providerResponseStatus = trace.providerSubmissions?.some((submission) => submission.state === "unknown") ? "unknown" : "observed";
      if (trace.status === "pending") trace.phase = "provider";
    }
    trace.updatedAt = Date.now();
    return trace;
  });
}

export async function recordAiTaskProviderSubmission(taskId: string, ownerUserId: string, entry: ProviderSubmission) {
  return write((db) => {
    const trace = own(db, taskId, ownerUserId);
    const clean = (value: string) => value.replace(/[^a-zA-Z0-9_.:/ -]/g, "").slice(0, 180);
    const safe: ProviderSubmission = {
      attemptId: clean(entry.attemptId), provider: clean(entry.provider), phase: clean(entry.phase),
      state: entry.state, providerTaskId: entry.providerTaskId ? clean(entry.providerTaskId) : undefined,
    };
    if (!safe.attemptId || !["unknown", "accepted", "rejected"].includes(safe.state)) throw new AiTaskTraceError("供应商提交状态无效", 400);
    const submissions = trace.providerSubmissions ||= [];
    const previous = submissions.find((submission) => submission.attemptId === safe.attemptId);
    if (!previous) submissions.push(safe);
    else if (previous.state === "unknown") Object.assign(previous, safe);
    trace.providerStarted = true;
    trace.providerResponseStatus = submissions.some((submission) => submission.state === "unknown") ? "unknown" : "observed";
    if (trace.status === "pending") trace.phase = "provider";
    trace.updatedAt = Date.now();
    return trace;
  });
}

export async function finishAiTaskTrace(taskId: string, ownerUserId: string, input: {
  status: "completed" | "failed"; error?: string; httpStatus?: number; providerStarted?: boolean;
}) {
  return write((db) => {
    const trace = own(db, taskId, ownerUserId);
    if (trace.status !== "pending") return trace;
    trace.status = input.status;
    if (input.providerStarted !== undefined) {
      trace.providerStarted = input.providerStarted || trace.providerTraces.length > 0 || Boolean(trace.providerSubmissions?.length);
      trace.providerResponseStatus = trace.providerSubmissions?.length
        ? trace.providerSubmissions.some((submission) => submission.state === "unknown") ? "unknown" : "observed"
        : trace.providerTraces.length ? "observed" : trace.providerStarted ? "unknown" : "not_started";
    }
    trace.phase = trace.providerSubmissions?.some((submission) => submission.state === "unknown") ? "unknown"
      : input.status === "completed" ? "complete"
      : trace.providerResponseStatus === "not_started" ? "preflight"
      : trace.providerResponseStatus === "unknown" ? "unknown" : "failure";
    trace.error = sanitizeAiTaskError(input.error);
    trace.httpStatus = input.httpStatus;
    trace.updatedAt = Date.now();
    return trace;
  });
}

export async function recordAiTaskClientEvent(ownerUserId: string, input: {
  taskId?: unknown; generationId?: unknown; parentTaskId?: unknown; source?: unknown; error?: unknown; phase?: unknown; status?: unknown;
}) {
  if (!aiTaskIdentifier(input.taskId) && !aiTaskIdentifier(input.generationId)) throw new AiTaskTraceError("缺少任务 ID", 400);
  // 客户端只追加观测事件；不能改变服务端已受理任务的执行状态或收费结果。
  const { trace, created } = await beginAiTaskTrace({ ...input, ownerUserId, route: "client-event" });
  return write((db) => {
    const current = own(db, trace.taskId, ownerUserId);
    const label = (value: unknown) => typeof value === "string" ? value.replace(/[^a-zA-Z0-9_.:-]/g, "").slice(0, 60) : undefined;
    current.clientEvents = [...current.clientEvents, {
      phase: label(input.phase), status: label(input.status), error: sanitizeAiTaskError(input.error), createdAt: Date.now(),
    }].slice(-20);
    if (created && current.status === "pending" && current.route === "client-event") {
      current.status = "failed";
      current.phase = "failure";
      current.error = sanitizeAiTaskError(input.error) || "客户端未完成请求";
    }
    current.updatedAt = Date.now();
    return current;
  });
}

export async function failInterruptedAiTaskTraces(): Promise<number> {
  return write((db) => {
    let count = 0;
    for (const trace of Object.values(db.tasks)) {
      if (trace.status !== "pending") continue;
      trace.status = "failed";
      trace.phase = trace.providerSubmissions?.some((submission) => submission.state === "unknown") ? "unknown" : "interrupted";
      trace.error = "任务执行中断，请先核查已关联的供应商任务，避免重复提交";
      trace.httpStatus = 503;
      trace.updatedAt = Date.now();
      count++;
    }
    return count;
  });
}

export function __resetAiTaskTraceStoreForTests() { memory = { tasks: {} }; memoryVodInbox = null; chain = Promise.resolve(); }
