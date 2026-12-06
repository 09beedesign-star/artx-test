import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const serverPath = path.join(root, "server/index.ts");
const server = fs.readFileSync(serverPath, "utf8");
const verifier = fs.readFileSync(new URL("./verify-skills.mjs", import.meta.url), "utf8")
  .replace(/^import .+;\r?\n/gm, "");
const wrappedCall = "const { result, tracking } = await runWithAiTaskTrace(traceContext, () => runBackgroundImageTask(req.body, user));";

function verify(source) {
  const errors = [];
  const process = { cwd: () => root, exitCode: 0 };
  vm.runInNewContext(verifier, {
    fs: {
      ...fs,
      readFileSync(file, ...args) {
        return file === serverPath ? source : fs.readFileSync(file, ...args);
      },
    },
    path,
    ts,
    process,
    console: { error: (message) => errors.push(message), log() {} },
  }, { filename: "verify-skills.mjs" });
  return { exitCode: process.exitCode, errors };
}

function replaceUnique(source, before, after) {
  assert.equal(source.split(before).length - 1, 1, `变异锚点必须唯一：${before}`);
  const mutated = source.replace(before, after);
  assert.notEqual(mutated, source, "变异必须实际生效");
  return mutated;
}

function mutateBlock(startMarker, endMarker, before, after) {
  assert.equal(server.split(startMarker).length - 1, 1, "切片起点必须唯一");
  assert.equal(server.split(endMarker).length - 1, 1, "切片终点必须唯一");
  const start = server.indexOf(startMarker);
  const end = server.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, "变异切片边界必须有效");
  const block = server.slice(start, end);
  return server.slice(0, start) + replaceUnique(block, before, after) + server.slice(end);
}

const runnerStart = "  async function runBackgroundImageTask(";
const runnerEnd = "\n  app.use((req, res, next) => {\n    const requestId = randomUUID();";
const mutateRunner = (before, after) => mutateBlock(runnerStart, runnerEnd, before, after);

for (const [name, source] of [
  ["当前追踪包装", server],
  ["直接调用", replaceUnique(server, wrappedCall,
    "const { result, tracking } = await runBackgroundImageTask(req.body, user);")],
  ["追踪包装换行及参数空格", replaceUnique(server, wrappedCall,
    "const { result, tracking } = await runWithAiTaskTrace(\ntraceContext, () => runBackgroundImageTask(req.body,user)\n);")],
]) {
  test(`有效实现通过：${name}`, () => {
    assert.deepEqual(verify(source), { exitCode: 0, errors: [] });
  });
}

const mutations = [
  ["删除真实调用但保留注释原文", () => replaceUnique(server, wrappedCall,
    `// ${wrappedCall}\nconst { result, tracking } = await Promise.resolve({ result: {}, tracking: {} });`),
  "await 后台任务真实调用"],
  ["删除真实调用但保留字符串原文", () => replaceUnique(server, wrappedCall,
    `const example = ${JSON.stringify(wrappedCall)};\nconst { result, tracking } = await Promise.resolve({ result: {}, tracking: {} });`),
  "await 后台任务真实调用"],
  ["回调只返回函数引用而不调用", () => replaceUnique(server, wrappedCall,
    "const { result, tracking } = await runWithAiTaskTrace(traceContext, () => runBackgroundImageTask);"),
  "await 后台任务真实调用"],
  ["回调返回未执行的嵌套函数", () => replaceUnique(server, wrappedCall,
    "const { result, tracking } = await runWithAiTaskTrace(traceContext, () => () => runBackgroundImageTask(req.body, user));"),
  "await 后台任务真实调用"],
  ["错误请求参数", () => replaceUnique(server, wrappedCall,
    wrappedCall.replace("req.body, user", "{}, user")), "await 后台任务真实调用"],
  ["不再等待后台调用", () => replaceUnique(server, wrappedCall,
    wrappedCall.replace("= await ", "= ")), "await 后台任务真实调用"],
  ["真实调用被移动到其他路由", () => replaceUnique(server,
    'app.post("/api/images/tasks",', 'app.post("/api/images/unrelated-tasks",'),
  "POST /api/images/tasks 注册"],
  ["破坏输入能力解析", () => mutateRunner(
    "const capability = resolveBackgroundImageTaskCapability(input);", 'const capability = "text_to_image";'),
  "输入能力解析"],
  ["破坏文生图分支映射", () => mutateRunner('case "text_to_image":', 'case "image_edit":'),
  "text_to_image/default 生成分支"],
  ["删除真实编排调用但保留注释", () => mutateRunner(
    "const result = await orchestrator.run({", "// orchestrator.run({\nconst result = await unrelatedRunner({"),
  "文生图 orchestrator.run 调用"],
  ...["capability", "intent", "operation"].map((field) => {
    const value = field === "operation" ? "generate" : "text_to_image";
    return [`破坏编排 ${field} 映射`, () => mutateRunner(
      `${field}: "${value}",`, `${field}: "image_edit",`), `${field}: "${value}"`];
  }),
  ["破坏供应商任务映射，其他路由原文仍在", () => mutateRunner(
    "const images = await storeGeneratedImagesForUser(result.images || [], user.username, {\n          providerTaskId: result.providerTaskId,",
    "const images = await storeGeneratedImagesForUser(result.images || [], user.username, {\n          providerTaskId: undefined,"),
  "providerTaskId: result.providerTaskId"],
  ["破坏后台计费映射，其他路由原文仍在", () => mutateRunner(
    "capabilityKey: capabilityFromOrchestrator(result.capability),", 'capabilityKey: "image_edit",'),
  "capabilityKey: capabilityFromOrchestrator(result.capability)"],
  ["破坏文生图计费能力转换", () => replaceUnique(server,
    'if (capability === "text_to_image") return "text_to_image";',
    'if (capability === "text_to_image") return "image_edit";'),
  "text_to_image 计费能力映射"],
];

for (const [name, mutate, expectedFailure] of mutations) {
  test(`变异必须被目标断言检出：${name}`, (context) => {
    const mutated = mutate();
    const result = verify(mutated);
    assert.equal(result.exitCode, 1, `变异漏检：${name}`);
    assert.ok(result.errors.some((error) => error.includes(expectedFailure)),
      `目标断言未报错：${expectedFailure}\n实际错误：${result.errors.join("\n")}`);
    context.diagnostic(`已抓红；exitCode=${result.exitCode}；${result.errors.filter((error) => error.includes(expectedFailure)).join("；")}`);
  });
}

test("变异仅发生在内存，业务源码未被测试改写", () => {
  assert.equal(fs.readFileSync(serverPath, "utf8"), server);
});
