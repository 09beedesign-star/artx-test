import { afterEach, describe, expect, it, vi } from "vitest";
import { compressAiRequestBody } from "./ai-payload-image";
import fs from "node:fs";
import ts from "typescript";
import vm from "node:vm";

afterEach(() => vi.unstubAllGlobals());

function browserDecoderTrap() {
  let accesses = 0;
  vi.stubGlobal("document", { createElement: () => { accesses++; throw new Error("must not re-encode original reference"); } });
  vi.stubGlobal("Image", class {
    onload?: () => void;
    naturalWidth = 2400;
    naturalHeight = 1600;
    set src(_value: string) { accesses++; this.onload?.(); }
  });
  return () => accesses;
}

describe("visual reference byte identity", () => {
  for (const capability of ["text_to_image", "image_edit", "image_expansion"]) {
    it(`${capability} never silently flattens or resizes the source`, async () => {
      const reads = browserDecoderTrap();
      const body = { capability, images: [{ src: "data:image/png;base64,AAAA", title: "透明白兔" }] };
      expect(await compressAiRequestBody(body)).toBe(body);
      expect(reads()).toBe(0);
    });
  }
  for (const operation of ["right-ai-assistant", "bottom-global-prompt-router", "home-prompt-canvas-router", "image-quick-edit-prompt", "quick-edit-reference-router"]) {
    it(`${operation} reads exactly the same image representation as generation`, async () => {
      const reads = browserDecoderTrap();
      const body = { capability: "chat", operation, images: [{ src: "data:image/png;base64,AAAA" }] };
      expect(await compressAiRequestBody(body)).toBe(body);
      expect(reads()).toBe(0);
    });
  }
  for (const module of ["image-quick-edit-prompt", "quick-edit-reference-router"]) {
    for (const key of ["intent", "operation", "module"]) {
      it(`${module} 经 ${key} 保留 JPEG、透明 PNG 和历史图原字节`, async () => {
        const reads = browserDecoderTrap();
        const body = { capability: "chat", [key]: module, images: [{ src: "data:image/jpeg;base64,/9j/AAAA" }, { src: "data:image/png;base64,AAAA" }], messages: [{ images: [{ src: "data:image/png;base64,AQID" }] }] };
        expect(await compressAiRequestBody(body)).toBe(body);
        expect(reads()).toBe(0);
      });
    }

    it(`反向变异：移除 ${module} 原字节豁免会触发重编码`, async () => {
      const source = fs.readFileSync(new URL("./ai-payload-image.ts", import.meta.url), "utf8");
      const anchor = `"${module}"`;
      expect(source.split(anchor)).toHaveLength(2);
      const compiled = ts.transpileModule(source.replace(anchor, '"removed-quick-edit-module"'), { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
      const reads = browserDecoderTrap();
      const exports: Record<string, any> = {};
      vm.runInNewContext(compiled, { exports, document, Image, Blob });
      const body = { capability: "chat", intent: module, images: [{ src: "data:image/jpeg;base64,/9j/AAAA" }] };
      await exports.compressAiRequestBody(body);
      expect(reads()).toBeGreaterThan(0);
      expect(() => expect(reads()).toBe(0)).toThrow();
    });
  }
  it("non-visual optimization remains active; decoder trap proves fixture exercises it", async () => {
    const reads = browserDecoderTrap();
    const body = { capability: "chat", operation: "ordinary-chat", images: [{ src: "data:image/png;base64,AAAA" }] };
    expect(await compressAiRequestBody(body)).toEqual(body);
    expect(reads()).toBeGreaterThan(0);
  });
});
