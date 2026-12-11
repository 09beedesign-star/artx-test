#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const root = process.cwd();
const storePath = path.join(root, "client/src/lib/skill-store.ts");
const skillsDir = path.join(root, "server/skills");
const distSkillsDir = path.join(root, "dist/skills");
const canvasPath = path.join(root, "client/src/components/canvas/InfiniteCanvas.tsx");
const aiClientPath = path.join(root, "client/src/lib/ai.ts");
const serverIndexPath = path.join(root, "server/index.ts");
const registryPath = path.join(root, "server/skill-registry.ts");
const orchestratorPath = path.join(root, "server/ai-orchestrator.ts");
const validationPath = path.join(root, "docs/skill-validation-cases.md");
const validationJsonPath = path.join(root, "docs/skill-validation-cases.json");

const expectedIds = [
  "brand-system-kit",
  "logo-identity-lab",
  "landing-page-visual",
  "commerce-poster-social",
  "cross-border-commerce-agent",
  "product-photography",
  "video-storyboard",
  "image-local-edit",
  "visual-reference-audit",
  "art-poster-design",
  "knowledge-comic",
  "xhs-carousel-images",
  "infographic-designer",
  "ui-visual-mockup",
  "article-illustrator",
  "cover-image-lab",
  "slide-deck-visual",
  "diagram-flowchart",
  "photo-organic-knit",
  "photo-travel-sketch",
  "surreal-pop-collage",
  "photo-stamp-archive",
  "washi-tape-collage",
  "pulp-print-poster",
  "halftone-dot-poster",
  "minimal-zine-poster",
  "xiaohei-object-scenes",
  "ip-mascot-logo",
  "isometric-line-art",
  "brand-vi-suite",
];

const expectedCategories = [
  "brand_system",
  "logo_identity",
  "landing_page",
  "commerce_poster",
  "product_visual",
  "video_storyboard",
  "image_editing",
  "visual_audit",
  "graphic_design",
  "infographic",
  "ui_design",
  "office_visual",
  "diagram",
  "photo_art",
];

const removedIds = [
  "brand-kit-generator",
  "poster-generator",
  "logo-exploration",
  "ppt-deck-builder",
  "motion-script-writer",
  "web-visual-composer",
  "whiteboard-visuals",
  "canvas-prototype",
  "background-removal",
  "text-to-image",
];

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exitCode = 1;
}

function read(filePath) {
  return fs.readFileSync(filePath, "utf8");
}

function parseFrontmatter(raw, fileName) {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) {
    fail(`${fileName} is missing YAML frontmatter`);
    return { data: {}, body: raw };
  }
  const data = {};
  for (const line of match[1].split(/\r?\n/)) {
    const item = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (item) data[item[1]] = item[2].replace(/^["']|["']$/g, "").trim();
  }
  return { data, body: match[2].trim() };
}

const store = read(storePath);
const storeBlock = store.slice(
  store.indexOf("export const skillStoreItems"),
  store.indexOf("export const skillStoreStats"),
);
const storeItems = [...storeBlock.matchAll(/\{\n\s+id: "([^"]+)",[\s\S]*?\n\s+\}/g)].map((match) => match[0]);
const storeIds = storeItems.map((item) => item.match(/id: "([^"]+)"/)?.[1]).filter(Boolean);
const storeCategories = storeItems.map((item) => item.match(/\n\s+category: "([^"]+)"/)?.[1]).filter(Boolean);
const storePrompts = storeItems.map((item) => item.match(/\n\s+capabilityPrompt: "([^"]+)"/)?.[1]).filter(Boolean);
const storeCapabilitiesById = new Map(storeItems.map((item) => [
  item.match(/id: "([^"]+)"/)?.[1],
  item.match(/\n\s+capability: "([^"]+)"/)?.[1],
]).filter(([id]) => Boolean(id)));

if (storeItems.length !== expectedIds.length) fail(`skill store has ${storeItems.length} items, expected ${expectedIds.length}`);
for (const id of expectedIds) {
  if (!storeIds.includes(id)) fail(`skill store is missing ${id}`);
}
for (const category of expectedCategories) {
  if (!storeCategories.includes(category)) fail(`skill store is missing category ${category}`);
}
if (storePrompts.length !== expectedIds.length) fail("each skill store item must have capabilityPrompt");
if (storeCapabilitiesById.size !== expectedIds.length) fail("each skill store item must have capability");
if (!store.includes("生成能力：")) fail("skill prompt context must include the skill capability");
for (const removed of removedIds) {
  if (store.includes(`id: "${removed}"`)) fail(`removed skill id still exists in store: ${removed}`);
}

const mdFiles = fs.readdirSync(skillsDir).filter((file) => file.endsWith(".md")).sort();
const mdIds = [];
const mdCapabilitiesById = new Map();
for (const file of mdFiles) {
  const raw = read(path.join(skillsDir, file));
  const { data, body } = parseFrontmatter(raw, file);
  const id = data.id;
  mdIds.push(id);
  mdCapabilitiesById.set(id, data.capability);
  if (!expectedIds.includes(id)) fail(`unexpected skill md id ${id} in ${file}`);
  if (file !== `${id}.md`) fail(`${file} should be named ${id}.md`);
  if (!data.title) fail(`${file} is missing title`);
  if (!data.description) fail(`${file} is missing description`);
  if (!["text_to_image", "image_edit"].includes(data.capability)) fail(`${file} has unsupported capability ${data.capability}`);
  if (storeCapabilitiesById.get(id) !== data.capability) fail(`store capability for ${id} does not match ${file}`);
  if (!/Must include:|Must handle:/u.test(body)) fail(`${file} is missing execution checklist`);
  if (!/Generation priorities:/u.test(body)) fail(`${file} is missing generation priorities`);
  if (!/Open-source references used to shape this skill:/u.test(body)) fail(`${file} is missing open-source reference note`);
}
if (mdFiles.length !== expectedIds.length) fail(`server/skills has ${mdFiles.length} md files, expected ${expectedIds.length}`);
for (const id of expectedIds) {
  if (!mdIds.includes(id)) fail(`server/skills is missing ${id}.md`);
}

const registry = read(registryPath);
if (!registry.includes("return skills;")) fail("skill registry should return md skills directly");
for (const removed of removedIds) {
  if (registry.includes(`id: "${removed}"`)) fail(`removed skill id still exists in registry: ${removed}`);
}

const orchestrator = read(orchestratorPath);
const requiredOrchestratorSnippets = [
  "input.skillId ? await getSkill(input.skillId)\n      : allowImplicitContext ? await matchSkill(capability, input.prompt) : undefined",
  "buildPrompt(allowImplicitContext ? input : { ...input, userMemory: undefined }, brandKitToPrompt(brandKit), skill?.prompt)",
  "skillPrompt ? `能力说明：\\n${skillPrompt}` : \"\"",
  "skill: skill?.id",
];
for (const snippet of requiredOrchestratorSnippets) {
  if (!orchestrator.includes(snippet)) fail(`orchestrator is missing skill prompt snippet: ${snippet}`);
}

const aiClient = read(aiClientPath);
const requiredAiClientSnippets = [
  "skillId?: string",
  "skillId,",
  "capability: \"text_to_image\"",
  "capability: \"image_edit\"",
];
for (const snippet of requiredAiClientSnippets) {
  if (!aiClient.includes(snippet)) fail(`AI client is missing skill request snippet: ${snippet}`);
}

const canvas = read(canvasPath);
const requiredCanvasSnippets = [
  "PENDING_SKILL_LOAD_KEY",
  "buildSkillPromptContext(activeSkill)",
  "activeSkill.capability === \"image_edit\"",
  "canvas-assistant-external-message",
  "skillId: activeSkill.id",
  "editImageWithPrompt({",
  "setActiveSkill(payload)",
];
for (const snippet of requiredCanvasSnippets) {
  if (!canvas.includes(snippet)) fail(`canvas is missing skill chain snippet: ${snippet}`);
}

const serverIndex = read(serverIndexPath);
const serverAst = ts.createSourceFile(serverIndexPath, serverIndex, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
function nodesWithin(node, predicate) {
  const matches = [];
  function visit(current) {
    if (predicate(current)) matches.push(current);
    ts.forEachChild(current, visit);
  }
  if (node) visit(node);
  return matches;
}
function code(node) {
  return node?.getText(serverAst).replace(/\s+/g, "");
}
function isCall(node, name, args) {
  return Boolean(node && ts.isCallExpression(node) && code(node.expression) === name
    && (!args || (node.arguments.length === args.length
      && node.arguments.every((arg, index) => code(arg) === args[index]))));
}
function uniqueNode(scope, predicate, label) {
  const matches = nodesWithin(scope, predicate);
  if (matches.length !== 1) fail(`后台图片任务路由：${label} 必须唯一，实际 ${matches.length} 处`);
  return matches.length === 1 ? matches[0] : undefined;
}
function requireProperty(scope, name, value) {
  uniqueNode(scope, (node) => ts.isPropertyAssignment(node)
    && code(node.name) === name && code(node.initializer) === value, `${name}: ${value}`);
}

const taskRunner = uniqueNode(serverAst, (node) => ts.isFunctionDeclaration(node)
  && node.name?.text === "runBackgroundImageTask", "runBackgroundImageTask 函数声明");
uniqueNode(taskRunner, (node) => ts.isVariableDeclaration(node)
  && code(node.name) === "capability"
  && isCall(node.initializer, "resolveBackgroundImageTaskCapability", ["input"]), "输入能力解析");
const capabilitySwitch = uniqueNode(taskRunner, (node) => ts.isSwitchStatement(node)
  && code(node.expression) === "capability", "能力分支路由");
const clauses = capabilitySwitch?.caseBlock.clauses ?? [];
const generationBranches = clauses.filter((clause, index) => ts.isDefaultClause(clause)
  && index > 0 && ts.isCaseClause(clauses[index - 1])
  && ts.isStringLiteral(clauses[index - 1].expression)
  && clauses[index - 1].expression.text === "text_to_image"
  && clauses[index - 1].statements.length === 0);
if (generationBranches.length !== 1) fail("后台图片任务路由：缺少 text_to_image/default 生成分支");
const generationBranch = generationBranches[0];
const generationCall = uniqueNode(generationBranch, (node) => isCall(node, "orchestrator.run")
  && node.arguments.length === 1 && ts.isObjectLiteralExpression(node.arguments[0]), "文生图 orchestrator.run 调用");
const generationInput = generationCall?.arguments[0];
requireProperty(generationInput, "capability", '"text_to_image"');
requireProperty(generationInput, "intent", '"text_to_image"');
requireProperty(generationInput, "operation", '"generate"');
const imageStorage = uniqueNode(generationBranch, (node) => isCall(node, "storeGeneratedImagesForUser")
  && node.arguments.length === 3 && code(node.arguments[0]) === "result.images||[]"
  && code(node.arguments[1]) === "user.username"
  && ts.isObjectLiteralExpression(node.arguments[2]), "生成结果存储调用");
requireProperty(imageStorage?.arguments[2], "providerTaskId", "result.providerTaskId");
requireProperty(generationBranch, "capabilityKey", "capabilityFromOrchestrator(result.capability)");
const capabilityMapping = uniqueNode(serverAst, (node) => ts.isFunctionDeclaration(node)
  && node.name?.text === "capabilityFromOrchestrator", "计费能力映射函数");
uniqueNode(capabilityMapping, (node) => ts.isIfStatement(node)
  && code(node.expression) === 'capability==="text_to_image"'
  && ts.isReturnStatement(node.thenStatement)
  && code(node.thenStatement.expression) === '"text_to_image"', "text_to_image 计费能力映射");

const taskRoute = uniqueNode(serverAst, (node) => isCall(node, "app.post")
  && node.arguments[0] && ts.isStringLiteral(node.arguments[0])
  && node.arguments[0].text === "/api/images/tasks", "POST /api/images/tasks 注册");
uniqueNode(taskRoute?.arguments[1], (node) => {
  if (!ts.isVariableDeclaration(node) || code(node.name) !== "{result,tracking}"
    || !node.initializer || !ts.isAwaitExpression(node.initializer)) return false;
  const awaited = node.initializer.expression;
  if (isCall(awaited, "runBackgroundImageTask", ["req.body", "user"])) return true;
  if (!isCall(awaited, "runWithAiTaskTrace") || awaited.arguments.length !== 2
    || code(awaited.arguments[0]) !== "traceContext") return false;
  const callback = awaited.arguments[1];
  return ts.isArrowFunction(callback) && callback.parameters.length === 0
    && isCall(callback.body, "runBackgroundImageTask", ["req.body", "user"]);
}, "await 后台任务真实调用及 result/tracking 消费（允许追踪包装）");

const validation = read(validationPath);
for (const id of expectedIds) {
  if (!validation.includes(`| \`${id}\` |`)) fail(`validation cases are missing ${id}`);
}
if (!validation.includes("Suggested Validation Flow")) fail("validation cases are missing suggested validation flow");
if (!validation.includes("image_edit")) fail("validation cases should call out image_edit coverage");

let validationCases = [];
try {
  validationCases = JSON.parse(read(validationJsonPath));
} catch (error) {
  fail(`failed to parse ${validationJsonPath}: ${error.message}`);
}

if (!Array.isArray(validationCases)) fail("validation JSON must be an array");
if (validationCases.length !== expectedIds.length) {
  fail(`validation JSON has ${validationCases.length} cases, expected ${expectedIds.length}`);
}

const validationJsonIds = validationCases.map((item) => item.skillId);
for (const id of expectedIds) {
  const item = validationCases.find((candidate) => candidate.skillId === id);
  if (!item) {
    fail(`validation JSON is missing ${id}`);
    continue;
  }
  if (item.capability !== mdCapabilitiesById.get(id)) {
    fail(`validation JSON capability for ${id} does not match ${id}.md`);
  }
  if (typeof item.requiresReferenceImage !== "boolean") {
    fail(`validation JSON requiresReferenceImage for ${id} must be boolean`);
  }
  const referenceImageIds = new Set([
    "image-local-edit",
    "photo-organic-knit",
    "photo-travel-sketch",
    "surreal-pop-collage",
    "photo-stamp-archive",
    "washi-tape-collage",
    "pulp-print-poster",
    "halftone-dot-poster",
    "minimal-zine-poster",
  ]);
  if (item.requiresReferenceImage !== referenceImageIds.has(id)) {
    fail(`validation JSON requiresReferenceImage for ${id} is incorrect`);
  }
  for (const field of ["minimumPrompt", "expectedVisualResult", "passCriteria"]) {
    if (typeof item[field] !== "string" || item[field].trim().length < 20) {
      fail(`validation JSON ${field} for ${id} is missing or too short`);
    }
  }
}
for (const id of validationJsonIds) {
  if (!expectedIds.includes(id)) fail(`validation JSON has unexpected skill id ${id}`);
}

if (fs.existsSync(distSkillsDir)) {
  const distMdFiles = fs.readdirSync(distSkillsDir).filter((file) => file.endsWith(".md")).sort();
  if (distMdFiles.length !== expectedIds.length) {
    fail(`dist/skills has ${distMdFiles.length} md files, expected ${expectedIds.length}`);
  }
  for (const id of expectedIds) {
    if (!distMdFiles.includes(`${id}.md`)) fail(`dist/skills is missing ${id}.md`);
  }
}

if (!process.exitCode) {
  console.log(`OK: ${expectedIds.length} skill store items match ${mdFiles.length} MD files, validation cases, and canvas skill loading chain.`);
}
