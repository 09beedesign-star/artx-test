import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { buildReferenceSearchState, getNextReferenceSearchRequest, getReferenceSearchLimit, isReferenceSearchMessage } from "../../lib/reference-search-state";

const source = readFileSync(new URL("./InfiniteCanvas.tsx", import.meta.url), "utf8");
function productionHandler(name: string, dependencies: Record<string, unknown>) {
  const ast = ts.createSourceFile("canvas.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let initializer: ts.Expression | undefined;
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) {
      if (initializer) throw new Error(`重复声明：${name}`);
      initializer = node.initializer;
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  if (!initializer) throw new Error(`未找到生产闭包：${name}`);
  const expression = ts.isCallExpression(initializer) && initializer.expression.getText(ast) === "useCallback" ? initializer.arguments[0] : initializer;
  const js = ts.transpileModule(`const handler = ${expression.getText(ast)};`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  return new Function(...Object.keys(dependencies), `${js}; return handler;`)(...Object.values(dependencies));
}
function fixture() {
  const message = { id: "m", content: "原有参考图", referenceSearchQuery: "天空", referenceOptions: [{ id: "old", src: "old" }], ...buildReferenceSearchState(3, [{ src: "old" }]) };
  let messages = [message];
  let selected = ["old", "other"];
  const dependencies = {
    isReferenceSearchMessage, getNextReferenceSearchRequest, buildReferenceSearchState,
    isAuthenticated: true, onLoginRequest: vi.fn(), toast: vi.fn(),
    referenceRefreshInFlightRef: { current: new Set<string>() },
    referenceRefreshEpochRef: { current: 1 },
    setRefreshingReferenceMessageIds: vi.fn(),
    setMessages: (update: (prev: typeof messages) => typeof messages) => { messages = update(messages); },
    setSelectedReferenceIds: (update: (prev: string[]) => string[]) => { selected = update(selected); },
    searchReferenceImages: vi.fn().mockResolvedValue({ images: [{ id: "new", src: "new" }] }),
    notifyAiFailure: vi.fn(),
  };
  return { message, dependencies, messages: () => messages, selected: () => selected };
}

function referenceAction(message: Record<string, unknown>, dependencies: Record<string, unknown>) {
  const ast = ts.createSourceFile("canvas.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const matches: ts.ConditionalExpression[] = [];
  function visit(node: ts.Node) {
    if (ts.isConditionalExpression(node) && node.condition.getText(ast) === "isReferenceSearchMessage(message)") matches.push(node);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  expect(matches).toHaveLength(1);
  const js = ts.transpileModule(`const action = ${matches[0].getText(ast)};`, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, module: ts.ModuleKind.None } }).outputText;
  const scope = { React: { createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }) },
    message, isReferenceSearchMessage, refreshingReferenceMessageIds: [], regeneratingMessageId: null,
    RefreshCw: "RefreshCw", Repeat2: "Repeat2", sub: "gray", ...dependencies };
  return new Function(...Object.keys(scope), `${js}; return action;`)(...Object.values(scope));
}

describe("参考消息生产闭包", () => {
  it("每个初始搜索分支执行真实请求参数，并将分页状态展开进消息", async () => {
    const ast = ts.createSourceFile("canvas.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const scopes: { limit: ts.VariableDeclaration; state: ts.CallExpression; search: ts.CallExpression }[] = [];
    function visit(node: ts.Node) {
      if (ts.isBlock(node)) {
        const limit = node.statements.flatMap(statement => ts.isVariableStatement(statement) ? Array.from(statement.declarationList.declarations) : [])
          .find(declaration => declaration.name.getText(ast) === "searchLimit");
        if (limit) {
          const calls: ts.CallExpression[] = [];
          const searches: ts.CallExpression[] = [];
          function collect(child: ts.Node) {
            if (ts.isCallExpression(child) && child.expression.getText(ast) === "searchReferenceImages") searches.push(child);
            if (ts.isCallExpression(child) && child.expression.getText(ast) === "buildReferenceSearchState") {
              expect(ts.isSpreadAssignment(child.parent)).toBe(true);
              calls.push(child);
            }
            ts.forEachChild(child, collect);
          }
          collect(node);
          expect(calls).toHaveLength(1);
          expect(searches).toHaveLength(1);
          scopes.push({ limit, state: calls[0], search: searches[0] });
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
    expect(scopes).toHaveLength(8);
    for (const [index, { limit, state, search }] of scopes.entries()) {
      const searchReferenceImages = vi.fn().mockResolvedValue({ images: [{ src: "first" }] });
      const scope = { getReferenceSearchLimit, buildReferenceSearchState, searchReferenceImages, searchQuery: "模型改写的天空关键词",
        trimmed: "找十一张天空参考图", visiblePrompt: "找十一张天空参考图",
        submittedText: "找十一张天空参考图", rawSubmittedComposerPrompt: "找十一张天空参考图",
        payload: { prompt: "找十一张天空参考图" }, result: { images: [{ src: "first" }] } };
      const js = ts.transpileModule(`async function run() { const ${limit.getText(ast)}; const result = await ${search.getText(ast)}; return ${state.getText(ast)}; }`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
      expect(await new Function(...Object.keys(scope), `${js}; return run();`)(...Object.values(scope)))
        .toEqual({ referenceSearchLimit: 11, referenceSearchOffset: 11, referenceSearchSeenSrcs: ["first"] });
      expect(searchReferenceImages).toHaveBeenCalledWith({ query: "模型改写的天空关键词", limit: 11 });
      const nextOffset = 1200 + index;
      searchReferenceImages.mockResolvedValueOnce({ images: [{ src: "first" }], nextOffset });
      const pagination = await new Function(...Object.keys(scope), `${js}; return run();`)(...Object.values(scope));
      expect.soft(pagination, `首次搜索分支 ${index + 1} 必须消费服务端游标`)
        .toEqual({ referenceSearchLimit: 11, referenceSearchOffset: nextOffset, referenceSearchSeenSrcs: ["first"] });
      expect.soft(getNextReferenceSearchRequest({ referenceSearchQuery: "天空", ...pagination }).offset).toBe(nextOffset);
    }
  });

  it("全部坏图时仍渲染小黑换批按钮，点击只调用专用搜索处理器", () => {
    const handleRefreshReferenceMessage = vi.fn();
    const handleRegenerateImageFromMessage = vi.fn();
    const message = { id: "m", referenceSearchQuery: "天空", referenceOptions: [] };
    const action = referenceAction(message, { handleRefreshReferenceMessage, handleRegenerateImageFromMessage });
    expect(action.props.style).toEqual({ background: "#111", color: "#fff" });
    expect(action.props["aria-label"]).toBe("换一批参考图");
    expect(action.children).toContain("换一批");
    action.props.onClick({ stopPropagation: vi.fn() });
    expect(handleRefreshReferenceMessage).toHaveBeenCalledWith(message);
    expect(handleRegenerateImageFromMessage).not.toHaveBeenCalled();
    expect(referenceAction(message, { refreshingReferenceMessageIds: ["m"] }).props.disabled).toBe(true);
  });

  it("非参考消息保留原再次生成操作", () => {
    const handleRegenerateImageFromMessage = vi.fn();
    const action = referenceAction({ id: "text", content: "普通聊天" }, { handleRegenerateImageFromMessage });
    expect(action.props["aria-label"]).toBe("再次生成");
    action.props.onClick({ stopPropagation: vi.fn() });
    expect(handleRegenerateImageFromMessage).toHaveBeenCalledOnce();
  });

  it("外部事件真实监听器保留全部分页字段，坏图清空后仍可换批", () => {
    const ast = ts.createSourceFile("canvas.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const effects: ts.ArrowFunction[] = [];
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.expression.getText(ast) === "window.addEventListener" && node.arguments[0]?.getText(ast) === '"canvas-assistant-external-message"') {
        let parent: ts.Node | undefined = node;
        while (parent && !(ts.isArrowFunction(parent) && ts.isCallExpression(parent.parent) && parent.parent.expression.getText(ast) === "useEffect")) parent = parent.parent;
        if (!parent) throw new Error("外部消息监听器不在生命周期内");
        effects.push(parent as ts.ArrowFunction);
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
    expect(effects).toHaveLength(1);
    let listener!: (event: unknown) => void;
    let messages: unknown[] = [];
    const context = { window: { addEventListener: vi.fn((_type, callback) => { listener = callback; }) },
      collapsed: true, onToggleCollapsed: vi.fn(), setAssistantAutoMode: vi.fn(), setAssistantModelPanelCategory: vi.fn(),
      setMessages: (update: (prev: unknown[]) => unknown[]) => { messages = update(messages); } };
    const js = ts.transpileModule(`const effect = ${effects[0].getText(ast)}; effect();`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
    new Function(...Object.keys(context), js)(...Object.values(context));
    const detail = { role: "assistant", model: "auto", content: "已找到参考图", referenceSearchQuery: "天空",
      referenceOptions: [{ id: "old", src: "old" }], referenceSearchLimit: 20, referenceSearchOffset: 40, referenceSearchSeenSrcs: ["previous", "old"] };
    listener({ detail });
    expect(messages[0]).toMatchObject({ referenceSearchLimit: 20, referenceSearchOffset: 40, referenceSearchSeenSrcs: ["previous", "old"], referenceOptions: detail.referenceOptions });
    expect(getNextReferenceSearchRequest(messages[0] as Parameters<typeof getNextReferenceSearchRequest>[0]))
      .toEqual({ query: "天空", limit: 20, offset: 40, excludeSrcs: ["previous", "old"] });
    expect(context.onToggleCollapsed).toHaveBeenCalledOnce();
  });

  it("生图入口在鉴权或提交前拒绝参考消息（包含全部坏图）", async () => {
    const generateAiImages = vi.fn();
    const handler = productionHandler("handleRegenerateImageFromMessage", { isReferenceSearchMessage, generateAiImages });
    await handler({ id: "m", referenceSearchQuery: "天空", referenceOptions: [] });
    expect(generateAiImages).not.toHaveBeenCalled();
  });

  it("换批只搜索，携带用户数量、偏移和排除源，并替换消息清除旧选择", async () => {
    const f = fixture();
    const handler = productionHandler("handleRefreshReferenceMessage", f.dependencies);
    await handler(f.message);
    expect(f.dependencies.searchReferenceImages).toHaveBeenCalledWith({ query: "天空", limit: 3, offset: 3, excludeSrcs: ["old"] });
    expect(f.messages()[0]).toMatchObject({ referenceOptions: [{ id: "new", src: "new" }], referenceSearchLimit: 3, referenceSearchOffset: 6, referenceSearchSeenSrcs: ["old", "new"] });
    expect(f.selected()).toEqual(["other"]);
  });

  it("换批保存远大于批量的服务端游标，下次请求直接从该游标继续", async () => {
    const f = fixture();
    f.message.referenceSearchOffset = 600;
    f.message.referenceSearchSeenSrcs = ["previous", "old"];
    const response = { images: [{ id: "new", src: "new", originalSrc: "original-new" }], nextOffset: 2400 };
    f.dependencies.searchReferenceImages.mockResolvedValueOnce(response);
    const handler = productionHandler("handleRefreshReferenceMessage", f.dependencies);
    await handler(f.message);
    expect(f.dependencies.searchReferenceImages).toHaveBeenNthCalledWith(1,
      { query: "天空", limit: 3, offset: 600, excludeSrcs: ["previous", "old"] });
    expect.soft(f.messages()[0]).toMatchObject({ referenceOptions: response.images, referenceSearchLimit: 3,
      referenceSearchOffset: 2400, referenceSearchSeenSrcs: ["previous", "old", "new", "original-new"] });
    await handler(f.messages()[0]);
    expect(f.dependencies.searchReferenceImages).toHaveBeenNthCalledWith(2,
      { query: "天空", limit: 3, offset: 2400, excludeSrcs: ["previous", "old", "new", "original-new"] });
    expect(f.messages()[0].referenceSearchOffset).toBe(2403);
  });

  it("旧消息逐张报坏后保留数量与已见来源，全部坏图仍能按原批量换图", async () => {
    const f = fixture();
    delete f.message.referenceSearchLimit;
    delete f.message.referenceSearchOffset;
    delete f.message.referenceSearchSeenSrcs;
    const errorHandler = productionHandler("handleReferenceOptionImageError", f.dependencies);
    errorHandler("m", "old");
    const empty = f.messages()[0];
    expect(empty.referenceOptions).toEqual([]);
    expect(getNextReferenceSearchRequest(empty)).toEqual({ query: "天空", limit: 1, offset: 1, excludeSrcs: ["old"] });
    await productionHandler("handleRefreshReferenceMessage", f.dependencies)(empty);
    expect(f.dependencies.searchReferenceImages).toHaveBeenCalledWith({ query: "天空", limit: 1, offset: 1, excludeSrcs: ["old"] });
  });

  it("同帧连点只发一个请求，失败保留旧图且可以重试", async () => {
    const f = fixture();
    let reject!: (reason: Error) => void;
    f.dependencies.searchReferenceImages.mockReturnValueOnce(new Promise((_, no) => { reject = no; }));
    const handler = productionHandler("handleRefreshReferenceMessage", f.dependencies);
    const pending = handler(f.message);
    await handler(f.message);
    expect(f.dependencies.searchReferenceImages).toHaveBeenCalledTimes(1);
    reject(new Error("搜索失败"));
    await pending;
    expect(f.messages()).toEqual([f.message]);
    expect(f.selected()).toEqual(["old", "other"]);
    expect(f.dependencies.notifyAiFailure).toHaveBeenCalledOnce();
    await handler(f.message);
    expect(f.dependencies.searchReferenceImages).toHaveBeenCalledTimes(2);
  });

  it("切换会话后旧响应不能修改消息、选择或新请求锁", async () => {
    const f = fixture();
    let resolve!: (value: unknown) => void;
    f.dependencies.searchReferenceImages.mockReturnValueOnce(new Promise(yes => { resolve = yes; }));
    const handler = productionHandler("handleRefreshReferenceMessage", f.dependencies);
    const pending = handler(f.message);
    f.dependencies.referenceRefreshEpochRef.current++;
    f.dependencies.referenceRefreshInFlightRef.current = new Set(["m"]);
    resolve({ images: [{ id: "stale", src: "stale" }] });
    await pending;
    expect(f.messages()).toEqual([f.message]);
    expect(f.selected()).toEqual(["old", "other"]);
    expect(f.dependencies.referenceRefreshInFlightRef.current.has("m")).toBe(true);
    expect(f.dependencies.notifyAiFailure).not.toHaveBeenCalled();
  });
});
