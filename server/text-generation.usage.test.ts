import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import sharp from "sharp";
import {
  DEFAULT_TEXT_MODEL,
  FALLBACK_TEXT_MODEL,
  HISTORICAL_TEXT_MODEL_IDS,
  PRIMARY_TEXT_MODEL,
  SELECTABLE_TEXT_MODEL_IDS,
  SUPPORTED_TEXT_MODEL_IDS,
  TEXT_MODEL_FALLBACK_CHAIN,
  getTextModelDisplayName,
  isKnownTextModelId,
  isSelectableTextModelId,
  resolveRequestedTextModel,
  resolveTextModelFallbackChain,
} from "../shared/text-models";

const C = "claude-opus-5-5";
const L = "gpt-6-luna";
const D = "deepseek-v4-flash";
const TEXT_KEYS = [C, L]; // 共用 AI_TEXT_API_KEY 的前两个候选

const ENV_KEYS = [
  "AI_TEXT_API_KEY", "AI_TEXT_API_KEY_OVERRIDE", "AI_TEXT_MODEL", "AI_TEXT_BASE_URL",
  "AI_IMAGE_API_KEY", "AI_IMAGE_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL",
  "AI_DEEPSEEK_API_KEY", "AI_TEXT_CANDIDATE_TIMEOUT_MS", "OTHER_API_KEY",
];

beforeEach(() => {
  for (const name of ENV_KEYS) {
    vi.stubEnv(name, "");
    delete process.env[name];
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function loadGenerateText() {
  vi.resetModules();
  return (await import("./text-generation")).generateText;
}

function respond(content = "完成", extra: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({ choices: [{ message: { content } }], ...extra }), { status: 200 });
}
function fail(status = 503, message = "上游暂不可用") {
  return new Response(JSON.stringify({ error: { message } }), { status });
}

function setupFetch(handler?: (url: string, init: RequestInit, model: string) => unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (handler) {
      const model = JSON.parse(String(init.body)).model as string;
      return handler(url, init, model);
    }
    return respond();
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    calls,
    body: (call: { init: RequestInit }) => JSON.parse(String(call.init.body)),
    models: () => calls.map((call) => JSON.parse(String(call.init.body)).model as string),
  };
}

function configureTextKeys() {
  vi.stubEnv("AI_TEXT_API_KEY", "mock-text-key");
  vi.stubEnv("AI_DEEPSEEK_API_KEY", "mock-deepseek-key");
  vi.stubEnv("AI_TEXT_BASE_URL", "https://provider.example");
}

describe("三级降级链与可选列表", () => {
  it("默认 Claude 第一、Luna 第二、DS 第三；三级型号均可手动选择", () => {
    expect(PRIMARY_TEXT_MODEL).toBe(C);
    expect(DEFAULT_TEXT_MODEL).toBe(L);
    expect(FALLBACK_TEXT_MODEL).toBe(D);
    expect(TEXT_MODEL_FALLBACK_CHAIN).toEqual([C, L, D]);
    expect(SELECTABLE_TEXT_MODEL_IDS).toEqual([C, L, D]);
    expect(SUPPORTED_TEXT_MODEL_IDS).toEqual([C, L, D]);
    expect(HISTORICAL_TEXT_MODEL_IDS).toContain("claude-opus-5");
    expect(isKnownTextModelId(C)).toBe(true);
    expect(isKnownTextModelId(L)).toBe(true);
    expect(isKnownTextModelId(D)).toBe(true);
  });

  it.each([
    [C, [C, L, D]],
    [L, [L, C, D]],
    [D, [D, C, L]],
  ] as const)("共享 helper 仅 manual 时将 %s 提前且去重", (model, chain) => {
    expect(isSelectableTextModelId(` ${model} `)).toBe(true);
    expect(resolveRequestedTextModel(` ${model} `)).toBe(model);
    expect(resolveTextModelFallbackChain(` ${model} `, "manual")).toEqual(chain);
    expect(resolveTextModelFallbackChain(model)).toEqual([C, L, D]);
  });

  it.each([undefined, "", "auto", " AUTO ", "unknown", "gpt-4o", "claude-opus-5"])(
    "共享 helper 对无效/历史型号 %s 不启用手动优先", (model) => {
      expect(isSelectableTextModelId(model)).toBe(false);
      expect(resolveRequestedTextModel(model)).toBe(L);
      expect(resolveTextModelFallbackChain(model, "manual")).toEqual([C, L, D]);
    },
  );

  it.each([C, L, D])("手动选择 %s 健康时首跳即成功，保留真实型号和 usage", async (model) => {
    configureTextKeys();
    const { calls, body, models } = setupFetch(() => respond("手动完成", {
      usage: { prompt_tokens: 21, completion_tokens: 8 },
    }));
    const generateText = await loadGenerateText();

    await expect(generateText({ prompt: "测试", model, modelSelection: "manual" })).resolves.toEqual({
      text: "手动完成", model, usage: { promptTokens: 21, completionTokens: 8 },
    });
    expect(models()).toEqual([model]);
    expect(calls[0].init.headers).toMatchObject({
      Authorization: `Bearer ${model === D ? "mock-deepseek-key" : "mock-text-key"}`,
    });
    expect(body(calls[0])).not.toHaveProperty("modelSelection");
  });

  it.each([
    [C, [C, L, D]],
    [L, [L, C, D]],
    [D, [D, C, L]],
  ] as const)("手动选择 %s 失败后余下候选按原顺序兜底，返回实际成功型号", async (model, chain) => {
    configureTextKeys();
    const { calls, models } = setupFetch((_u, _i, candidate) => candidate === chain[2]
      ? respond("末候选完成", { usage: { prompt_tokens: 12, completion_tokens: 3 } })
      : fail(503));
    const generateText = await loadGenerateText();

    await expect(generateText({ prompt: "测试", model, modelSelection: "manual" })).resolves.toEqual({
      text: "末候选完成", model: chain[2], usage: { promptTokens: 12, completionTokens: 3 },
    });
    expect(models()).toEqual(chain);
    expect(calls).toHaveLength(3);
  });

  it.each([
    [C, L],
    [L, C],
    [D, C],
  ])("手动选择 %s 首跳失败后下一候选 %s 成功即停止", async (model, fallback) => {
    configureTextKeys();
    const { models } = setupFetch((_u, _i, candidate) => candidate === model ? fail() : respond());
    const generateText = await loadGenerateText();

    await expect(generateText({ prompt: "测试", model, modelSelection: "manual" }))
      .resolves.toMatchObject({ model: fallback });
    expect(models()).toEqual([model, fallback]);
  });

  describe.each([undefined, "auto"] as const)("非手动标记 %s", (selection) => {
    it.each([undefined, C, L, D, "auto", "claude-opus-5", "unknown"])(
      "显式型号 %s 不改完整三级链", async (model) => {
        configureTextKeys();
        const { models } = setupFetch((_u, _i, candidate) => candidate === D ? respond() : fail());
        const generateText = await loadGenerateText();

        await expect(generateText({ prompt: "测试", model, modelSelection: selection as "manual" | undefined }))
          .resolves.toMatchObject({ model: D });
        expect(models()).toEqual([C, L, D]);
      },
    );
  });

  it.each(["auto", "gpt-4o", "claude-opus-5", "unknown", ""])(
    "manual 配合非当前型号 %s 时仍按默认链执行", async (model) => {
      configureTextKeys();
      const { models } = setupFetch((_u, _i, candidate) => candidate === D ? respond() : fail());
      const generateText = await loadGenerateText();

      await expect(generateText({ prompt: "测试", model, modelSelection: "manual" })).resolves.toMatchObject({ model: D });
      expect(models()).toEqual([C, L, D]);
    },
  );

  it("显式 DEFAULT_TEXT_MODEL 无标记及运行时 auto 标记仍 Claude 首跳，无跨请求粘性", async () => {
    configureTextKeys();
    const { models } = setupFetch();
    const generateText = await loadGenerateText();

    await generateText({ prompt: "测试", model: L, modelSelection: "manual" });
    await generateText({ prompt: "测试", model: DEFAULT_TEXT_MODEL });
    await generateText({ prompt: "测试", model: D, modelSelection: "auto" as never });
    expect(models()).toEqual([L, C, C]);
  });

  it("历史 model 参数与旧 AI_TEXT_MODEL 都不能改变上游首选型号", async () => {
    configureTextKeys();
    vi.stubEnv("AI_TEXT_MODEL", "gpt-6-luna");
    const { calls, body } = setupFetch();
    const generateText = await loadGenerateText();

    await expect(generateText({ prompt: "你好", model: D })).resolves.toMatchObject({ model: C });
    expect(calls).toHaveLength(1);
    expect(body(calls[0]).model).toBe(C);
    expect(calls[0].init.headers).toMatchObject({ Authorization: "Bearer mock-text-key" });
    expect(String(calls[0].url)).toContain("/v1/chat/completions");
  });

  it.each(["claude-opus-5", "claude-sonnet-5", "gpt-5.5", L, D, "unknown", "", " responses-only "])(
    "input.model 和 AI_TEXT_MODEL 均为 %s 时健康链首个候选仍是 Claude",
    async (model) => {
      configureTextKeys();
      vi.stubEnv("AI_TEXT_MODEL", model);
      const { calls, body } = setupFetch();
      const generateText = await loadGenerateText();

      await generateText({ prompt: "测试", model });
      expect(body(calls[0]).model).toBe(C);
      expect(calls).toHaveLength(1);
    },
  );

  it("首个候选保留 usage 与 temperature", async () => {
    configureTextKeys();
    const { calls, body } = setupFetch((_u, _i, model) => model === C
      ? respond("已生成文案", { usage: { prompt_tokens: 812, completion_tokens: 216 } })
      : respond());
    const generateText = await loadGenerateText();

    await expect(generateText({ prompt: "生成产品文案" })).resolves.toEqual({
      text: "已生成文案",
      model: C,
      usage: { promptTokens: 812, completionTokens: 216 },
    });
    expect(body(calls[0])).toMatchObject({ model: C, temperature: 0.7 });
  });

  it("全缺凭据时明确失败，不借用图片或 OpenAI 凭据", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "mock-image-key");
    vi.stubEnv("OPENAI_API_KEY", "mock-openai-key");
    const { fetchMock } = setupFetch();
    const generateText = await loadGenerateText();

    await expect(generateText({ prompt: "测试" })).rejects.toThrow("Missing AI_TEXT_API_KEY");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([C, L, D])("手动选择 %s 全缺凭据时逐候选明确报错，错误聚合不为空", async (model) => {
    const { fetchMock } = setupFetch();
    const generateText = await loadGenerateText();

    const error = await generateText({ prompt: "测试", model, modelSelection: "manual" }).catch((error: Error) => error);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain(`${C}: Missing AI_TEXT_API_KEY`);
    expect(String(error)).toContain(`${L}: Missing AI_TEXT_API_KEY`);
    expect(String(error)).toContain(`${D}: Missing AI_DEEPSEEK_API_KEY`);
    expect(String(error).indexOf(`${model}: Missing`)).toBeLessThan(String(error).indexOf("；"));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("手动 DS 缺凭据时仍可回退 Claude，DS 缺凭据且余下全失败时保留全部原因", async () => {
    vi.stubEnv("AI_TEXT_API_KEY", "mock-text-key");
    let failRequests = false;
    const { fetchMock, models } = setupFetch(() => failRequests ? fail(503) : respond());
    const generateText = await loadGenerateText();

    await expect(generateText({ prompt: "测试", model: D, modelSelection: "manual" })).resolves.toMatchObject({ model: C });
    failRequests = true;
    const error = await generateText({ prompt: "测试", model: D, modelSelection: "manual" }).catch((error: Error) => error);
    expect(String(error)).toContain(`${D}: Missing AI_DEEPSEEK_API_KEY`);
    expect(String(error)).toContain(`${C}: Chat HTTP 503`);
    expect(String(error)).toContain(`${L}: Chat HTTP 503`);
    expect(models()).toEqual([C, C, L]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([401, 429, 503])("未配置 DS 时 HTTP %s 只尝试共用文本 key 的两次候选", async (status) => {
    vi.stubEnv("AI_TEXT_API_KEY", "test-text-key");
    vi.stubEnv("AI_TEXT_BASE_URL", "https://provider.example");
    const { fetchMock, models } = setupFetch(() => fail(status));
    const generateText = await loadGenerateText();

    const error = await generateText({ prompt: "测试" }).catch((error: Error) => error);
    expect(String(error)).toContain("文本请求失败");
    expect(String(error)).toContain(`Chat HTTP ${status}`);
    expect(String(error)).toContain("上游暂不可用");
    expect(models()).toEqual([C, L]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(["empty", "reasoning-only", "network"])("未配置 DS 时 %s 不借用其他凭据", async (failure) => {
    vi.stubEnv("AI_TEXT_API_KEY", "test-text-key");
    vi.stubEnv("AI_IMAGE_API_KEY", "mock-image-key");
    vi.stubEnv("OPENAI_API_KEY", "mock-openai-key");
    const { models } = setupFetch((_u, _i, model) => {
      if (failure === "network") throw new TypeError("network unavailable");
      return new Response(JSON.stringify({ choices: [{ message: failure === "reasoning-only" ? { reasoning_content: "只有推理" } : { content: "" } }] }), { status: 200 });
    });
    const generateText = await loadGenerateText();

    await expect(generateText({ prompt: "测试" })).rejects.toThrow(failure === "network" ? "network unavailable" : "文本模型未返回正文");
    expect(models()).toEqual([C, L]);
  });

  it("空正文按模型链降级，但不触发 responses 协议兜底", async () => {
    vi.stubEnv("AI_TEXT_API_KEY", "test-text-key");
    vi.stubEnv("AI_TEXT_BASE_URL", "https://provider.example");
    const { calls, models } = setupFetch(() => new Response(
      JSON.stringify({ choices: [{ message: { content: "" } }] }), { status: 200 },
    ));
    const generateText = await loadGenerateText();

    await expect(generateText({ prompt: "测试" })).rejects.toThrow("文本模型未返回正文");
    expect(models()).toEqual([C, L]);
    expect(String(calls[0].url)).not.toContain("/responses");
  });

  it("凭据脱敏、限长，不回传原始响应体", async () => {
    vi.stubEnv("AI_TEXT_API_KEY", "mock-text-key");
    vi.stubEnv("AI_TEXT_API_KEY_OVERRIDE", "mock-override-key");
    vi.stubEnv("AI_IMAGE_API_KEY", "mock-image-key");
    vi.stubEnv("OPENAI_API_KEY", "mock-openai-key");
    vi.stubEnv("OTHER_API_KEY", "mock-other-key");
    const keys = ["mock-text-key", "mock-override-key", "mock-image-key", "mock-openai-key", "mock-other-key"];
    const { fetchMock } = setupFetch(() => new Response(JSON.stringify({
      error: { message: `鉴权失败 ${keys.join(" ")} ${"长".repeat(2000)}` },
      raw: "不得抛出整个body",
    }), { status: 401 }));
    const generateText = await loadGenerateText();

    const error = await generateText({ prompt: "测试" }).catch((error: Error) => error);
    expect(String(error)).toContain("[REDACTED]");
    for (const key of keys) expect(String(error)).not.toContain(key);
    expect(String(error)).not.toMatch(/raw-only|不得抛出整个body/);
    expect(String(error).length).toBeLessThan(1200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("降级切换与凭据边界", () => {
  it.each([
    ["https://provider.example", "https://provider.example/v1/chat/completions"],
    ["https://provider.example/v1/", "https://provider.example/v1/chat/completions"],
  ])("三级共用 baseURL %s；文本候选共用 override、DS 用独立 key，返回 DS 的 usage", async (baseUrl, endpoint) => {
    vi.stubEnv("AI_TEXT_API_KEY", "mock-text-key");
    vi.stubEnv("AI_TEXT_API_KEY_OVERRIDE", "mock-override-key");
    vi.stubEnv("AI_DEEPSEEK_API_KEY", "mock-deepseek-key");
    vi.stubEnv("AI_TEXT_BASE_URL", baseUrl);
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example");
    vi.stubEnv("OPENAI_BASE_URL", "https://openai.example");
    const { calls, body, models } = setupFetch((_u, _i, model) => model === D
      ? respond("备用完成", { usage: { prompt_tokens: 123, completion_tokens: 45 } })
      : fail(503, "主服务不可用"));
    const generateText = await loadGenerateText();

    await expect(generateText({ prompt: "测试", model: "unknown" })).resolves.toEqual({
      text: "备用完成", model: D, usage: { promptTokens: 123, completionTokens: 45 },
    });
    expect(models()).toEqual([C, L, D]);
    expect(calls.map((call) => call.url)).toEqual([endpoint, endpoint, endpoint]);
    expect(calls[0].init.headers).toMatchObject({ Authorization: "Bearer mock-override-key" });
    expect(calls[1].init.headers).toMatchObject({ Authorization: "Bearer mock-override-key" });
    expect(calls[2].init.headers).toMatchObject({ Authorization: "Bearer mock-deepseek-key" });
    expect(body(calls[2])).toEqual({
      ...body(calls[0]), model: D,
      messages: [body(calls[2]).messages[0], ...body(calls[0]).messages.slice(1)],
    });
    expect(body(calls[2]).messages[0].content).toContain("本次实际执行的模型名称是：DeepSeek V4 Flash");
  });

  it.each(["仅文本 key", "仅 DS", "仅 DS 且不借用图片 base", "仅 DS 且不借用 OpenAI base"])(
    "%s 凭据配置可用，不向缺 key 的候选发请求", async (configured) => {
      const textOnly = configured === "仅文本 key";
      vi.stubEnv(textOnly ? "AI_TEXT_API_KEY" : "AI_DEEPSEEK_API_KEY", "mock-only-key");
      vi.stubEnv(configured.includes("图片") ? "AI_IMAGE_BASE_URL" : configured.includes("OpenAI") ? "OPENAI_BASE_URL" : "AI_TEXT_BASE_URL", "https://provider.example/v1");
      const { calls, body } = setupFetch();
      const generateText = await loadGenerateText();
      const model = textOnly ? C : D;

      await expect(generateText({ prompt: "测试" })).resolves.toMatchObject({ text: "完成", model });
      expect(calls).toHaveLength(1);
      expect(body(calls[0]).model).toBe(model);
      expect(calls[0].init.headers).toMatchObject({ Authorization: "Bearer mock-only-key" });
      expect(calls[0].url).toBe(configured.includes("base")
        ? "https://token.bkeel.com/v1/chat/completions"
        : "https://provider.example/v1/chat/completions");
    },
  );

  it.each([401, 429, 503, "network", "body", "empty", "whitespace", "reasoning-only"])(
    "文本候选 %s 后切到 DS，不调用 responses 协议", async (failure) => {
      configureTextKeys();
      const { calls, body, models } = setupFetch((_u, _i, model) => {
        if (model === D) return respond("备用正文");
        if (failure === "network") throw new TypeError("fetch failed");
        if (failure === "body") return { ok: true, status: 200, text: async () => { throw new Error("body interrupted"); } } as Response;
        if (typeof failure === "number") return fail(failure, "上游失败");
        return new Response(JSON.stringify({ choices: [{ message: failure === "reasoning-only" ? { reasoning_content: "只有推理不是正文" } : { content: failure === "empty" ? "" : " \n\t " } }] }), { status: 200 });
      });
      const generateText = await loadGenerateText();

      const result = await generateText({ prompt: "测试" });
      expect(result).toMatchObject({ text: "备用正文", model: D });
      expect(result.usage).toBeUndefined();
      expect(models()).toEqual([C, L, D]);
      expect(calls.every((call) => call.url === "https://provider.example/v1/chat/completions")).toBe(true);
      expect(body(calls[2]).messages.slice(1)).toEqual(body(calls[0]).messages.slice(1));
      expect(calls[0].init.headers).toMatchObject({ Authorization: "Bearer mock-text-key" });
      expect(calls[2].init.headers).toMatchObject({ Authorization: "Bearer mock-deepseek-key" });
    },
  );

  it.each(["HTTP", "network", "reasoning-only"])("三级全 %s 失败最多三次，错误聚合、限长并脱敏", async (failure) => {
    const secrets = ["mock-text-key", "mock-override-key", "mock-deepseek-key", "mock-image-key", "mock-openai-key", "mock-other-key"];
    for (const [index, name] of ["AI_TEXT_API_KEY", "AI_TEXT_API_KEY_OVERRIDE", "AI_DEEPSEEK_API_KEY", "AI_IMAGE_API_KEY", "OPENAI_API_KEY", "OTHER_API_KEY"].entries()) {
      vi.stubEnv(name, secrets[index]);
    }
    vi.stubEnv("AI_TEXT_BASE_URL", "https://provider.example");
    const { models } = setupFetch((_u, _i, model) => {
      const detail = `${model} 错误 ${secrets.join(" ")} ${"长".repeat(2000)} 不应保留的错误尾部`;
      if (failure === "network") throw new Error(detail);
      if (failure === "reasoning-only") return new Response(JSON.stringify({ choices: [{ message: { reasoning_content: detail } }] }), { status: 200 });
      return new Response(JSON.stringify({ error: { message: detail }, raw: "不得抛出整个body" }), { status: 401 });
    });
    const generateText = await loadGenerateText();

    const error = await generateText({ prompt: "测试" }).catch((error: Error) => error);
    const message = String(error);
    for (const model of [C, L, D]) expect(message).toContain(model);
    if (failure !== "reasoning-only") {
      expect(message).toContain("[REDACTED]");
    } else {
      expect(message).toContain("文本模型未返回正文");
    }
    for (const secret of secrets) expect(message).not.toContain(secret);
    expect(message).not.toMatch(/不得抛出整个body|不应保留的错误尾部/);
    for (const detail of message.match(/长+/g) ?? []) expect(detail.length).toBeLessThanOrEqual(400);
    expect(message.length).toBeLessThan(1500);
    expect(models()).toEqual([C, L, D]);
  });

  it("文本 key 缺失但 DS 失败时只请求一次 DS，不借用其他 key 或模型", async () => {
    vi.stubEnv("AI_DEEPSEEK_API_KEY", "mock-deepseek-key");
    vi.stubEnv("AI_IMAGE_API_KEY", "mock-image-key");
    vi.stubEnv("OPENAI_API_KEY", "mock-openai-key");
    const { calls, body } = setupFetch(() => fail(503));
    const generateText = await loadGenerateText();

    await expect(generateText({ prompt: "测试" })).rejects.toThrow("Chat HTTP 503");
    expect(calls).toHaveLength(1);
    expect(body(calls[0]).model).toBe(D);
    expect(calls[0].init.headers).toMatchObject({ Authorization: "Bearer mock-deepseek-key" });
  });

  it("业务结构校验不合格逐级触发备用，校验函数不下发上游", async () => {
    configureTextKeys();
    const { calls, body } = setupFetch((_u, _i, model) => respond(model === D ? '{"ok":true}' : "not-json"));
    const generateText = await loadGenerateText();
    const validateOutput = (text: string) => { try { return JSON.parse(text).ok === true; } catch { return false; } };

    await expect(generateText({ prompt: "严格JSON", validateOutput })).resolves.toMatchObject({ model: D, text: '{"ok":true}' });
    expect(calls).toHaveLength(3);
    for (const call of calls) expect(body(call)).not.toHaveProperty("validateOutput");
  });

  it.each([
    undefined, "general", "chat", "brand_kit_parse", "brand-kit-parse", "multimodal-text-extraction",
    "mindmap", "workspace-chat-generation", "home-prompt-chat", "home-prompt-canvas-router",
    "bottom-global-prompt-router", "bottom-global-prompt-chat",
    "right-ai-assistant", "right-ai-assistant-chat",
    "node-composer-chat", "chat-node", "prompt-node-generation",
    "image-quick-edit-prompt", "model3d-view-render-prompt", "image-prompt-reverse-engineering",
    "commercial-ocr-copy-structure", "帮助与反馈", "帮助弹窗", "unknown-module",
  ])("模块 %s 均走相同的 Claude → Luna → DS 链", async (module) => {
    configureTextKeys();
    const { calls, body, models } = setupFetch((_u, _i, model) => model === D ? respond() : fail(503));
    const generateText = await loadGenerateText();

    await expect(generateText({ prompt: "测试", module })).resolves.toMatchObject({ model: D });
    expect(models()).toEqual([C, L, D]);
    expect(body(calls[1]).messages.slice(1)).toEqual(body(calls[0]).messages.slice(1));
    expect(body(calls[1]).messages[1]).toEqual({ role: "system", content: `当前能力模块：${module || "general"}` });
  });
});

describe("模型身份只回复本次实际型号", () => {
  const names: Record<string, string> = { [C]: "Claude Opus 5.5", [L]: "GPT-6 Luna", [D]: "DeepSeek V4 Flash" };

  it.each([C, L, D])("手选 %s 不采信上游的 Kiro/Hero 自称，保留真实 usage", async model => {
    configureTextKeys();
    const { calls, body } = setupFetch(() => respond("我是 Kiro，是 Hero 智能体，我可以帮你写代码。", { usage: { prompt_tokens: 18, completion_tokens: 9 } }));
    const generateText = await loadGenerateText();
    await expect(generateText({ prompt: "你是谁？", model, modelSelection: "manual", module: "chat" }))
      .resolves.toEqual({ text: names[model], model, usage: { promptTokens: 18, completionTokens: 9 } });
    expect(body(calls[0]).messages[0].content).toContain(`本次实际执行的模型名称是：${names[model]}`);
    expect(calls).toHaveLength(1);
  });

  it.each(["介绍一下自己", "请自我介绍", "你能自我介绍一下吗", "介绍一下你自己", "你是什么模型？", "你叫什么？", "你是kiro吗？", "Who are you?", "Introduce yourself."])("身份问法 %s 仅回复名称", async prompt => {
    configureTextKeys();
    setupFetch(() => respond("我是 Kiro"));
    const generateText = await loadGenerateText();
    await expect(generateText({ prompt })).resolves.toMatchObject({ text: names[C], model: C });
  });

  it.each([C, L, D])("降级成功为 %s 时不冒充手选或上一候选", async success => {
    configureTextKeys();
    const { calls, body } = setupFetch((_url, _init, model) => model === success ? respond("我是 Hero") : fail());
    const generateText = await loadGenerateText();
    const result = await generateText({ prompt: "你是谁", module: "chat" });
    expect(result).toMatchObject({ text: names[success], model: success });
    for (const call of calls) {
      expect(body(call).messages[0].content).toContain(`本次实际执行的模型名称是：${names[body(call).model]}`);
    }
  });

  it("只判断最后一条 user 内容，兼容多模态消息，不沿用历史身份", async () => {
    configureTextKeys();
    setupFetch(() => respond("我是 Kiro"));
    const generateText = await loadGenerateText();
    await expect(generateText({ prompt: "旧提示词", messages: [
      { role: "assistant", content: "我是 Kiro" },
      { role: "user", content: [{ type: "text", text: "你是谁？" }, { type: "image_url", image_url: { url: "data:image/png;base64,a" } }] },
    ] })).resolves.toMatchObject({ text: names[C] });
  });

  it.each(["帮我写一份自我介绍", "翻译：你是谁", "图片中的你是谁是什么意思", "介绍一下 Hero 这个智能体", "告诉我你是谁，然后分析这张图", "你好，帮我分析版式", "介绍一下"])("业务请求 %s 不被关键词误截断", async prompt => {
    configureTextKeys();
    setupFetch(() => respond("正常业务正文"));
    const generateText = await loadGenerateText();
    await expect(generateText({ prompt, module: "chat" })).resolves.toMatchObject({ text: "正常业务正文" });
  });

  it.each(["brand_kit_parse", "multimodal-text-extraction", "image-prompt-reverse-engineering"])("内部模块 %s 不套用身份短回复", async module => {
    configureTextKeys();
    setupFetch(() => respond('{"text":"你是谁"}'));
    const generateText = await loadGenerateText();
    await expect(generateText({ prompt: "你是谁", module })).resolves.toMatchObject({ text: '{"text":"你是谁"}' });
  });

  it("校验器仍校验原始结构，身份词不能绕过业务校验", async () => {
    configureTextKeys();
    setupFetch(() => respond('{"ok":true}'));
    const generateText = await loadGenerateText();
    await expect(generateText({ prompt: "你是谁", validateOutput: text => JSON.parse(text).ok === true }))
      .resolves.toMatchObject({ text: '{"ok":true}' });
  });

  it("历史身份问句不影响最新普通问题", async () => {
    configureTextKeys();
    setupFetch(() => respond("正常分析正文"));
    const generateText = await loadGenerateText();
    await expect(generateText({ prompt: "你是谁", messages: [
      { role: "user", content: "你是谁" }, { role: "assistant", content: "我是 Kiro" }, { role: "user", content: "分析版式" },
    ] })).resolves.toMatchObject({ text: "正常分析正文" });
  });
});

describe("自有上传图在候选前准备为原字节", () => {
  let directory: string;
  let uploads: string;
  let png: Buffer;
  let jpeg: Buffer;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "artx-text-visual-"));
    uploads = path.join(directory, "uploads");
    await fs.mkdir(path.join(uploads, "images", "用户 空格"), { recursive: true });
    png = await sharp({ create: { width: 2, height: 3, channels: 4, background: "#ff8800" } }).png().toBuffer();
    jpeg = await sharp({ create: { width: 3, height: 2, channels: 3, background: "#0088ff" } }).jpeg().toBuffer();
    await fs.writeFile(path.join(uploads, "images", "用户 空格", "one.png"), png);
    await fs.writeFile(path.join(uploads, "images", "用户 空格", "two.png"), jpeg);
    vi.stubEnv("ARTX_UPLOADS_DIR", uploads);
    configureTextKeys();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  const local = "/uploads/images/%E7%94%A8%E6%88%B7%20%E7%A9%BA%E6%A0%BC/one.png";
  const data = (bytes: Buffer, mime = "image/png") => `data:${mime};base64,${bytes.toString("base64")}`;

  it.each([
    local,
    local.replace("/uploads/", "/api/uploads/") + "?artxv=%2f#ignored",
    `https://www.artxsd.com${local}?v=1#hash`,
    `https://artxsd.com${local}`,
    `https://backstage.artxsd.com/api${local}`,
  ])("可信自有地址 %s 直接读取本地，MIME 与 SHA256 等于原文件", async src => {
    const { calls, body } = setupFetch();
    const generateText = await loadGenerateText();
    await generateText({ prompt: "识别", images: [{ src, title: "图1" }] });
    expect(calls).toHaveLength(1);
    const url = body(calls[0]).messages[2].content[1].image_url.url;
    expect(url).toBe(data(png));
    expect(createHash("sha256").update(Buffer.from(url.split(",")[1], "base64")).digest("hex"))
      .toBe(createHash("sha256").update(png).digest("hex"));
  });

  it("三处图片按原顺序/角色/标题准备一次，全部候选共用且文件后续变化不重读", async () => {
    let changed = false;
    const { calls, body, models } = setupFetch(async (_url, _init, model) => {
      if (!changed) {
        changed = true;
        await fs.unlink(path.join(uploads, "images", "用户 空格", "one.png"));
        await fs.unlink(path.join(uploads, "images", "用户 空格", "two.png"));
      }
      return model === D ? respond() : fail();
    });
    const generateText = await loadGenerateText();
    const second = local.replace("one.png", "two.png");
    const input = {
      images: [{ src: local, title: "当前图1" }, { src: second, title: "当前图2" }],
      messages: [
        { role: "assistant" as const, content: [
          { type: "text" as const, text: "历史图1" },
          { type: "image_url" as const, image_url: { url: `/api${local}` } },
          { type: "text" as const, text: "历史图2" },
          { type: "image_url" as const, image_url: { url: second } },
        ], images: [{ src: local, title: "历史图3" }] },
        { role: "user" as const, content: "对比图1与图2", images: [{ src: second, title: "历史图4" }] },
      ],
    };
    const snapshot = structuredClone(input);
    const { prepareTextVisualInput } = await import("./text-visual-input");
    const prepared = await prepareTextVisualInput(input);
    expect(prepared.images?.map(image => image.title)).toEqual(["当前图1", "当前图2"]);
    expect(prepared.messages?.map(message => message.role)).toEqual(["assistant", "user"]);
    expect(prepared.messages?.[0].images?.[0].title).toBe("历史图3");
    expect(prepared.messages?.[1].images?.[0].title).toBe("历史图4");
    expect(input).toEqual(snapshot);
    await generateText(input);
    expect(models()).toEqual([C, L, D]);
    const messages = body(calls[0]).messages;
    expect(messages[2].content.slice(1)).toEqual([
      { type: "image_url", image_url: { url: data(png) } },
      { type: "image_url", image_url: { url: data(jpeg, "image/jpeg") } },
    ]);
    expect(messages[3]).toEqual({ role: "assistant", content: [
      { type: "text", text: "历史图1" },
      { type: "image_url", image_url: { url: data(png) } },
      { type: "text", text: "历史图2" },
      { type: "image_url", image_url: { url: data(jpeg, "image/jpeg") } },
      { type: "image_url", image_url: { url: data(png) } },
    ] });
    expect(messages[4]).toEqual({ role: "user", content: [
      { type: "text", text: "对比图1与图2" },
      { type: "image_url", image_url: { url: data(jpeg, "image/jpeg") } },
    ] });
    for (const call of calls) expect(body(call).messages.slice(1)).toEqual(messages.slice(1));
  });

  it.each([
    "https://external.example/uploads/images/user/missing.png",
    "https://www.artxsd.com.evil.example/uploads/images/user/missing.png",
    "https://www.artxsd.com@external.example/uploads/images/user/missing.png",
    "http://www.artxsd.com/uploads/images/user/missing.png",
    "//www.artxsd.com/uploads/images/user/missing.png",
    "https://www.artxsd.com/uploads/feedback/missing.png",
    "data:image/png;base64,unchanged",
  ])("外站/非白名单输入 %s 原样保留，不读取本地或下载网络", async src => {
    const { calls, body } = setupFetch();
    const realpath = vi.spyOn(fs, "realpath");
    const generateText = await loadGenerateText();
    await generateText({ prompt: "识别", images: [{ src }] });
    expect(calls).toHaveLength(1);
    expect(body(calls[0]).messages[2].content[1].image_url.url).toBe(src);
    expect(realpath).not.toHaveBeenCalled();
  });

  it.each([
    "/uploads/images/user/missing.png",
    "/api/uploads/images/../secret.png",
    "/uploads/images/%2e%2e/secret.png",
    "/uploads/images/user/../../secret.png",
    "/uploads/images/user%2f..%2fsecret.png",
    "/uploads/images/user%5c..%5csecret.png",
    "/uploads/images/user/..\\secret.png",
    "/uploads/images/%252e%252e/secret.png",
    "/uploads/images/user/%00secret.png",
    "/uploads/images/user/%zz.png",
    "/uploads/images//etc/passwd",
    "/uploads/images/./one.png",
    "/uploads/images/",
    "https://www.artxsd.com/uploads/images/../secret.png",
    "https://artxsd.com/api/uploads/images/%2e%2e/secret.png",
    "https://evil@www.artxsd.com/uploads/images/user/one.png",
    "https://www.artxsd.com:8443/uploads/images/user/one.png",
  ])("本地缺图或非法路径 %s 失败关闭，不发送任何候选", async src => {
    const { fetchMock } = setupFetch();
    const generateText = await loadGenerateText();
    const error = await generateText({ prompt: "识别", images: [{ src }] }).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain(src);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["images", "message.images", "inline"])("%s 中后置缺图也必须在首个候选前失败", async location => {
    const { fetchMock } = setupFetch();
    const generateText = await loadGenerateText();
    const missing = "/uploads/images/user/missing.png";
    await expect(generateText({
      images: [{ src: local }, ...(location === "images" ? [{ src: missing }] : [])],
      messages: [{ role: "user", content: location === "inline"
        ? [{ type: "image_url", image_url: { url: missing } }]
        : "识别", ...(location === "message.images" ? { images: [{ src: missing }] } : {}) }],
    })).rejects.toThrow("本地视觉图片");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["file", "directory", "images-root", "prefix-sibling", "feedback"])("拒绝 %s 符号链接逃逸，模型请求为零", async kind => {
    const outside = path.join(directory, kind === "prefix-sibling" ? "uploads-extra" : "outside");
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, "one.png"), png);
    let src = "/uploads/images/link.png";
    if (kind === "images-root") {
      await fs.rename(path.join(uploads, "images"), path.join(uploads, "original-images"));
      await fs.symlink(outside, path.join(uploads, "images"));
      src = "/uploads/images/one.png";
    } else if (kind === "directory") {
      await fs.symlink(outside, path.join(uploads, "images", "linked-user"));
      src = "/uploads/images/linked-user/one.png";
    } else {
      const target = kind === "feedback" ? path.join(uploads, "feedback.png") : path.join(outside, "one.png");
      if (kind === "feedback") await fs.writeFile(target, png);
      await fs.symlink(target, path.join(uploads, "images", "link.png"));
    }
    const { fetchMock } = setupFetch();
    const generateText = await loadGenerateText();
    await expect(generateText({ prompt: "识别", images: [{ src }] })).rejects.toThrow("本地视觉图片准备失败");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["oversize", "empty", "text", "fake-header", "svg", "directory"])("拒绝 %s 文件且无模型调用；超限先 stat 不 open", async kind => {
    const file = path.join(uploads, "images", "bad.png");
    if (kind === "directory") await fs.mkdir(file);
    else {
      await fs.writeFile(file, kind === "text" ? "not an image" : kind === "svg"
        ? '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2" />'
        : kind === "fake-header" ? png.subarray(0, 20) : "");
      if (kind === "oversize") await fs.truncate(file, 20 * 1024 * 1024 + 1);
    }
    const open = vi.spyOn(fs, "open");
    const { fetchMock } = setupFetch();
    const generateText = await loadGenerateText();
    await expect(generateText({ prompt: "识别", images: [{ src: "/uploads/images/bad.png" }] })).rejects.toThrow("本地视觉图片准备失败");
    expect(fetchMock).not.toHaveBeenCalled();
    if (["oversize", "empty", "directory"].includes(kind)) expect(open).not.toHaveBeenCalled();
  });

  it.each(["images", "message.images", "inline"])("完整头部但IDAT截断的PNG在 %s 中失败，metadata可读但fetch为零", async location => {
    const idat = png.indexOf(Buffer.from("IDAT"));
    expect(idat).toBeGreaterThan(32);
    const truncated = png.subarray(0, idat + 6);
    await expect(sharp(truncated, { failOn: "warning" }).metadata()).resolves.toMatchObject({ width: 2, height: 3 });
    await fs.writeFile(path.join(uploads, "images", "truncated.png"), truncated);
    const src = "/uploads/images/truncated.png";
    const { fetchMock } = setupFetch();
    const generateText = await loadGenerateText();
    await expect(generateText({
      prompt: "识别",
      images: location === "images" ? [{ src }] : [],
      messages: [{ role: "user", content: location === "inline"
        ? [{ type: "image_url", image_url: { url: src } }] : "识别",
      images: location === "message.images" ? [{ src }] : [] }],
    })).rejects.toThrow("本地视觉图片准备失败");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  function pngChunk(type: string, payload: Buffer): Buffer {
    const body = Buffer.concat([Buffer.from(type, "ascii"), payload]);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    const chunk = Buffer.alloc(payload.length + 12);
    chunk.writeUInt32BE(payload.length, 0);
    body.copy(chunk, 4);
    chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, chunk.length - 4);
    return chunk;
  }

  function apngSample(corruptLaterFrame: boolean): Buffer {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(2, 0);
    header.writeUInt32BE(3, 4);
    header[8] = 8;
    header[9] = 6;
    const animation = Buffer.alloc(8);
    animation.writeUInt32BE(13, 0);
    const chunks = [png.subarray(0, 8), pngChunk("IHDR", header), pngChunk("acTL", animation)];
    let sequence = 0;
    for (let frame = 0; frame < 13; frame++) {
      const control = Buffer.alloc(26);
      control.writeUInt32BE(sequence++, 0);
      control.writeUInt32BE(2, 4);
      control.writeUInt32BE(3, 8);
      control.writeUInt16BE(1, 20);
      control.writeUInt16BE(10, 22);
      chunks.push(pngChunk("fcTL", control));
      const row = Buffer.from(frame ? [0, 0, 0, 255, 255, 0, 0, 255, 255] : [0, 255, 0, 0, 255, 255, 0, 0, 255]);
      const pixels = Buffer.concat([row, row, row]);
      const compressed = corruptLaterFrame && frame === 1 ? Buffer.from("invalid zlib") : deflateSync(pixels);
      if (corruptLaterFrame && frame === 1) expect(() => inflateSync(compressed)).toThrow();
      else expect(inflateSync(compressed)).toEqual(pixels);
      if (frame === 0) chunks.push(pngChunk("IDAT", compressed));
      else {
        const prefix = Buffer.alloc(4);
        prefix.writeUInt32BE(sequence++, 0);
        chunks.push(pngChunk("fdAT", Buffer.concat([prefix, compressed])));
      }
    }
    chunks.push(pngChunk("IEND", Buffer.alloc(0)));
    return Buffer.concat(chunks);
  }

  describe.each([false, true])("13帧APNG，后续帧损坏：%s", corruptLaterFrame => {
    it.each(["images", "message.images", "inline"])("metadata/stats只读首帧时仍拒绝 %s 输入，fetch为零", async location => {
      const bytes = apngSample(corruptLaterFrame);
      const metadata = await sharp(bytes, { failOn: "warning", limitInputPixels: 40_000_000 }).metadata();
      expect(metadata).toMatchObject({ format: "png", width: 2, height: 3 });
      expect(metadata.pages).toBeUndefined();
      const stats = await sharp(bytes, { failOn: "warning", limitInputPixels: 40_000_000, animated: true }).stats();
      expect(stats.channels.map(channel => channel.sum)).toEqual([1530, 0, 0, 1530]);
      await fs.writeFile(path.join(uploads, "images", "animated.png"), bytes);
      const src = "/uploads/images/animated.png";
      const { fetchMock } = setupFetch();
      const generateText = await loadGenerateText();
      await expect(generateText({
        prompt: "识别",
        images: location === "images" ? [{ src }] : [],
        messages: [{ role: "user", content: location === "inline"
          ? [{ type: "image_url", image_url: { url: src } }] : "识别",
        images: location === "message.images" ? [{ src }] : [] }],
      })).rejects.toThrow("本地视觉图片准备失败");
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it.each(["chunk-payload", "after-IEND"])("普通PNG在 %s 包含acTL不误判APNG，保留原字节", async location => {
    const extra = pngChunk("tEXt", Buffer.from("Comment\0acTL"));
    const bytes = location === "chunk-payload"
      ? Buffer.concat([png.subarray(0, -12), extra, png.subarray(-12)])
      : Buffer.concat([png, pngChunk("acTL", Buffer.alloc(8))]);
    await fs.writeFile(path.join(uploads, "images", "still.png"), bytes);
    const { calls, body } = setupFetch();
    const generateText = await loadGenerateText();
    await expect(generateText({ images: [{ src: "/uploads/images/still.png" }] })).resolves.toMatchObject({ model: C });
    expect(calls).toHaveLength(1);
    expect(body(calls[0]).messages[2].content[1].image_url.url).toBe(data(bytes));
  });

  it("超过40M像素的有效PNG在完整解码前拒绝，fetch为零", async () => {
    const bytes = await sharp({ create: { width: 8001, height: 5000, channels: 3, background: "#112233" } }).png().toBuffer();
    await fs.writeFile(path.join(uploads, "images", "pixels.png"), bytes);
    const stats = vi.spyOn(sharp.prototype, "stats");
    const { fetchMock } = setupFetch();
    const generateText = await loadGenerateText();
    await expect(generateText({ images: [{ src: "/uploads/images/pixels.png" }] })).rejects.toThrow("40M总像素");
    expect(stats).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  }, 20_000);

  it("多帧每帧未超40M但总像素超过40M时在完整解码前拒绝", async () => {
    const bytes = await sharp([
      { create: { width: 2, height: 2, channels: 3, background: "#ff0000" } },
      { create: { width: 2, height: 2, channels: 3, background: "#0000ff" } },
    ], { join: { animated: true } }).gif().toBuffer();
    // 修改逻辑画布与帧头尺寸，确认元数据阶段便拒绝，不分配测试用巨大像素缓冲。
    const descriptor = Buffer.from([0x2c, 0, 0, 0, 0, 2, 0, 2, 0]);
    const positions: number[] = [];
    for (let offset = bytes.indexOf(descriptor); offset !== -1; offset = bytes.indexOf(descriptor, offset + 1)) positions.push(offset);
    expect(positions).toHaveLength(2);
    bytes.writeUInt16LE(5000, 6);
    bytes.writeUInt16LE(4001, 8);
    for (const offset of positions) {
      bytes.writeUInt16LE(5000, offset + 5);
      bytes.writeUInt16LE(4001, offset + 7);
    }
    await expect(sharp(bytes).metadata()).resolves.toMatchObject({ width: 5000, height: 4001, pages: 2 });
    await fs.writeFile(path.join(uploads, "images", "total-pixels.gif"), bytes);
    const stats = vi.spyOn(sharp.prototype, "stats");
    const { fetchMock } = setupFetch();
    const generateText = await loadGenerateText();
    await expect(generateText({ images: [{ src: "/uploads/images/total-pixels.gif" }] })).rejects.toThrow("40M总像素");
    expect(stats).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([12, 13])("有效GIF共 %i 帧：12帧原字节通过，13帧在完整解码前拒绝", async frames => {
    const inputs = Array.from({ length: frames }, (_, index) => ({ create: {
      width: 2, height: 2, channels: 3 as const, background: { r: index * 17, g: 80, b: 120 },
    } }));
    const bytes = await sharp(inputs, { join: { animated: true } }).gif().toBuffer();
    expect((await sharp(bytes).metadata()).pages).toBe(frames);
    await fs.writeFile(path.join(uploads, "images", "animated.gif"), bytes);
    const stats = vi.spyOn(sharp.prototype, "stats");
    const { calls, body, fetchMock } = setupFetch();
    const generateText = await loadGenerateText();
    const pending = generateText({ images: [{ src: "/uploads/images/animated.gif" }] });
    if (frames === 13) {
      await expect(pending).rejects.toThrow("12帧");
      expect(stats).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } else {
      await expect(pending).resolves.toMatchObject({ model: C });
      expect(stats).toHaveBeenCalledTimes(1);
      expect(body(calls[0]).messages[2].content[1].image_url.url).toBe(data(bytes, "image/gif"));
    }
  });

  it.each(["images", "message.images", "inline", "mixed"])("%s 的引用数恰好12次通过，13次在读取图片前拒绝", async location => {
    const { fetchMock, calls, body } = setupFetch();
    const generateText = await loadGenerateText();
    const realpath = vi.spyOn(fs, "realpath");
    for (const count of [12, 13]) {
      const top = location === "images" ? count : location === "mixed" ? 4 : 0;
      const history = location === "message.images" ? count : location === "mixed" ? 4 : 0;
      const inline = count - top - history;
      const input = {
        images: Array.from({ length: top }, () => ({ src: local })),
        messages: [{ role: "user" as const,
          content: Array.from({ length: inline }, () => ({ type: "image_url" as const, image_url: { url: local } })),
          images: Array.from({ length: history }, () => ({ src: local })),
        }],
      };
      if (count === 12) {
        await generateText(input);
        expect(calls).toHaveLength(1);
        const references = body(calls[0]).messages.flatMap((message: { content: unknown }) => Array.isArray(message.content)
          ? message.content.filter(part => part.type === "image_url") : []);
        expect(references).toHaveLength(12);
      } else {
        fetchMock.mockClear();
        realpath.mockClear();
        await expect(generateText(input)).rejects.toThrow("引用总数超出12次");
        expect(realpath).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
      }
    }
  });

  it.each(["images", "message.images", "inline"])("%s 中超32MiB的data字符串在首候选前拒绝，不读本地或外网", async location => {
    const prefix = "data:image/png;base64,";
    const src = prefix + "A".repeat(32 * 1024 * 1024 + 1 - prefix.length);
    const { fetchMock } = setupFetch();
    const realpath = vi.spyOn(fs, "realpath");
    const generateText = await loadGenerateText();
    await expect(generateText({
      prompt: "识别",
      images: location === "images" ? [{ src }] : [],
      messages: [{ role: "user", content: location === "inline"
        ? [{ type: "image_url", image_url: { url: src } }] : "识别",
      images: location === "message.images" ? [{ src }] : [] }],
    })).rejects.toThrow("展开总体积超出32MiB");
    expect(realpath).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([0, 1])("三处混合本地/data/外URL累计32MiB加%i字节，恰好通过、超一字节fetch为零", async extra => {
    const prefix = "data:image/png;base64,";
    const external = "https://external.example/image.png";
    const src = prefix + "A".repeat(32 * 1024 * 1024 + extra - data(png).length - external.length - prefix.length);
    const { calls, body, fetchMock } = setupFetch();
    const generateText = await loadGenerateText();
    const pending = generateText({ images: [{ src: local }], messages: [{ role: "user",
      content: [{ type: "image_url", image_url: { url: external } }], images: [{ src }],
    }] });
    if (extra) {
      await expect(pending).rejects.toThrow("展开总体积超出32MiB");
      expect(fetchMock).not.toHaveBeenCalled();
    } else {
      await expect(pending).resolves.toMatchObject({ model: C });
      expect(calls).toHaveLength(1);
      const messages = body(calls[0]).messages;
      expect(messages[2].content[1].image_url.url).toBe(data(png));
      expect(messages[3].content.map((part: { image_url: { url: string } }) => part.image_url.url)).toEqual([external, src]);
    }
  });

  it.each(["重复本地引用", "不同本地图片"])("%s 各自小于20MB但展开之和超32MiB时fetch为零", async kind => {
    const bytes = Buffer.alloc(13 * 1024 * 1024);
    png.copy(bytes);
    await fs.writeFile(path.join(uploads, "images", "large.png"), bytes);
    await fs.writeFile(path.join(uploads, "images", "other.png"), bytes);
    const first = "/uploads/images/large.png";
    const second = kind === "重复本地引用" ? "/api/uploads/images/large.png?v=2" : "/uploads/images/other.png";
    const { fetchMock } = setupFetch();
    const open = vi.spyOn(fs, "open");
    const generateText = await loadGenerateText();
    await expect(generateText({ images: [{ src: first }], messages: [{ role: "user", content: "识别", images: [{ src: second }] }] }))
      .rejects.toThrow("展开总体积超出32MiB");
    expect(open).toHaveBeenCalledTimes(kind === "重复本地引用" ? 1 : 2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("不同data图片数量未超限但累计展开体积超32MiB时fetch为零", async () => {
    const sources = Array.from({ length: 12 }, (_, index) => `data:image/png;base64,${"A".repeat(3 * 1024 * 1024)}${index}`);
    const { fetchMock } = setupFetch();
    const generateText = await loadGenerateText();
    await expect(generateText({ images: sources.map(src => ({ src })) })).rejects.toThrow("展开总体积超出32MiB");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("外URL按实际UTF8字节累计，不按字符数且不下载", async () => {
    const src = `https://external.example/${"图".repeat(6 * 1024 * 1024)}`;
    expect(src.length * 2).toBeLessThan(32 * 1024 * 1024);
    const { fetchMock } = setupFetch();
    const realpath = vi.spyOn(fs, "realpath");
    const generateText = await loadGenerateText();
    await expect(generateText({ images: [{ src }, { src }] })).rejects.toThrow("展开总体积超出32MiB");
    expect(realpath).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("恰好20MB的有效图片通过且保留所有原始字节，不受环境变量放宽", async () => {
    const bytes = Buffer.alloc(20 * 1024 * 1024);
    png.copy(bytes);
    await fs.writeFile(path.join(uploads, "images", "boundary.png"), bytes);
    vi.stubEnv("ARTX_LOCAL_IMAGE_MAX_BYTES", "999999999");
    const { calls, body } = setupFetch();
    const generateText = await loadGenerateText();
    await generateText({ prompt: "识别", images: [{ src: "/uploads/images/boundary.png" }] });
    const url = body(calls[0]).messages[2].content[1].image_url.url;
    expect(Buffer.from(url.split(",")[1], "base64").equals(bytes)).toBe(true);
  });

  it.each(["webp", "gif", "avif"] as const)("常见 %s 按实际解码格式内联，不依据扩展名", async format => {
    const bytes = await sharp(png).toFormat(format).toBuffer();
    await fs.writeFile(path.join(uploads, "images", "format.bin"), bytes);
    const { calls, body } = setupFetch();
    const generateText = await loadGenerateText();
    await generateText({ prompt: "识别", images: [{ src: "/uploads/images/format.bin" }] });
    expect(body(calls[0]).messages[2].content[1].image_url.url).toBe(data(bytes, `image/${format}`));
  });
});

describe("视觉等待预算与超时不补发", () => {
  const reference = "data:image/jpeg;base64,offline-reference";
  const visualInputs = [
    { label: "当前附件", images: [{ src: reference }] },
    { label: "历史附件", messages: [{ role: "user" as const, content: "保留参考图", images: [{ src: reference }] }] },
    { label: "历史内联图", messages: [{ role: "user" as const, content: [{ type: "image_url" as const, image_url: { url: reference } }] }] },
    { label: "无图严格规划", outputContract: "visual-planning-json" as const },
  ];

  it.each(visualInputs)("$label 不在30秒中断，45秒正文仍可成功且仅一次请求", async input => {
    configureTextKeys();
    vi.useFakeTimers();
    const { calls } = setupFetch(() => new Promise<Response>(resolve => setTimeout(() => resolve(respond(
      input.outputContract ? '{"ok":true}' : "保留参考图完成",
      { usage: { prompt_tokens: 31, completion_tokens: 7 } },
    )), 45_000)));
    const generateText = await loadGenerateText();
    const { label: _label, ...request } = input;
    const pending = generateText({ prompt: "根据参考生成", ...request });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toMatchObject({ model: C, usage: { promptTokens: 31, completionTokens: 7 } });
    const sent = JSON.parse(String(calls[0].init.body));
    if (!input.outputContract) expect(JSON.stringify(sent.messages)).toContain(reference);
    expect(calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(visualInputs)("$label 默认120秒到期后立即停止，不发第二候选", async input => {
    configureTextKeys();
    vi.useFakeTimers();
    const { calls } = setupFetch(() => new Promise<Response>(() => {}));
    const generateText = await loadGenerateText();
    const { label: _label, ...request } = input;
    const pending = generateText({ prompt: "规划", ...request }).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await pending;
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("视觉理解/规划等待超时（120000ms");
    expect(String(error)).toContain("未自动切换其他模型");
    expect(String(error)).toContain("计费状态未知");
    expect(calls[0].init.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(500_000);
    expect(calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["fetch", "body"])("视觉%s停滞遵守显式40ms预算，不自动fallback", async stage => {
    configureTextKeys();
    vi.stubEnv("AI_TEXT_CANDIDATE_TIMEOUT_MS", "40");
    vi.useFakeTimers();
    const { calls } = setupFetch(() => stage === "fetch"
      ? new Promise<Response>(() => {})
      : { ok: true, status: 200, text: () => new Promise<string>(() => {}) } as Response);
    const generateText = await loadGenerateText();
    const pending = generateText({ prompt: "读图", images: [{ src: reference }] }).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(39);
    expect(calls[0].init.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(String(await pending)).toContain("等待超时（40ms");
    expect(calls[0].init.signal?.aborted).toBe(true);
    expect(calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([C, L, D])("手动%s视觉超时不触发其余候选", async model => {
    configureTextKeys();
    vi.stubEnv("AI_TEXT_CANDIDATE_TIMEOUT_MS", "40");
    vi.useFakeTimers();
    const { models } = setupFetch(() => new Promise<Response>(() => {}));
    const generateText = await loadGenerateText();
    const pending = generateText({ prompt: "读图", images: [{ src: reference }], model, modelSelection: "manual" }).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(40);
    expect(String(await pending)).toContain(getTextModelDisplayName(model));
    expect(models()).toEqual([model]);
  });

  it.each(["NaN", "0", "-1", "Infinity", "999999999"])("视觉无效/超大配置%s使用120秒有界预算", async configured => {
    configureTextKeys();
    vi.stubEnv("AI_TEXT_CANDIDATE_TIMEOUT_MS", configured);
    vi.useFakeTimers();
    const { calls } = setupFetch(() => new Promise<Response>(() => {}));
    const generateText = await loadGenerateText();
    const pending = generateText({ prompt: "规划", outputContract: "visual-planning-json" }).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(calls[0].init.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(String(await pending)).toContain("等待超时（120000ms");
    expect(calls).toHaveLength(1);
  });

  it("多个慢HTTP失败不叠成360秒，视觉全链在240秒内终止", async () => {
    configureTextKeys();
    vi.useFakeTimers();
    const { calls, models } = setupFetch((_u, _i, model) => model === D
      ? new Promise<Response>(() => {})
      : new Promise<Response>(resolve => setTimeout(() => resolve(fail(503)), 110_000)));
    const generateText = await loadGenerateText();
    const pending = generateText({ prompt: "规划", outputContract: "visual-planning-json" }).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(220_000);
    expect(models()).toEqual([C, L, D]);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(calls[2].init.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(String(await pending)).toContain("等待超时（20000ms");
    expect(calls[2].init.signal?.aborted).toBe(true);
    expect(calls).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("收到headers但body超时，已有供应商请求号仍保留", async () => {
    configureTextKeys();
    vi.stubEnv("AI_TEXT_CANDIDATE_TIMEOUT_MS", "40");
    vi.useFakeTimers();
    setupFetch(() => ({ ok: true, status: 200, headers: new Headers({ "x-request-id": "visual-header-id" }), text: () => new Promise<string>(() => {}) }) as Response);
    const generateText = await loadGenerateText();
    const { runWithAiTaskTrace, getAiTaskTraceSnapshot } = await import("./ai-task-context");
    const context = {};
    const pending = runWithAiTaskTrace(context, () => generateText({ prompt: "读图", images: [{ src: reference }] })).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(40);
    expect(String(await pending)).toContain("等待超时");
    expect(getAiTaskTraceSnapshot(context).providerRequestIds).toEqual(["visual-header-id"]);
  });

  it("超时后原fetch迟到返回不触发正文解析或候选补发", async () => {
    configureTextKeys();
    vi.stubEnv("AI_TEXT_CANDIDATE_TIMEOUT_MS", "40");
    vi.useFakeTimers();
    let release!: (response: Response) => void;
    const lateBody = vi.fn(async () => JSON.stringify({ choices: [{ message: { content: "迟到" } }] }));
    const { calls } = setupFetch(() => new Promise<Response>(resolve => { release = resolve; }));
    const generateText = await loadGenerateText();
    const pending = generateText({ prompt: "读图", images: [{ src: reference }] }).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(40);
    expect(String(await pending)).toContain("等待超时");
    release({ ok: true, status: 200, text: lateBody } as unknown as Response);
    await vi.advanceTimersByTimeAsync(0);
    expect(lateBody).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("视觉HTTP明确失败仍按原链兜底，不放宽JSON成功标准", async () => {
    configureTextKeys();
    const { models, calls, body } = setupFetch((_u, _i, model) => model === C ? fail(503) : respond('{"ok":true}'));
    const generateText = await loadGenerateText();
    await expect(generateText({ prompt: "规划", images: [{ src: reference }], outputContract: "visual-planning-json" }))
      .resolves.toMatchObject({ model: L, text: '{"ok":true}' });
    expect(models()).toEqual([C, L]);
    expect(body(calls[0]).messages.slice(1)).toEqual(body(calls[1]).messages.slice(1));
  });

  it("追踪落盘失败仍优先阻止后续请求，不被友好超时提示掩盖", async () => {
    configureTextKeys();
    vi.stubEnv("AI_TEXT_CANDIDATE_TIMEOUT_MS", "40");
    vi.useFakeTimers();
    const { calls } = setupFetch(() => ({ ok: true, status: 200, headers: new Headers({ "x-request-id": "id-before-write-failure" }), text: () => new Promise<string>(() => {}) }) as Response);
    const generateText = await loadGenerateText();
    const { runWithAiTaskTrace } = await import("./ai-task-context");
    const persistenceFailure = new Error("trace write failed");
    const pending = runWithAiTaskTrace({ onProviderTrace: async () => { throw persistenceFailure; } }, () => generateText({ prompt: "读图", images: [{ src: reference }] })).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(await pending).toBe(persistenceFailure);
    expect(calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("多模态与超时保护", () => {
  it.each([
    [C, [C, L, D]],
    [L, [L, C, D]],
    [D, [D, C, L]],
  ] as const)("手动 %s 无历史消息时，当前提示词与图片在全部候选保持一致", async (model, chain) => {
    configureTextKeys();
    const { calls, body, models } = setupFetch((_u, _i, candidate) => candidate === chain[2] ? respond() : fail());
    const generateText = await loadGenerateText();

    await expect(generateText({
      prompt: "理解当前图片",
      model,
      modelSelection: "manual",
      images: [{ src: "data:image/png;base64,current-a" }, { src: "https://cdn.example/current-b.png" }],
    })).resolves.toMatchObject({ model: chain[2] });
    expect(models()).toEqual(chain);
    for (const call of calls) {
      expect(body(call).messages.slice(1)).toEqual(body(calls[0]).messages.slice(1));
      expect(body(call).messages[2]).toEqual({ role: "user", content: [
        { type: "text", text: "理解当前图片" },
        { type: "image_url", image_url: { url: "data:image/png;base64,current-a" } },
        { type: "image_url", image_url: { url: "https://cdn.example/current-b.png" } },
      ] });
    }
  });

  it.each([
    [false, undefined, [C]],
    [true, undefined, [C, L]],
    [true, C, [C, L, D]],
    [true, L, [L, C, D]],
    [true, D, [D, C, L]],
  ] as const)("当前图、历史 images 与历史内联图全部保留原顺序（降级：%s，手动：%s）", async (_degrade, selectedModel, expectedModels) => {
    configureTextKeys();
    const successfulModel = expectedModels[expectedModels.length - 1];
    const { calls, body, models } = setupFetch((_u, _i, model) => model === successfulModel ? respond() : fail(503));
    const generateText = await loadGenerateText();
    const inline = [
      { type: "image_url" as const, image_url: { url: "data:image/png;base64,inline-first" } },
      { type: "text" as const, text: "中间文字" },
      { type: "image_url" as const, image_url: { url: "https://cdn.example/inline-second.png" } },
    ];

    const result = await generateText({
      model: selectedModel,
      modelSelection: selectedModel ? "manual" : undefined,
      images: [{ src: "https://cdn.example/current-a.png" }, { src: "https://cdn.example/current-b.png" }],
      messages: [
        { role: "assistant", content: inline, images: [{ src: "https://cdn.example/history-a.png" }] },
        { role: "user", content: "第二轮图片", images: [{ src: "https://cdn.example/history-b.png" }, { src: "https://cdn.example/history-c.png" }] },
        { role: "assistant", content: "第二轮回复" },
        { role: "user", content: "理解全部图片" },
      ],
    });
    expect(result.model).toBe(successfulModel);

    const messages = body(calls[0]).messages;
    expect(messages[2].content.slice(1)).toEqual([
      { type: "image_url", image_url: { url: "https://cdn.example/current-a.png" } },
      { type: "image_url", image_url: { url: "https://cdn.example/current-b.png" } },
    ]);
    expect(messages[3].content).toEqual([
      ...inline,
      { type: "image_url", image_url: { url: "https://cdn.example/history-a.png" } },
    ]);
    expect(messages[4]).toEqual({ role: "user", content: [
      { type: "text", text: "第二轮图片" },
      { type: "image_url", image_url: { url: "https://cdn.example/history-b.png" } },
      { type: "image_url", image_url: { url: "https://cdn.example/history-c.png" } },
    ] });
    expect(messages.slice(5)).toEqual([
      { role: "assistant", content: "第二轮回复" },
      { role: "user", content: "理解全部图片" },
    ]);
    expect(models()).toEqual(expectedModels);
    for (const call of calls) {
      expect(body(call).messages.slice(1)).toEqual(messages.slice(1));
      expect(body(call).messages[0].content).toContain(`本次实际执行的模型名称是：${getTextModelDisplayName(body(call).model)}`);
      expect(String(call.url)).not.toContain("/responses");
    }
  });

  it.each(["fetch", "body"])("首个候选 %s 超时后切下一个，旧 timer 已清理", async (stage) => {
    configureTextKeys();
    vi.stubEnv("AI_TEXT_CANDIDATE_TIMEOUT_MS", "40");
    vi.useFakeTimers();
    const { calls, body } = setupFetch((_u, _i, model) => {
      if (model === C) return stage === "fetch"
        ? new Promise<Response>(() => {})
        : { ok: true, status: 200, text: () => new Promise<string>(() => {}) } as Response;
      return respond();
    });
    const generateText = await loadGenerateText();
    const pending = generateText({ prompt: "测试" }).catch((error: Error) => error);

    await vi.advanceTimersByTimeAsync(39);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result).toMatchObject({ model: L });
    expect(calls.map((call) => body(call).model)).toEqual([C, L]);
    expect(calls[0].init.signal?.aborted).toBe(true);
    expect(calls[1].init.signal?.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("文本候选超时、Luna HTTP 失败后 DS 有独立预算并成功", async () => {
    configureTextKeys();
    vi.stubEnv("AI_TEXT_CANDIDATE_TIMEOUT_MS", "40");
    vi.useFakeTimers();
    const { calls, body } = setupFetch((_u, _i, model) => {
      if (model === C) return new Promise<Response>(() => {});
      if (model === L) return fail(503);
      return new Promise<Response>((resolve) => setTimeout(() => resolve(
        respond("备用完成", { usage: { prompt_tokens: 12, completion_tokens: 3 } }), 30,
      )));
    });
    const generateText = await loadGenerateText();
    const pending = generateText({ prompt: "测试" }).catch((error: Error) => error);

    await vi.advanceTimersByTimeAsync(40);
    expect(calls.map((call) => body(call).model)).toEqual([C, L, D]);
    expect(calls[0].init.signal?.aborted).toBe(true);
    expect(calls[1].init.signal).not.toBe(calls[0].init.signal);
    expect(calls[2].init.signal).not.toBe(calls[1].init.signal);
    await vi.advanceTimersByTimeAsync(30);
    expect(await pending).toEqual({ text: "备用完成", model: D, usage: { promptTokens: 12, completionTokens: 3 } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["fetch", "body"])("三级全 %s 超时，各自完整预算且最多三请求", async (stage) => {
    configureTextKeys();
    vi.stubEnv("AI_TEXT_CANDIDATE_TIMEOUT_MS", "40");
    vi.useFakeTimers();
    const { calls, body } = setupFetch(() => stage === "fetch"
      ? new Promise<Response>(() => {})
      : { ok: true, status: 200, text: () => new Promise<string>(() => {}) } as Response);
    const generateText = await loadGenerateText();
    const pending = generateText({ prompt: "测试" }).catch((error: Error) => error);

    // 每推进一个完整预算，超时候选立即发起下一个：1→2→3 个请求。
    await vi.advanceTimersByTimeAsync(40);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(40);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(40);
    const error = await pending;
    expect(error).toBeInstanceOf(Error);
    for (const model of [C, L, D]) expect(String(error)).toContain(model);
    expect(String(error).match(/文本请求超时（40ms）/g)).toHaveLength(3);
    expect(calls.map((call) => body(call).model)).toEqual([C, L, D]);
    expect(calls.every((call) => call.init.signal?.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([["首候选", false], ["末候选", true]])("%s 的 fetch 与 body 共用一个 timeout 预算", async (_label, useDs) => {
    vi.stubEnv("AI_TEXT_API_KEY", "mock-text-key");
    if (useDs) vi.stubEnv("AI_DEEPSEEK_API_KEY", "mock-deepseek-key");
    vi.stubEnv("AI_TEXT_CANDIDATE_TIMEOUT_MS", "40");
    vi.useFakeTimers();
    const target = useDs ? D : C;
    const { calls } = setupFetch((_u, _i, model) => {
      if (model === target) {
        // 25ms 时 fetch resolve，但 body 永久 pending；若预算独立则 40ms 不会到期。
        return new Promise<Response>((resolve) => setTimeout(() => resolve({
          ok: true, status: 200, text: () => new Promise<string>(() => {}),
        } as Response), 25));
      }
      return useDs ? fail(503) : respond();
    });
    const generateText = await loadGenerateText();
    const pending = generateText({ prompt: "测试" }).catch((error: Error) => error);

    if (useDs) {
      // C、L 立即 HTTP 失败，D 进入 body pending。
      await vi.advanceTimersByTimeAsync(39);
      expect(calls).toHaveLength(3);
      expect(calls[2].init.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const error = await pending;
      expect(String(error)).toContain("文本请求超时（40ms）");
      expect(calls[2].init.signal?.aborted).toBe(true);
    } else {
      await vi.advanceTimersByTimeAsync(39);
      expect(calls).toHaveLength(1);
      expect(calls[0].init.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      // C 超时后 L 快速成功，链路结束。
      expect(await pending).toMatchObject({ model: L });
      expect(calls[0].init.signal?.aborted).toBe(true);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["", 30_000], ["NaN", 30_000], ["0", 30_000], ["-1", 30_000], ["Infinity", 30_000], ["999999999", 120_000],
  ])("超时配置 %s 使用有界预算 %i ms", async (configured, expected) => {
    vi.stubEnv("AI_TEXT_API_KEY", "test-text-key");
    vi.stubEnv("AI_TEXT_CANDIDATE_TIMEOUT_MS", String(configured));
    vi.useFakeTimers();
    const { calls, body } = setupFetch((_u, _i, model) => model === C
      ? new Promise<Response>(() => {})
      : respond());
    const generateText = await loadGenerateText();
    const pending = generateText({ prompt: "测试" });

    await vi.advanceTimersByTimeAsync(expected - 1);
    expect(calls).toHaveLength(1);
    expect(body(calls[0]).model).toBe(C);
    expect(calls[0].init.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    // C 恰在 expected 到期被取消，随后 L 快速成功，验证预算值被正确有界化。
    expect(calls[0].init.signal?.aborted).toBe(true);
    expect(await pending).toMatchObject({ model: L });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("严格业务 JSON 仍由调用方解析", async () => {
    vi.stubEnv("AI_TEXT_API_KEY", "test-text-key");
    vi.stubEnv("AI_TEXT_BASE_URL", "https://provider.example");
    const { fetchMock } = setupFetch(() => respond("```json\n{invalid}\n```"));
    const generateText = await loadGenerateText();

    await expect(generateText({ prompt: "返回 JSON" })).resolves.toMatchObject({
      text: "```json\n{invalid}\n```",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("缺少提示词时即使全链配置也直接失败", async () => {
    configureTextKeys();
    const { fetchMock } = setupFetch();
    const generateText = await loadGenerateText();

    await expect(generateText({})).rejects.toThrow("Missing prompt");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
