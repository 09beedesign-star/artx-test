#!/usr/bin/env node
// 运行：node scripts/verify-image-task-tracing.mjs；不接收线上地址或真实凭据。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(scriptPath), "..");

if (process.argv[2] === "--isolated-server") {
  assert.equal(process.env.DATABASE_URL, "", "数据库必须显式禁用");
  assert.equal(process.env.NODE_ENV, "development");
  assert.equal(process.env.HOST, "127.0.0.1");
  assert.equal(process.cwd(), process.env.ARTX_DATA_DIR, "禁止从项目目录加载 .env");
  assert.equal(process.env.ARTX_AUTH_DATA_BACKEND, "json");
  assert.equal(process.env.ARTX_ADMIN_DATA_BACKEND, "json");
  const originalConnect = net.Socket.prototype.connect;
  // 业务 fetch、axios、通知及其他 TCP 客户端均不能越过这个出口白名单。
  net.Socket.prototype.connect = function (...args) {
    const normalized = Array.isArray(args[0]) ? args[0] : args;
    const options = normalized[0];
    const host = typeof options === "object" ? options.host : normalized[1];
    const port = typeof options === "object" ? options.port : options;
    if (host !== "127.0.0.1" || Number(port) !== Number(process.env.MOCK_UPSTREAM_PORT)) {
      process.send?.({ type: "blocked-outbound" });
      throw new Error("集成测试禁止访问 mock 以外的网络端点");
    }
    return originalConnect.apply(this, args);
  };
  await import(path.join(projectRoot, "server/index.ts"));
} else {
  assert.equal(process.argv.length, 2, "此脚本不接受外部地址或凭据");
  await runVerification();
}

function deadline(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); }),
  ]).finally(() => clearTimeout(timer));
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function close(server) {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function runVerification() {
  const dataDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "artx-image-task-http-")));
  const uploadsDir = path.join(dataDir, "uploads");
  await mkdir(uploadsDir);
  let child;
  let upstream;
  let releaseCreate;
  let blockedOutbound = 0;
  let mode = "success";
  let creates = 0;
  let polls = 0;
  let unexpectedMockRequests = 0;
  let createStarted;
  let gate;
  const passed = [];
  const failed = [];
  const { default: sharp } = await import("sharp");
  const png = await sharp({ create: { width: 16, height: 16, channels: 4, background: "#336699" } }).png().toBuffer();
  const imageSrc = `data:image/png;base64,${png.toString("base64")}`;
  const fixturePassword = randomUUID();
  const adminUsername = "trace-http-admin";
  let base;
  let mockBase;

  async function request(route, { token, body, method = body === undefined ? "GET" : "POST" } = {}) {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    return { status: response.status, taskHeader: response.headers.get("x-task-id"), body: await response.json() };
  }

  async function check(name, fn) {
    try {
      await fn();
      passed.push(name);
      console.log(`通过：${name}`);
    } catch (error) {
      failed.push(name);
      // 不输出响应体、请求头、子进程日志或凭据。
      console.error(`失败：${name}；${error instanceof Error ? error.message : "断言失败"}`);
    }
  }

  function ids(label) { return { taskId: `http-${label}`, generationId: `generation-${label}`, source: "http-integration" }; }
  function assertIds(response, identifiers) {
    assert.equal(response.body.taskId, identifiers.taskId, "响应必须保留本地任务 ID");
    assert.equal(response.body.generationId, identifiers.generationId, "响应必须保留生成 ID");
    assert.equal(response.taskHeader, identifiers.taskId, "响应头必须保留任务 ID");
  }

  try {
    upstream = http.createServer(async (req, res) => {
      // 不读取、更不保存认证头或上传的图片正文。
      req.resume();
      const send = (status, body, requestId) => {
        res.writeHead(status, { "content-type": "application/json", ...(requestId ? { "x-request-id": requestId } : {}) });
        res.end(JSON.stringify(body));
      };
      if (req.method === "GET" && req.url === "/fixture.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(png);
      } else if (req.method === "POST" && req.url === "/api/tasks/visual/scale") {
        creates++;
        const currentMode = mode;
        createStarted?.();
        if (currentMode === "gated") await gate;
        if (currentMode === "reject") send(403, { message: "mock 上游拒绝", request_id: "mock-reject-body-request" }, "mock-reject-header-request");
        else if (currentMode === "poll-failure") send(200, { status: 200, data: { task_id: "mock-poll-failure-task", state: 0 } }, "mock-poll-create-request");
        else send(200, { status: 200, data: { task_id: currentMode === "gated" ? "mock-concurrent-task" : "mock-success-task", image: `${mockBase}/fixture.png` } }, "mock-success-request");
      } else if (req.method === "GET" && req.url === "/api/tasks/visual/scale/mock-poll-failure-task") {
        polls++;
        send(200, { status: 200, message: "mock 轮询失败", data: { task_id: "mock-poll-failure-task", state: -1 } }, "mock-poll-failure-request");
      } else {
        unexpectedMockRequests++;
        send(404, { message: "未配置的 mock 路由" });
      }
    });
    const upstreamPort = await listen(upstream);
    mockBase = `http://127.0.0.1:${upstreamPort}`;
    const reservation = http.createServer();
    const appPort = await listen(reservation);
    await close(reservation);
    base = `http://127.0.0.1:${appPort}`;

    // 只传白名单环境，绝不继承 shell 中的真实 API key、代理、DB 或通知配置。
    const env = {
      PATH: process.env.PATH || "", HOME: dataDir, TMPDIR: dataDir,
      NODE_ENV: "development", HOST: "127.0.0.1", PORT: String(appPort),
      DATABASE_URL: "", ARTX_DATA_DIR: dataDir, ARTX_UPLOADS_DIR: uploadsDir,
      ARTX_ADMIN_DATA_BACKEND: "json", ARTX_AUTH_DATA_BACKEND: "json",
      ARTX_BOOTSTRAP_ADMIN_USERNAME: adminUsername, ARTX_BOOTSTRAP_ADMIN_PASSWORD: fixturePassword,
      ADMIN_SESSION_SECRET: randomUUID(), ARTX_DEV_AUTO_LOGIN: "false",
      PICWISH_API_KEY: "local-fixture-only", PICWISH_BASE_URL: mockBase,
      AI_IMAGE_BASE_URL: mockBase, AI_TEXT_BASE_URL: mockBase, OPENAI_BASE_URL: mockBase,
      MOCK_UPSTREAM_PORT: String(upstreamPort), PUBLIC_APP_URL: base,
    };
    child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), scriptPath, "--isolated-server"], {
      cwd: dataDir, env, stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.on("message", (message) => { if (message?.type === "blocked-outbound") blockedOutbound++; });
    // 仅检测启动标记；子进程日志不落盘、不转发，也不进入断言输出。
    let startupCategory = "未知启动错误";
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      const category = text.match(/ERR_[A-Z_]+|ReferenceError|SyntaxError|TransformError|TypeError|ENOENT|EACCES/);
      if (category) startupCategory = category[0];
      if (text.includes("__dirname is not defined")) startupCategory = "__dirname 未定义";
      if (text.includes("Cannot find module")) startupCategory = "无法解析导入模块";
    });
    await deadline(new Promise((resolve, reject) => {
      child.on("error", () => reject(new Error("隔离 Express 子进程启动失败")));
      child.on("exit", (code) => reject(new Error(`隔离 Express 在启动前退出（${code}，${startupCategory}）`)));
      child.stdout.on("data", (chunk) => { if (chunk.toString().includes(`Server running on ${base}/`)) resolve(); });
    }), 20_000, "隔离 Express 未在期限内就绪");

    const login = await request("/api/auth/login", { body: { username: adminUsername, password: fixturePassword } });
    assert.equal(login.status, 200, "隔离管理员登录失败");
    assert.ok(login.body.token && login.body.user?.id, "登录契约缺少会话");
    const token = login.body.token;
    const ownerId = login.body.user.id;
    const otherLogin = await request("/api/auth/register", { body: { username: "trace-http-other", password: fixturePassword } });
    assert.equal(otherLogin.status, 200, "隔离异主账号注册失败");
    assert.ok(otherLogin.body.token && otherLogin.body.user?.id, "注册契约缺少会话");
    const otherToken = otherLogin.body.token;
    const topup = await request("/api/admin/credits/adjust", { token, body: { userId: ownerId, delta: 1000, reason: "本机 HTTP 集成测试夹具" } });
    assert.equal(topup.status, 200, "隔离测试积分初始化失败");
    const trace = async (taskId, auth = token) => request(`/api/ai/tasks/${encodeURIComponent(taskId)}`, { token: auth });
    const billing = async () => {
      const response = await request("/api/billing/summary", { token });
      assert.equal(response.status, 200);
      return response.body;
    };
    const search = async (query) => {
      const response = await request(`/api/admin/ai-task-traces?query=${encodeURIComponent(query)}`, { token });
      assert.equal(response.status, 200);
      assert.ok(Array.isArray(response.body.traces));
      return response.body.traces;
    };
    const initialBilling = await billing();

    await check("匿名请求不可创建、读取任务或查询管理追踪", async () => {
      const before = creates;
      for (const route of ["/api/images/enhance", "/api/images/tasks", "/api/ai/task-events"]) {
        assert.equal((await request(route, { body: { ...ids("anonymous"), imageSrc } })).status, 401);
      }
      assert.equal((await request("/api/ai/tasks/http-anonymous")).status, 401);
      assert.equal((await request("/api/admin/ai-task-traces")).status, 401);
      assert.equal((await request("/api/admin/ai-task-traces", { token: otherToken })).status, 403);
      assert.equal(creates, before, "未授权请求不能触达上游");
      assert.equal((await search("http-anonymous")).length, 0);
    });

    const successIds = ids("success");
    await check("成功响应、服务端 trace 与真实落图均保留 ID 和认证归属", async () => {
      mode = "success";
      const response = await request("/api/images/enhance", { token, body: { ...successIds, imageSrc, ownerUserId: otherLogin.body.user.id } });
      assert.equal(response.status, 200);
      assertIds(response, successIds);
      assert.equal(response.body.images?.length, 1);
      assert.ok(response.body.images[0].src.startsWith("/uploads/"), "必须经过真实落图");
      const fetchedImage = await fetch(`${base}${response.body.images[0].src}`);
      assert.equal(fetchedImage.status, 200);
      assert.ok((await fetchedImage.arrayBuffer()).byteLength > 0);
      const stored = await trace(successIds.taskId);
      assert.equal(stored.status, 200);
      assert.equal(stored.body.ownerUserId, ownerId, "不能信任客户端伪造的 ownerUserId");
      assert.equal(stored.body.status, "completed");
      assert.equal(stored.body.generationId, successIds.generationId);
      assert.ok(stored.body.providerTaskIds.includes("mock-success-task"));
      assert.ok(stored.body.providerRequestIds.includes("mock-success-request"));
    });

    await check("异主不能读取、复用或追加他人的任务", async () => {
      const before = creates;
      assert.equal((await trace(successIds.taskId, otherToken)).status, 404);
      assert.equal((await request("/api/images/enhance", { token: otherToken, body: { ...successIds, imageSrc } })).status, 404);
      assert.equal((await request("/api/ai/task-events", { token: otherToken, body: { ...successIds, status: "failed" } })).status, 404);
      assert.equal(creates, before);
      assert.equal((await trace(successIds.taskId)).body.status, "completed");
    });

    await check("客户端失败事件不能覆盖服务端成功与计费", async () => {
      const before = await billing();
      const response = await request("/api/ai/task-events", { token, body: { ...successIds, status: "failed", phase: "render", error: "本机客户端渲染失败" } });
      assert.equal(response.status, 200);
      assert.equal(response.body.status, "completed");
      assert.equal(response.body.phase, "complete");
      assert.ok(response.body.clientEvents.some((event) => event.status === "failed"));
      assert.equal((await billing()).balance, before.balance);
    });

    const rejectIds = ids("reject");
    await check("上游拒绝仍保留任务 ID 与响应头、正文 RequestId，失败不扣费", async () => {
      mode = "reject";
      const before = await billing();
      const response = await request("/api/images/enhance", { token, body: { ...rejectIds, imageSrc } });
      assert.equal(response.status, 500, "遵循现有接口：供应商错误映射到 500");
      assertIds(response, rejectIds);
      const stored = await trace(rejectIds.taskId);
      assert.equal(stored.body.status, "failed");
      assert.ok(stored.body.providerRequestIds.includes("mock-reject-header-request"));
      assert.ok(stored.body.providerRequestIds.includes("mock-reject-body-request"));
      assert.equal((await billing()).balance, before.balance);
    });

    const pollIds = ids("poll-failure");
    await check("创建后轮询失败保留上游 TaskId 及两阶段 RequestId", async () => {
      mode = "poll-failure";
      const before = await billing();
      const previousPolls = polls;
      const response = await request("/api/images/enhance", { token, body: { ...pollIds, imageSrc } });
      assert.equal(response.status, 500);
      assertIds(response, pollIds);
      assert.equal(polls, previousPolls + 1, "必须真实执行上游 HTTP 轮询");
      const stored = await trace(pollIds.taskId);
      assert.equal(stored.body.status, "failed");
      assert.ok(stored.body.providerTaskIds.includes("mock-poll-failure-task"));
      assert.ok(stored.body.providerRequestIds.includes("mock-poll-create-request"));
      assert.ok(stored.body.providerRequestIds.includes("mock-poll-failure-request"));
      assert.equal((await billing()).balance, before.balance);
    });

    await check("客户端成功事件不能覆盖服务端失败", async () => {
      const before = await trace(pollIds.taskId);
      const response = await request("/api/ai/task-events", { token, body: { ...pollIds, status: "completed", phase: "complete" } });
      assert.equal(response.status, 200);
      assert.equal(response.body.status, "failed");
      assert.equal(response.body.error, before.body.error);
      assert.equal(response.body.httpStatus, before.body.httpStatus);
    });

    await check("预检失败返回并留存 ID，完全不触达上游", async () => {
      const identifiers = ids("preflight");
      const before = creates;
      const response = await request("/api/images/tasks", { token, body: { ...identifiers, capability: "not-supported" } });
      assert.equal(response.status, 400);
      assertIds(response, identifiers);
      assert.equal((await trace(identifiers.taskId)).body.status, "failed");
      assert.equal(creates, before);
    });

    const concurrentIds = ids("concurrent");
    await check("相同 ID 并发、完成后重试及相同 generationId 均只调用和扣费一次", async () => {
      mode = "gated";
      const beforeBilling = await billing();
      const beforeCreates = creates;
      const started = new Promise((resolve) => { createStarted = resolve; });
      gate = new Promise((resolve) => { releaseCreate = resolve; });
      const first = request("/api/images/enhance", { token, body: { ...concurrentIds, imageSrc } });
      try {
        await deadline(started, 10_000, "并发测试未真正到达 mock 上游");
        const duplicates = await Promise.all(Array.from({ length: 4 }, () => request("/api/images/enhance", { token, body: { ...concurrentIds, imageSrc } })));
        for (const response of duplicates) {
          assert.equal(response.status, 202);
          assertIds(response, concurrentIds);
          assert.equal(response.body.duplicate, true);
        }
        const event = await request("/api/ai/task-events", { token, body: { ...concurrentIds, status: "completed", phase: "complete" } });
        assert.equal(event.status, 200);
        assert.equal(event.body.status, "pending", "客户端也不能提前完成服务端任务");
      } finally {
        releaseCreate();
        createStarted = undefined;
      }
      const completed = await first;
      assert.equal(completed.status, 200);
      assertIds(completed, concurrentIds);
      const retry = await request("/api/images/enhance", { token, body: { ...concurrentIds, imageSrc } });
      // 同步接口不缓存图片结果；重复请求不能用空 trace 冒充成功出图。
      assert.equal(retry.status, 409);
      assert.equal(retry.body.duplicate, true);
      assert.equal(retry.body.code, "TASK_ALREADY_PROCESSED");
      assert.equal(retry.body.images, undefined);
      const generationRetry = await request("/api/images/enhance", { token, body: { ...concurrentIds, taskId: "http-another-id", imageSrc } });
      assert.equal(generationRetry.status, 409);
      assert.equal(generationRetry.body.duplicate, true);
      assert.equal(generationRetry.body.code, "TASK_ALREADY_PROCESSED");
      assertIds(generationRetry, concurrentIds);
      assert.equal(creates, beforeCreates + 1);
      const afterBilling = await billing();
      const entries = afterBilling.ledger.filter((entry) => entry.source === concurrentIds.generationId && entry.delta < 0);
      assert.equal(entries.length, 1, "并发和重试必须只有一条扣费流水");
      assert.equal(afterBilling.balance, beforeBilling.balance + entries[0].delta);
      assert.equal((await search(concurrentIds.generationId)).length, 1);
    });

    const backgroundIds = ids("background");
    await check("后台图片任务真实提交、轮询成功与异主读取隔离", async () => {
      mode = "success";
      const before = creates;
      const response = await request("/api/images/tasks", { token, body: { ...backgroundIds, capability: "image_enhance", imageSrc } });
      assert.equal(response.status, 200);
      assertIds(response, backgroundIds);
      assert.equal(response.body.status, "pending");
      assert.equal((await request(`/api/images/tasks/${backgroundIds.taskId}`, { token: otherToken })).status, 404);
      const end = Date.now() + 10_000;
      let result;
      do {
        result = await request(`/api/images/tasks/${backgroundIds.taskId}`, { token });
        assert.equal(result.status, 200);
        if (result.body.status !== "pending") break;
        await new Promise((resolve) => setTimeout(resolve, 30));
      } while (Date.now() < end);
      assert.equal(result.body.status, "completed");
      assert.equal(result.body.taskId, backgroundIds.taskId);
      assert.equal(result.body.images?.length, 1);
      assert.equal((await trace(backgroundIds.taskId)).body.status, "completed");
      assert.equal(creates, before + 1);
    });

    const backgroundFailureIds = ids("background-failure");
    await check("后台任务轮询失败仍可按本地与上游 ID 查询，失败不扣费", async () => {
      mode = "poll-failure";
      const before = await billing();
      const response = await request("/api/images/tasks", { token, body: { ...backgroundFailureIds, capability: "image_enhance", imageSrc } });
      assert.equal(response.status, 200);
      assertIds(response, backgroundFailureIds);
      const end = Date.now() + 10_000;
      let result;
      do {
        result = await request(`/api/images/tasks/${backgroundFailureIds.taskId}`, { token });
        assert.equal(result.status, 200);
        if (result.body.status !== "pending") break;
        await new Promise((resolve) => setTimeout(resolve, 30));
      } while (Date.now() < end);
      assert.equal(result.body.status, "failed");
      assert.equal(result.body.taskId, backgroundFailureIds.taskId);
      const stored = await trace(backgroundFailureIds.taskId);
      assert.equal(stored.body.status, "failed");
      assert.ok(stored.body.providerTaskIds.includes("mock-poll-failure-task"));
      assert.ok(stored.body.providerRequestIds.includes("mock-poll-failure-request"));
      assert.equal((await request(`/api/images/tasks/${backgroundFailureIds.taskId}`, { token: otherToken })).status, 404);
      assert.equal((await billing()).balance, before.balance);
    });

    await check("未传 ID 时服务端自动生成 ID，失败仍可检索", async () => {
      const before = creates;
      const response = await request("/api/images/tasks", { token, body: { capability: "not-supported" } });
      assert.equal(response.status, 400);
      assert.ok(typeof response.body.taskId === "string" && response.body.taskId.startsWith("ai-task-"));
      assert.equal(response.taskHeader, response.body.taskId);
      assert.equal(response.body.generationId, response.body.taskId);
      const stored = await trace(response.body.taskId);
      assert.equal(stored.status, 200);
      assert.equal(stored.body.status, "failed");
      assert.equal(stored.body.ownerUserId, ownerId);
      assert.equal((await search(response.body.taskId)).length, 1);
      assert.equal(creates, before);
    });

    await check("管理员按本地 ID、生成 ID、上游 TaskId 与 RequestId 搜索", async () => {
      for (const [query, taskId] of [
        [successIds.taskId, successIds.taskId], [successIds.generationId, successIds.taskId],
        ["mock-reject-header-request", rejectIds.taskId], ["mock-reject-body-request", rejectIds.taskId],
        ["mock-poll-failure-task", pollIds.taskId], ["mock-poll-failure-request", pollIds.taskId],
      ]) assert.ok((await search(query)).some((item) => item.taskId === taskId), "管理员搜索必须命中对应任务");
      assert.equal((await search("definitely-not-a-task")).length, 0);
    });

    await check("总流水与网络隔离检查", async () => {
      const summary = await billing();
      assert.ok(summary.balance < initialBilling.balance, "成功任务必须真实计费");
      for (const identifiers of [successIds, concurrentIds, backgroundIds]) {
        assert.equal(summary.ledger.filter((entry) => entry.source === identifiers.generationId && entry.delta < 0).length, 1);
      }
      for (const identifiers of [rejectIds, pollIds, backgroundFailureIds, ids("preflight")]) {
        assert.equal(summary.ledger.filter((entry) => entry.source === identifiers.generationId && entry.delta < 0).length, 0);
      }
      assert.equal(unexpectedMockRequests, 0, "不应有未配置的上游请求");
      assert.equal(blockedOutbound, 0, "不应尝试任何 mock 之外的网络连接");
    });
    console.log(`HTTP 集成验证：${passed.length} 项通过，${failed.length} 项失败；mock 创建 ${creates} 次，轮询 ${polls} 次。`);
    console.log("范围：真实 Express + 本机 PicWish 协议 mock；未验证真实供应商、线上数据库或跨进程持久化。");
    if (failed.length) process.exitCode = 1;
  } finally {
    releaseCreate?.();
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await deadline(exited, 5_000, "隔离子进程未正常停止").catch(async () => {
        child.kill("SIGKILL");
        await exited;
      });
    }
    await close(upstream);
    await rm(dataDir, { recursive: true, force: true });
  }
}
