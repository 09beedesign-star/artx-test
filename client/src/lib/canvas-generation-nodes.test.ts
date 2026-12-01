import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import {
  getCanvasNodeAbsolutePosition,
  getFrameGenerationLayout,
  removeCanvasNodesWithFrameDetach,
  isGenerationPlaceholder,
  removeGenerationPlaceholders,
} from "./canvas-generation-nodes";

/**
 * 计费拦截时「撤掉空占位框」的回归测试。
 *
 * ## 为什么这段逻辑值得单独测
 *
 * 缺积分的用户点一次生成，画布上会先出现占位框（请求发出前就插进去了），
 * 402 回来后才撤。撤得准不准有两种翻车方式，而且都不报错：
 *
 * - **撤多了**：连用户已有的图一起删掉 —— 用户会认为图丢了，比原来的
 *   「留个失败框」严重得多。原地复活的「再次生成」链路最危险：
 *   它不新建节点，是把已有节点改造成生成中。
 * - **撤少了**：残留空白失败节点，也就是本次要修的问题本身。
 *
 * 所以下面既有「该撤」的用例，也有成组的「不该撤」用例。
 */

type NodeLike = { id: string; data: Record<string, unknown> };

/** 本次生成插进画布的空占位框（请求发出前创建）。 */
function placeholder(
  id: string,
  generationId: string,
  extra: Record<string, unknown> = {}
): NodeLike {
  return {
    id,
    data: {
      generationId,
      placeholderForGeneration: true,
      isGeneratingImage: true,
      ...extra,
    },
  };
}

/** 已经出图的节点：仍留着占位标记，但已经有了 localSrc。 */
function generatedNode(id: string, generationId: string): NodeLike {
  return {
    id,
    data: {
      generationId,
      placeholderForGeneration: true,
      isGeneratingImage: false,
      localSrc: "https://cdn.example.com/a.png",
    },
  };
}

/** 「再次生成」原地改造的节点：旧 id、是生成中，但**没有**占位标记。 */
function regeneratingNode(id: string, generationId: string): NodeLike {
  return {
    id,
    data: { generationId, isGeneratingImage: true },
  };
}

describe("frame generation layout", () => {
  const target = { frameId: "frame", width: 800, height: 500 };
  const frame = { id: "frame", type: "canvasFrame", position: { x: 180, y: 100 }, data: { width: 800, height: 500 } };
  it("uses relative coordinates and actual parent for placeholders and matching images", () => {
    const layout = getFrameGenerationLayout([frame], target, { x: 180, y: 100 });
    expect(layout.parentId).toBe("frame");
    expect(layout.extent).toBe("parent");
    expect(layout.embeddedInFrame).toBe("frame");
    expect(layout.position).toEqual({ x: 0, y: 0 });
    expect(layout.size).toEqual({ w: 800, h: 500 });
  });
  it("contains a mismatched image without stretching or clipping any edge", () => {
    const layout = getFrameGenerationLayout([frame], target, { x: 180, y: 100 }, { width: 400, height: 800 });
    expect(layout.size).toEqual({ w: 250, h: 500 });
    expect(layout.position).toEqual({ x: 275, y: 0 });
  });
  it("uses current resized frame for display but does not mutate submitted pixel snapshot", () => {
    const layout = getFrameGenerationLayout([{ ...frame, data: { width: 400, height: 400 } }], target, { x: 180, y: 100 });
    expect(layout.size).toEqual({ w: 400, h: 250 });
    expect(layout.position).toEqual({ x: 0, y: 75 });
    expect(target).toEqual({ frameId: "frame", width: 800, height: 500 });
  });
  it("preserves a late result as a root node if its frame was deleted", () => {
    const layout = getFrameGenerationLayout([], target, { x: 180, y: 100 });
    expect(layout.parentId).toBeUndefined();
    expect(layout.extent).toBeUndefined();
    expect(layout.position).toEqual({ x: 180, y: 100 });
    expect(layout.size).toEqual({ w: 800, h: 500 });
  });
});

describe("画板真实子节点的绝对坐标与删除", () => {
  const frame = { id: "frame", type: "canvasFrame", position: { x: 480, y: -120 }, data: {} };
  const child = {
    id: "image", type: "asset", parentId: "frame", extent: "parent" as const,
    position: { x: 32, y: 48 },
    data: { embeddedInFrame: "frame", frameClipActive: true, frameClipInsets: { top: 2 }, localSrc: "image.png" },
  };

  it("浮层使用真实父节点偏移后的绝对坐标，根节点不变", () => {
    expect(getCanvasNodeAbsolutePosition(child, [frame, child])).toEqual({ x: 512, y: -72 });
    expect(getCanvasNodeAbsolutePosition(frame, [frame, child])).toEqual(frame.position);
  });

  it("删除画板保留真实子图片的绝对位置、图片数据并清理全部嵌入约束", () => {
    const result = removeCanvasNodesWithFrameDetach([frame, child], ["frame"]);
    expect(result).toHaveLength(1);
    expect(result[0].position).toEqual({ x: 512, y: -72 });
    expect(result[0].parentId).toBeUndefined();
    expect(result[0].extent).toBeUndefined();
    expect(result[0].data).toEqual({
      localSrc: "image.png", embeddedInFrame: undefined, frameClipActive: undefined, frameClipInsets: undefined,
    });
    expect(child.parentId).toBe("frame");
    expect(child.position).toEqual({ x: 32, y: 48 });
    expect(removeCanvasNodesWithFrameDetach(result, ["frame"])).toEqual(result);
  });

  it("旧伪嵌入节点只清标记，不再次叠加画板位移；不相关节点保持引用", () => {
    const legacy = { ...child, id: "legacy", parentId: undefined, extent: undefined, position: { x: 800, y: 100 } };
    const unrelated = { ...child, id: "other", parentId: "other-frame", data: { embeddedInFrame: "other-frame" } };
    const result = removeCanvasNodesWithFrameDetach([frame, legacy, unrelated], ["frame"]);
    expect(result[0].position).toEqual({ x: 800, y: 100 });
    expect(result[0].data.embeddedInFrame).toBeUndefined();
    expect(result[1]).toBe(unrelated);
  });

  it("明确同时删除子节点时仍删除，删除普通图片不影响画板", () => {
    expect(removeCanvasNodesWithFrameDetach([frame, child], ["frame", "image"])).toEqual([]);
    expect(removeCanvasNodesWithFrameDetach([frame, child], ["image"])).toEqual([frame]);
  });

  it("嵌套画板删除时沿父链保留全局位置，未删后代仍跟随保留父节点", () => {
    const outer = { ...frame, id: "outer", position: { x: 100, y: 200 } };
    const inner = { ...frame, parentId: "outer" };
    const nodes = [outer, inner, child];
    expect(getCanvasNodeAbsolutePosition(child, nodes)).toEqual({ x: 612, y: 128 });
    const result = removeCanvasNodesWithFrameDetach(nodes, ["outer"]);
    expect(result[0].position).toEqual({ x: 580, y: 80 });
    expect(result[0].parentId).toBeUndefined();
    expect(result[1]).toBe(child);
    expect(removeCanvasNodesWithFrameDetach(nodes, ["outer", "frame"])[0].position).toEqual({ x: 612, y: 128 });
  });
});

describe("真实画布入口的子节点回归", () => {
  const source = readFileSync(new URL("../components/canvas/InfiniteCanvas.tsx", import.meta.url), "utf8");
  const ast = ts.createSourceFile("InfiniteCanvas.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function closure(name: string, context: Record<string, unknown>) {
    const matches: ts.Expression[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name && node.initializer) {
        matches.push(ts.isCallExpression(node.initializer) ? node.initializer.arguments[0] : node.initializer);
      }
      if (ts.isJsxAttribute(node) && node.name.getText(ast) === name && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
        matches.push(node.initializer.expression);
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
    expect(matches, `生产入口 ${name} 必须唯一`).toHaveLength(1);
    const code = ts.transpileModule(`return (${matches[0].getText(ast)});`, {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None },
    }).outputText;
    return new Function(...Object.keys(context), code)(...Object.values(context));
  }
  const frame = { id: "frame", type: "canvasFrame", position: { x: 480, y: -120 }, data: {} };
  const child = { id: "image", type: "asset", parentId: "frame", extent: "parent", selected: false,
    position: { x: 32, y: 48 }, data: { embeddedInFrame: "frame" } };

  it("旧图片检测与普通拖拽入口不再处理真实 parentId 子节点", () => {
    const check = closure("checkAndEmbedIntoFrame", {});
    expect(check(child, [frame, child])).toBeNull();
    const checkAndEmbedIntoFrame = vi.fn();
    const setNodes = vi.fn();
    closure("handleNormalDragStop", {
      isDraggingRef: { current: true }, clearGroupMergeHover: vi.fn(), nodesRef: { current: [frame, child] },
      checkAndEmbedIntoFrame, setNodes,
    })({}, child);
    expect(checkAndEmbedIntoFrame).not.toHaveBeenCalled();
    expect(setNodes).not.toHaveBeenCalled();
  });

  it("根层拖拽结束不会再次嵌入或挪动真实子节点", () => {
    let state = [frame, child];
    const setNodes = (update: (nodes: typeof state) => typeof state) => { state = update(state); };
    closure("onNodeDragStop", {
      handleAltDragStop: vi.fn(), handleNormalDragStop: vi.fn(), canvasBackgroundPrefRef: { current: { snapEnabled: false } },
      nodesRef: { current: state }, setNodes, getCanvasNodeAbsolutePosition,
      getCanvasNodeSize: () => ({ width: 200, height: 200 }),
    })({}, child, [child]);
    expect(state[1]).toBe(child);
    expect(state[1].position).toEqual({ x: 32, y: 48 });
  });

  it("未受 extent 限制的真实子节点按绝对中心判定，留框不跳、出框清理约束", () => {
    const sizedFrame = { ...frame, data: { width: 800, height: 600 } };
    let state: any[] = [sizedFrame, { ...child, extent: undefined }];
    const stop = closure("onNodeDragStop", {
      handleAltDragStop: vi.fn(), handleNormalDragStop: vi.fn(), canvasBackgroundPrefRef: { current: { snapEnabled: false } },
      nodesRef: { current: [sizedFrame] }, getCanvasNodeAbsolutePosition,
      setNodes: (update: (nodes: any[]) => any[]) => { state = update(state); },
      getCanvasNodeSize: () => ({ width: 200, height: 200 }),
    });
    const original = state[1];
    stop({}, original, [original]);
    expect(state[1]).toBe(original);
    state = [sizedFrame, { ...original, position: { x: 1000, y: 800 } }];
    stop({}, state[1], [state[1]]);
    expect(state[1].position).toEqual({ x: 1480, y: 680 });
    expect(state[1].parentId).toBeUndefined();
    expect(state[1].extent).toBeUndefined();
    expect(state[1].data.embeddedInFrame).toBeUndefined();
  });

  it("React Flow 删除父画板时保留未选中级联子节点并原位脱离", () => {
    let state: any[] = [frame, child];
    const setNodes = (update: (nodes: any[]) => any[]) => { state = update(state); };
    const onNodesChange = vi.fn((changes: Array<{ type: string; id: string }>) => {
      state = state.filter(node => !changes.some(change => change.type === "remove" && change.id === node.id));
    });
    const pushHistory = vi.fn();
    closure("handleNodesChangeWithHistory", {
      nodesRef: { current: state }, isAssetResizingRef: { current: false }, isRestoringRef: { current: false },
      isDraggingRef: { current: false }, pushHistory, setNodes, onNodesChange, removeCanvasNodesWithFrameDetach,
    })([{ type: "remove", id: "frame" }, { type: "remove", id: "image" }]);
    expect(pushHistory).toHaveBeenCalledOnce();
    expect(onNodesChange).toHaveBeenCalledWith([{ type: "remove", id: "frame" }]);
    expect(state).toHaveLength(1);
    expect(state[0].parentId).toBeUndefined();
    expect(state[0].extent).toBeUndefined();
    expect(state[0].data.embeddedInFrame).toBeUndefined();
    expect(state[0].position).toEqual({ x: 512, y: -72 });
  });

  it("右键删除画板入口保留真实子图，删除关联边但不删除子图的边", async () => {
    let state: any[] = [frame, child];
    let edges = [{ id: "frame-edge", source: "frame", target: "other" }, { id: "image-edge", source: "image", target: "other" }];
    const setSelectedNodeIds = vi.fn();
    await closure("handleNodeAction", {
      nodeCtxMenu: null, selectedNodeIdsRef: { current: [] }, getActionNodeIds: () => ["frame"],
      CANVAS_LAYER_ACTIONS: new Set(), pushHistory: vi.fn(), removeCanvasNodesWithFrameDetach,
      setNodes: (update: (nodes: any[]) => any[]) => { state = update(state); },
      setEdges: (update: (previous: typeof edges) => typeof edges) => { edges = update(edges); },
      setSelectedNodeIds,
    })("delete", "frame");
    expect(state).toHaveLength(1);
    expect(state[0].parentId).toBeUndefined();
    expect(state[0].position).toEqual({ x: 512, y: -72 });
    expect(edges.map(edge => edge.id)).toEqual(["image-edge"]);
    expect(setSelectedNodeIds).toHaveBeenCalledWith([]);
  });

  it("选中图片的工具栏与 composer 共用绝对坐标 bounds", () => {
    const selectedImageNode = child;
    const bounds = closure("selectedImageBounds", {
      selectedImageNode, nodes: [frame, child], getCanvasNodeAbsolutePosition,
      getCanvasNodeBounds: (node: typeof child) => ({ ...node.position, width: 200, height: 200 }),
    });
    expect(bounds).toEqual({ x: 512, y: -72, width: 200, height: 200 });
  });
});

describe("isGenerationPlaceholder", () => {
  it("认得出本次生成的空占位框", () => {
    expect(isGenerationPlaceholder(placeholder("n1", "gen-1"), "gen-1")).toBe(true);
  });

  it("有图的节点不算占位框 —— 哪怕它还带着占位标记", () => {
    expect(isGenerationPlaceholder(generatedNode("n1", "gen-1"), "gen-1")).toBe(false);
  });

  it("别的 generationId 不算", () => {
    expect(isGenerationPlaceholder(placeholder("n1", "gen-1"), "gen-2")).toBe(false);
  });

  it("没有占位标记的节点不算 —— 这是原地复活链路与新建链路的唯一区分点", () => {
    expect(isGenerationPlaceholder(regeneratingNode("n1", "gen-1"), "gen-1")).toBe(false);
  });

  it("data 缺失时不抛错", () => {
    expect(isGenerationPlaceholder({ id: "n1" }, "gen-1")).toBe(false);
  });
});

describe("removeGenerationPlaceholders", () => {
  it("批量 4 张被拦时，4 个占位框一次撤干净（用户截图的场景）", () => {
    const nodes = [
      placeholder("generated-gen-1-0", "gen-1"),
      placeholder("generated-gen-1-1", "gen-1"),
      placeholder("generated-gen-1-2", "gen-1"),
      placeholder("generated-gen-1-3", "gen-1"),
    ];
    const pruned = removeGenerationPlaceholders(nodes, "gen-1");
    expect(pruned).not.toBeNull();
    expect(pruned).toEqual([]);
  });

  it("同画布上别的生成任务、以及用户的普通节点都原样留着", () => {
    const otherTask = placeholder("generated-gen-2-0", "gen-2");
    const userNode: NodeLike = { id: "asset-1", data: { localSrc: "x.png" } };
    const nodes = [
      userNode,
      placeholder("generated-gen-1-0", "gen-1"),
      otherTask,
    ];
    const pruned = removeGenerationPlaceholders(nodes, "gen-1");
    expect(pruned).toEqual([userNode, otherTask]);
  });

  it("已经出图的节点不会被撤，即使它以前是占位框", () => {
    const done = generatedNode("generated-gen-1-0", "gen-1");
    const nodes = [done, placeholder("generated-gen-1-1", "gen-1")];
    const pruned = removeGenerationPlaceholders(nodes, "gen-1");
    expect(pruned).toEqual([done]);
  });

  it("没有占位框时返回 null —— 调用方据此退回失败态标记，避免把原地复活的图删掉", () => {
    const nodes = [regeneratingNode("asset-9", "gen-1")];
    expect(removeGenerationPlaceholders(nodes, "gen-1")).toBeNull();
    expect(nodes).toHaveLength(1);
  });

  it("原地复活 + 同批还有别的任务时，也只返回 null，绝不动那些节点", () => {
    const nodes = [
      regeneratingNode("asset-9", "gen-1"),
      placeholder("generated-gen-2-0", "gen-2"),
    ];
    expect(removeGenerationPlaceholders(nodes, "gen-1")).toBeNull();
  });

  it("返回新数组，不改动入参（setNodes 的 updater 会被调用两次）", () => {
    const nodes = [placeholder("generated-gen-1-0", "gen-1")];
    const snapshot = [...nodes];
    const pruned = removeGenerationPlaceholders(nodes, "gen-1");
    expect(pruned).not.toBe(nodes);
    expect(nodes).toEqual(snapshot);
    // 二次调用必须得到同样结果，否则 React 严格模式下会抖
    expect(removeGenerationPlaceholders(nodes, "gen-1")).toEqual([]);
  });
});
