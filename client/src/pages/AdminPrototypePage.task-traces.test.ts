import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/contexts/AuthContext", () => ({ useAuth: vi.fn() }));

import { buildAiTaskTraceRows, fetchAiTaskTraces, type AiTaskTrace } from "./AdminPrototypePage";

const trace = (overrides: Partial<AiTaskTrace> = {}): AiTaskTrace => ({
  taskId: "site-123",
  generationId: "batch-456",
  ownerUserId: "user-1",
  parentTaskId: "parent-789",
  source: "canvas",
  route: "/api/ai/image/generate",
  status: "failed",
  phase: "failure",
  error: "供应商响应失败",
  providerTaskIds: ["upstream-1", "upstream-2"],
  providerRequestIds: ["request-1", "request-2"],
  clientEvents: [],
  createdAt: 1796544000000,
  updatedAt: 1796544010000,
  ...overrides,
});

afterEach(() => vi.unstubAllGlobals());

describe("后台全流程任务检索", () => {
  it("保留成功、失败与未知任务及全部真实上游 ID", () => {
    const rows = buildAiTaskTraceRows([
      trace(),
      trace({ taskId: "success-1", status: "completed", phase: "complete", error: undefined }),
      trace({ taskId: "unknown-1", status: "unknown", phase: "unknown" }),
    ]);
    expect(rows).toHaveLength(3);
    expect(rows[0].ids).toEqual([
      { label: "站内 taskId", value: "site-123", missing: false },
      { label: "父任务 parentTaskId", value: "parent-789", missing: false },
      { label: "上游任务 providerTaskIds 1", value: "upstream-1" },
      { label: "上游任务 providerTaskIds 2", value: "upstream-2" },
      { label: "上游请求 providerRequestIds 1", value: "request-1" },
      { label: "上游请求 providerRequestIds 2", value: "request-2" },
    ]);
    expect(rows[0].meta).toContain("来源 source: canvas");
    expect(rows[0].submeta).toContain("创建 createdAt:");
    expect(rows[0].submeta).toContain("更新 updatedAt:");
    expect(rows[0].detail).toContain("阶段 phase: failure");
    expect(rows[0].detail).toContain("错误 error: 供应商响应失败");
    expect(rows[1].valueLabel).toBe("completed");
    expect(rows[2].valueLabel).toBe("响应未知 (unknown)");
    expect(rows[2].detail).toContain("阶段 phase: 响应未知 (unknown)");
  });

  it("缺失上游 ID 显示未记录，不用站内或批次 ID 冒充上游 ID", () => {
    const row = buildAiTaskTraceRows([trace({ parentTaskId: undefined, providerTaskIds: [], providerRequestIds: [] })])[0];
    expect(row.ids.slice(1)).toEqual([
      { label: "父任务 parentTaskId", value: "未创建", missing: true },
      { label: "上游任务 providerTaskIds", value: "未记录", missing: true },
      { label: "上游请求 providerRequestIds", value: "未记录", missing: true },
    ]);
  });

  it("区分预检未调用与响应未知，不把无编号断言为未受理", () => {
    const rows = buildAiTaskTraceRows([
      trace({ providerResponseStatus: "not_started", phase: "preflight" }),
      trace({ providerResponseStatus: "unknown", phase: "unknown", providerTaskIds: [], providerRequestIds: [] }),
      trace({ providerResponseStatus: "observed" }),
    ]);
    expect(rows[0].detail).toContain("上游响应: 未开始调用");
    expect(rows[1].detail).toContain("响应未知，不能据此判断上游未受理");
    expect(rows[1].ids.some((id) => id.value === "未记录")).toBe(true);
    expect(rows[2].detail).toContain("上游响应: 已收到响应标识");
  });

  it("客户端自报及追加事件始终标明未核验", () => {
    const event = { status: "unknown", phase: "request", error: "网络断开", createdAt: 1796544010000 };
    const rows = buildAiTaskTraceRows([
      trace({ route: "client-event", clientEvents: [event] }),
      trace({ status: "completed", clientEvents: [event] }),
    ]);
    expect(rows[0].meta).toContain("客户端自报 · 未核验");
    expect(rows[0].valueLabel).toBe("客户端自报 · 未核验");
    expect(rows[1].valueLabel).toBe("completed");
    for (const row of rows) {
      expect(row.detail).toContain("客户端自报（未核验）: 响应未知 (unknown) · request · 网络断开");
    }
  });

  it("独立请求 trace 接口，转义搜索词并复用现有后台登录令牌", async () => {
    vi.stubGlobal("localStorage", { getItem: vi.fn().mockReturnValue(JSON.stringify({ token: "admin-token" })) });
    const traces = [trace(), trace({ status: "completed" })];
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ traces }) });
    vi.stubGlobal("fetch", fetch);
    const signal = new AbortController().signal;
    expect(await fetchAiTaskTraces(" request-1 &? ", signal)).toEqual(traces);
    expect(fetch).toHaveBeenCalledWith("/api/admin/ai-task-traces?query=request-1%20%26%3F", {
      headers: { Authorization: "Bearer admin-token" }, signal,
    });
  });

  it("无令牌时不发请求，接口失败或错误格式不伪装成空列表", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("localStorage", { getItem: () => null });
    await expect(fetchAiTaskTraces("")).rejects.toThrow("未找到后台登录令牌");
    expect(fetch).not.toHaveBeenCalled();
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify({ token: "admin-token" }) });
    fetch.mockResolvedValueOnce({ ok: false, json: async () => ({ error: "没有访问权限" }) });
    await expect(fetchAiTaskTraces("")).rejects.toThrow("没有访问权限");
    fetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    await expect(fetchAiTaskTraces("")).rejects.toThrow("全流程任务接口返回格式无效");
  });
});
