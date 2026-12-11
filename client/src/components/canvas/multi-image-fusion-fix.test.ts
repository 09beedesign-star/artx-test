import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { assertStripKeptSource, stripSourceComments } from "../../../../shared/strip-source-comments";

function readSource(relative: string) {
  return readFileSync(new URL(`../../../../${relative}`, import.meta.url), "utf8");
}
const clientCanvasRaw = readSource("client/src/components/canvas/InfiniteCanvas.tsx");
const clientIntentRaw = readSource("client/src/lib/ai-intent.ts");
const canvasSyntax = ts.createSourceFile("InfiniteCanvas.tsx", clientCanvasRaw, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const intentSyntax = ts.createSourceFile("ai-intent.ts", clientIntentRaw, ts.ScriptTarget.Latest, true);

function uniqueNode<T extends ts.Node>(syntax: ts.SourceFile, predicate: (node: ts.Node) => node is T, label: string): T {
  const matches: T[] = [];
  const visit = (node: ts.Node) => { if (predicate(node)) matches.push(node); ts.forEachChild(node, visit); };
  visit(syntax);
  if (matches.length !== 1) throw new Error(`${label} 必须唯一，实际 ${matches.length}`);
  return matches[0];
}
function functionCode(syntax: ts.SourceFile, name: string) {
  return uniqueNode(syntax, (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name, name).getText(syntax);
}
function initializer(name: string) {
  const node = uniqueNode(canvasSyntax, (node): node is ts.VariableDeclaration => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name, name);
  if (!node.initializer) throw new Error(`${name} 缺少初始化表达式`);
  return node.initializer.getText(canvasSyntax);
}
function execute<T>(source: string, name: string): T {
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  return new Function(`${code}; return ${name};`)() as T;
}
const resolveCode = functionCode(canvasSyntax, "resolveTargetReferenceIndex");
const normalizeCode = functionCode(intentSyntax, "normalizeTargetImageIndex");
const resolveTargetReferenceIndex = execute<(count: number, index?: number) => number>(resolveCode, "resolveTargetReferenceIndex");
const normalizeTargetImageIndex = execute<(value: unknown) => number | undefined>(normalizeCode, "normalizeTargetImageIndex");
const preferCode = initializer("preferGemForComposedReferences");
const modelCode = initializer("referenceEditModelId");
function selectModel(auto: boolean, images: number, available: string[], selected = "hand-picked", prefer = preferCode, model = modelCode) {
  return execute<(auto: boolean, images: number, available: string[], selected: string) => string>(`
    function select(assistantAutoMode, count, available, selected) {
      const submittedImages = Array(count);
      const availableAssistantImageModels = available.map(id => ({ id }));
      const assistantImageModel = { id: selected };
      const COMPOSED_REFERENCE_IMAGE_MODEL_ID = "composed-gem";
      const DEFAULT_IMAGE_AI_MODEL_ID = "default-image";
      const preferGemForComposedReferences = ${prefer};
      return ${model};
    }`, "select")(auto, images, available, selected);
}
function replaceOnce(source: string, old: string, replacement: string) {
  if (source.split(old).length !== 2) throw new Error(`变异锚点不唯一：${old}`);
  return source.replace(old, replacement);
}

/**
 * 多图融合语义理解失效的修复锁定测试。
 *
 * 用户报告：引用 2 张图（脚 + 红鞋）+ 提示词「让脚穿上这双鞋」，
 * 产出完全无关的人，且没穿红鞋。定位出三个叠加的失效点：
 * 1. 底图写死取最后一张 → 主客颠倒（鞋成画布、脚成素材）
 * 2. 措辞写死 person → 诱导模型造人
 * 3. 模型写死 og-image2-medium，走 multipart，图文关系丢失；gem 被排除在外
 *
 * 本测试锁住修复后的四个关键点，防止回退。
 */
describe("多图融合语义理解修复", () => {
  const clientCanvas = stripSourceComments(clientCanvasRaw, { syntax: canvasSyntax });
  const clientIntent = clientIntentRaw;
  const serverImageGen = readSource("server/image-generation.ts");
  assertStripKeptSource(clientCanvasRaw, clientCanvas);

  it("底图下标由 claude 裁决，而非写死最后一张", () => {
    // resolveTargetReferenceIndex 函数接受 decision?.targetImageIndex。
    expect(clientCanvas).toContain("function resolveTargetReferenceIndex(");
    expect(clientCanvas).toContain("decidedIndex?: number");

    // 执行 AST 提取的真实实现，不再用旧 fallback 复刻替身。
    expect(resolveTargetReferenceIndex(2, 1)).toBe(0);
    expect(resolveTargetReferenceIndex(2, 2)).toBe(1);
    for (const index of [undefined, 0, -1, 3, 1.5, NaN]) {
      expect(() => resolveTargetReferenceIndex(2, index)).toThrow("未能确认要编辑的底图");
    }

    // 无 skill 分支调用它并传入 decision?.targetImageIndex。
    expect(clientCanvas).toContain(
      "resolveTargetReferenceIndex(\n              assistantImages.length,\n              decision?.targetImageIndex\n            )"
    );

    // skill 编辑路径也必须采用裁决，不再保留最后一张兜底。
    expect(clientCanvas).not.toContain("assistantImages[assistantImages.length - 1]");
    expect(clientCanvas).toContain("resolveTargetReferenceIndex(assistantImages.length, skillReferenceDecision?.targetImageIndex)");

    // 防回退：不再用 slice(0, -1) 剔除最后一张。
    expect(clientCanvas).toContain(
      "assistantImages.filter((_, index) => index !== targetReferenceIndex)"
    );
  });

  it("意图裁决结构扩展了 targetImageIndex 字段", () => {
    // 类型定义包含该字段。
    expect(clientIntent).toContain("targetImageIndex?: number;");

    // inferCreativeIntentDecision 会把模型回传的值清洗后放入决策结果。
    expect(clientIntent).toContain(
      "targetImageIndex: normalizeTargetImageIndex(parsed.targetImageIndex)"
    );

    // 清洗函数确保值 >= 1 且是整数，否则丢弃。
    expect(clientIntent).toContain("function normalizeTargetImageIndex(");
    for (const value of [1, 2, "2", Number.MAX_SAFE_INTEGER]) {
      expect(normalizeTargetImageIndex(value)).toBe(Number(value));
    }
    for (const value of [undefined, null, "", 0, -1, 1.5, "1.5", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(normalizeTargetImageIndex(value)).toBeUndefined();
    }
  });

  it("提示词告知模型必须返回 targetImageIndex（≥2 图时）", () => {
    // 提示词里显式要求返回该字段。
    expect(clientIntent).toContain(
      "另外必须返回 targetImageIndex（从 1 开始的整数）"
    );
    expect(clientIntent).toContain(
      "判断依据是语义而不是顺序：被添加、被穿戴、被替换、被贴上去的那个东西所在的图是素材；承载它、需要保持不变的那张才是底图。"
    );

    // JSON 格式说明也加了该字段（≥2 图时）。
    // 源码里这段是写在 TS 字符串字面量内的，引号是转义的，所以按转义形式匹配。
    expect(clientIntent).toContain('\\"targetImageIndex\\":1');
  });

  it("引导语去掉了写死的 person 措辞", () => {
    // 新增的共用函数 buildReferenceEditGuidance 措辞中性。
    expect(clientCanvas).toContain("function buildReferenceEditGuidance(");
    expect(clientCanvas).toContain(
      "Keep its subject, scene, composition, background, lighting"
    );
    expect(clientCanvas).toContain(
      "If the target canvas has no human in it, do not add one"
    );

    // 防回退：不再出现 "Preserve the target person"。
    expect(clientCanvas).not.toContain("Preserve the target person");
    expect(clientCanvas).not.toContain("the target person's identity");
  });

  it("多图融合场景改用 gem（auto 模式下）", () => {
    expect(selectModel(true, 2, ["composed-gem"])).toBe("composed-gem");
    expect(selectModel(true, 2, [])).toBe("default-image");
    expect(selectModel(true, 0, ["composed-gem"])).toBe("default-image");
    expect(selectModel(false, 2, ["composed-gem"])).toBe("hand-picked");
    expect(selectModel(false, 2, [], "other-model")).toBe("other-model");

    const payload = initializer("basePayload");
    const syntax = ts.createSourceFile("payload.ts", `const payload = ${payload};`, ts.ScriptTarget.Latest, true);
    const models: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAssignment(node) && node.name.getText(syntax) === "model") models.push(node.initializer.getText(syntax));
      ts.forEachChild(node, visit);
    };
    visit(syntax);
    expect(models).toHaveLength(2);
    expect(models[0]).toMatch(/^shouldEditTargetReference\s*\? referenceEditModelId\s*:/);
    expect(models[1]).toBe("referenceEditModelId");
    const calls: ts.CallExpression[] = [];
    const collect = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.getText(canvasSyntax) === "editImageWithPrompt" &&
          node.arguments[0]?.getText(canvasSyntax).includes("model: referenceEditModelId")) calls.push(node);
      ts.forEachChild(node, collect);
    };
    collect(canvasSyntax);
    expect(calls).toHaveLength(1);
  });

  it("VOD 模型在 image_edit 直接走参考图生成路径", () => {
    // isChatCompatibleImageModel 旁边加了 isVodModelId 短路。
    expect(serverImageGen).toContain(
      "if (isChatCompatibleImageModel(selectedModel) || isVodModelId(selectedModel)) {"
    );
    expect(serverImageGen).toContain("return editViaReferenceGeneration();");

    // 注释说明了为何 VOD 不能走 multipart edits。
    expect(serverImageGen).toContain(
      "它们不是 OpenAI 兼容通道，没有 /images/edits 这个端点"
    );
  });
});

describe("resolveTargetReferenceIndex 的取值契约", () => {
  it("采纳模型裁决：脚在第 1 张时应选中第 1 张作底图", () => {
    expect(resolveTargetReferenceIndex(2, 1)).toBe(0);
  });

  it("模型裁决指向最后一张时也照办", () => {
    expect(resolveTargetReferenceIndex(2, 2)).toBe(1);
    expect(resolveTargetReferenceIndex(3, 3)).toBe(2);
  });

  it("只有单图允许缺省编号，多图缺失必须拒绝", () => {
    expect(resolveTargetReferenceIndex(1)).toBe(0);
    expect(() => resolveTargetReferenceIndex(2)).toThrow("未能确认要编辑的底图");
    expect(() => resolveTargetReferenceIndex(3)).toThrow("未能确认要编辑的底图");
  });

  it("裁决越界或非法必须抛错，不能猜测最后一张", () => {
    for (const value of [0, -5, 99, 1.5, NaN, Infinity, "1", null]) {
      expect(() => resolveTargetReferenceIndex(2, value as number)).toThrow("未能确认要编辑的底图");
    }
  });
});

describe("重锚断言的内存反向变异", () => {
  it("多图缺失改回最后一张 fallback 会被缺失编号断言抓红", () => {
    const mutated = replaceOnce(resolveCode, "throw new Error(", "return referenceCount - 1; throw new Error(");
    const resolve = execute<typeof resolveTargetReferenceIndex>(mutated, "resolveTargetReferenceIndex");
    expect(() => expect(() => resolve(2)).toThrow("未能确认要编辑的底图")).toThrow();
  });

  it.each([
    ["下界", "decidedIndex! < 1", "false", 0],
    ["上界", "decidedIndex! > referenceCount", "false", 99],
    ["整数", "!Number.isInteger(decidedIndex)", "false", 1.5],
  ] as const)("删除%s校验会被对应非法编号断言抓红", (_, old, replacement, value) => {
    const resolve = execute<typeof resolveTargetReferenceIndex>(replaceOnce(resolveCode, old, replacement), "resolveTargetReferenceIndex");
    expect(() => expect(() => resolve(2, value)).toThrow("未能确认要编辑的底图")).toThrow();
  });

  it.each([
    ["四舍五入", "Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined", "parsed >= 1 ? Math.round(parsed) : undefined", 1.5],
    ["安全整数", "Number.isSafeInteger(parsed)", "Number.isInteger(parsed)", Number.MAX_SAFE_INTEGER + 1],
  ] as const)("退回%s会被正安全整数断言抓红", (_, old, replacement, value) => {
    const normalize = execute<typeof normalizeTargetImageIndex>(replaceOnce(normalizeCode, old, replacement), "normalizeTargetImageIndex");
    expect(() => expect(normalize(value)).toBeUndefined()).toThrow();
  });

  it("删掉保手选分支会被手选模型断言抓红", () => {
    const model = replaceOnce(modelCode, "assistantImageModel.id", "DEFAULT_IMAGE_AI_MODEL_ID");
    expect(() => expect(selectModel(false, 2, ["composed-gem"], "hand-picked", preferCode, model)).toBe("hand-picked")).toThrow();
  });

  it("删掉 Auto 限定会被保手选断言抓红", () => {
    const prefer = replaceOnce(preferCode, "assistantAutoMode &&", "true &&");
    expect(() => expect(selectModel(false, 2, ["composed-gem"], "hand-picked", prefer)).toBe("hand-picked")).toThrow();
  });
});
