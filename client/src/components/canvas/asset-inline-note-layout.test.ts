import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripSourceComments } from "../../../../shared/strip-source-comments";

const source = stripSourceComments(
  readFileSync(resolve(__dirname, "InfiniteCanvas.tsx"), "utf8")
);
const componentStart = source.indexOf("function AssetInlineNote(");
const componentEnd = source.indexOf("\nfunction ", componentStart + 1);
const component = source.slice(componentStart, componentEnd);
const titleAt = component.indexOf("文本备注");
const headerStyleAt = component.indexOf('style={{', component.lastIndexOf('<div', titleAt));
const header = component.slice(headerStyleAt, component.indexOf("}}", headerStyleAt) + 2);
const titleStyleAt = component.indexOf('style={{', component.lastIndexOf('<span', titleAt));
const titleStyle = component.slice(titleStyleAt, component.indexOf("}}", titleStyleAt) + 2);
const closeHandlerAt = component.indexOf("onClick={closeLikeAnnotation}", titleAt);
const closeStyleAt = component.lastIndexOf('style={{', closeHandlerAt);
const closeStyle = component.slice(closeStyleAt, component.indexOf("}}", closeStyleAt) + 2);
const doneTitleAt = component.indexOf('title="完成并删除备注"', titleAt);
const doneStyleAt = component.indexOf('style={{', doneTitleAt);
const doneStyle = component.slice(doneStyleAt, component.indexOf("}}", doneStyleAt) + 2);

describe("文本备注标题栏布局", () => {
  it("组件源码存在且切口有效", () => {
    expect(componentStart).toBeGreaterThan(-1);
    expect(componentEnd).toBeGreaterThan(componentStart);
    expect(component.length).toBeGreaterThan(1000);
    expect(titleAt).toBeGreaterThan(-1);
    expect(header.length).toBeLessThan(800);
    expect(header).toContain("display: \"flex\"");
  });

  it("标题栏宽度与气泡一致，不再按画布缩放生成半截分割线", () => {
    expect(header).toContain("borderBottom:");
    expect(header).toContain('width: "100%"');
    expect(header).not.toMatch(/width:\s*`\$\{noteZoom\s*\*\s*100\}/);
    expect(header).not.toMatch(/zoom:\s*1\s*\/\s*noteZoom/);
    expect(header).not.toMatch(/minWidth:\s*180/);
  });

  it("标题、关闭和 Done 不会被弹性压缩", () => {
    expect(titleStyle).toContain("flexShrink: 0");
    expect(closeStyle).toContain("flexShrink: 0");
    expect(doneStyle).toContain("flexShrink: 0");
  });
});
