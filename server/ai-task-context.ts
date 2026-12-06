import { AsyncLocalStorage } from "node:async_hooks";

export type ProviderTrace = {
  providerTaskId?: string;
  providerRequestId?: string;
  provider?: string;
  phase?: string;
};

// 入口为每个后台任务单独创建 {}，并在成功或失败后读取同一个 context。
export type AiTaskTraceContext = {
  providerTraces?: ProviderTrace[];
  onProviderTrace?: (trace: ProviderTrace) => Promise<void>;
  providerTracePersistenceError?: unknown;
};
export type AiTaskTraceSnapshot = {
  providerTaskId?: string;
  providerTaskIds: string[];
  providerRequestId?: string;
  providerRequestIds: string[];
  providerTraces: ProviderTrace[];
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
  const pending = flushAiTaskTrace(context).then(() => persist({ ...entry }));
  pendingWrites.set(context, pending);
  // 为未 await 的旧调用点登记拒绝处理，但保留原队列的拒绝供 await/flush 传播。
  void pending.catch((error: unknown) => {
    context.providerTracePersistenceError = error;
  });
  return pending;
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
