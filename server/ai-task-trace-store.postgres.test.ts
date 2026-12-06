import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderTrace } from "./ai-task-context";
import type { AiTaskTrace } from "./ai-task-trace-store";

type Database = { tasks: Record<string, AiTaskTrace> };
const postgres = vi.hoisted(() => ({
  document: null as Database | null,
  construct: vi.fn(),
  load: vi.fn<() => Promise<Database | null>>(),
  save: vi.fn<(db: Database) => Promise<void>>(),
}));

vi.mock("./postgres-json-store", () => ({
  PostgresJsonDocumentStore: class {
    constructor(...args: unknown[]) { postgres.construct(...args); }
    load = postgres.load;
    async transaction<T>(fn: (tx: { load: typeof postgres.load; save: typeof postgres.save }) => Promise<T>) {
      return fn({ load: postgres.load, save: postgres.save });
    }
  },
}));

let store: typeof import("./ai-task-trace-store");
const entry: ProviderTrace = {
  providerTaskId: "provider-task", providerRequestId: "provider-request", provider: "VOD", phase: "create",
};
const begin = (taskId = "task-1") => store.beginAiTaskTrace({ taskId, ownerUserId: "owner-1", route: "/api/images/tasks" });
const record = (entries: ProviderTrace[]) => store.recordAiTaskProviderTrace("task-1", "owner-1", entries);

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv("DATABASE_URL", "postgresql://trace-test.invalid/trace-test");
  postgres.document = null;
  postgres.save.mockImplementation(async (db) => {
    postgres.document = JSON.parse(JSON.stringify(db));
  });
  postgres.load.mockImplementation(async () => {
    if (!postgres.document) return null;
    const loaded: Database = JSON.parse(JSON.stringify(postgres.document));
    // 模拟 JSONB 回读：省略 undefined，键按长度、同长度按字节序重新排列。
    for (const trace of Object.values(loaded.tasks)) {
      trace.providerTraces = trace.providerTraces.map((value) => Object.fromEntries(
        Object.entries(value).sort(([a], [b]) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0)),
      ));
    }
    return loaded;
  });
  store = await import("./ai-task-trace-store");
  expect(postgres.construct).toHaveBeenCalledWith("postgresql://trace-test.invalid/trace-test", "ai-task-traces");
});

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

describe("Postgres JSONB 任务追踪行为", () => {
  it("两阶段提交经 JSONB 回读保留 accepted 编号和未决 unknown，旧编号不改变未知结论", async () => {
    await begin();
    const first = { attemptId: "first-attempt", provider: "picwish", phase: "segmentation", state: "unknown" as const };
    const second = { attemptId: "second-attempt", provider: "picwish", phase: "r-background", state: "unknown" as const };
    await store.recordAiTaskProviderSubmission("task-1", "owner-1", first);
    await record([{ providerTaskId: "cutout-task", provider: "picwish" }]);
    await store.recordAiTaskProviderSubmission("task-1", "owner-1", { ...first, state: "accepted", providerTaskId: "cutout-task" });
    await store.recordAiTaskProviderSubmission("task-1", "owner-1", second);
    await record([{ providerRequestId: "second-response-header", provider: "picwish" }]);
    await store.finishAiTaskTrace("task-1", "owner-1", { status: "failed", providerStarted: true });
    vi.resetModules();
    store = await import("./ai-task-trace-store");
    expect(await store.getAiTaskTrace("task-1")).toMatchObject({
      phase: "unknown", providerResponseStatus: "unknown", providerTaskIds: ["cutout-task"],
      providerSubmissions: [{ ...first, state: "accepted", providerTaskId: "cutout-task" }, second],
    });
    expect((await store.listAiTaskTraces("second-attempt"))[0].taskId).toBe("task-1");
  });

  it("终态更新写失败不会把 JSONB 中 unknown 改成 accepted，已保存 TaskID 不丢", async () => {
    await begin();
    const submission = { attemptId: "attempt", provider: "VOD", phase: "create", state: "unknown" as const };
    await store.recordAiTaskProviderSubmission("task-1", "owner-1", submission);
    await record([entry]);
    const error = new Error("终态落盘失败");
    postgres.save.mockRejectedValueOnce(error);
    await expect(store.recordAiTaskProviderSubmission("task-1", "owner-1", { ...submission, state: "accepted", providerTaskId: "provider-task" })).rejects.toBe(error);
    expect(await store.getAiTaskTrace("task-1")).toMatchObject({ providerTaskIds: ["provider-task"], providerSubmissions: [submission], providerResponseStatus: "unknown" });
  });

  it("事务回读确实改变键序，反复记录同一供应商追踪仍只保留一条", async () => {
    await begin();
    await record([entry]);
    const loaded = (await store.getAiTaskTrace("task-1"))!;
    expect(loaded.providerTraces).toEqual([entry]);
    expect(Object.keys(loaded.providerTraces[0])).toEqual(["phase", "provider", "providerTaskId", "providerRequestId"]);
    expect(Object.keys(loaded.providerTraces[0])).not.toEqual(Object.keys(entry));

    for (let i = 0; i < 3; i++) {
      const result = await record([entry, { ...entry }]);
      expect(result.providerTraces).toEqual([entry]);
    }
    expect(await store.getAiTaskTrace("task-1")).toMatchObject({
      providerTraces: [entry], providerTaskIds: ["provider-task"], providerRequestIds: ["provider-request"],
      providerTaskId: "provider-task", providerRequestId: "provider-request",
      providerStarted: true, providerResponseStatus: "observed", phase: "provider",
    });
    expect(postgres.save).toHaveBeenCalledTimes(5);
  });

  it.each([
    { providerTaskId: "provider-task" },
    { providerRequestId: "provider-request" },
    { providerTaskId: "provider-task", providerRequestId: "provider-request" },
    { providerTaskId: "provider-task", provider: "VOD" },
    { providerRequestId: "provider-request", phase: "create" },
  ] satisfies ProviderTrace[])("回读缺失字段与显式 undefined 等价：%j", async (partial) => {
    await begin();
    await record([partial]);
    const loaded = (await store.getAiTaskTrace("task-1"))!;
    expect(loaded.providerTraces).toEqual([partial]);
    for (const key of ["providerTaskId", "providerRequestId", "provider", "phase"] as const) {
      if (!(key in partial)) expect(Object.hasOwn(loaded.providerTraces[0], key)).toBe(false);
    }
    const explicit: ProviderTrace = { providerTaskId: undefined, providerRequestId: undefined, provider: undefined, phase: undefined, ...partial };
    expect((await record([explicit, partial])).providerTraces).toEqual([partial]);
    expect((await store.getAiTaskTrace("task-1"))?.providerTraces).toEqual([partial]);
  });

  it.each([
    ["providerTaskId", "other-task"],
    ["providerRequestId", "other-request"],
    ["provider", "other-provider"],
    ["phase", "poll"],
  ] as const)("%s 不同时保留独立追踪，重复回读不再追加", async (key, value) => {
    await begin();
    await record([entry]);
    const changed = { ...entry, [key]: value };
    await record([changed]);
    await record([entry, changed]);
    const result = (await store.getAiTaskTrace("task-1"))!;
    expect(result.providerTraces).toEqual([entry, changed]);
    expect(result.providerTaskIds).toEqual(key === "providerTaskId" ? [entry.providerTaskId, value] : [entry.providerTaskId]);
    expect(result.providerRequestIds).toEqual(key === "providerRequestId" ? [entry.providerRequestId, value] : [entry.providerRequestId]);
  });

  it("按清洗后字段去重，而不是按输入原文去重", async () => {
    await begin();
    await record([entry]);
    await record([{ ...entry, providerTaskId: "provider-task!", provider: "VOD!", phase: "create!" }]);
    expect((await store.getAiTaskTrace("task-1"))?.providerTraces).toEqual([entry]);
  });

  it("重启中断提示先核查供应商，保留全部关联且不重新受理或自动恢复", async () => {
    await begin();
    await record([entry]);
    await begin("done");
    await store.finishAiTaskTrace("done", "owner-1", { status: "completed" });
    const completed = await store.getAiTaskTrace("done");

    expect(await store.failInterruptedAiTaskTraces()).toBe(1);
    const interrupted = (await store.getAiTaskTrace("task-1"))!;
    expect(interrupted).toMatchObject({
      status: "failed", phase: "interrupted", httpStatus: 503,
      error: "任务执行中断，请先核查已关联的供应商任务，避免重复提交",
      providerTaskId: "provider-task", providerTaskIds: ["provider-task"],
      providerRequestId: "provider-request", providerRequestIds: ["provider-request"], providerTraces: [entry],
    });
    expect(interrupted.error).not.toContain("请重新生成");
    expect(await begin()).toEqual({ created: false, trace: interrupted });
    expect(await store.failInterruptedAiTaskTraces()).toBe(0);
    expect(await store.getAiTaskTrace("done")).toEqual(completed);
    expect(await store.getAiTaskTrace("task-1")).toEqual(interrupted);
  });
});
