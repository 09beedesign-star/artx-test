import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as geometry from "./region-select-mask";
import { createRegionSelectTransform } from "./region-select-transform";

const source = readFileSync(join(__dirname, "InfiniteCanvas.tsx"), "utf8");
const ast = ts.createSourceFile("InfiniteCanvas.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function component(name: string) {
  const found = ast.statements.filter((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name);
  expect(found, `生产组件 ${name} 必须唯一`).toHaveLength(1);
  return found[0];
}
function evaluate(text: string, context: Record<string, any>) {
  const { outputText } = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None, jsx: ts.JsxEmit.React } });
  return new Function(...Object.keys(context), outputText)(...Object.values(context));
}
function closure(owner: string, name: string, context: Record<string, any>) {
  const declarations = component(owner === "AssetNode" ? "AssetNodeComponent" : owner).body!.statements.flatMap(statement => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : []);
  const found = declarations.filter(node => ts.isIdentifier(node.name) && node.name.text === name);
  expect(found, `生产闭包 ${owner}.${name} 必须唯一`).toHaveLength(1);
  const init = found[0].initializer!;
  const fn = ts.isCallExpression(init) && init.expression.getText(ast) === "useCallback" ? init.arguments[0] : init;
  return evaluate(`return (${fn.getText(ast)});`, context);
}
function eventBus() {
  const listeners: Array<{ type: string; fn: (event: any) => void; capture: boolean }> = [];
  const events: any[] = [];
  return {
    events,
    addEventListener(type: string, fn: (event: any) => void, capture = false) { listeners.push({ type, fn, capture }); },
    removeEventListener(type: string, fn: (event: any) => void, capture = false) {
      const index = listeners.findIndex(item => item.type === type && item.fn === fn && item.capture === capture);
      if (index >= 0) listeners.splice(index, 1);
    },
    dispatchEvent(event: any) {
      events.push(event);
      for (const capture of [true, false]) {
        for (const item of [...listeners]) if (item.type === event.type && item.capture === capture) item.fn(event);
        if (event.cancelBubble) break;
      }
      return true;
    },
  };
}
class TestCustomEvent {
  detail: any;
  constructor(public type: string, options?: { detail?: any }) { this.detail = options?.detail; }
}
function pointerHarness(tool: geometry.RegionSelectTool = "lasso", active = true) {
  const bus = eventBus();
  const captures = new Set<number>();
  const bounds = { left: 100, top: 50, width: 400, height: 300 };
  const host = {
    getBoundingClientRect: () => bounds,
    clientWidth: 400, clientHeight: 300,
    setPointerCapture: vi.fn((id: number) => captures.add(id)),
    hasPointerCapture: (id: number) => captures.has(id),
    releasePointerCapture: vi.fn((id: number) => captures.delete(id)),
  };
  let rect: any = null;
  let preview: geometry.RegionSelectPoint[] = [];
  const context: Record<string, any> = {
    ...geometry, window: bus, CustomEvent: TestCustomEvent,
    isRegionSelecting: active, regionSelectTool: tool, nodeId: "asset-lasso",
    flipX: false, rotation: 0, hasActiveCrop: false,
    cropX: 0, cropY: 0, cropW: 100, cropH: 100,
    createRegionSelectTransform, regionSelectImageRef: { current: { naturalWidth: 400, naturalHeight: 300 } },
    regionSelectRectRef: { current: host }, regionSelectStartRef: { current: null },
    regionSelectPointerRef: { current: null }, regionSelectPointsRef: { current: [] },
    setRegionSelectPreview: (value: any) => { rect = value; },
    setRegionSelectLassoPreview: (value: any) => { preview = value; }, toast: vi.fn(),
  };
  for (const name of ["getRegionSelectRatioPoint", "handleRegionSelectPointerDown", "handleRegionSelectPointerMove", "handleRegionSelectPointerCancel", "handleRegionSelectPointerUp"]) context[name] = closure("AssetNode", name, context);
  const event = (x: number, y: number, pointerId = 1, button = 0) => ({
    pointerId, button, clientX: bounds.left + x * bounds.width, clientY: bounds.top + y * bounds.height,
    currentTarget: host, preventDefault: vi.fn(), stopPropagation: vi.fn(),
  });
  return {
    context, host, bounds, bus, captures, event,
    get rect() { return rect; }, get preview() { return preview; },
    get commits() { return bus.events.filter(event => event.type === geometry.REGION_SELECT_COMMIT_EVENT); },
    down: (x: number, y: number, id = 1, button = 0) => context.handleRegionSelectPointerDown(event(x, y, id, button)),
    move: (x: number, y: number, id = 1) => context.handleRegionSelectPointerMove(event(x, y, id)),
    up: (x: number, y: number, id = 1) => context.handleRegionSelectPointerUp(event(x, y, id)),
    cancel: (id = 1) => context.handleRegionSelectPointerCancel(event(0, 0, id)),
    reset() {
      const matches = component("AssetNodeComponent").body!.statements.filter(statement => ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression) && statement.expression.expression.getText(ast) === "useEffect" && statement.getText(ast).includes("[isRegionSelecting, regionSelectTool, displaySrc]"));
      expect(matches).toHaveLength(1);
      const effect = (matches[0] as ts.ExpressionStatement).expression as ts.CallExpression;
      evaluate(`return (${effect.arguments[0].getText(ast)})();`, context);
    },
  };
}

type Element = { type: string; props: Record<string, any>; children: any[] };
function promptHarness(options: { thumbnail?: () => Promise<string>; enabled?: boolean } = {}) {
  const bus = eventBus();
  const cells: any[] = [];
  let cursor = 0;
  const effects: Array<() => void> = [];
  const useRef = (initial: any) => { const index = cursor++; return cells[index] ??= { current: initial }; };
  const useState = (initial: any) => {
    const index = cursor++;
    if (!(index in cells)) cells[index] = initial;
    return [cells[index], (value: any) => { cells[index] = typeof value === "function" ? value(cells[index]) : value; }];
  };
  const useCallback = (fn: any, deps: any[]) => {
    const index = cursor++;
    if (!cells[index] || deps.some((dep, i) => !Object.is(dep, cells[index].deps[i]))) cells[index] = { fn, deps };
    return cells[index].fn;
  };
  const useEffect = (fn: any, deps: any[]) => {
    const index = cursor++;
    if (!cells[index] || deps.some((dep, i) => !Object.is(dep, cells[index].deps[i]))) {
      const old = cells[index];
      cells[index] = { deps, cleanup: old?.cleanup };
      effects.push(() => { old?.cleanup?.(); cells[index].cleanup = fn(); });
    }
  };
  const createElement = (type: string, props: Record<string, any>, ...children: any[]): Element => ({ type, props: props || {}, children });
  const context: Record<string, any> = {
    ...geometry, React: { createElement }, useRef, useState, useCallback, useEffect, useLayoutEffect: useEffect,
    useComposition: (value: any) => value,
    window: bus, CustomEvent: TestCustomEvent, requestAnimationFrame: () => 1, cancelAnimationFrame: () => {}, setTimeout: () => 1,
    cropRegionThumbnail: options.thumbnail || (() => Promise.resolve("data:image/png;base64,QQ==")),
    NODE_COMPOSER_EDIT_AI_MODEL_ID: "vod-jimeng", NODE_COMPOSER_VIEWPORT_BOTTOM_GAP: 16,
    PROMPT_BAR_FRONT_Z: 50, PROMPT_BAR_BACK_Z: 40, COPY_PANEL_FRONT_EVENT: "copy-front", PROMPT_BAR_FRONT_EVENT: "prompt-front",
    COMPOSER_REF_TOKEN_SIZE: {}, AUTO_AI_MODEL: { id: "auto" }, TEXT_AI_MODELS: [], toast: vi.fn(),
    getExplicitReferenceSearchDecision: () => null,
    resolveImageCountFromPromptAndSelector: ({ selectorCount }: any) => ({ count: selectorCount }),
  };
  const owner = component("AssetEditPromptBar");
  const collect = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && /^[A-Z]/.test(node.tagName.getText(ast))) context[node.tagName.getText(ast)] = node.tagName.getText(ast);
    ts.forEachChild(node, collect);
  };
  collect(owner);
  const renderComponent = evaluate(`${owner.getText(ast)}; return AssetEditPromptBar;`, context);
  const props = { asset: { id: "asset-lasso", title: "原图", src: "data:image/png;base64,QQ==" }, isDark: false, canvasRightInset: 0, anchor: { left: 100, top: 100, width: 400 }, regionSelectEnabled: options.enabled ?? true, onClose: vi.fn(), onSubmit: vi.fn() };
  let tree: Element;
  const render = () => { cursor = 0; tree = renderComponent(props); effects.splice(0).forEach(effect => effect()); };
  const findAll = (predicate: (node: Element) => boolean) => {
    const result: Element[] = [];
    const visit = (node: any) => { if (Array.isArray(node)) return node.forEach(visit); if (!node || typeof node !== "object" || !("type" in node)) return; if (predicate(node)) result.push(node); node.children.forEach(visit); };
    visit(tree); return result;
  };
  const find = (type: string) => { const result = findAll(node => node.type === type); expect(result, `${type} 必须唯一`).toHaveLength(1); return result[0].props; };
  render();
  return {
    bus, props, render, find, findAll, context,
    tool(tool: string) { const items = findAll(node => node.props["data-region-select-tool"] === tool); expect(items).toHaveLength(1); items[0].props.onSelect(); render(); },
    menu(open: boolean) { find("DropdownMenu").onOpenChange(open); render(); },
    commit(region: geometry.RegionSelection, nodeId = props.asset.id) { bus.dispatchEvent(new TestCustomEvent(geometry.REGION_SELECT_COMMIT_EVENT, { detail: { nodeId, region } })); render(); },
    change(value: string) { find("textarea").onChange({ target: { value } }); render(); },
    send() { find("SendActionButton").onClick(); render(); },
    escape() {
      const event = { type: "keydown", key: "Escape", cancelBubble: false, preventDefault: vi.fn(), stopPropagation() { this.cancelBubble = true; } };
      bus.dispatchEvent(event); render(); return event;
    },
    unmount() { cells.forEach(cell => cell?.cleanup?.()); },
    get modeEvents() { return bus.events.filter(event => event.type === geometry.REGION_SELECT_MODE_EVENT).map(event => event.detail); },
  };
}
const concave = [{ x: .1, y: .1 }, { x: .9, y: .1 }, { x: .9, y: .35 }, { x: .35, y: .35 }, { x: .35, y: .9 }, { x: .1, y: .9 }];

describe("局部选择：执行真实 AssetNode pointer 闭包", () => {
  it("套索松手保留凹轮廓而不是退化为包围矩形，up 终点参与闭合", () => {
    const h = pointerHarness();
    h.down(concave[0].x, concave[0].y);
    concave.slice(1, -1).forEach(point => h.move(point.x, point.y));
    h.up(concave.at(-1)!.x, concave.at(-1)!.y);
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0].detail).toEqual({ nodeId: "asset-lasso", region: geometry.createLassoRegion(concave) });
    expect(h.commits[0].detail.region.points).toHaveLength(6);
    const prompt = promptHarness();
    prompt.commit(h.commits[0].detail.region);
    prompt.change("只修改凹轮廓内部");
    prompt.send();
    expect(prompt.props.onSubmit.mock.calls[0][0].region).toEqual(geometry.createLassoRegion(concave));
    expect(h.captures.size).toBe(0);
    h.cancel();
    expect(h.commits).toHaveLength(1);
  });
  it.each([false, true])("矩形正反向拖拽得到同一归一化几何，反向=%s", reverse => {
    const h = pointerHarness("rect");
    h.down(reverse ? .8 : .2, reverse ? .9 : .1);
    h.move(reverse ? .2 : .8, reverse ? .1 : .9);
    expect(h.rect).toMatchObject({ x: .2, y: .1, w: expect.closeTo(.6), h: .8 });
    h.up(reverse ? .2 : .8, reverse ? .1 : .9);
    expect(h.commits[0].detail.region).toMatchObject({ x: .2, y: .1, w: expect.closeTo(.6), h: .8 });
  });
  it("镜像后的屏幕框选通过真实pointer闭包映射到源图另一侧，不按包围盒错改", () => {
    const h = pointerHarness("rect");
    h.context.flipX = true;
    h.context.handleRegionSelectPointerUp = closure("AssetNode", "handleRegionSelectPointerUp", h.context);
    Object.assign(h.bus, { getComputedStyle: () => ({ transform: "matrix(-1,0,0,1,0,0)" }) });
    h.down(.1, .2); h.up(.3, .6);
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0].detail.region).toMatchObject({ kind: "lasso", x: expect.closeTo(.7), w: expect.closeTo(.2), y: .2, h: expect.closeTo(.4) });
  });
  it("旋转后落在图外的选区拒绝，不能退回未变换坐标提交", () => {
    const h = pointerHarness("rect");
    h.context.rotation = 90;
    h.context.handleRegionSelectPointerUp = closure("AssetNode", "handleRegionSelectPointerUp", h.context);
    Object.assign(h.bus, { getComputedStyle: () => ({ transform: "matrix(0,1,-1,0,0,0)" }) });
    h.down(0, 0); h.up(.1, .1);
    expect(h.commits).toHaveLength(0);
  });
  it("忽略右键、停用模式和第二pointer，原pointer仍可提交", () => {
    const inactive = pointerHarness("rect", false); inactive.down(.1, .1); expect(inactive.captures.size).toBe(0);
    const h = pointerHarness("rect"); h.down(.1, .1, 1, 2); expect(h.captures.size).toBe(0);
    h.down(.1, .1); h.down(.5, .5, 2); h.move(.9, .9, 2); h.up(.9, .9, 2); h.cancel(2);
    expect(h.context.regionSelectPointerRef.current).toBe(1); expect(h.commits).toHaveLength(0);
    h.up(.5, .5); expect(h.commits[0].detail.region).toEqual({ x: .1, y: .1, w: .4, h: .4 });
  });
  it.each(["cancel", "lostcapture"])("%s 清空预览和pointer，不生成选区且可再次绘制", () => {
    const h = pointerHarness(); h.down(.1, .1); h.move(.8, .1); h.move(.8, .8); h.cancel();
    expect(h.preview).toEqual([]); expect(h.rect).toBeNull(); expect(h.captures.size).toBe(0);
    h.up(.1, .8); expect(h.commits).toHaveLength(0);
    h.down(.1, .1); h.move(.8, .1); h.up(.8, .8); expect(h.commits).toHaveLength(1);
    const owner = component("AssetNodeComponent");
    const bindings: string[] = [];
    const visit = (node: ts.Node) => { if (ts.isJsxAttribute(node) && ["onPointerCancel", "onLostPointerCapture"].includes(node.name.getText(ast)) && node.initializer?.getText(ast) === "{handleRegionSelectPointerCancel}") bindings.push(node.name.getText(ast)); ts.forEachChild(node, visit); };
    visit(owner); expect(bindings.sort()).toEqual(["onLostPointerCapture", "onPointerCancel"]);
  });
  it.each(["模式退出", "工具切换", "图片变化"])("%s 的真实 reset 副作用释放 capture、清空笔画且旧 pointerup 不提交", change => {
    const h = pointerHarness();
    h.down(.1, .1); h.move(.9, .1); h.move(.9, .9);
    expect(h.captures.has(1)).toBe(true);
    if (change === "模式退出") h.context.isRegionSelecting = false;
    if (change === "工具切换") h.context.regionSelectTool = "rect";
    if (change === "图片变化") h.context.displaySrc = "another-image";
    h.reset();
    expect(h.host.releasePointerCapture).toHaveBeenCalledTimes(1);
    expect(h.host.releasePointerCapture).toHaveBeenCalledWith(1);
    expect(h.captures.size).toBe(0);
    expect(h.context.regionSelectPointerRef.current).toBeNull();
    expect(h.context.regionSelectStartRef.current).toBeNull();
    expect(h.context.regionSelectPointsRef.current).toEqual([]);
    h.up(.1, .9);
    expect(h.commits).toHaveLength(0); expect(h.preview).toEqual([]); expect(h.rect).toBeNull();
    h.reset();
    expect(h.host.releasePointerCapture).toHaveBeenCalledTimes(1);
  });
  it("空闲 reset 不释放不存在的 capture，pointerId=0 仍必须释放", () => {
    const h = pointerHarness(); h.reset();
    expect(h.host.releasePointerCapture).not.toHaveBeenCalled();
    h.down(.1, .1, 0); expect(h.captures.has(0)).toBe(true);
    h.reset(); expect(h.host.releasePointerCapture).toHaveBeenCalledTimes(1);
    expect(h.host.releasePointerCapture).toHaveBeenCalledWith(0);
    expect(h.captures.size).toBe(0); expect(h.context.regionSelectPointerRef.current).toBeNull();
    h.up(.9, .9, 0); expect(h.commits).toHaveLength(0);
  });
  it("边界夹取、零尺寸宿主与过小/无面积选区不会提交", () => {
    const h = pointerHarness("rect"); h.down(-1, -1); h.up(2, 2); expect(h.commits[0].detail.region).toEqual({ x: 0, y: 0, w: 1, h: 1 });
    const small = pointerHarness(); small.down(.1, .1); small.move(.11, .1); small.up(.11, .11); expect(small.commits).toHaveLength(0); expect(small.preview).toEqual([]);
    const line = pointerHarness(); line.down(.1, .1); line.move(.5, .5); line.up(.9, .9); expect(line.commits).toHaveLength(0);
    const zero = pointerHarness(); zero.bounds.width = 0; zero.down(.1, .1); expect(zero.captures.size).toBe(0);
  });
  it("2px以下移动不追加，长笔画始终可提交且受几何上限约束", () => {
    const h = pointerHarness(); h.down(.1, .1); h.move(.101, .101); expect(h.preview).toHaveLength(1);
    for (let i = 0; i < 3000; i++) { const angle = i * Math.PI * 2 / 400; h.move(.5 + .4 * Math.cos(angle), .5 + .4 * Math.sin(angle)); }
    expect(h.preview.length).toBeLessThanOrEqual(geometry.REGION_SELECT_MAX_LASSO_POINTS);
    h.up(.9, .5);
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0].detail.region.points.length).toBeLessThanOrEqual(geometry.REGION_SELECT_MAX_LASSO_POINTS);
  });
});

describe("局部选择：执行完整 AssetEditPromptBar 与真实副作用", () => {
  it("单一菜单入口只有套索/矩形两项，选择工具广播对应模式，3D可隐藏", () => {
    const h = promptHarness();
    expect(h.findAll(node => "data-region-select-toggle" in node.props)).toHaveLength(1);
    expect(h.findAll(node => "data-region-select-tool" in node.props).map(node => node.props["data-region-select-tool"]).sort()).toEqual(["lasso", "rect"]);
    h.tool("lasso"); expect(h.modeEvents.at(-1)).toEqual({ nodeId: "asset-lasso", active: true, tool: "lasso" });
    h.tool("rect"); expect(h.modeEvents.at(-1)).toEqual({ nodeId: "asset-lasso", active: true, tool: "rect" });
    expect(promptHarness({ enabled: false }).findAll(node => "data-region-select-toggle" in node.props)).toHaveLength(0);
  });
  it("Esc捕获阶段仅退出选区并保留输入，菜单展开时让菜单先处理", () => {
    const h = promptHarness(); h.change("只修改圈内"); h.tool("lasso");
    h.escape(); expect(h.props.onClose).not.toHaveBeenCalled(); expect(h.modeEvents.at(-1)).toMatchObject({ active: false }); expect(h.find("textarea").value).toBe("只修改圈内");
    h.tool("lasso"); h.menu(true);
    expect(h.escape().preventDefault).not.toHaveBeenCalled();
    h.unmount(); expect(h.modeEvents.at(-1)).toMatchObject({ nodeId: "asset-lasso", active: false });
  });
  it("尚在选区模式不发送；凹多边形结果在缩略图未完成时即可携带geometry提交", async () => {
    let resolve!: (value: string) => void;
    const h = promptHarness({ thumbnail: () => new Promise(done => { resolve = done; }) });
    h.change("只修改圈内"); h.tool("lasso"); h.send(); expect(h.props.onSubmit).not.toHaveBeenCalled();
    const region = geometry.createLassoRegion(concave)!; h.commit(region); h.send();
    expect(h.props.onSubmit).toHaveBeenCalledOnce(); expect(h.props.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ prompt: "只修改圈内", region }));
    resolve("data:image/png;base64,QQ=="); await Promise.resolve(); h.render();
    expect(h.findAll(node => "data-region-ref-token" in node.props)).toHaveLength(0);
    h.change("下一条全图编辑"); h.send(); expect(h.props.onSubmit.mock.calls[1][0].region).toBeNull();
  });
  it("缩略图失败不丢geometry；其他节点/无效几何不能污染引用", async () => {
    const h = promptHarness({ thumbnail: () => Promise.reject(new Error("离线缩略图不可用")) });
    h.change("圈内改蓝色"); const region = geometry.createLassoRegion(concave)!;
    h.commit(region, "another-asset"); h.commit({ x: 0, y: 0, w: 0, h: 0 }); h.send();
    expect(h.props.onSubmit.mock.calls[0][0].region).toBeNull();
    h.change("圈内改蓝色"); h.commit(region); await Promise.resolve(); h.render(); h.send();
    expect(h.props.onSubmit.mock.calls[1][0].region).toEqual(region);
  });
  it("展开/收起选择菜单不丢已选geometry，切到新工具后完成新选区才能发送", () => {
    const h = promptHarness(); const region = geometry.createLassoRegion(concave)!;
    h.commit(region); h.menu(true); h.menu(false); h.change("保留原套索"); h.send();
    expect(h.props.onSubmit.mock.calls[0][0].region).toEqual(region);
    h.commit(region); h.change("换成框选"); h.tool("rect"); h.send();
    expect(h.props.onSubmit).toHaveBeenCalledTimes(1);
    const rect = { x: .2, y: .2, w: .4, h: .4 };
    h.commit(rect); h.send(); expect(h.props.onSubmit.mock.calls[1][0].region).toEqual(rect);
  });
  it("手动移除局部引用后旧缩略图完成不会复活geometry", async () => {
    let resolve!: (value: string) => void;
    const h = promptHarness({ thumbnail: () => new Promise(done => { resolve = done; }) });
    h.commit(geometry.createLassoRegion(concave)!);
    const remove = h.findAll(node => node.props["aria-label"] === "移除局部引用"); expect(remove).toHaveLength(1);
    remove[0].props.onClick(); h.render(); resolve("old"); await Promise.resolve(); h.render();
    expect(h.findAll(node => "data-region-ref-token" in node.props)).toHaveLength(0);
    h.change("普通编辑"); h.send(); expect(h.props.onSubmit.mock.calls[0][0].region).toBeNull();
  });
  it("收到新选区后旧缩略图异步完成不能覆盖新geometry", async () => {
    const resolvers: Array<(value: string) => void> = [];
    const h = promptHarness({ thumbnail: () => new Promise(resolve => resolvers.push(resolve)) });
    const region = geometry.createLassoRegion(concave)!;
    h.commit(region); h.commit({ x: .2, y: .2, w: .4, h: .4 });
    resolvers[1]("new"); await Promise.resolve(); resolvers[0]("old"); await Promise.resolve(); h.render();
    h.change("改为蓝色"); h.send(); expect(h.props.onSubmit.mock.calls[0][0].region).toEqual({ x: .2, y: .2, w: .4, h: .4 });
  });
});
