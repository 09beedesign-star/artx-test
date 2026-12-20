import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildEmbeddedBitmapLayersSvg,
  createLocalImageLayer,
  createLocalImageWorkbenchState,
  normalizeLocalImageSelection,
} from "./LocalImageWorkbench";

describe("LocalImageWorkbench 本地处理行为", () => {
  it("快速分层结果可以组成原图、背景层和主体层的可编辑工作台", () => {
    const source = "data:image/png;base64,source";
    const state = createLocalImageWorkbenchState(source, {
      originalSrc: source,
      layers: [
        createLocalImageLayer("original", "原图（保留）", source, { visible: false, locked: true }),
        createLocalImageLayer("background", "背景层", source),
        createLocalImageLayer("foreground", "主体层", source),
      ],
    });
    expect(state.layers.map(layer => layer.name)).toEqual(["原图（保留）", "背景层", "主体层"]);
    expect(state.layers[0].visible).toBe(false);
    expect(state.layers[0].locked).toBe(true);
  });

  it("保留原图并创建可继续编辑的默认图层", () => {
    const state = createLocalImageWorkbenchState("data:image/png;base64,source");
    expect(state.version).toBe(1);
    expect(state.originalSrc).toContain("source");
    expect(state.layers).toHaveLength(1);
    expect(state.layers[0].name).toContain("原图");
    expect(state.layers[0].brightness).toBe(100);
  });

  it("将拖拽选区归一化到 0..1，并支持反向拖拽", () => {
    expect(normalizeLocalImageSelection({ x: 0.8, y: 0.75 }, { x: 0.2, y: 0.1 })).toEqual({
      x: 0.2,
      y: 0.1,
      width: 0.6,
      height: 0.65,
    });
    expect(normalizeLocalImageSelection({ x: -1, y: 2 }, { x: 2, y: -1 })).toEqual({
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    });
  });

  it("PSD 导出入口使用真实的 ag-psd 分层写入，而不是合并预览", () => {
    const source = readFileSync(resolve(__dirname, "LocalImageWorkbench.tsx"), "utf-8");
    expect(source).toContain("buildLayeredPsdBlob");
    expect(source).toContain("writePsd(psd");
    expect(source).toContain("children");
    expect(source).toContain("导出可编辑 PSD");
    expect(source).toContain("onDoubleClick");
    expect(source).toContain("setRenameId");
  });

  it("导出的是内嵌位图分层 SVG，而不是矢量路径", () => {
    const svg = buildEmbeddedBitmapLayersSvg(320, 180, [
      { src: "data:image/png;base64,one" },
      { src: "data:image/png;base64,two", visible: false },
    ]);
    expect(svg).toContain('width="320" height="180"');
    expect(svg).toContain("<image href=\"data:image/png;base64,one\"");
    expect(svg).not.toContain("<path");
    expect(svg).not.toContain("vector-effect");
  });

  it("画布提供本地工作台入口并保存回 localSrc 与原图元数据", () => {
    const source = readFileSync(resolve(__dirname, "InfiniteCanvas.tsx"), "utf-8");
    expect(source).toContain('action: "local-image-workbench"');
    expect(source).not.toContain('action: "smart-layering-pro"');
    expect(source).not.toContain('AI 智能分层 Pro');
    expect(source).toContain('label: "实时调色"');
    expect(source).toContain("localImageWorkbench");
    expect(source).toContain("originalLocalSrc: result.originalSrc");
    expect(readFileSync(resolve(__dirname, "LocalImageWorkbench.tsx"), "utf-8")).toContain("仅在当前浏览器本地处理");
  });
});
