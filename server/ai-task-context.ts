import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export type ProviderTrace = {
  providerTaskId?: string;
  providerRequestId?: string;
  provider?: string;
  phase?: string;
};

export type ProviderSubmission = {
  attemptId: string;
  provider: string;
  phase: string;
  state: "unknown" | "accepted" | "rejected";
  providerTaskId?: string;
};

// 入口为每个后台任务单独创建 {}，并在成功或失败后读取同一个 context。
export type AiTaskTraceContext = {
  /** 服务端已持久化的站内任务号，仅用于供应商事件关联，不接受回调提供的归属。 */
  traceTaskId?: string;
  providerTraces?: ProviderTrace[];
  providerSubmissions?: ProviderSubmission[];
  onProviderSubmission?: (submission: ProviderSubmission) => Promise<void>;
  onProviderTrace?: (trace: ProviderTrace) => Promise<void>;
  providerTracePersistenceError?: unknown;
};
export type AiTaskTraceSnapshot = {
  providerTaskId?: string;
  providerTaskIds: string[];
  providerRequestId?: string;
  providerRequestIds: string[];
  providerTraces: ProviderTrace[];
  providerSubmissions: ProviderSubmission[];
};

const storage = new AsyncLocalStorage<AiTaskTraceContext>();

export function getAiTaskTraceSnapshot(context = storage.getStore()): AiTaskTraceSnapshot {
  const providerTraces = (context?.providerTraces || []).map((trace) => ({ ...trace }));
  const providerTaskIds = Array.from(new Set(providerTraces.flatMap((trace) => trace.providerTaskId ? [trace.providerTaskId] : [])));
  const providerRequestIds = Array.from(new Set(providerTraces.flatMap((trace) => trace.providerRequestId ? [trace.providerRequestId] : [])));
  return {
    providerTaskId: providerTaskIds[0],
    providerTaskIds,
    providerRequestId: providerRequestIds[0],
    providerRequestIds,
    providerTraces,
    providerSubmissions: (context?.providerSubmissions || []).map((submission) => ({ ...submission })),
  };
}

const pendingWrites = new WeakMap<AiTaskTraceContext, Promise<void>>();

export function flushAiTaskTrace(context = storage.getStore()): Promise<void> {
  return (context && pendingWrites.get(context)) || Promise.resolve();
}

export function recordProviderTrace(trace: ProviderTrace): Promise<void> {
  const context = storage.getStore();
  if (!context) return Promise.resolve();
  const clean = (value?: string) => typeof value === "string" && value.trim() ? value.trim() : undefined;
  const entry: ProviderTrace = {
    providerTaskId: clean(trace.providerTaskId),
    providerRequestId: clean(trace.providerRequestId),
    provider: clean(trace.provider),
    phase: clean(trace.phase),
  };
  if (!entry.providerTaskId && !entry.providerRequestId) return flushAiTaskTrace(context);
  const traces = context.providerTraces ||= [];
  const hasNewId = (["providerTaskId", "providerRequestId"] as const).some((key) =>
    entry[key] && !traces.some((previous) => previous.provider === entry.provider && previous[key] === entry[key]),
  );
  if (!hasNewId) return flushAiTaskTrace(context);
  traces.push(entry);
  const persist = context.onProviderTrace;
  if (!persist) return flushAiTaskTrace(context);
  // 之前写失败不应阻止本次响应后续编号独立落盘，但业务屏障必须保持失败。
  // 这里只继续保存已经收到的证据，绝不据此允许轮询、下载或重新创建任务。
  return queuePersistence(context, () => persist({ ...entry }));
}

function queuePersistence(context: AiTaskTraceContext, persist: () => Promise<void>): Promise<void> {
  const previous = flushAiTaskTrace(context);
  const pending = previous.then(
    () => persist(),
    async (firstError: unknown) => {
      try { await persist(); } catch {}
      throw firstError;
    },
  );
  pendingWrites.set(context, pending);
  // 为未 await 的旧调用点登记拒绝处理，保留首个失败供 await/flush 传播。
  void pending.catch((error: unknown) => {
    context.providerTracePersistenceError ??= error;
  });
  return pending;
}

export async function beginProviderSubmission(provider: string, phase: string): Promise<ProviderSubmission> {
  const context = storage.getStore();
  // 之前任意证据写失败都禁止再创建付费任务。
  await flushAiTaskTrace(context);
  const submission: ProviderSubmission = { attemptId: randomUUID(), provider, phase, state: "unknown" };
  if (context) {
    (context.providerSubmissions ||= []).push(submission);
    const persist = context.onProviderSubmission;
    if (persist) await queuePersistence(context, () => persist({ ...submission }));
  }
  return submission;
}

export function getProviderSubmissionCorrelation(submission: ProviderSubmission): string | undefined {
  const taskId = storage.getStore()?.traceTaskId;
  if (!taskId) return undefined;
  return JSON.stringify({ v: 1, taskId, attemptId: submission.attemptId });
}

export async function finishProviderSubmission(submission: ProviderSubmission, state: "accepted" | "rejected", providerTaskId?: string): Promise<void> {
  await flushAiTaskTrace();
  if (submission.state !== "unknown") return;
  const entry: ProviderSubmission = { ...submission, state, providerTaskId: providerTaskId?.trim() || undefined };
  const context = storage.getStore();
  const persist = context?.onProviderSubmission;
  if (context && persist) await queuePersistence(context, () => persist({ ...entry }));
  // 终态写失败时仍保留 unknown，不用内存中的成功掩盖持久化失败。
  Object.assign(submission, entry);
}

// 降级、重试及超时出口必须先等待已捕获编号落盘；失败时保留出口收到的原始异常。
export async function assertAiTaskTracePersistence(error: unknown): Promise<void> {
  const context = storage.getStore();
  if (!context) return;
  try {
    await flushAiTaskTrace(context);
  } catch (persistenceError) {
    if (error instanceof Error && error !== persistenceError) {
      try {
        Object.assign(error, { providerTracePersistenceError: persistenceError });
      } catch {}
    }
    throw error;
  }
}

function attachTrace(error: unknown, context: AiTaskTraceContext): void {
  if (!(error instanceof Error)) return;
  // 不改写错误类型、message 或 cause；冻结错误也不能掩盖原始异常。
  try {
    Object.assign(error, getAiTaskTraceSnapshot(context));
  } catch {}
}

async function rejectAfterFlush(error: unknown, context: AiTaskTraceContext): Promise<never> {
  try {
    await flushAiTaskTrace(context);
  } catch (persistenceError) {
    // 供应商原始异常优先；第二个异常同时留在 context 和可扩展的原始错误上。
    if (error instanceof Error && error !== persistenceError) {
      try {
        Object.assign(error, { providerTracePersistenceError: persistenceError });
      } catch {}
    }
  }
  attachTrace(error, context);
  throw error;
}

export function runWithAiTaskTrace<T>(context: AiTaskTraceContext, fn: () => T): T {
  return storage.run(context, () => {
    try {
      const result = fn();
      if (result && typeof (result as unknown as PromiseLike<unknown>).then === "function") {
        return Promise.resolve(result).then(async (value) => {
          try {
            await flushAiTaskTrace(context);
          } catch (error) {
            attachTrace(error, context);
            throw error;
          }
          return value;
        }, (error: unknown) => rejectAfterFlush(error, context)) as T;
      }
      if (pendingWrites.has(context)) {
        return flushAiTaskTrace(context).then(() => result, (error: unknown) => {
          attachTrace(error, context);
          throw error;
        }) as T;
      }
      return result;
    } catch (error) {
      if (pendingWrites.has(context)) return rejectAfterFlush(error, context) as T;
      attachTrace(error, context);
      throw error;
    }
  });
}
