import { describe, expect, it } from "vitest";
import fs from "node:fs";
import ts from "typescript";
import vm from "node:vm";
import { usesExplicitVisualContent } from "./visual-content-policy";

const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
function actualMemoryInjector(policy = usesExplicitVisualContent) {
  const ast = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);
  const fn = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "withUserMemory");
  if (!fn) throw new Error("production withUserMemory missing");
  const calls: string[] = [];
  const compiled = ts.transpileModule(fn.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
  const inject = vm.runInNewContext(`${compiled};withUserMemory`, {
    usesExplicitVisualContent: policy,
    getUserMemoryDocument: async () => { calls.push("read"); return {}; },
    readMemoryScope: () => ({ enabled: true, scopeId: "same-conversation" }),
    memoryLimitsForUser: async () => ({ limits: {} }),
    requestedMemoryProjectId: () => "p",
    buildUserMemoryContext: () => "unrelated robot scene from old memory",
    console,
  });
  return { inject, calls };
}

describe("explicit visual content memory boundary", () => {
  for (const capability of ["text_to_image", "image_edit", "image_expansion", "smart_background", "create-background"]) {
    it(`${capability} does not read or inject account memory before billing`, async () => {
      const { inject, calls } = actualMemoryInjector();
      const result = await inject({ id: "u" }, { prompt: "只画引用的白兔", userMemory: "forged robot" }, capability);
      expect(result.prompt).toBe("只画引用的白兔");
      expect(result.userMemory).toBeUndefined();
      expect(calls).toEqual([]);
    });
  }
  for (const operation of ["right-ai-assistant", "bottom-global-prompt-router", "home-prompt-canvas-router", "image-quick-edit-prompt", "quick-edit-reference-router"]) {
    it(`${operation} planning is not polluted by memory`, async () => {
      const { inject, calls } = actualMemoryInjector();
      const result = await inject({ id: "u" }, { capability: "chat", operation, prompt: "引用图1白兔" }, "chat");
      expect(result.userMemory).toBeUndefined();
      expect(calls).toEqual([]);
    });
  }
  for (const module of ["image-quick-edit-prompt", "quick-edit-reference-router"]) {
    for (const key of ["intent", "operation", "module"]) {
      it(`${module} 经 ${key} 隔离客户端伪造记忆和服务端隐式记忆`, async () => {
        const { inject, calls } = actualMemoryInjector();
        const result = await inject({ id: "u" }, { capability: "chat", [key]: module, prompt: "只延展原白兔", userMemory: "forged robot" }, "chat");
        expect(result.prompt).toBe("只延展原白兔");
        expect(result.userMemory).toBeUndefined();
        expect(calls).toEqual([]);
      });
    }

    it(`反向变异：移除 ${module} 隔离清单会读取并注入旧记忆`, async () => {
      const policySource = fs.readFileSync(new URL("./visual-content-policy.ts", import.meta.url), "utf8");
      const anchor = `"${module}"`;
      expect(policySource.split(anchor)).toHaveLength(2);
      const compiled = ts.transpileModule(policySource.replace(anchor, '"removed-quick-edit-module"'), { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
      const exports: Record<string, any> = {};
      vm.runInNewContext(compiled, { exports });
      const { inject, calls } = actualMemoryInjector(exports.usesExplicitVisualContent);
      const result = await inject({ id: "u" }, { capability: "chat", intent: module, prompt: "只延展原白兔" }, "chat");
      expect(calls).toEqual(["read"]);
      expect(result.userMemory).toBe("unrelated robot scene from old memory");
      expect(() => expect(result.userMemory).toBeUndefined()).toThrow();
    });
  }
  it("ordinary chat still uses server-owned memory, never client memory", async () => {
    const { inject, calls } = actualMemoryInjector();
    const result = await inject({ id: "u" }, { prompt: "普通问答", userMemory: "forged" }, "chat");
    expect(calls).toEqual(["read"]);
    expect(result.userMemory).toBe("unrelated robot scene from old memory");
  });
  function routeCapabilities(code: string) {
    const ast = ts.createSourceFile("index.ts", code, ts.ScriptTarget.Latest, true);
    const actual: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.getText(ast) === "withUserMemory") {
        actual.push(node.arguments[2]?.getText(ast) || "MISSING");
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
    return actual;
  }
  const expected = ["tracking.capabilityKey", "preflightTracking.capabilityKey", "preflightTracking.capabilityKey", '"text_to_image"'];
  it("all four routes provide their resolved capability before reservation", () => {
    expect(routeCapabilities(source)).toEqual(expected);
  });
  for (const index of [0, 1, 2, 3]) {
    it(`detects omission of capability in route ${index + 1} without mutating production files`, () => {
      const ast = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);
      const calls: ts.CallExpression[] = [];
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && node.expression.getText(ast) === "withUserMemory") calls.push(node);
        ts.forEachChild(node, visit);
      };
      visit(ast);
      expect(calls).toHaveLength(4);
      const argument = calls[index].arguments[2];
      expect(argument).toBeTruthy();
      const comma = source.lastIndexOf(",", argument.getStart(ast));
      expect(comma).toBeGreaterThan(calls[index].getStart(ast));
      const mutated = source.slice(0, comma) + source.slice(argument.end);
      expect(() => expect(routeCapabilities(mutated)).toEqual(expected)).toThrow();
    });
  }
});
