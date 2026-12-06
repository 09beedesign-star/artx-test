import { createHash } from "node:crypto";
import express, { type Request, type Response } from "express";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./tencent-vod-aigc", () => ({ callVodControlApi: vi.fn() }));
vi.mock("./vod-event-store", () => ({ persistVodImageCompletion: vi.fn() }));

import { createVodCallbackHandler, createVodCallbackRouter, runVodEventPollOnce, startVodEventWorker, type VodEventTransport } from "./vod-event-service";

const taskId = "251007502-AigcImageTask-12345t";
const otherId = "251007502-AigcImageTask-othert";
const now = 1_800_000_000_000;
const env = { TENCENT_VOD_CALLBACK_SIGN_KEY: "test-key", TENCENT_VOD_SUB_APP_ID: "251007502", DATABASE_URL: "postgres://test", TENCENT_VOD_EVENTS_PULL_ENABLED: "1" };
const task = { TaskId: taskId, Status: "FINISH", SessionContext: "artx:trusted", ErrCode: 0, ErrCodeExt: "", Message: "" };
const persist = () => vi.fn().mockResolvedValue({ outcome: "linked", duplicate: false });
const signed = (event = { ...task }, expiry: number | string = now / 1000 + 600) => ({
  EventType: "AigcImageTaskComplete",
  T: expiry,
  Sign: createHash("md5").update(env.TENCENT_VOD_CALLBACK_SIGN_KEY + String(expiry)).digest("hex"),
  AigcImageCompleteEvent: event,
});
function transportFor(events: unknown[] = [{ EventType: "AigcImageTaskComplete", EventHandle: "event-1", AigcImageCompleteEvent: { ...task } }]) {
  const fn = vi.fn(async (action: string) => {
    if (action === "DescribeEventConfig") return { Response: { Mode: "PULL" } };
    if (action === "DescribeTaskDetail") return { Response: { TaskType: "AigcImageTask", AigcImageTask: { ...task } } };
    if (action === "PullEvents") return { Response: { EventSet: events } };
    if (action === "ConfirmEvents") return { Response: { RequestId: "ok" } };
    throw new Error("不允许的测试 API");
  });
  return fn;
}
const asTransport = (fn: ReturnType<typeof transportFor>) => fn as VodEventTransport;
async function invoke(handler: ReturnType<typeof createVodCallbackHandler>, body: unknown, headers = {}, query = {}) {
  let status = 0;
  let json: unknown;
  const res = { status: vi.fn((value: number) => { status = value; return res; }), json: vi.fn((value: unknown) => { json = value; return res; }) };
  await handler({ body, headers, query } as Request, res as unknown as Response, vi.fn());
  return { status, json };
}
function setup(overrides: Parameters<typeof createVodCallbackHandler>[0] = {}) {
  const transport = transportFor();
  const save = persist();
  return { transport, save, handler: createVodCallbackHandler({ env: { ...env }, now: () => now, transport: asTransport(transport), persist: save, ...overrides }) };
}
const warn = vi.fn();
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

describe("VOD HTTP 路由小正文隔离", () => {
  it("真实HTTP：正常回调可达，畸形/超大/压缩正文不进云查询且不回显", async () => {
    const transport = transportFor();
    const save = persist();
    const app = express();
    app.use("/api/callbacks/tencent-vod", createVodCallbackRouter({ env, now: () => now, transport: asTransport(transport), persist: save }));
    app.use(express.json({ limit: "25mb" }));
    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/api/callbacks/tencent-vod`;
    try {
      const post = (body: string | Buffer, headers = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: body as BodyInit });
      expect((await post(JSON.stringify(signed()))).status).toBe(200);
      const { AigcImageCompleteEvent, ...auth } = signed();
      expect((await post(JSON.stringify({ ...auth, AigcImageCompleteEvent: null, AigcImageTaskCompleteEvent: AigcImageCompleteEvent }))).status).toBe(200);
      const invalid = await post("{\"private\":");
      expect(invalid.status).toBe(400);
      expect(await invalid.text()).not.toContain("private");
      expect((await post(JSON.stringify({ extra: "x".repeat(256 * 1024) }))).status).toBe(413);
      expect((await post(gzipSync(JSON.stringify(signed())), { "content-encoding": "gzip" })).status).toBe(415);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(save).toHaveBeenCalledTimes(2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe("VOD PUSH 可信回查", () => {
  it("正确签名只持久化可信详情，包含 SubAppId", async () => {
    const { handler, transport, save } = setup();
    expect(await invoke(handler, signed())).toEqual({ status: 200, json: { code: 0 } });
    expect(transport).toHaveBeenCalledWith("DescribeTaskDetail", { SubAppId: 251007502, TaskId: taskId });
    expect(save).toHaveBeenCalledWith({ taskId, sessionContext: task.SessionContext, status: "FINISH", errCode: 0, errCodeExt: "", message: "" }, "push");
  });
  it.each([undefined, null])("真实PUSH字段 AigcImageTaskCompleteEvent 经可信回查持久化，旧字段占位 %s", async placeholder => {
    const { handler, transport, save } = setup();
    const { AigcImageCompleteEvent, ...auth } = signed();
    const body = { ...auth, AigcImageCompleteEvent: placeholder, AigcImageTaskCompleteEvent: AigcImageCompleteEvent };
    expect((await invoke(handler, body)).status).toBe(200);
    expect(transport).toHaveBeenCalledWith("DescribeTaskDetail", { SubAppId: 251007502, TaskId: taskId });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ taskId, sessionContext: task.SessionContext }), "push");
  });
  it("PUSH两份非空载荷即使相同也拒绝，不任选一份查询或入库", async () => {
    const { handler, transport, save } = setup();
    expect(await invoke(handler, { ...signed(), AigcImageTaskCompleteEvent: { ...task } })).toEqual({ status: 400, json: { code: "ambiguous_image_event" } });
    expect(transport).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
  it("真实PUSH字段仍需签名，并且拒绝不一致的SessionContext", async () => {
    const { handler, transport, save } = setup();
    const { AigcImageCompleteEvent, ...auth } = signed();
    const body = { ...auth, AigcImageTaskCompleteEvent: { ...AigcImageCompleteEvent, SessionContext: "forged" } };
    expect((await invoke(handler, { ...body, Sign: "0".repeat(32) })).status).toBe(401);
    expect(transport).not.toHaveBeenCalled();
    expect((await invoke(handler, body)).status).toBe(409);
    expect(save).not.toHaveBeenCalled();
  });
  it("异常结构日志只含非空字段名和类型，不泄漏值或被截断的后置字段", async () => {
    const log = vi.fn();
    const { handler, transport, save } = setup({ warn: log });
    const { AigcImageCompleteEvent: _unused, ...auth } = signed();
    const body = { ...auth, ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`UnusedEvent${i}`, null])), UnknownImageEvent: { TaskId: taskId, privateText: "private-body-value" }, "private/path?token=secret": "hidden" };
    expect((await invoke(handler, body)).status).toBe(400);
    const text = log.mock.calls[0][0];
    expect(text).toContain("UnknownImageEvent");
    for (const hidden of ["private-body-value", "hidden", "private/path", taskId, auth.Sign, "UnusedEvent"]) expect(text).not.toContain(hidden);
    expect(transport).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
  it("URL 查询参数签名可用，冲突或数组参数拒绝", async () => {
    const { handler, transport } = setup();
    const { Sign, T, ...body } = signed();
    expect((await invoke(handler, body, {}, { Sign, T: String(T) })).status).toBe(200);
    expect((await invoke(handler, signed(), {}, { Sign: "0".repeat(32), T: String(T) })).status).toBe(401);
    expect((await invoke(handler, body, {}, { Sign: [Sign, Sign], T: String(T) })).status).toBe(401);
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("错签名不查询云 API", async () => {
    const { handler, transport, save } = setup();
    expect((await invoke(handler, { ...signed(), Sign: "0".repeat(32) })).status).toBe(401);
    expect(transport).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
  it.each([now / 1000 - 1, now / 1000, now / 1000 + 601])("拒绝过期或超过十分钟的 T：%s", async expiry => {
    const { handler, transport } = setup();
    expect((await invoke(handler, signed({ ...task }, expiry))).status).toBe(401);
    expect(transport).not.toHaveBeenCalled();
  });
  it("接受十进制字符串 T", async () => {
    expect((await invoke(setup().handler, signed({ ...task }, String(now / 1000 + 600)))).status).toBe(200);
  });
  it.each(["", "   "])("空签名密钥 fail closed", async key => {
    const { handler, transport } = setup({ env: { ...env, TENCENT_VOD_CALLBACK_SIGN_KEY: key } });
    expect((await invoke(handler, signed())).status).toBe(503);
    expect(transport).not.toHaveBeenCalled();
  });
  it("缺数据库不消费 PUSH", async () => {
    const { handler, transport } = setup({ env: { ...env, DATABASE_URL: "" } });
    expect((await invoke(handler, signed())).status).toBe(503);
    expect(transport).not.toHaveBeenCalled();
  });
  it("正文错误和 Output 篡改不会污染持久化", async () => {
    const { handler, save } = setup();
    const body = signed();
    Object.assign(body.AigcImageCompleteEvent, { ErrCode: 99, Message: "伪造消息", Output: { FileUrl: "伪造输出" } });
    expect((await invoke(handler, body)).status).toBe(200);
    expect(save.mock.calls[0][0]).toMatchObject({ errCode: 0, message: "" });
    expect(save.mock.calls[0][0]).not.toHaveProperty("Output");
  });
  it("篡改 SessionContext 拒绝，不能关联其他用户", async () => {
    const { handler, save } = setup();
    expect((await invoke(handler, signed({ ...task, SessionContext: "artx:attacker" }))).status).toBe(409);
    expect(save).not.toHaveBeenCalled();
  });
  it("篡改 TaskId 后仅可入库该 TaskId 的真实云详情", async () => {
    const transport = transportFor();
    transport.mockImplementation(async () => ({ Response: { AigcImageTask: { ...task, TaskId: otherId, SessionContext: "artx:real-other" } } }) as never);
    const save = persist();
    const { handler } = setup({ transport: asTransport(transport), persist: save });
    const body = signed();
    Object.assign(body.AigcImageCompleteEvent, { TaskId: otherId, SessionContext: undefined });
    expect((await invoke(handler, body)).status).toBe(200);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ taskId: otherId, sessionContext: "artx:real-other" }), "push");
  });
  it("可信详情 TaskId 冲突拒绝", async () => {
    const { handler, save } = setup();
    expect((await invoke(handler, signed({ ...task, TaskId: otherId }))).status).toBe(409);
    expect(save).not.toHaveBeenCalled();
  });
  it("可信详情缺 TaskId 仅回退到查询的 TaskId", async () => {
    const transport = transportFor();
    transport.mockResolvedValue({ Response: { AigcImageTask: { ...task, TaskId: undefined } } } as never);
    const save = persist();
    expect((await invoke(setup({ transport: asTransport(transport), persist: save }).handler, signed())).status).toBe(200);
    expect(save.mock.calls[0][0].taskId).toBe(taskId);
  });
  it("TaskType 冲突拒绝", async () => {
    const transport = transportFor();
    transport.mockResolvedValue({ Response: { TaskType: "AigcVideoTask", AigcImageTask: task } } as never);
    const save = persist();
    expect((await invoke(setup({ transport: asTransport(transport), persist: save }).handler, signed())).status).toBe(409);
    expect(save).not.toHaveBeenCalled();
  });
  it("可信失败完成事件仍持久化和 ACK", async () => {
    const transport = transportFor();
    transport.mockResolvedValue({ Response: { AigcImageTask: { ...task, ErrCode: -1, ErrCodeExt: "ModelGenerateFailed", Message: "云端失败" } } } as never);
    const save = persist();
    expect((await invoke(setup({ transport: asTransport(transport), persist: save }).handler, signed())).status).toBe(200);
    expect(save.mock.calls[0][0]).toMatchObject({ errCode: -1, errCodeExt: "ModelGenerateFailed", message: "云端失败" });
  });
  it("隔离持久化成功才 ACK，失败返回 503", async () => {
    const save = persist().mockResolvedValueOnce({ outcome: "quarantined", duplicate: false }).mockRejectedValueOnce(new Error("数据库不可用"));
    const { handler } = setup({ persist: save });
    expect((await invoke(handler, signed())).status).toBe(200);
    expect((await invoke(handler, signed())).status).toBe(503);
  });
  it("非目标事件明确不消费，不 ACK", async () => {
    const { handler, transport, save } = setup();
    expect((await invoke(handler, { ...signed(), EventType: "NewFileUpload" })).status).toBe(422);
    expect(transport).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
  it.each(["../../bad", "a".repeat(300), "251007502-AigcVideoTask-abc"])("拒绝非法 TaskId：%s", async id => {
    const { handler, transport } = setup();
    expect((await invoke(handler, signed({ ...task, TaskId: id }))).status).toBe(400);
    expect(transport).not.toHaveBeenCalled();
  });
  it("拒绝超大或过深正文", async () => {
    const { handler, transport } = setup();
    expect((await invoke(handler, { ...signed(), extra: "x".repeat(256 * 1024) })).status).toBe(400);
    expect((await invoke(handler, signed(), { "content-length": "999999" })).status).toBe(413);
    expect(transport).not.toHaveBeenCalled();
  });
  it("每分钟云查询独立限流且窗口结束恢复", async () => {
    let time = now;
    const { handler, transport } = setup({ now: () => time });
    for (let i = 0; i < 60; i++) expect((await invoke(handler, signed())).status).toBe(200);
    expect((await invoke(handler, signed())).status).toBe(429);
    expect(transport).toHaveBeenCalledTimes(60);
    time += 60_000;
    expect((await invoke(handler, signed())).status).toBe(200);
    expect(transport).toHaveBeenCalledTimes(61);
  });
  it("独立并发上限阻止第五个云查询", async () => {
    const transport = transportFor();
    let resolve!: (value: never) => void;
    const pending = new Promise<never>(done => { resolve = done; });
    transport.mockImplementation(() => pending);
    const { handler } = setup({ transport: asTransport(transport) });
    const flights = Array.from({ length: 4 }, () => invoke(handler, signed()));
    expect((await invoke(handler, signed())).status).toBe(429);
    expect(transport).toHaveBeenCalledTimes(4);
    resolve({ Response: { AigcImageTask: task } } as never);
    await Promise.all(flights);
  });
});

describe("VOD PULL 持久化后逐条确认", () => {
  it("成功、失败完成事件均持久化，带 SubAppId 确认", async () => {
    const events = [task, { ...task, TaskId: otherId, ErrCode: -1, ErrCodeExt: "TaskTimeout" }].map((event, i) => ({ EventType: "AigcImageTaskComplete", EventHandle: `event-${i}`, AigcImageCompleteEvent: event }));
    const transport = transportFor(events);
    const save = persist();
    const result = await runVodEventPollOnce({ env, transport: asTransport(transport), persist: save, warn });
    expect(result).toEqual({ received: 2, persisted: 2, confirmed: 2, retained: 0 });
    expect(save).toHaveBeenCalledTimes(2);
    expect(transport).toHaveBeenCalledWith("ConfirmEvents", { SubAppId: 251007502, EventHandles: ["event-0"] });
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(transport.mock.invocationCallOrder[3]);
  });
  it("持久化失败零确认", async () => {
    const transport = transportFor();
    const result = await runVodEventPollOnce({ env, transport: asTransport(transport), persist: persist().mockRejectedValue(new Error("写入失败")), warn });
    expect(result).toMatchObject({ persisted: 0, confirmed: 0, retained: 1 });
    expect(transport.mock.calls.map(call => call[0])).not.toContain("ConfirmEvents");
  });
  it("确认失败保留，重投时幂等持久化后再确认", async () => {
    const transport = transportFor();
    const original = transport.getMockImplementation()!;
    let failed = false;
    transport.mockImplementation(async action => {
      if (action === "ConfirmEvents" && !failed) { failed = true; throw new Error("确认超时"); }
      return original(action);
    });
    const save = persist().mockResolvedValue({ outcome: "linked", duplicate: true });
    const deps = { env, transport: asTransport(transport), persist: save, warn };
    expect(await runVodEventPollOnce(deps)).toMatchObject({ persisted: 1, confirmed: 0, retained: 1 });
    expect(await runVodEventPollOnce(deps)).toMatchObject({ persisted: 1, confirmed: 1, retained: 0 });
    expect(save).toHaveBeenCalledTimes(2);
  });
  it("无关事件告警且零确认", async () => {
    const transport = transportFor([{ EventType: "AigcVideoTaskComplete", EventHandle: "other" }]);
    const save = persist();
    expect(await runVodEventPollOnce({ env, transport: asTransport(transport), persist: save, warn })).toMatchObject({ confirmed: 0, retained: 1 });
    expect(save).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    expect(transport.mock.calls.map(call => call[0])).not.toContain("ConfirmEvents");
  });
  it("超过 16 条拒绝整批，不持久化不确认", async () => {
    const transport = transportFor(Array.from({ length: 17 }, () => ({})));
    const save = persist();
    await expect(runVodEventPollOnce({ env, transport: asTransport(transport), persist: save, warn })).rejects.toThrow("invalid_event_batch_size");
    expect(save).not.toHaveBeenCalled();
  });
  it("超过确认窗口的持久结果保留待重投", async () => {
    let time = now;
    const save = persist().mockImplementation(async () => { time += 25_000; return { outcome: "linked", duplicate: false }; });
    const transport = transportFor();
    expect(await runVodEventPollOnce({ env, transport: asTransport(transport), persist: save, now: () => time, warn })).toMatchObject({ persisted: 1, confirmed: 0 });
    expect(transport.mock.calls.map(call => call[0])).not.toContain("ConfirmEvents");
  });
  it("并发调用共享同一 promise，不双 poll", async () => {
    const transport = transportFor();
    const deps = { env, transport: asTransport(transport), persist: persist(), warn };
    const a = runVodEventPollOnce(deps);
    const b = runVodEventPollOnce(deps);
    expect(a).toBe(b);
    await Promise.all([a, b]);
    expect(transport.mock.calls.filter(call => call[0] === "PullEvents")).toHaveLength(1);
  });
  it("缺数据库或开关未启用不访问云端", async () => {
    const transport = transportFor();
    await expect(runVodEventPollOnce({ env: { ...env, DATABASE_URL: "" }, transport: asTransport(transport) })).rejects.toThrow("persistence_not_configured");
    await expect(runVodEventPollOnce({ env: { ...env, TENCENT_VOD_EVENTS_PULL_ENABLED: "0" }, transport: asTransport(transport) })).rejects.toThrow("pull_disabled");
    expect(transport).not.toHaveBeenCalled();
  });
});

describe("VOD worker 单模式与停止", () => {
  it("startup PUSH 零 PullEvents，输出明确状态", async () => {
    vi.useFakeTimers();
    const transport = transportFor();
    transport.mockResolvedValue({ Response: { Mode: "PUSH" } } as never);
    const worker = startVodEventWorker({ env, transport: asTransport(transport), persist: persist(), warn });
    await vi.advanceTimersByTimeAsync(100_000);
    expect(worker.getStatus().state).toBe("push_mode");
    expect(transport.mock.calls.map(call => call[0])).toEqual(["DescribeEventConfig"]);
    await worker.stop();
  });
  it("缺数据库和未开启均不启动", async () => {
    vi.useFakeTimers();
    const transport = transportFor();
    const missing = startVodEventWorker({ env: { ...env, DATABASE_URL: "" }, transport: asTransport(transport) });
    const disabled = startVodEventWorker({ env: { ...env, TENCENT_VOD_EVENTS_PULL_ENABLED: undefined }, transport: asTransport(transport) });
    expect(missing.getStatus().state).toBe("missing_database");
    expect(disabled.getStatus().state).toBe("disabled");
    await vi.advanceTimersByTimeAsync(100_000);
    expect(transport).not.toHaveBeenCalled();
    await missing.stop();
    await disabled.stop();
  });
  it("stop 等待在途处理，清除定时器并停止后续 poll", async () => {
    vi.useFakeTimers();
    const transport = transportFor();
    let finish!: () => void;
    const save = persist().mockImplementation(() => new Promise(resolve => { finish = () => resolve({ outcome: "linked", duplicate: false }); }));
    const worker = startVodEventWorker({ env, transport: asTransport(transport), persist: save, warn });
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledTimes(1);
    let stopped = false;
    const stopping = worker.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(worker.getStatus().state).toBe("stopped");
    await vi.advanceTimersByTimeAsync(100_000);
    expect(transport.mock.calls.filter(call => call[0] === "PullEvents")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("超时不启动第二个在途 poll，stop 最终退出", async () => {
    vi.useFakeTimers();
    const transport = transportFor();
    const original = transport.getMockImplementation()!;
    let release!: (value: never) => void;
    transport.mockImplementation(async action => action === "PullEvents" ? new Promise<never>(resolve => { release = resolve; }) : original(action));
    const worker = startVodEventWorker({ env, transport: asTransport(transport), persist: persist(), timeoutMs: 100, intervalMs: 100, warn });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(worker.getStatus().state).toBe("error");
    expect(transport.mock.calls.filter(call => call[0] === "PullEvents")).toHaveLength(1);
    const stopping = worker.stop();
    release({ Response: { EventSet: [] } } as never);
    await stopping;
    expect(worker.getStatus().state).toBe("stopped");
    expect(vi.getTimerCount()).toBe(0);
  });
});
