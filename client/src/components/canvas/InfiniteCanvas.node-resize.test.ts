import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assertStripKeptSource, stripSourceComments } from "../../../../shared/strip-source-comments";

describe("visual node outline resizing", () => {
  it("keeps the frame title draggable while isolating rename input and resize handle", () => {
    const raw = readFileSync(fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)), "utf-8");
    const source = stripSourceComments(raw);
    assertStripKeptSource(raw, source);
    const anchor = "data-artx-frame-drag-handle";
    expect(source.split(anchor)).toHaveLength(2);
    const at = source.indexOf(anchor);
    const title = source.slice(source.lastIndexOf("<div", at), source.indexOf("</div>", at) + 6);
    expect(title.length).toBeGreaterThan(500);
    expect(title.length).toBeLessThan(1200);
    expect(title).toContain("onDoubleClick={startTitleEdit}");
    expect(title).toContain('cursor: "grab",');
    expect(title).not.toMatch(/nodrag|onMouseDown|onPointerDown|stopPropagation|preventDefault/);

    const componentStart = source.indexOf("function CanvasFrameNode(");
    const inputAt = source.indexOf('aria-label="编辑画板名称"', componentStart);
    expect(inputAt).toBeGreaterThan(componentStart);
    expect(inputAt).toBeLessThan(at);
    const input = source.slice(source.lastIndexOf("<input", inputAt), source.indexOf("/>", inputAt) + 2);
    expect(input.length).toBeGreaterThan(500);
    expect(input).toContain('className="nodrag nopan"');
    expect(input).toContain("onMouseDown={e => e.stopPropagation()}");
    const resizeAt = source.indexOf("onMouseDown={handleResizeMouseDown}", at);
    const resize = source.slice(source.lastIndexOf("<div", resizeAt), source.indexOf("style={{", resizeAt));
    expect(resize.length).toBeGreaterThan(50);
    expect(resize).toContain('className="nodrag"');
  });

  it("restores the clicked frame selection before notifying the composer after resize", () => {
    const raw = readFileSync(fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)), "utf-8");
    const source = stripSourceComments(raw);
    assertStripKeptSource(raw, source);

    const markers = [
      "function CanvasFrameNode(",
      "  const handleCanvasFrameClick = useCallback(",
      "  const handleCanvasFrameDoubleClick = useCallback(",
      "function ShapeNodeComponent(",
    ];
    const positions = markers.map(marker => {
      expect(source.split(marker).length - 1, `源码锚点必须唯一：${marker}`).toBe(1);
      return source.indexOf(marker);
    });
    const [frameStart, clickStart, clickEnd, frameEnd] = positions;
    expect(clickStart, "点击处理器必须属于 CanvasFrameNode").toBeGreaterThan(frameStart);
    expect(clickEnd, "点击处理器必须结束于双击处理器之前").toBeGreaterThan(clickStart);
    expect(frameEnd, "点击处理器不能越过 frame 组件边界").toBeGreaterThan(clickEnd);
    const handler = source.slice(clickStart, clickEnd);
    expect(handler.length, "局部切片不能为空或截断").toBeGreaterThan(200);
    expect(handler.length, "局部切片不能吞入相邻处理器").toBeLessThan(900);
    expect(handler.match(/\bconst\s+handle\w+\s*=/g)).toHaveLength(1);

    expect(handler).toMatch(
      /setNodes\(\s*nds\s*=>\s*nds\.map\(\s*node\s*=>\s*\(\{\s*\.\.\.node,\s*selected:\s*node\.id\s*===\s*id\s*\}\)\s*\)\s*\);\s*window\.dispatchEvent\(\s*new CustomEvent\("asset-click-selection",\s*\{\s*detail:\s*\{\s*selectedIds:\s*\[id\]\s*\},\s*\}\)\s*\);/
    );
  });

  it("renders four-corner resize handles for text, shape, pen, and freehand nodes", () => {
    const source = readFileSync(resolve(__dirname, "InfiniteCanvas.tsx"), "utf-8");

    expect(source).toContain("function VisualNodeResizeHandles");
    expect(source).toContain('["nw", "ne", "se", "sw"]');
    expect(source).toContain('background: "white"');
    expect(source).toContain('cursor: "nwse-resize"');
    expect(source).toContain('cursor: "nesw-resize"');

    for (const component of [
      "TextNodeComponent",
      "ShapeNodeComponent",
      "PenNodeComponent",
      "FreehandNodeComponent",
    ]) {
      const block = source.match(new RegExp(`function ${component}[\\s\\S]*?(?=\\n// ──|\\nfunction )`))?.[0];
      expect(block, component).toBeTruthy();
      expect(block).toContain("<VisualNodeResizeHandles");
    }
  });

  it("commits visual node size changes and keeps text intrinsic sizing until manual resize", () => {
    const source = readFileSync(resolve(__dirname, "InfiniteCanvas.tsx"), "utf-8");

    expect(source).toContain('new CustomEvent("visual-node-resize-start"');
    expect(source).toContain('new CustomEvent("visual-node-resize-end"');
    expect(source).toContain("sizeCustomized: true");
    expect(source).toContain("getTextNodeIntrinsicSize");
    expect(source).toContain("textContent.length");
    expect(source).toContain("!Boolean(nodeData.sizeCustomized)");
    expect(source).toContain('window.addEventListener("visual-node-resize-start"');
    expect(source).toContain('window.addEventListener("visual-node-resize-end"');
  });

  it("creates new text nodes with a 16px default font size", () => {
    const source = readFileSync(resolve(__dirname, "InfiniteCanvas.tsx"), "utf-8");
    const start = source.indexOf("  const createTextAtPoint = useCallback(");
    const end = source.indexOf("  const handlePaneClick = useCallback(", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const creationBlock = source.slice(start, end);
    expect(creationBlock.length).toBeGreaterThan(1000);
    expect(creationBlock).toContain("fontSize: 16,");
    expect(creationBlock).toContain("sizeCustomized: false, isEditing: true,");
  });

  it("focuses the text editor after ReactFlow finishes measuring new nodes", () => {
    const source = readFileSync(resolve(__dirname, "InfiniteCanvas.tsx"), "utf-8");
    const start = source.indexOf("function TextNodeComponent(");
    const end = source.indexOf("function ", start + 10);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = source.slice(start, end);
    expect(block).toContain("const textNodesInitialized = useNodesInitialized();");
    expect(block).toContain("if (!isEditing || !textNodesInitialized) return;");
    expect(block).toContain("requestAnimationFrame(() => textEditorRef.current?.focus({ preventScroll: true }))");
    expect(block).toContain("cancelAnimationFrame(frame)");
    expect(block).toContain("}, [isEditing, textNodesInitialized]);");
    const editor = block.slice(block.indexOf("{isEditing ? ("), block.indexOf("placeholder=\"输入文字...\""));
    expect(editor.length).toBeGreaterThan(500);
    expect(editor).toContain("ref={textEditorRef}");
  });

  it("uses a native text stroke instead of offset text-shadow copies", () => {
    const source = readFileSync(resolve(__dirname, "InfiniteCanvas.tsx"), "utf-8");
    const textNodeBlock = source.match(
      /function TextNodeComponent[\s\S]*?(?=\n\/\/ ──|\nfunction )/
    )?.[0];

    expect(textNodeBlock).toBeTruthy();
    expect(textNodeBlock).toContain("WebkitTextStroke");
    expect(textNodeBlock).toContain("strokeWidthVal");
    expect(textNodeBlock).not.toContain("textShadow: textStrokeShadow");
  });
});
