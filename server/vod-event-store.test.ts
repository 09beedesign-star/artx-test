import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PostgresJsonTransaction } from "./postgres-json-store";
import type { AiTaskTrace } from "./ai-task-trace-store";
import type { VodImageCompletion } from "./vod-event-store";

type TraceDb = { tasks: Record<string, AiTaskTrace> };
type InboxDb = { events: Record<string, { outcome: string; reason?: string; sources: string[]; completion: Record<string, unknown> }> };
const pg = vi.hoisted(() => ({
  documents: {} as Record<string, object>,
  failSave: "",
  saves: [] as string[],
  transactions: [] as string[][],
  rollback: 0,
  chain: Promise.resolve() as Promise<unknown>,
}));
function jsonb<T>(input: T): T {
  const parsed = JSON.parse(JSON.stringify(input));
  const reorder = (value: any): any => Array.isArray(value) ? value.map(reorder)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.length - b.length || a.localeCompare(b)).map(([key, item]) => [key, reorder(item)])) : value;
  return reorder(parsed);
}
vi.mock("./postgres-json-store", () => ({
  PostgresJsonDocumentStore: class {
    constructor(_url: string, private key: string) {}
    async load() { return pg.documents[this.key] ? jsonb(pg.documents[this.key]) : null; }
    async transaction<T>(fn: (tx: { load: () => Promise<any>; save: (data: object) => Promise<void> }) => Promise<T>) {
      return this.transactionDocuments([this.key], tx => fn({ load: () => tx.load(this.key), save: data => tx.save(this.key, data) }));
    }
    async transactionDocuments<T>(keys: string[], fn: (tx: PostgresJsonTransaction) => Promise<T>): Promise<T> {
      pg.transactions.push(keys);
      const result = pg.chain.then(async () => {
        const pending = jsonb(pg.documents);
        try {
          const value = await fn({
            load: async <D extends object>(key: string) => {
              if (!keys.includes(key)) throw new Error("文档未加锁");
              return pending[key] ? jsonb(pending[key]) as Partial<D> : null;
            },
            save: async (key, data) => {
              if (!keys.includes(key)) throw new Error("文档未加锁");
              pg.saves.push(key);
              if (pg.failSave === key) throw new Error("模拟写盘失败");
              pending[key] = jsonb(data);
            },
          });
          pg.documents = pending;
          return value;
        } catch (error) { pg.rollback++; throw error; }
      });
      pg.chain = result.catch(() => undefined);
      return result;
    }
  },
}));

let traces: typeof import("./ai-task-trace-store");
let events: typeof import("./vod-event-store");
const submission = (attemptId = "attempt-1") => ({ attemptId, provider: "tencent-vod", phase: "CreateAigcImageTask", state: "unknown" as const });
const completion = (overrides: Partial<VodImageCompletion> = {}): VodImageCompletion => ({
  taskId: "vod-1", sessionContext: JSON.stringify({ v: 1, taskId: "task-1", attemptId: "attempt-1" }), status: "FINISH", errCode: 0, ...overrides,
});
const inbox = () => pg.documents["vod-event-inbox"] as InboxDb | undefined;
const traceDb = () => pg.documents["ai-task-traces"] as TraceDb;
async function begin(taskId = "task-1", ownerUserId = "owner-1", attemptId = "attempt-1") {
  await traces.beginAiTaskTrace({ taskId, ownerUserId, route: "/api/images/tasks" });
  await traces.recordAiTaskProviderSubmission(taskId, ownerUserId, submission(attemptId));
}

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATABASE_URL", "postgresql://vod-test.invalid/test");
  pg.documents = {}; pg.failSave = ""; pg.saves = []; pg.transactions = []; pg.rollback = 0; pg.chain = Promise.resolve();
  traces = await import("./ai-task-trace-store");
  events = await import("./vod-event-store");
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

describe("VOD 完成事件持久化", () => {
  it("FINISH 证据恢复 unknown 为 accepted，但不修改业务失败、错误或费用", async () => {
    await begin();
    await traces.finishAiTaskTrace("task-1", "owner-1", { status: "failed", providerStarted: true, error: "原有轮询超时", httpStatus: 504 });
    Object.assign(traceDb().tasks["task-1"], { chargedCredits: 7 });
    expect(await events.persistVodImageCompletion(completion(), "push")).toEqual({ outcome: "linked", duplicate: false });
    expect(pg.transactions.at(-1)).toEqual(["ai-task-traces", "vod-event-inbox"]);
    const trace = await traces.getAiTaskTrace("task-1");
    expect(trace).toMatchObject({
      status: "failed", phase: "failure", error: "原有轮询超时", httpStatus: 504, chargedCredits: 7,
      providerResponseStatus: "observed", providerTaskId: "vod-1", providerTaskIds: ["vod-1"],
      providerSubmissions: [{ ...submission(), state: "accepted", providerTaskId: "vod-1" }],
      providerTraces: [{ provider: "tencent-vod", phase: "CreateAigcImageTask", providerTaskId: "vod-1" }],
      providerCompletions: [{ attemptId: "attempt-1", taskId: "vod-1", status: "FINISH", errCode: 0, source: "push", sources: ["push"], receivedAt: expect.any(Number) }],
    });
  });

  it.each(["ai-task-traces", "vod-event-inbox"])("%s 写失败时两份文档一起回滚，重试可成功", async (key) => {
    await begin();
    const before = jsonb(pg.documents);
    pg.failSave = key;
    await expect(events.persistVodImageCompletion(completion(), "push")).rejects.toThrow("模拟写盘失败");
    expect(pg.documents).toEqual(before);
    expect(pg.rollback).toBe(1);
    pg.failSave = "";
    expect(await events.persistVodImageCompletion(completion(), "pull")).toEqual({ outcome: "linked", duplicate: false });
    expect((await traces.getAiTaskTrace("task-1"))?.providerSubmissions?.[0].state).toBe("accepted");
  });

  it("重复、并发、乱序与 SessionContext 键重排幂等，来源只合并一次", async () => {
    await begin();
    await events.persistVodImageCompletion(completion(), "pull");
    const before = await traces.getAiTaskTrace("task-1");
    const writes = pg.saves.length;
    const reordered = completion({ sessionContext: '{ "attemptId":"attempt-1", "taskId":"task-1", "v":1 }' });
    const repeated = await Promise.all(Array.from({ length: 8 }, () => events.persistVodImageCompletion(reordered, "pull")));
    expect(repeated).toEqual(Array.from({ length: 8 }, () => ({ outcome: "linked", duplicate: true })));
    expect(pg.saves).toHaveLength(writes);
    expect(await traces.getAiTaskTrace("task-1")).toEqual(before);
    expect(await events.persistVodImageCompletion(reordered, "push")).toEqual({ outcome: "linked", duplicate: true });
    await events.persistVodImageCompletion(completion(), "reconcile");
    expect(Object.values(inbox()!.events)).toHaveLength(1);
    expect(Object.values(inbox()!.events)[0].sources).toEqual(["pull", "push", "reconcile"]);
    const trace = (await traces.getAiTaskTrace("task-1"))!;
    expect(trace.providerTraces).toHaveLength(1);
    expect(trace.providerCompletions).toHaveLength(1);
    expect(trace.providerCompletions![0].sources).toEqual(["pull", "push", "reconcile"]);
    expect(trace.updatedAt).toBe(before!.updatedAt);
  });

  it("已存在带 RequestID 的真实 providerTrace 不重复追加", async () => {
    await begin();
    await traces.recordAiTaskProviderTrace("task-1", "owner-1", [{ provider: "tencent-vod", phase: "CreateAigcImageTask", providerTaskId: "vod-1", providerRequestId: "request-1" }]);
    await events.persistVodImageCompletion(completion(), "push");
    expect((await traces.getAiTaskTrace("task-1"))?.providerTraces).toEqual([{ provider: "tencent-vod", phase: "CreateAigcImageTask", providerTaskId: "vod-1", providerRequestId: "request-1" }]);
  });

  it("不同 attempt 独立恢复，未决 attempt 仍保持 unknown", async () => {
    await begin();
    await traces.recordAiTaskProviderSubmission("task-1", "owner-1", submission("attempt-2"));
    await traces.finishAiTaskTrace("task-1", "owner-1", { status: "failed", providerStarted: true, error: "超时" });
    await events.persistVodImageCompletion(completion(), "push");
    expect(await traces.getAiTaskTrace("task-1")).toMatchObject({ phase: "unknown", providerResponseStatus: "unknown" });
    await events.persistVodImageCompletion(completion({ taskId: "vod-2", sessionContext: JSON.stringify({ v: 1, taskId: "task-1", attemptId: "attempt-2" }) }), "pull");
    const trace = (await traces.getAiTaskTrace("task-1"))!;
    expect(trace).toMatchObject({ status: "failed", phase: "failure", providerResponseStatus: "observed", error: "超时", providerTaskIds: ["vod-1", "vod-2"] });
    expect(trace.providerCompletions).toHaveLength(2);
  });

  it("FINISH 中供应商失败仍关联证据，不把业务成功改失败", async () => {
    await begin();
    await traces.finishAiTaskTrace("task-1", "owner-1", { status: "completed" });
    const before = (await traces.getAiTaskTrace("task-1"))!;
    await events.persistVodImageCompletion(completion({ errCode: 500, errCodeExt: "FailedOperation.ModelError", message: "模型失败" }), "push");
    const after = (await traces.getAiTaskTrace("task-1"))!;
    expect(after).toMatchObject({ status: "completed", phase: "complete", providerCompletions: [{ errCode: 500, errCodeExt: "FailedOperation.ModelError", message: "模型失败" }] });
    expect(after.httpStatus).toBe(before.httpStatus);
  });

  it("已 accepted 的编号不降级，旧业务完成状态不改写", async () => {
    await begin();
    await traces.recordAiTaskProviderSubmission("task-1", "owner-1", { ...submission(), state: "accepted", providerTaskId: "vod-1" });
    await traces.finishAiTaskTrace("task-1", "owner-1", { status: "completed" });
    await events.persistVodImageCompletion(completion(), "reconcile");
    await traces.recordAiTaskProviderSubmission("task-1", "owner-1", submission());
    expect(await traces.getAiTaskTrace("task-1")).toMatchObject({ status: "completed", phase: "complete", providerSubmissions: [{ state: "accepted", providerTaskId: "vod-1" }] });
  });

  it.each([
    ["owner", '{"v":1,"taskId":"task-1","attemptId":"attempt-1","owner":"owner-1"}'],
    ["版本", '{"v":2,"taskId":"task-1","attemptId":"attempt-1"}'],
    ["缺字段", '{"v":1,"taskId":"task-1"}'],
    ["重复键", '{"v":1,"taskId":"task-2","taskId":"task-1","attemptId":"attempt-1"}'],
    ["格式错误", "not-json"],
    ["非法 ID", '{"v":1,"taskId":"__proto__","attemptId":"attempt-1"}'],
  ])("%s SessionContext 持久隔离且不保留原文", async (_label, sessionContext) => {
    await begin();
    const before = await traces.getAiTaskTrace("task-1");
    expect(await events.persistVodImageCompletion(completion({ sessionContext }), "push")).toEqual({ outcome: "quarantined", duplicate: false });
    expect(Object.values(inbox()!.events)[0].reason).toBe("invalid-session-context");
    expect(await traces.getAiTaskTrace("task-1")).toEqual(before);
    expect(JSON.stringify(inbox())).not.toContain(sessionContext);
  });

  it.each([
    ["trace-missing", "task-2", "attempt-1"],
    ["submission-mismatch", "task-1", "missing-attempt"],
    ["submission-mismatch", "task-2", "attempt-1"],
  ])("%s 不猜测归属（%s/%s）", async (reason, taskId, attemptId) => {
    await begin();
    if (reason === "submission-mismatch" && taskId === "task-2") await begin("task-2", "owner-2", "attempt-2");
    const before = jsonb(traceDb());
    await events.persistVodImageCompletion(completion({ sessionContext: JSON.stringify({ v: 1, taskId, attemptId }) }), "pull");
    expect(Object.values(inbox()!.events)[0]).toMatchObject({ outcome: "quarantined", reason });
    expect(traceDb()).toEqual(before);
  });

  it.each(["provider", "phase"])("submission %s 不匹配则隔离", async (field) => {
    await begin();
    (traceDb().tasks["task-1"].providerSubmissions![0] as any)[field] = "other";
    expect(await events.persistVodImageCompletion(completion(), "push")).toMatchObject({ outcome: "quarantined" });
    expect(Object.values(inbox()!.events)[0].reason).toBe("submission-mismatch");
  });

  it.each(["rejected", "task-id"])("%s 冲突保留原 trace，事件持久隔离", async (kind) => {
    await begin();
    await traces.recordAiTaskProviderSubmission("task-1", "owner-1", { ...submission(), state: kind === "rejected" ? "rejected" : "accepted", providerTaskId: kind === "task-id" ? "other-vod" : undefined });
    const before = jsonb(traceDb());
    expect(await events.persistVodImageCompletion(completion(), "push")).toMatchObject({ outcome: "quarantined" });
    expect(traceDb()).toEqual(before);
    expect(Object.values(inbox()!.events)[0].reason).toBe(kind === "rejected" ? "submission-rejected" : "task-id-conflict");
    expect(await events.persistVodImageCompletion(completion(), "pull")).toEqual({ outcome: "quarantined", duplicate: true });
  });

  it("跨用户不能借用已关联 TaskID，跨 attempt 也不能复用同 TaskID", async () => {
    await begin();
    await events.persistVodImageCompletion(completion(), "push");
    await begin("task-2", "owner-2", "attempt-2");
    const before = await traces.getAiTaskTrace("task-2");
    expect(await events.persistVodImageCompletion(completion({ sessionContext: JSON.stringify({ v: 1, taskId: "task-2", attemptId: "attempt-2" }) }), "pull")).toMatchObject({ outcome: "quarantined" });
    expect(await traces.getAiTaskTrace("task-2")).toEqual(before);
    await traces.recordAiTaskProviderSubmission("task-1", "owner-1", submission("attempt-3"));
    expect(await events.persistVodImageCompletion(completion({ sessionContext: JSON.stringify({ v: 1, taskId: "task-1", attemptId: "attempt-3" }) }), "push")).toMatchObject({ outcome: "quarantined" });
  });

  it("被异常重复使用的 attempt ID 不跨用户关联", async () => {
    await begin();
    await begin("task-2", "owner-2", "attempt-1");
    expect(await events.persistVodImageCompletion(completion(), "push")).toMatchObject({ outcome: "quarantined" });
    expect(Object.values(inbox()!.events)[0].reason).toBe("correlation-conflict");
    expect((await traces.getAiTaskTrace("task-1"))?.providerTaskIds).toEqual([]);
  });

  it("相反错误结论的迟到事件隔离，不覆盖首次完成证据", async () => {
    await begin();
    await events.persistVodImageCompletion(completion({ errCode: 500 }), "push");
    expect(await events.persistVodImageCompletion(completion(), "pull")).toMatchObject({ outcome: "quarantined" });
    expect((await traces.getAiTaskTrace("task-1"))?.providerCompletions?.[0].errCode).toBe(500);
  });

  it.each(["PROCESSING", "FAIL", "finish"])("不接受非 FINISH 状态 %s", async (status) => {
    await begin();
    expect(await events.persistVodImageCompletion(completion({ status }), "pull")).toMatchObject({ outcome: "quarantined" });
    expect((await traces.getAiTaskTrace("task-1"))?.providerSubmissions?.[0].state).toBe("unknown");
  });

  it.each([
    { taskId: "" },
    { taskId: "bad/task" },
    { errCode: 1.5 },
    { errCode: "500" as unknown as number },
    { errCodeExt: "https://private.invalid/image.png" },
    { message: 123 as unknown as string },
  ])("无效完成字段隔离而不是清洗后误关联：%j", async (invalid) => {
    await begin();
    expect(await events.persistVodImageCompletion(completion(invalid), "push")).toMatchObject({ outcome: "quarantined" });
    expect(Object.values(inbox()!.events)[0].reason).toBe("invalid-completion");
    expect((await traces.getAiTaskTrace("task-1"))?.providerSubmissions?.[0].state).toBe("unknown");
  });

  it("错误信息脱敏且不落盘图片 URL、prompt、原始 SessionContext 或附加字段", async () => {
    await begin();
    const input = completion({ message: "token=private-value Bearer private-bearer https://image.invalid/private.png data:image/png;base64,AAAA prompt=不要保存的提示词" });
    Object.assign(input, { prompt: "额外提示词", output: { url: "额外图片" } });
    await events.persistVodImageCompletion(input, "push");
    const serialized = JSON.stringify(pg.documents);
    for (const secret of ["private-value", "private-bearer", "image.invalid", "base64,AAAA", "不要保存的提示词", "额外提示词", "额外图片", "sessionContext"]) expect(serialized).not.toContain(secret);
  });

  it("JSONB 重排与进程模块重载后证据、重复判定仍持久", async () => {
    await begin();
    await events.persistVodImageCompletion(completion(), "push");
    const before = await traces.getAiTaskTrace("task-1");
    expect(Object.keys(before!.providerTraces[0])).not.toEqual(["provider", "phase", "providerTaskId"]);
    vi.resetModules();
    traces = await import("./ai-task-trace-store");
    events = await import("./vod-event-store");
    expect(await traces.getAiTaskTrace("task-1")).toEqual(before);
    expect(await events.persistVodImageCompletion(completion(), "push")).toEqual({ outcome: "linked", duplicate: true });
    expect(Object.values(inbox()!.events)).toHaveLength(1);
  });

  it("容量耗尽不删除隔离证据、不写 trace，并向上传播以禁止 ACK", async () => {
    await begin();
    const full = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`event-${i}`, { outcome: "quarantined", sources: ["push"], completion: {} }]));
    pg.documents["vod-event-inbox"] = { events: full };
    const before = jsonb(pg.documents);
    await expect(events.persistVodImageCompletion(completion(), "push")).rejects.toThrow("capacity exhausted");
    expect(pg.documents).toEqual(before);
    expect(pg.rollback).toBe(1);
  });

  it("正式环境缺 DATABASE_URL 时 fail closed，不退化为内存成功", async () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("NODE_ENV", "production");
    vi.resetModules();
    traces = await import("./ai-task-trace-store");
    events = await import("./vod-event-store");
    await expect(events.persistVodImageCompletion(completion(), "push")).rejects.toThrow("DATABASE_URL");
    await expect(traces.beginAiTaskTrace({ taskId: "task-1", ownerUserId: "owner-1", route: "test" })).rejects.toThrow("DATABASE_URL");
  });

  it("明确测试环境内存实现共享串行事务，不与 trace 写入相互覆盖", async () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.resetModules();
    traces = await import("./ai-task-trace-store");
    events = await import("./vod-event-store");
    await begin();
    await Promise.all([
      events.persistVodImageCompletion(completion(), "push"),
      traces.recordAiTaskClientEvent("owner-1", { taskId: "task-1", error: "客户端观测" }),
    ]);
    expect(await traces.getAiTaskTrace("task-1")).toMatchObject({ providerSubmissions: [{ state: "accepted" }], clientEvents: [{ error: "客户端观测" }] });
    expect(await events.persistVodImageCompletion(completion(), "pull")).toEqual({ outcome: "linked", duplicate: true });
  });
});
