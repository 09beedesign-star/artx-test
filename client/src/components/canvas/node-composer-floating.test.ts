import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { getExplicitReferenceSearchDecision } from "@/lib/ai-intent";
import { buildReferenceSearchState, getReferenceSearchLimit } from "@/lib/reference-search-state";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assertStripKeptSource, stripSourceComments } from "../../../../shared/strip-source-comments";

/**
 * 「图片节点下方悬浮提示词输入框」2026-09-20 新增功能的回归锁。
 *
 * 需求原文（用户）：
 *   1. 点击图片节点 → 悬浮输入框出现在图片节点**正下方 8px**、与节点**左右居中**
 *   2. **直接复用**右下角输入框的所有能力，**包括引用功能**
 *   3. 点画布空白处取消选中 → 该悬浮框随即消失
 *   4. 点生成 → 该图的生成内容**沉淀在右侧对话框**内
 *   5. 悬浮框比右下角提示词输入框**宽 80px**，两侧 icon 响应式重排
 *
 * 历史布局回归锁使用源码断言；参考搜索 Auto 使用 AST 提取并执行真实生产闭包。
 * 两类测试均须配合隔离变异自证，不能仅凭正常样本通过判定覆盖有效。
 */

const SOURCE_PATH = join(__dirname, "InfiniteCanvas.tsx");
const source = readFileSync(SOURCE_PATH, "utf8");

// 只抽取生产闭包本体，useCallback 依赖数组及组件渲染不属于本次执行范围。
const canvasAst = ts.createSourceFile("InfiniteCanvas.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function productionClosure(component: string, name: string, context: Record<string, unknown>, componentSource = source) {
  const canvasAst = ts.createSourceFile("InfiniteCanvas.tsx", componentSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const owners: ts.FunctionDeclaration[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === component) owners.push(node);
    ts.forEachChild(node, visit);
  };
  visit(canvasAst);
  expect(owners, `组件 ${component} 必须唯一`).toHaveLength(1);
  const matches: ts.Node[] = [];
  for (const statement of owners[0].body!.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) matches.push(statement);
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === name && declaration.initializer) {
          const init = declaration.initializer;
          matches.push(ts.isCallExpression(init) && init.expression.getText(canvasAst) === "useCallback" ? init.arguments[0] : init);
        }
      }
    }
    if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression) && ["useEffect", "useLayoutEffect"].includes(statement.expression.expression.getText(canvasAst))) {
      const effect = statement.expression.arguments[0];
      let found = false;
      const findCall = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          if (name === "homeHandoff" && node.expression.getText(canvasAst) === "peekHomePromptHandoff") found = true;
          if (name === "referenceLifecycle" && node.expression.getText(canvasAst) === "resetReferenceSubmission") found = true;
          if (name === "assetReferenceLifecycle" && node.expression.getText(canvasAst) === "window.addEventListener" && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === "canvas-reference-search-reset") found = true;
          if (name === "externalMessage" && node.expression.getText(canvasAst) === "window.addEventListener" && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === "canvas-assistant-external-message") found = true;
        }
        ts.forEachChild(node, findCall);
      };
      findCall(effect);
      if (found) matches.push(effect);
    }
  }
  expect(matches, `生产闭包 ${component}.${name} 必须唯一`).toHaveLength(1);
  const node = matches[0];
  const code = ts.isFunctionDeclaration(node) ? `${node.getText(canvasAst)}; return ${name};` : `return (${node.getText(canvasAst)});`;
  const { outputText } = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None } });
  return new Function(...Object.keys(context), outputText)(...Object.values(context));
}

// 执行完整生产组件及真实 hook；仅替换 React 容器，不替换输入法状态与计时逻辑。
function floatingImeHarness(options: { busy?: boolean; anchor?: boolean } = {}, componentSource = source) {
  const canvasAst = ts.createSourceFile("InfiniteCanvas.tsx", componentSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const component = canvasAst.statements.filter((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "AssetEditPromptBar");
  expect(component).toHaveLength(1);
  const cells: unknown[] = [];
  let cursor = 0;
  const useRef = (initial: unknown) => {
    const index = cursor++;
    if (!(index in cells)) cells[index] = { current: initial };
    return cells[index];
  };
  const useState = (initial: unknown) => {
    const index = cursor++;
    if (!(index in cells)) cells[index] = initial;
    return [cells[index], (value: unknown) => {
      cells[index] = typeof value === "function" ? value(cells[index]) : value;
    }];
  };
  const loadHook = (name: string, context: Record<string, unknown>) => {
    const text = readFileSync(join(__dirname, "../../hooks", `${name}.ts`), "utf8");
    const ast = ts.createSourceFile(`${name}.ts`, text, ts.ScriptTarget.Latest, true);
    const matches = ast.statements.filter((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === name);
    expect(matches, `真实 hook ${name} 必须唯一`).toHaveLength(1);
    const { outputText } = ts.transpileModule(matches[0].getText(ast), {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.CommonJS },
    });
    return new Function(...Object.keys(context), "exports", `${outputText}; return ${name};`)(...Object.values(context), {});
  };
  const usePersistFn = loadHook("usePersistFn", { useRef });
  const useComposition = loadHook("useComposition", { useRef, usePersistFn });
  type Element = { type: string; props: Record<string, any>; children: unknown[] };
  const createElement = (type: string, props: Record<string, any> | null, ...children: unknown[]): Element =>
    ({ type, props: props || {}, children });
  const context: Record<string, unknown> = {
    React: { createElement }, useState, useRef, useComposition,
    useCallback: (fn: unknown) => fn, useEffect: () => {}, useLayoutEffect: () => {},
    NODE_COMPOSER_EDIT_AI_MODEL_ID: "vod-jimeng", NODE_COMPOSER_VIEWPORT_BOTTOM_GAP: 16,
    PROMPT_BAR_FRONT_Z: 50, PROMPT_BAR_BACK_Z: 40,
    COMPOSER_REF_TOKEN_SIZE: {}, getExplicitReferenceSearchDecision,
    resolveImageCountFromPromptAndSelector: ({ selectorCount }: { selectorCount: number }) => ({ count: selectorCount }),
    AUTO_AI_MODEL: { id: "auto" }, TEXT_AI_MODELS: [{ id: "manual-text" }], toast: vi.fn(),
    window: { dispatchEvent: vi.fn() }, REGION_SELECT_MODE_EVENT: "region-select-mode",
    CustomEvent: class { constructor(public type: string, public options?: unknown) {} },
  };
  const collectTags = (node: ts.Node) => {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && /^[A-Z]/.test(node.tagName.getText(canvasAst))) {
      context[node.tagName.getText(canvasAst)] = node.tagName.getText(canvasAst);
    }
    ts.forEachChild(node, collectTags);
  };
  collectTags(component[0]);
  const { outputText } = ts.transpileModule(component[0].getText(canvasAst), {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None, jsx: ts.JsxEmit.React },
  });
  const renderComponent = new Function(...Object.keys(context), `${outputText}; return AssetEditPromptBar;`)(...Object.values(context));
  const onSubmit = vi.fn();
  const onClose = vi.fn();
  const props = {
    asset: { id: "ime-asset", title: "原图", src: "data:image/png;base64,QQ==" },
    isDark: false, canvasRightInset: 0, onSubmit, onClose, regionSelectEnabled: true,
    anchor: options.anchor === false ? undefined : { left: 100, top: 100, width: 400 },
    busyState: { busy: options.busy ?? false, title: "图片正在处理中" },
  };
  let tree: Element;
  const render = () => { cursor = 0; tree = renderComponent(props); };
  const find = (type: string, predicate: (element: Element) => boolean = () => true) => {
    const matches: Element[] = [];
    const visit = (value: unknown) => {
      if (Array.isArray(value)) return value.forEach(visit);
      if (!value || typeof value !== "object" || !("type" in value)) return;
      const element = value as Element;
      if (element.type === type && predicate(element)) matches.push(element);
      element.children.forEach(visit);
    };
    visit(tree);
    expect(matches, `真实组件中的 ${type} 必须唯一`).toHaveLength(1);
    return matches[0].props;
  };
  render();
  const change = (value: string) => { find("textarea").onChange({ target: { value } }); render(); };
  change("把背景改成蓝色");
  return {
    onSubmit, onClose, props, render, change,
    selectRegion: (tool: "lasso" | "rect") => {
      find("DropdownMenuItem", element => element.props["data-region-select-tool"] === tool).onSelect();
      render();
    },
    get textarea() { return find("textarea"); },
    get send() { return find("SendActionButton"); },
    start: () => find("textarea").onCompositionStart?.({}),
    end: () => find("textarea").onCompositionEnd?.({}),
    key: (overrides: Record<string, unknown> = {}) => {
      const event = {
        key: "Enter", shiftKey: false, keyCode: 13,
        nativeEvent: { isComposing: false, keyCode: 13 },
        preventDefault: vi.fn(), stopPropagation: vi.fn(), ...overrides,
      };
      find("textarea").onKeyDown(event);
      render();
      return event;
    },
  };
}

const referencePrompt = "帮我找几张森林参考图";
const referenceResults = [{ id: "forest-1", title: "森林", src: "data:image/png;base64,QQ==", width: 800, height: 600, source: "测试图片源" }];
function referenceHarness(overrides: Record<string, unknown> = {}) {
  let messages: Array<Record<string, unknown>> = [];
  const listeners = new Map<string, (event: Event) => void>();
  const timers: Array<() => Promise<void>> = [];
  const context = {
    useCallback: (fn: unknown) => fn,
    getExplicitReferenceSearchDecision, buildReferenceSearchState, getReferenceSearchLimit,
    AUTO_AI_MODEL: { id: "auto" }, TEXT_AI_MODELS: [{ id: "manual-text" }],
    searchReferenceImages: vi.fn(async () => ({ images: referenceResults })),
    setMessages: vi.fn((update: (previous: typeof messages) => typeof messages) => { messages = update(messages); }),
    setAssistantAutoMode: vi.fn(), setAssistantModelPanelCategory: vi.fn(),
    setSubmittingKind: vi.fn(), setIsSubmitting: vi.fn(),
    notifyAiFailure: vi.fn(), toast: vi.fn(),
    callLLM: vi.fn(async () => { throw new Error("搜图不得进入手动文字链路"); }),
    routeCreativeIntent: vi.fn(async () => { throw new Error("显式搜图不得进入通用路由"); }),
    buildSkillAppliedImagePrompt: vi.fn(() => { throw new Error("搜图不得进入技能生图链路"); }),
    dispatchImageGenerationTask: vi.fn(), generateAiImages: vi.fn(),
    runCanvasThreeDGeneration: vi.fn(),
    getVisibleAssetImageSource: vi.fn(async () => "data:image/png;base64,Qg=="),
    buildAssistantContext: vi.fn(() => []), getCanvasAssistantRecentContext: vi.fn(() => []),
    isSubmitting: false, isAuthenticated: true, onLoginRequest: vi.fn(),
    hasPrompt: true, hasContext: false, hasActiveSkill: false,
    assistantAutoMode: false, assistantModelTab: "image", assistantModelPanelCategory: "image",
    assistantModelOptions: [{ id: "manual-image", disabled: false }],
    assistantTextModel: { id: "manual-text" }, assistantImageModel: { id: "manual-image" },
    composerPrompt: referencePrompt, composerText: referencePrompt, composerImages: [], composerAnnotations: [], composerSegments: [{ type: "text", text: referencePrompt }],
    activeSkill: null, activeSkillContext: "技能要求必须生图", contextLabel: "",
    getAssistantComposerVisualReferences: vi.fn(() => []), createAssistantTextSegment: (text: string) => ({ text }),
    messages: [], setComposerSegments: vi.fn(), onMergeReferences: vi.fn(), onRemoveAnnotationReference: vi.fn(),
    syncedReferenceIdsRef: { current: new Set() }, syncedAnnotationIdsRef: { current: new Set() },
    referenceSubmitLockRef: { current: false }, referenceSubmissionEpochRef: { current: 0 }, assistantAbortRef: { current: null },
    referenceRefreshEpochRef: { current: 0 }, referenceRefreshInFlightRef: { current: new Set<string>() },
    setRefreshingReferenceMessageIds: vi.fn(),
    isAiAbortError: () => false, isAiCreditBlockedMessage: () => false,
    projectId: "reference-project", collapsed: false, pendingHomePromptHandledRef: { current: false },
    clearHomePromptHandoff: vi.fn(), readHandoffReferences: vi.fn(() => []),
    peekHomePromptHandoff: vi.fn(() => ({ prompt: referencePrompt, model: "manual-image", shouldAutoRun: true })),
    isSupportedImageModelId: (id: string) => id === "manual-image", onImportHomeReferences: vi.fn(async () => []),
    editAsset: { nodeId: "asset-1", title: "原图", src: "data:image/png;base64,QQ==" },
    nodesRef: { current: [{ id: "asset-1", type: "asset", data: {} }] as Array<{ id: string; type: string; data: Record<string, unknown>; position?: { x: number; y: number } }> }, requireAiAccess: vi.fn(() => true),
    assetReferenceEpochRef: { current: 0 }, assetEditInFlightRef: { current: new Set<string>() }, assetReferenceInFlightRef: { current: new Set<string>() },
    assetPreparationRef: { current: new Map<string, AbortController>() },
    getAssetBusyState: vi.fn(() => ({ busy: false })),
    window: {
      addEventListener: vi.fn((name: string, callback: (event: Event) => void) => { listeners.set(name, callback); }),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn((event: Event) => { listeners.get(event.type)?.(event); return true; }),
      setTimeout: vi.fn((callback: () => Promise<void>) => { timers.push(callback); }),
    },
    CustomEvent: class extends Event {
      detail: unknown;
      constructor(type: string, options: { detail: unknown }) { super(type); this.detail = options.detail; }
    },
    ...overrides,
  };
  return { context, timers, get messages() { return messages; } };
}

/** 锚点唯一性保障：切片前先确认锚只出现一次，否则 indexOf 切到的可能不是我想要的那段 */
function countOf(needle: string): number {
  let count = 0;
  let cursor = 0;
  for (;;) {
    const hit = source.indexOf(needle, cursor);
    if (hit === -1) return count;
    count += 1;
    cursor = hit + needle.length;
  }
}

function sliceBetween(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  if (start === -1) throw new Error(`起始锚点失效，找不到：${startMarker}`);
  const end = source.indexOf(endMarker, start);
  if (end === -1) throw new Error(`终止锚点失效，找不到：${endMarker}`);
  return source.slice(start, end);
}

function assertCanSendPromptCondition(componentSource = source) {
  const ast = ts.createSourceFile("InfiniteCanvas.tsx", componentSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const component = ast.statements.filter((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "AssetEditPromptBar");
  expect(component).toHaveLength(1);
  const declarations = component[0].body!.statements.flatMap(statement =>
    ts.isVariableStatement(statement) ? Array.from(statement.declarationList.declarations) : [])
    .filter(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === "canSendPrompt");
  expect(declarations, "发送条件必须在真实面板内唯一定义").toHaveLength(1);
  expect(declarations[0].initializer).toBeDefined();
  const evaluate = new Function("hasPromptContent", "isTargetBusy", "regionSelecting", `return (${declarations[0].initializer!.getText(ast)});`);
  for (const hasPromptContent of [false, true]) {
    for (const isTargetBusy of [false, true]) {
      for (const regionSelecting of [false, true]) {
        expect(evaluate(hasPromptContent, isTargetBusy, regionSelecting)).toBe(hasPromptContent && !isTargetBusy && !regionSelecting);
      }
    }
  }
}

function assertSendPromptGate(componentSource = source) {
  for (const [canSendPrompt, regionSelecting] of [[false, false], [true, false], [true, true]]) {
    const context = {
      isTargetBusy: false, regionSelecting, regionRef: null, uploadedRefs: [], canSendPrompt,
      prompt: "把背景改成蓝色", model: "manual-image", imageCount: 1, imageRatio: "auto",
      getExplicitReferenceSearchDecision, AUTO_AI_MODEL: { id: "auto" }, TEXT_AI_MODELS: [],
      resolveImageCountFromPromptAndSelector: () => ({ count: 1 }),
      onSubmit: vi.fn(), toast: vi.fn(), setModel: vi.fn(), setPrompt: vi.fn(), setUploadedRefs: vi.fn(),
      setImageCount: vi.fn(), setImageRatio: vi.fn(), setRegionRef: vi.fn(), setRegionSelectMode: vi.fn(),
      regionThumbnailVersion: { current: 0 }, anchor: {}, onClose: vi.fn(),
    };
    productionClosure("AssetEditPromptBar", "handleSend", context, componentSource)();
    const expectedSubmissions = canSendPrompt && !regionSelecting ? 1 : 0;
    expect(context.onSubmit).toHaveBeenCalledTimes(expectedSubmissions);
    expect(context.setPrompt).toHaveBeenCalledTimes(expectedSubmissions);
    expect(context.regionThumbnailVersion.current).toBe(expectedSubmissions);
  }
}

function assertSelectingSubmissionBlocked(componentSource = source) {
  for (const tool of ["lasso", "rect"] as const) {
    const h = floatingImeHarness({}, componentSource);
    expect(h.send.disabled).toBe(false);
    h.selectRegion(tool);
    expect(h.send.disabled).toBe(true);
    h.key();
    h.send.onClick();
    h.render();
    expect(h.onSubmit).not.toHaveBeenCalled();
    expect(h.textarea.value).toBe("把背景改成蓝色");
  }
}

function assertToggleIconSizes(componentSource = source) {
  const ast = ts.createSourceFile("InfiniteCanvas.tsx", componentSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const buttons: ts.JsxElement[] = [];
  const collect = (node: ts.Node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(ast) === "button" &&
      node.openingElement.attributes.properties.some(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(ast) === "data-region-select-toggle")) buttons.push(node);
    ts.forEachChild(node, collect);
  };
  collect(ast);
  expect(buttons, "选区入口必须唯一").toHaveLength(1);
  const icons: Record<string, string[]> = {};
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const name = node.tagName.getText(ast);
      if (["AiDecoratedIcon", "Lasso", "SquareDashedMousePointer"].includes(name)) {
        const sizes = node.attributes.properties.filter((attribute): attribute is ts.JsxAttribute =>
          ts.isJsxAttribute(attribute) && attribute.name.getText(ast) === "size");
        expect(sizes, `${name} 必须有唯一 size`).toHaveLength(1);
        (icons[name] ??= []).push(sizes[0].initializer?.getText(ast) ?? "");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(buttons[0]);
  expect(icons).toEqual({ AiDecoratedIcon: ["{COMPOSER_REF_TOKEN_SIZE.iconSize}"], Lasso: ["{COMPOSER_REF_TOKEN_SIZE.iconSize}"], SquareDashedMousePointer: ["{COMPOSER_REF_TOKEN_SIZE.iconSize}"] });
}

describe("悬浮提示栏重锚断言的内存变异自证", () => {
  it("两种选区工具均使真实按钮禁用且阻止 Enter 和点击提交", () => {
    assertSelectingSubmissionBlocked();
    assertSendPromptGate();
  });
  it("移除选区状态的按钮禁用限制必须由真实组件抓红", () => {
    const from = "const canSendPrompt = hasPromptContent && !isTargetBusy && !regionSelecting;";
    expect(source.split(from)).toHaveLength(2);
    expect(() => assertSelectingSubmissionBlocked(source.replace(from, "const canSendPrompt = hasPromptContent && !isTargetBusy;"))).toThrow(/expected/);
  });
  it("移除选区早退必须由真实闭包抓红", () => {
    const from = "if (regionSelecting) {";
    const start = source.indexOf("const handleSend = () => {");
    const end = source.indexOf("const promptComposition =", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = source.slice(start, end);
    expect(block.split(from)).toHaveLength(2);
    const mutated = source.slice(0, start) + block.replace(from, "if (false) {") + source.slice(end);
    expect(() => assertSendPromptGate(mutated)).toThrow(/expected/);
  });
  it.each([
    ["空草稿", "hasPromptContent && !isTargetBusy && !regionSelecting", "!isTargetBusy && !regionSelecting"],
    ["busy", "hasPromptContent && !isTargetBusy && !regionSelecting", "hasPromptContent && !regionSelecting"],
    ["选区中", "hasPromptContent && !isTargetBusy && !regionSelecting", "hasPromptContent && !isTargetBusy"],
  ])("移除%s保护必须由真实条件真值表抓红", (_label, from, to) => {
    expect(source.split(from)).toHaveLength(2);
    expect(() => assertCanSendPromptCondition(source.replace(from, to))).toThrow(/expected/);
  });
  it("绕过 canSendPrompt 会被真实提交行为抓到", () => {
    const from = "if (canSendPrompt) {";
    expect(source.split(from)).toHaveLength(2);
    expect(() => assertSendPromptGate(source.replace(from, "if (true) {"))).toThrow(/expected/);
  });
  it.each(["AiDecoratedIcon", "Lasso", "SquareDashedMousePointer"])("%s 尺寸硬编码必须单独抓红", icon => {
    const from = `<${icon} size={COMPOSER_REF_TOKEN_SIZE.iconSize}`;
    expect(source.split(from)).toHaveLength(2);
    expect(() => assertToggleIconSizes(source.replace(from, `<${icon} size={18}`))).toThrow(/expected/);
  });
});

describe("悬浮提示栏 IME：执行完整生产组件与真实 useComposition", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  const expectConfirmationOnly = (h: ReturnType<typeof floatingImeHarness>, event: ReturnType<ReturnType<typeof floatingImeHarness>["key"]>) => {
    expect(h.onSubmit).not.toHaveBeenCalled();
    expect(h.onClose).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopPropagation).toHaveBeenCalledOnce();
    expect(h.textarea.value).toBe("把背景改成蓝色");
  };

  it("组合输入中的 Enter 只上屏，不取消默认行为或提交", () => {
    const h = floatingImeHarness();
    h.start();
    expectConfirmationOnly(h, h.key());
  });

  it.each([
    ["原生 isComposing", { nativeEvent: { isComposing: true, keyCode: 13 } }],
    ["原生 keyCode 229", { nativeEvent: { isComposing: false, keyCode: 229 } }],
    ["合成事件 keyCode 229", { keyCode: 229 }],
  ])("未收到 compositionstart 时仍以%s兜底", (_name, event) => {
    const h = floatingImeHarness();
    expectConfirmationOnly(h, h.key(event));
  });

  it("Safari 先 compositionend 后 false/13 的确认键在两层 timer 内仍只上屏", () => {
    const h = floatingImeHarness();
    h.start();
    h.end();
    expect(vi.getTimerCount()).toBe(1);
    expectConfirmationOnly(h, h.key());
    vi.runOnlyPendingTimers();
    expect(vi.getTimerCount()).toBe(1);
    expectConfirmationOnly(h, h.key());
    vi.runOnlyPendingTimers();
    expect(vi.getTimerCount()).toBe(0);
    const submit = h.key();
    expect(submit.preventDefault).toHaveBeenCalledOnce();
    expect(h.onSubmit).toHaveBeenCalledOnce();
    expect(h.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ prompt: "把背景改成蓝色" }));
    expect(h.textarea.value).toBe("");
  });

  it("确认键之后 onChange 上屏并继续编辑，草稿完整保留直到主动 Enter", () => {
    const h = floatingImeHarness();
    h.change("修改背景 English");
    h.start();
    h.end();
    const confirm = h.key();
    h.change("修改背景 English 中文");
    vi.runAllTimers();
    h.change("修改背景 English 中文继续补充");
    expect(h.onSubmit).not.toHaveBeenCalled();
    expect(confirm.preventDefault).not.toHaveBeenCalled();
    expect(h.textarea.value).toBe("修改背景 English 中文继续补充");
    h.key();
    expect(h.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ prompt: "修改背景 English 中文继续补充" }));
  });

  it("普通 Enter 提交，Shift+Enter 保留原生换行，其他按键不提交", () => {
    const h = floatingImeHarness();
    for (const event of [h.key({ shiftKey: true }), h.key({ key: "a" })]) {
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(event.stopPropagation).not.toHaveBeenCalled();
    }
    expect(h.onSubmit).not.toHaveBeenCalled();
    h.change("第一行\n第二行");
    h.key();
    expect(h.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ prompt: "第一行\n第二行" }));
  });

  it.each([
    ["断开 compositionstart", "onCompositionStart={promptComposition.onCompositionStart}", "onCompositionStart={undefined}", "active"],
    ["断开 compositionend", "onCompositionEnd={promptComposition.onCompositionEnd}", "onCompositionEnd={undefined}", "end"],
    ["绕过 hook 键盘处理", "onKeyDown={promptComposition.onKeyDown}", "onKeyDown={e => { e.preventDefault(); handleSend(); }}", "active"],
    ["删原生组合标记", "e.nativeEvent.isComposing ||", "false ||", "native"],
    ["删原生 229", "e.nativeEvent.keyCode === 229 ||", "false ||", "native229"],
    ["删合成事件 229", "e.keyCode === 229", "false", "synthetic229"],
    ["错误阻止上屏", "e.stopPropagation();\n        return;", "e.preventDefault();\n        return;", "native"],
  ])("内存变异自证：%s 必须破坏相应行为", (_label, from, to, scenario) => {
    const start = source.indexOf("function AssetEditPromptBar(");
    const end = source.indexOf("function ZoomControlBar(", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = source.slice(start, end);
    expect(block.split(from)).toHaveLength(2);
    const mutated = source.slice(0, start) + block.replace(from, to) + source.slice(end);
    const h = floatingImeHarness({}, mutated);
    if (scenario === "end") {
      h.start(); h.end(); vi.runAllTimers(); h.key();
      expect(() => expect(h.onSubmit).toHaveBeenCalledOnce()).toThrow();
    } else {
      if (scenario === "active") h.start();
      const event = h.key(scenario === "native" ? { nativeEvent: { isComposing: true, keyCode: 13 } }
        : scenario === "native229" ? { nativeEvent: { isComposing: false, keyCode: 229 } }
        : scenario === "synthetic229" ? { keyCode: 229 } : {});
      expect(() => expectConfirmationOnly(h, event)).toThrow();
    }
  });

  it.each([true, false])("明确点击发送仍提交，anchor=%s 时沿用关闭规则", anchor => {
    const h = floatingImeHarness({ anchor });
    h.start();
    h.send.onClick();
    h.render();
    expect(h.onSubmit).toHaveBeenCalledOnce();
    expect(h.textarea.value).toBe("");
    expect(h.onClose).toHaveBeenCalledTimes(anchor ? 0 : 1);
  });

  it("busy 时按钮禁用，真实 Enter 或显式调用点击都不提交或清草稿", () => {
    const h = floatingImeHarness({ busy: true });
    expect(h.send.disabled).toBe(true);
    h.key();
    h.send.onClick();
    h.render();
    expect(h.onSubmit).not.toHaveBeenCalled();
    expect(h.textarea.value).toBe("把背景改成蓝色");
    h.props.busyState.busy = false;
    h.render();
    expect(h.send.disabled).toBe(false);
    h.key();
    expect(h.onSubmit).toHaveBeenCalledOnce();
  });
});

describe("参考搜索 Auto：执行实际画布生产闭包", () => {
  it.each([
    ["已选技能", { activeSkill: { id: "force-image", capability: "text_to_image" }, hasActiveSkill: true }],
    ["手选图片模型", {}],
    ["手选文字模型", { assistantModelTab: "text", assistantModelPanelCategory: "text" }],
    ["3D 分类", { assistantModelPanelCategory: "3d" }],
  ])("主助手在%s之前优先搜图并同步 Auto 状态", async (_label, overrides) => {
    const harness = referenceHarness(overrides);
    const { context } = harness;
    const decision = getExplicitReferenceSearchDecision(referencePrompt)!;
    expect(decision?.mode).toBe("reference_search");
    await productionClosure("CanvasAssistantPanel", "handleSubmit", context)();
    expect(context.notifyAiFailure).not.toHaveBeenCalled();
    expect(context.searchReferenceImages).toHaveBeenCalledWith({ query: decision.searchQuery, limit: 10 });
    expect(context.setAssistantAutoMode).toHaveBeenLastCalledWith(true);
    expect(context.setAssistantModelPanelCategory).toHaveBeenLastCalledWith("text");
    expect(harness.messages).toHaveLength(2);
    expect(harness.messages[0]).toMatchObject({ role: "user", content: referencePrompt });
    expect(harness.messages[1]).toMatchObject({ role: "assistant", referenceOptions: referenceResults, referenceSearchQuery: decision.searchQuery, followUpPrompt: decision.followUp });
    expect(context.callLLM).not.toHaveBeenCalled();
    expect(context.routeCreativeIntent).not.toHaveBeenCalled();
    expect(context.buildSkillAppliedImagePrompt).not.toHaveBeenCalled();
    expect(context.dispatchImageGenerationTask).not.toHaveBeenCalled();
    expect(context.generateAiImages).not.toHaveBeenCalled();
    expect(context.runCanvasThreeDGeneration).not.toHaveBeenCalled();
    expect(context.setSubmittingKind).toHaveBeenLastCalledWith("text");
    expect(context.setIsSubmitting).toHaveBeenLastCalledWith(false);
  });



  it.each([
    "我需要一些文字素材",
    "我想要一些视频素材",
    "我需要一些3D模型素材",
    "我需要一些代码素材",
  ])("非图片素材「%s」主助手保留手选文字模型，不切 Auto 或搜图", async prompt => {
    const reply = "按你的素材需求继续文字回复";
    const callLLM = vi.fn(async () => ({ text: reply }));
    const harness = referenceHarness({
      composerPrompt: prompt, composerText: prompt, composerSegments: [{ type: "text", text: prompt }],
      assistantModelTab: "text", assistantModelPanelCategory: "text",
      assistantModelOptions: [{ id: "manual-text", disabled: false }],
      callLLM, isSameStyleGeneration: () => false, sameStyleReferenceIdsRef: { current: new Set() },
    });
    const { context } = harness;
    await productionClosure("CanvasAssistantPanel", "handleSubmit", context)();
    expect(context.notifyAiFailure).not.toHaveBeenCalled();
    expect(context.searchReferenceImages).not.toHaveBeenCalled();
    expect(context.setAssistantAutoMode).not.toHaveBeenCalled();
    expect(context.setAssistantModelPanelCategory).not.toHaveBeenCalled();
    expect(callLLM).toHaveBeenCalledOnce();
    expect(callLLM).toHaveBeenCalledWith({
      module: "right-ai-assistant-chat", model: "manual-text", modelSelection: "manual",
      images: [], messages: [{ role: "user", content: prompt }],
    });
    expect(harness.messages).toHaveLength(2);
    expect(harness.messages[0]).toMatchObject({ role: "user", content: prompt });
    expect(harness.messages[1]).toMatchObject({ role: "assistant", content: reply });
    expect(context.routeCreativeIntent).not.toHaveBeenCalled();
    expect(context.buildSkillAppliedImagePrompt).not.toHaveBeenCalled();
    expect(context.dispatchImageGenerationTask).not.toHaveBeenCalled();
    expect(context.generateAiImages).not.toHaveBeenCalled();
    expect(context.runCanvasThreeDGeneration).not.toHaveBeenCalled();
    expect(context.setSubmittingKind).toHaveBeenLastCalledWith("text");
    expect(context.setIsSubmitting).toHaveBeenLastCalledWith(false);
  });

  it("主助手同一渲染周期连续发送索图只请求一次，失败后释放锁", async () => {
    let rejectSearch!: (error: Error) => void;
    const searchReferenceImages = vi.fn(() => new Promise((_resolve, reject) => { rejectSearch = reject; }));
    const { context } = referenceHarness({ searchReferenceImages });
    const submit = productionClosure("CanvasAssistantPanel", "handleSubmit", context);
    const first = submit();
    expect(context.referenceSubmitLockRef.current).toBe(true);
    await submit();
    expect(searchReferenceImages).toHaveBeenCalledTimes(1);
    rejectSearch(new Error("搜索暂不可用"));
    await first;
    expect(context.notifyAiFailure).toHaveBeenCalledWith("AI 助手请求失败", "搜索暂不可用");
    expect(context.referenceSubmitLockRef.current).toBe(false);
    expect(context.setIsSubmitting).toHaveBeenLastCalledWith(false);
    expect(context.generateAiImages).not.toHaveBeenCalled();
  });

  it("主助手切换会话后，旧索图错误不弹到新会话", async () => {
    let rejectSearch!: (error: Error) => void;
    const searchReferenceImages = vi.fn(() => new Promise((_resolve, reject) => { rejectSearch = reject; }));
    const { context } = referenceHarness({ searchReferenceImages });
    const first = productionClosure("CanvasAssistantPanel", "handleSubmit", context)();
    context.referenceSubmissionEpochRef.current++;
    rejectSearch(new Error("旧会话搜索失败"));
    await first;
    expect(context.notifyAiFailure).not.toHaveBeenCalled();
  });

  it.each(["manual-image", "manual-text"])("首页交接忽略旧的 %s 手选模型，搜图后仍保持 Auto", async model => {
    const harness = referenceHarness({ peekHomePromptHandoff: () => ({ prompt: referencePrompt, model, shouldAutoRun: true }) });
    const { context } = harness;
    productionClosure("CanvasAssistantPanel", "homeHandoff", context)();
    expect(harness.timers).toHaveLength(1);
    await harness.timers[0]();
    expect(context.notifyAiFailure).not.toHaveBeenCalled();
    expect(context.searchReferenceImages).toHaveBeenCalledTimes(1);
    expect(context.setAssistantAutoMode).toHaveBeenLastCalledWith(true);
    expect(context.setAssistantModelPanelCategory).toHaveBeenLastCalledWith("text");
    expect(harness.messages.at(-1)).toMatchObject({ referenceOptions: referenceResults, referenceSearchQuery: getExplicitReferenceSearchDecision(referencePrompt)!.searchQuery, followUpPrompt: getExplicitReferenceSearchDecision(referencePrompt)!.followUp });
    expect(context.callLLM).not.toHaveBeenCalled();
    expect(context.routeCreativeIntent).not.toHaveBeenCalled();
    expect(context.dispatchImageGenerationTask).not.toHaveBeenCalled();
    expect(context.setIsSubmitting).toHaveBeenLastCalledWith(false);
  });

  it.each([
    [referencePrompt, "auto"],
    ["把这张图片改成水彩风格", "manual-text"],
  ])("节点提示栏提交「%s」时使用有效模型 %s，不依赖异步 state 更新", async (prompt, expectedModel) => {
    const harness = referenceHarness();
    const context = {
      ...harness.context, prompt, model: "manual-text", canSendPrompt: true,
      isTargetBusy: false, imageCount: 2, imageRatio: "4:3", uploadedRefs: referenceResults,
      resolveImageCountFromPromptAndSelector: () => ({ count: 2 }),
      setSending: vi.fn(), setModel: vi.fn(), onSubmit: vi.fn(async () => true),
      setPrompt: vi.fn(), setUploadedRefs: vi.fn(), setImageCount: vi.fn(), setImageRatio: vi.fn(),
      setRegionRef: vi.fn(), setRegionSelectMode: vi.fn(), regionRef: null,
      regionSelecting: false, regionThumbnailVersion: { current: 0 },
      anchor: { left: 10, top: 20, width: 400 }, onClose: vi.fn(),
    };
    await productionClosure("AssetEditPromptBar", "handleSend", context)();
    expect(context.notifyAiFailure).not.toHaveBeenCalled();
    expect(context.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ prompt, model: expectedModel, references: referenceResults, ratio: "4:3", count: 2 }));
    if (expectedModel === "auto") expect(context.setModel).toHaveBeenCalledWith("auto");
    else expect(context.setModel).not.toHaveBeenCalled();
    expect(context.onClose).not.toHaveBeenCalled();

  });

  it("节点搜图提前返回，不读取原图、不调用文字/图片生成，实际事件消费者完整保留卡片及 Auto", async () => {
    const harness = referenceHarness();
    const { context } = harness;
    productionClosure("CanvasAssistantPanel", "externalMessage", context)();
    const submit = productionClosure("InnerCanvas", "handleAssetEditSubmit", context);
    await expect(submit({ prompt: referencePrompt, model: "manual-text", references: [], ratio: "auto", count: 1, skill: null })).resolves.toBe(true);
    expect(context.notifyAiFailure).not.toHaveBeenCalled();
    expect(context.searchReferenceImages).toHaveBeenCalledWith({ query: getExplicitReferenceSearchDecision(referencePrompt)!.searchQuery, limit: 10 });
    expect(context.getVisibleAssetImageSource).not.toHaveBeenCalled();
    expect(context.callLLM).not.toHaveBeenCalled();
    expect(context.dispatchImageGenerationTask).not.toHaveBeenCalled();
    expect(context.generateAiImages).not.toHaveBeenCalled();
    expect(context.window.dispatchEvent.mock.calls.map(([event]) => (event as Event & { detail: unknown }).detail)).toEqual([
      expect.objectContaining({ role: "user", model: "auto" }),
      expect.objectContaining({ role: "assistant", model: "auto", referenceOptions: referenceResults }),
    ]);
    expect(harness.messages).toHaveLength(2);
    expect(harness.messages[1]).toMatchObject({ role: "assistant", referenceOptions: referenceResults, referenceSearchQuery: getExplicitReferenceSearchDecision(referencePrompt)!.searchQuery, followUpPrompt: getExplicitReferenceSearchDecision(referencePrompt)!.followUp });
    expect(context.setAssistantAutoMode).toHaveBeenLastCalledWith(true);
    expect(context.setAssistantModelPanelCategory).toHaveBeenLastCalledWith("text");
    expect(context.assetEditInFlightRef.current.size).toBe(0);
  });

  it("外部消息消费者遇到搜图 Auto 消息时既保留资料字段，也切换模型显示", () => {
    const harness = referenceHarness();
    const { context } = harness;
    productionClosure("CanvasAssistantPanel", "externalMessage", context)();
    const detail = { content: "  搜索结果  ", role: "assistant", referenceOptions: referenceResults, referenceSearchQuery: "森林", followUpPrompt: "选几张参考图", model: "auto" };
    context.window.dispatchEvent(new context.CustomEvent("canvas-assistant-external-message", { detail }));
    expect(harness.messages).toHaveLength(1);
    expect(harness.messages[0]).toMatchObject({ content: "搜索结果", role: detail.role, referenceOptions: detail.referenceOptions, referenceSearchQuery: detail.referenceSearchQuery, followUpPrompt: detail.followUpPrompt });
    expect(context.setAssistantAutoMode).toHaveBeenCalledWith(true);
    expect(context.setAssistantModelPanelCategory).toHaveBeenCalledWith("text");
  });
});

describe("索图专用生命周期：真实闭包旧请求隔离", () => {
  function pendingSearch() {
    let resolve!: (result: { images: typeof referenceResults }) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<{ images: typeof referenceResults }>((yes, no) => { resolve = yes; reject = no; });
    return { resolve, reject, search: vi.fn(() => promise) };
  }

  it.each(["resolve", "reject"] as const)("主助手卸载或切会话后旧请求 %s 不回写、不污染新锁", async outcome => {
    const pending = pendingSearch();
    const h = referenceHarness({ searchReferenceImages: pending.search });
    const reset = productionClosure("CanvasAssistantPanel", "resetReferenceSubmission", h.context);
    const lifecycle = productionClosure("CanvasAssistantPanel", "referenceLifecycle", { ...h.context, resetReferenceSubmission: reset });
    const cleanup = lifecycle();
    const first = productionClosure("CanvasAssistantPanel", "handleSubmit", h.context)();
    cleanup();
    h.context.referenceSubmitLockRef.current = true;
    h.context.setIsSubmitting.mockClear();
    if (outcome === "resolve") pending.resolve({ images: referenceResults });
    else pending.reject(new Error("旧索图错误"));
    await first;
    expect(h.messages).toHaveLength(1);
    expect(h.context.notifyAiFailure).not.toHaveBeenCalled();
    expect(h.context.referenceSubmitLockRef.current).toBe(true);
    expect(h.context.setIsSubmitting).not.toHaveBeenCalled();
  });

  it.each(["resolve", "reject"] as const)("首页 handoff 的旧请求 %s 不回写或清新会话输入", async outcome => {
    const pending = pendingSearch();
    const h = referenceHarness({ searchReferenceImages: pending.search });
    productionClosure("CanvasAssistantPanel", "homeHandoff", h.context)();
    const first = h.timers[0]();
    h.context.referenceSubmissionEpochRef.current++;
    h.context.referenceSubmitLockRef.current = true;
    h.context.setComposerSegments.mockClear();
    h.context.setIsSubmitting.mockClear();
    if (outcome === "resolve") pending.resolve({ images: referenceResults });
    else pending.reject(new Error("旧首页索图错误"));
    await first;
    expect(h.messages).toHaveLength(1);
    expect(h.context.notifyAiFailure).not.toHaveBeenCalled();
    expect(h.context.setComposerSegments).not.toHaveBeenCalled();
    expect(h.context.setIsSubmitting).not.toHaveBeenCalled();
    expect(h.context.referenceSubmitLockRef.current).toBe(true);
  });

  it.each(["已导入", "未能导入"])("首页 handoff 等待导入后会话已切换（%s）时不启动搜索或写状态", async imported => {
    let finishImport!: (assets: typeof referenceResults) => void;
    const onImportHomeReferences = vi.fn(() => new Promise<typeof referenceResults>(resolve => { finishImport = resolve; }));
    const h = referenceHarness({ readHandoffReferences: () => referenceResults, onImportHomeReferences });
    productionClosure("CanvasAssistantPanel", "homeHandoff", h.context)();
    const first = h.timers[0]();
    expect(onImportHomeReferences).toHaveBeenCalledWith(referenceResults);
    h.context.referenceSubmissionEpochRef.current++;
    h.context.referenceSubmitLockRef.current = true;
    const stateWrites = [h.context.setMessages, h.context.setComposerSegments, h.context.setAssistantAutoMode,
      h.context.setAssistantModelPanelCategory, h.context.setSubmittingKind, h.context.setIsSubmitting, h.context.onMergeReferences];
    stateWrites.forEach(write => write.mockClear());
    finishImport(imported === "已导入" ? referenceResults : []);
    await first;
    expect(h.context.searchReferenceImages).not.toHaveBeenCalled();
    expect(h.context.toast).not.toHaveBeenCalled();
    expect(h.context.notifyAiFailure).not.toHaveBeenCalled();
    stateWrites.forEach(write => expect(write).not.toHaveBeenCalled());
    expect(h.context.referenceSubmitLockRef.current).toBe(true);
  });

  it.each(["关闭快捷编辑", "拖动节点"])("节点搜图等待期间%s不会误丢参考卡片", async change => {
    const pending = pendingSearch();
    const h = referenceHarness({ searchReferenceImages: pending.search });
    h.context.nodesRef.current[0].data = { assetId: "forest-original", localSrc: "原图", isEditing: true };
    const first = productionClosure("InnerCanvas", "handleAssetEditSubmit", h.context)({
      prompt: referencePrompt, model: "auto", references: [], ratio: "auto", count: 1, skill: null,
    });
    const node = h.context.nodesRef.current[0];
    h.context.nodesRef.current = [change === "关闭快捷编辑"
      ? { ...node, data: { ...node.data, isEditing: false } }
      : { ...node, position: { x: 400, y: 300 } }];
    pending.resolve({ images: referenceResults });
    await expect(first).resolves.toBe(true);
    expect(h.context.window.dispatchEvent).toHaveBeenCalledTimes(2);
    const event = h.context.window.dispatchEvent.mock.calls[1][0] as Event & { detail: unknown };
    expect(event.detail).toMatchObject({ role: "assistant", referenceOptions: referenceResults, model: "auto" });
    expect(h.context.assetEditInFlightRef.current.size).toBe(0);
  });

  it.each(["删除", "localSrc 替换", "assetId 替换", "节点类型替换", "跨会话"])("节点搜图等待期间%s仍拒绝旧参考结果", async change => {
    const pending = pendingSearch();
    const h = referenceHarness({ searchReferenceImages: pending.search });
    h.context.nodesRef.current[0].data = { assetId: "forest-original", localSrc: "原图" };
    const first = productionClosure("InnerCanvas", "handleAssetEditSubmit", h.context)({
      prompt: referencePrompt, model: "auto", references: [], ratio: "auto", count: 1, skill: null,
    });
    const node = h.context.nodesRef.current[0];
    if (change === "删除") h.context.nodesRef.current = [];
    else if (change === "跨会话") h.context.assetReferenceEpochRef.current++;
    else if (change === "节点类型替换") h.context.nodesRef.current = [{ ...node, type: "text" }];
    else h.context.nodesRef.current = [{ ...node, data: { ...node.data,
      ...(change === "localSrc 替换" ? { localSrc: "新图" } : { assetId: "新素材" }),
    } }];
    pending.resolve({ images: referenceResults });
    await expect(first).resolves.toBe(false);
    expect(h.context.window.dispatchEvent).toHaveBeenCalledTimes(1);
    expect(h.context.notifyAiFailure).not.toHaveBeenCalled();
  });

  it("节点同轮双提交只搜一次，项目卸载清锁且旧 finally 不解新锁", async () => {
    const pending = pendingSearch();
    const h = referenceHarness({ searchReferenceImages: pending.search });
    const cleanup = productionClosure("InnerCanvas", "assetReferenceLifecycle", h.context)();
    const submit = productionClosure("InnerCanvas", "handleAssetEditSubmit", h.context);
    const payload = { prompt: referencePrompt, model: "manual-image", references: [], ratio: "auto", count: 1, skill: null };
    const first = submit(payload);
    await expect(submit(payload)).resolves.toBe(false);
    expect(pending.search).toHaveBeenCalledTimes(1);
    cleanup();
    expect(h.context.assetEditInFlightRef.current.size).toBe(0);
    h.context.assetEditInFlightRef.current.add("asset-1");
    pending.resolve({ images: referenceResults });
    await expect(first).resolves.toBe(false);
    expect(h.context.assetEditInFlightRef.current.has("asset-1")).toBe(true);
    expect(h.context.window.dispatchEvent).toHaveBeenCalledTimes(1);
  });

  it("节点浮动入口索图不重复发送用户消息，原图读取与生成链路均不执行", async () => {
    const h = referenceHarness();
    h.context.nodesRef.current[0].data = { imageUrl: "原图" };
    const shared = productionClosure("InnerCanvas", "handleAssetEditSubmit", h.context);
    await productionClosure("InnerCanvas", "handleNodeComposerSubmit", { ...h.context, handleAssetEditSubmit: shared, getLatestAssetImageSource: vi.fn(() => "原图"), getAssetNodeDisplayTitle: () => "原图" })("asset-1", {
      prompt: referencePrompt, model: "manual-image", references: [], ratio: "auto", count: 1, skill: null,
    });
    expect(h.context.searchReferenceImages).toHaveBeenCalledTimes(1);
    const details = h.context.window.dispatchEvent.mock.calls.map(([event]) => (event as Event & { detail: { role: string } }).detail);
    expect(details.filter(detail => detail.role === "user")).toHaveLength(1);
    expect(h.context.getVisibleAssetImageSource).not.toHaveBeenCalled();
    expect(h.context.generateAiImages).not.toHaveBeenCalled();
  });
});

function nodeComposerMount() {
  const matches: ts.JsxSelfClosingElement[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(canvasAst) === "AssetEditPromptBar" &&
      node.attributes.properties.some(attribute => ts.isJsxAttribute(attribute) &&
        attribute.name.getText(canvasAst) === "onSubmit" &&
        attribute.initializer?.getText(canvasAst).includes("handleNodeComposerSubmit("))) matches.push(node);
    ts.forEachChild(node, visit);
  };
  visit(canvasAst);
  expect(matches, "图片节点悬浮框必须唯一，不能被画板或 3D 输入框顶替").toHaveLength(1);
  const node = matches[0];
  let owner: ts.Node = node.parent;
  while (owner && !ts.isJsxExpression(owner)) owner = owner.parent;
  if (!owner) throw new Error("图片节点悬浮框缺少条件表达式");
  const raw = source.slice(owner.getStart(canvasAst), node.getStart(canvasAst));
  const condition = stripSourceComments(raw);
  const opening = stripSourceComments(node.getText(canvasAst));
  assertStripKeptSource(node.getText(canvasAst), opening);
  expect(condition.length, "图片挂载条件切片为空或越界").toBeGreaterThan(100);
  expect(condition.length).toBeLessThan(600);
  expect(opening.length).toBeGreaterThan(300);
  expect(opening.length).toBeLessThan(1800);
  return { condition, opening };
}

describe("悬浮输入框：锚点前置保障", () => {
  it.each([
    "const nodeComposerGap =",
    "const attachedNodeComposerAnchor = selectedImageBounds",
    "const nodeComposerWidth = assistantComposerInnerWidth + 80;",
    "const handleNodeComposerSubmit = useCallback(",
    "function AssetEditPromptBar(",
    "const target = targetOverride || editAsset;",
    "anchor={attachedNodeComposerAnchor}",
  ])("锚点 %s 在源码中必须唯一出现", marker => {
    const pool = marker === "anchor={attachedNodeComposerAnchor}" ? nodeComposerMount().opening : source;
    expect(
      pool.split(marker).length - 1,
      `锚点在目标区块中不唯一或已消失，后续切片断言会切错位置`
    ).toBe(1);
  });
});

describe("需求 1 / 5：定位在节点正下方 8px、左右居中、宽度 +80", () => {
  /*
   * ⚠️ 切片起点故意**不含数字 8** —— 如果拿 `const nodeComposerGap = 8;` 当锚，
   *    有人把间距改成 24 时会变成「锚点失效整套抛错」，而不是「间距断言失败」，
   *    失败信息会把人引去查锚点而不是查间距。
   */
  const anchorBlock = sliceBetween(
    "const nodeComposerGap =",
    "const displayNodesBase"
  );

  it("切片非空（范围没划错）", () => {
    expect(anchorBlock.length, "anchor 计算片段为空，锚点失效").toBeGreaterThan(
      300
    );
  });

  it("top 必须由「图片下边缘 + gap」算出，不能用上边缘", () => {
    expect(anchorBlock, "top 必须基于图片下边缘 bottom").toContain(
      "bounds.bottom * viewport.zoom + viewport.y"
    );
    expect(anchorBlock, "必须是下边缘 + gap（在图片下方）").toContain(
      "const desiredTop = screenBottom + nodeComposerGap"
    );
    // 反向：不能退化成命令条那种「上边缘 - gap」
    expect(
      anchorBlock,
      "用成了上边缘减间距 —— 那是上方命令条的算法，框会跑到图片上面"
    ).not.toContain("screenTop - nodeComposerGap");
  });

  it("间距常量必须是 8（需求写死的数字）", () => {
    expect(source, "间距不是 8px").toContain("const nodeComposerGap = 8;");
  });

  it("left 必须用 centerX，否则不可能与节点左右居中", () => {
    expect(anchorBlock, "left 必须用 centerX 才能左右居中").toContain(
      "left: bounds.centerX * viewport.zoom + viewport.x"
    );
    // 反向：用左边缘 x 会贴到图片左侧
    expect(
      anchorBlock,
      "left 用了图片左边缘 x —— 会贴左而不是居中"
    ).not.toContain("left: bounds.x * viewport.zoom");
  });

  it("宽度基准必须是「右下角输入框宽 + 80」，不是图片宽度", () => {
    expect(source, "宽度没按右下角输入框 + 80 算").toContain(
      "const nodeComposerWidth = assistantComposerInnerWidth + 80;"
    );
    expect(
      source,
      "右下角输入框内宽应为「助手面板宽 - 左右各 12px 内边距」"
    ).toContain("(isAssistantCollapsed ? 372 : assistantPanelWidth) - 24");
    // 反向：不能退回按图片宽度算（用户 2026-09-20 明确改过口径）
    expect(
      anchorBlock,
      "宽度按图片宽度算了 —— 用户已明确改成按右下角输入框算"
    ).not.toContain("bounds.width * viewport.zoom + 80");
  });

  it("必须做底部夹取，否则图片靠近画布底边时整条跑出可视区", () => {
    expect(anchorBlock, "缺少 top 夹取").toContain("Math.min(desiredTop");
    expect(anchorBlock, "缺少视口内边距兜底").toContain(
      "nodeComposerViewportPadding"
    );
  });
});

describe("需求 1 / 3：显示与消失条件", () => {
  const { opening: mount, condition } = nodeComposerMount();

  it("切片非空", () => {
    expect(mount.length, "挂载片段为空，锚点失效").toBeGreaterThan(200);
  });

  it("必须绑定 anchor，否则组件仍固定在画布底部", () => {
    expect(mount, "没把 anchor 传进去 —— 框不会跟随节点").toContain(
      "anchor={attachedNodeComposerAnchor}"
    );
  });

  it("只对单选的 asset 图片节点显示（画板框 / 多选都不给）", () => {
    // 按组件与提交消费者定位，再只检查该组件所属的条件，不读取画板兄弟节点。
    expect(condition, "缺少单选闸门").toContain(
      "selectedVisualNodeIds.length === 1"
    );
    expect(condition, "多选时不应出现").toContain("!multiVisualSelectionActive");
    expect(condition, "必须只对 asset 图片节点显示").toContain(
      'selectedImageNode?.type === "asset"'
    );
    expect(
      condition,
      "缺少 !editAsset 闸门 —— 双击快捷编辑时会和悬浮框同时出现两个输入框"
    ).toContain("!editAsset");
  });

  it("换选另一张图必须强制重建，防止上一张的草稿串台", () => {
    expect(
      mount,
      "key 没绑 nodeId —— React 会复用实例，上一张图的文字和参考图会留着"
    ).toContain("key={`node-composer-${selectedImageNode.id}`}");
  });

  it("取消选中即消失：显示条件本身挂在选中态上（无独立开关 state）", () => {
    // 若引入了独立的 showNodeComposer 之类 state，取消选中时就可能关不掉
    expect(
      source,
      "出现了独立的显示开关 state —— 取消选中时可能关不掉（需求 3 会失效）"
    ).not.toContain("setNodeComposerVisible");
  });
});

describe("需求 2：复用右下角输入框的能力（含引用功能）", () => {
  /*
   * ⚠️ `const [prompt, setPrompt]` 在整文件出现 6 次，不能当终止锚。
   *    从唯一的 function 声明起切到它自己的 props 解构结束（`}: {` 之后的类型块结尾）。
   */
  const promptBarProps = (() => {
    const start = source.indexOf("function AssetEditPromptBar(");
    expect(start, "组件声明锚点失效").toBeGreaterThan(-1);
    const rest = source.slice(start);
    const end = rest.indexOf("const [prompt, setPrompt]");
    expect(end, "组件体内找不到 prompt state，切片范围异常").toBeGreaterThan(-1);
    return rest.slice(0, end);
  })();

  it("切片非空", () => {
    expect(promptBarProps.length, "组件签名片段为空").toBeGreaterThan(300);
  });

  it("anchor 是可选 prop，不传时保持原有底部居中行为（老调用点零影响）", () => {
    expect(promptBarProps, "anchor 必须是可选的").toContain(
      "anchor?: { left: number; top: number; width: number }"
    );
  });

  it("提交载荷必须带 references —— 引用功能是用户点名要的", () => {
    expect(promptBarProps, "提交载荷丢了 references，引用功能等于没接").toContain(
      "references: Array<{ id: string; title: string; src: string }>"
    );
  });

  it("吸附模式下发完不能关闭（要能对同一张图连续改）", () => {
    expect(
      source,
      "吸附模式发完就关了 —— 无法连续改同一张图"
    ).toContain("if (!anchor) onClose();");
  });

  it("吸附模式不能自动抢焦点（否则 Delete / 方向键对节点失效且零报错）", () => {
    // 组件内唯一那处自动聚焦必须被 !anchor 包住
    const focusAt = source.indexOf(
      "setTimeout(() => textareaRef.current?.focus(), 80)"
    );
    expect(focusAt, "自动聚焦那行不见了，锚点失效").toBeGreaterThan(-1);
    const guard = source.slice(focusAt - 200, focusAt);
    expect(
      guard,
      "自动聚焦没有被 !anchor 包住 —— 吸附模式会抢焦点，吞掉画布快捷键"
    ).toContain("if (!anchor) {");
  });
});

describe("需求 6（2026-09-21）：底部按钮区与全局提示词输入框左右自适应对齐", () => {
  /*
   * 用户原话：「悬浮提示词面板下方的按钮布局按照这个样式来调整。
   *            icon按照全局提示词输入框左右两边自适应对齐。」
   *
   * ⚠️ 切片必须收窄到**底部按钮区本身**。
   *    整个 AssetEditPromptBar 里 `justify-between` / `flex-1` 出现多处
   *    （参考图条、字数提示等），在整段上 toContain 会恒真 —— 2026-09-21
   *    的 B2 变异就是这么漏网的。
   */
  const bottomBar = (() => {
    const start = source.indexOf("{/* Bottom action bar：布局与右下角");
    if (start === -1) return "";
    const end = source.indexOf("// ── Zoom Control Bar", start);
    return end === -1 ? "" : source.slice(start, end);
  })();

  it("切片非空且足够窄（锚点有效，断言不会恒真）", () => {
    expect(
      bottomBar.length,
      "底部按钮区切片为空 —— 后面每条断言都会恒假，等于没有锁"
    ).toBeGreaterThan(800);
    // 2026-09-21：发送按钮改紫色 + ghost 按钮注释使切片变长，上限放宽到 3500。
    expect(
      bottomBar.length,
      "切片过宽，可能把组件其它区域也圈进来，断言会恒真"
    // 2026-09-29：发送按钮加 data-artx-asset-send / aria-busy（+42 字符），上限放宽到 3700。
    // 2026-10-29：发送按钮左侧新增 <VoiceInputButton>（约 +230 字符），上限放宽到 4000。
    ).toBeLessThan(4000);
  });

  it("外层必须是 justify-between 单行容器，不能是 flex-wrap", () => {
    expect(
      bottomBar,
      "外层不是 justify-between —— 左右两端不会自适应对齐"
    ).toContain('className="flex min-w-0 items-center justify-between px-3 pb-3"');
    expect(
      bottomBar,
      "退回了 flex-wrap —— 窄框时发送按钮会被挤到第二行"
    ).not.toContain("flex flex-wrap items-center gap-2 px-3 pb-3");
  });

  it("左侧 icon 组必须 flex-1 自适应吃掉剩余宽度", () => {
    expect(
      bottomBar,
      "左侧 icon 没有包进 flex-1 容器 —— 无法自适应贴左"
    ).toContain('className="flex min-w-0 flex-1 items-center"');
  });

  it("右侧发送按钮必须 shrink-0 贴右", () => {
    expect(
      bottomBar,
      "右侧没有 shrink-0 容器 —— 空间不足时发送按钮会被压扁"
    ).toContain('className="flex shrink-0 items-center"');
  });

  it("不能再用 `<div className=\"flex-1\" />` 空占位符撑开", () => {
    expect(
      bottomBar,
      "还留着空 div 占位符 —— 那是旧布局，与全局输入框不同构"
    ).not.toContain('<div className="flex-1" />');
  });

  it('「回车发送」文案必须移除（全局输入框右侧只有发送按钮）', () => {
    expect(
      bottomBar,
      "底部仍有「回车发送」文案 —— 与全局输入框右侧结构不一致"
    ).not.toContain("回车发送");
  });

  it("发送按钮统一为全站黑圆 + 白色纸飞机（2026-11-10 用户点名，替代 09-21 的紫色方钮）", () => {
    expect(bottomBar, "发送按钮没有改用统一组件").toContain("<SendActionButton");
    expect(bottomBar, "发送按钮图标尺寸丢失").toContain("iconSize={15}");
    // 反向：紫色、旧绿色都不能继续出现在这一个按钮上
    expect(bottomBar, "还在用紫色发送按钮").not.toContain("oklch(0.58 0.22 290)");
    expect(bottomBar, "还在用旧的绿色发送按钮").not.toContain('"#C5ED47"');
    /*
     * ⚠️ 「改成组件了」不等于「长得对」。颜色写在组件内部，
     *    所以这里必须去读组件本体，否则把 SendActionButton 改成粉红这组断言照样全绿。
     */
    const button = readFileSync(
      join(__dirname, "../ui/send-action-button.tsx"),
      "utf8"
    );
    expect(button, "底不是黑色").toContain("background: \"#161616\"");
    expect(button, "图标不是白色").toContain("color: \"#ffffff\"");
    expect(button, "不是圆钮").toContain("rounded-full");
  });

  it("发送按钮的禁用条件必须与 handleSend 的放行条件同源", () => {
    expect(
      source,
      "canSendPrompt 没有被定义成唯一事实源"
    ).toContain(
      // 2026-09-29：目标图片重绘中也不能发，busy 并入同一个事实源
      "const hasPromptContent =\n    prompt.trim().length > 0 || uploadedRefs.length > 0;"
    );
    assertCanSendPromptCondition();
    expect(bottomBar, "按钮没绑禁用态").toContain("disabled={!canSendPrompt}");
    assertSendPromptGate();
  });
});

describe("需求 4：生成内容沉淀到右侧对话框", () => {
  const submit = sliceBetween(
    "const handleNodeComposerSubmit = useCallback(",
    "[getLatestAssetImageSource, handleAssetEditSubmit, nodesRef, projectId]"
  );

  it("切片非空", () => {
    expect(submit.length, "提交入口片段为空，锚点失效").toBeGreaterThan(300);
  });

  it("必须往右侧对话面板派发消息", () => {
    expect(
      submit,
      "没有派发 canvas-assistant-external-message —— 右侧对话框不会有任何记录"
    ).toContain('new CustomEvent("canvas-assistant-external-message"');
    expect(submit, "消息角色应为 user（是用户发起的请求）").toContain(
      'role: "user"'
    );
  });

  it("右侧面板必须仍挂着这个事件的监听（对面被删掉 = 消息石沉大海）", () => {
    expect(
      source,
      "面板侧的 canvas-assistant-external-message 监听不见了"
    ).toContain('window.addEventListener("canvas-assistant-external-message"');
  });

  it("必须复用 handleAssetEditSubmit 这条唯一的图生图链路，不能另写一套", () => {
    expect(
      submit,
      "没有调用 handleAssetEditSubmit —— 会绕开画幅回落 / 并发合并 / 失败回写四套既有规则"
    ).toContain("await handleAssetEditSubmit(payload, {");
    expect(submit, "必须把目标节点作为 override 传下去").toContain("nodeId,");
  });

  it("handleAssetEditSubmit 必须参数化目标，且不传时行为不变", () => {
    expect(source, "缺少 targetOverride 参数").toContain(
      "targetOverride?: { nodeId: string; title: string; src: string }"
    );
    expect(
      source,
      "不传 override 时必须回落到 editAsset（老的双击编辑路径不能被改坏）"
    ).toContain("const target = targetOverride || editAsset;");
  });
});

/**
 * ─────────────────────────────────────────────────────────────
 * 需求 7（2026-09-21）：面板视觉收敛
 *   ① 头部紫色引用标签尺寸 = 提示词框引用标签（COMPOSER_REF_TOKEN_SIZE）；
 *   ② 面板底色 = 对话气泡的灰；
 *   ③ 「智能优化此图片」文案移除；
 *   ④ 底部按钮行：Skill 移除、全按钮去文案只留 图标+箭头、
 *      上传按钮带 hover、发送按钮紫色底白图标。
 * ─────────────────────────────────────────────────────────────
 */
describe("需求 7（2026-09-21）：引用标签尺寸对齐 + 底部按钮行 icon 化", () => {
  const header = sliceBetween(
    "{/* Header: asset chip + close */}",
    "{/* Prompt textarea */}"
  );
  // 与需求 6 同一窄切片口径（那里是 describe 局部变量，这里独立再切一份）。
  const bottomBar = (() => {
    const start = source.indexOf("{/* Bottom action bar：布局与右下角");
    if (start === -1) return "";
    const end = source.indexOf("// ── Zoom Control Bar", start);
    return end === -1 ? "" : source.slice(start, end);
  })();

  it("切片非空", () => {
    expect(header.length, "头部切片为空，锚点失效").toBeGreaterThan(300);
  });

  it("头部引用标签尺寸必须取 COMPOSER_REF_TOKEN_SIZE 常量（与提示词框同源）", () => {
    expect(header).toContain("height: COMPOSER_REF_TOKEN_SIZE.height");
    expect(header).toContain("maxWidth: COMPOSER_REF_TOKEN_SIZE.maxWidth");
    expect(header).toContain("padding: COMPOSER_REF_TOKEN_SIZE.padding");
    expect(header).toContain("width: COMPOSER_REF_TOKEN_SIZE.iconSize");

    /*
     * 计数断言（2026-09-23 重制）：
     *
     * 原口径是「整个 header 切片里常量恰好出现 8 次」。两个毛病：
     *   ① 把**注释里**的提及也算进去了 —— 补一句说明文档就假性变红；
     *   ② 一个笼统数字盖住了两块互不相干的 UI（紫色引用标签 / 框选按钮），
     *      任一边改动都要回来改同一个数字，读到失败也说不清是谁破的。
     *
     * 现在：先剥掉块注释，再按 data-region-select-toggle 切成两段分别计数。
     * 这样「某处写回硬编码」仍然会被抓到，而且能直接指出是哪一段。
     */
    const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "");
    const toggleAnchor = "data-region-select-toggle";
    const anchorAt = header.indexOf(toggleAnchor);
    expect(anchorAt, "框选按钮锚点失效，下面的分段计数已无意义").toBeGreaterThan(
      0
    );

    const chipCode = stripComments(header.slice(0, anchorAt));
    const toggleCode = stripComments(header.slice(anchorAt));
    const countIn = (s: string) => s.split("COMPOSER_REF_TOKEN_SIZE").length - 1;

    // 紫色引用标签：height/maxWidth/gap/padding 各 1 + 缩略图 iconSize 2 + labelMaxWidth 1 = 7
    expect(
      countIn(chipCode),
      "紫色引用标签的尺寸常量引用次数异常 —— 可能某处又写回了硬编码尺寸"
    ).toBe(7);
    // 框选入口含外层装饰、套索和矩形两个分支，各自必须绑定同一尺寸。
    expect(countIn(toggleCode), "三个图标必须共用引用尺寸常量").toBe(3);
    assertToggleIconSizes();
  });

  it("「智能优化此图片」文案必须移除", () => {
    expect(header, "旧文案还在头部").not.toContain("智能优化此图片");
  });

  it("面板底色 / 描边 / 投影必须与上方命令条同源（2026-11-10 用户点名）", () => {
    /*
     * 用户原话：「把悬浮提示词输入框改为和上面的命令 bar 一样的颜色和质感，
     * 黑色描边去掉，引用标签圆角改为 4px」。
     *
     * 改之前这里是 1.5px solid #161616 + `0 0 0 3px rgba(22,22,22,0.12)` 外扩黑环，
     * 与上方的 AssetFloatingToolbar（白色毛玻璃 + 极淡描边 + 柔和投影）
     * 是两套视觉语言，同一个浮层体系里出现了两种卡片。
     *
     * ⚠️ 这里的四个值必须与 AssetFloatingToolbar 的 toolBg / toolBorder /
     *    blur / shadow 完全一致 —— 同一份视觉规格不允许有两个出口。
     *
     * ⚠️ 断言必须扫**剥过注释**的源码：下面要排除的「1.5px solid #161616」
     *    正好写在上面这段注释里 —— 不剥注释会恒红，而恒红的检测器和
     *    没有检测器一样没用。
     */
    const code = stripSourceComments(source);
    expect(
      code,
      "面板底色没对齐命令条（白色毛玻璃）"
    ).toContain('background: isDark ? "rgba(22,22,30,0.88)" : "rgba(255,255,255,0.86)"');
    expect(code, "描边没对齐命令条").toContain(
      'isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.12)"'
    );
    expect(code, "投影没对齐命令条").toContain(
      '"0 8px 32px rgba(0,0,0,0.45)"'
    );

    // 反向断言：黑色硬描边与外扩黑环都不能回来
    expect(code, "黑色描边回来了").not.toContain("1.5px solid #161616");
    expect(code, "外扩黑环回来了").not.toContain("0 0 0 3px rgba(22,22,22,0.12)");
    // 旧的气泡灰口径也必须一并消失，避免两个底色分支同时存在
    expect(code, "面板底色还在用旧的对话气泡灰").not.toContain(
      'background: isDark ? "#232326"'
    );
  });

  it("悬浮框里的引用标签圆角必须是 4px（2026-11-10 用户点名）", () => {
    /*
     * 26px 高的窄条上用 --radius-md-design（12px 起）看起来接近胶囊，
     * 和面板新的直角感不搭。只改这一个标签，不扩散到其它渲染点。
     */
    expect(header).toContain("rounded-[4px]");
    expect(header, "引用标签又退回全局圆角变量").not.toContain(
      "overflow-hidden rounded-[var(--radius-md-design)]"
    );
  });

  it("底部按钮行：Skill 移除，模型/张数/画幅走 ghost 统一口径", () => {
    expect(bottomBar, "Skill 选择器必须从面板移除").not.toContain(
      "<SkillPointSelector"
    );
    // 张数、画幅各传一次 ghost，颜色唯一出口是 iconRowButton。
    expect(
      bottomBar.split("ghost={iconRowButton}").length - 1,
      "ghost 必须恰好传给张数、画幅两个选择器"
    ).toBe(2);
    expect(bottomBar, "模型选择器必须 iconOnly").toContain("iconOnly");
  });

  it("上传按钮必须带 hover 反馈（底色切换到 hoverBackground）", () => {
    expect(bottomBar, "上传按钮缺 onMouseEnter hover").toContain(
      "onMouseEnter={e =>"
    );
    expect(bottomBar, "hover 底色没有用 iconRowButton.hoverBackground").toContain(
      "iconRowButton.hoverBackground"
    );
  });
});

/**
 * ─────────────────────────────────────────────────────────────
 * 2026-09-20 缺陷修复的回归锁
 *
 * 用户报告：「悬浮提示面板中，局部重绘提示词生成的图片完全没有基于原图的
 * 内容结合」，并要求「默认调用 vod-jimeng4.0 接口」。
 *
 * 根因有二，都是**零报错**的静默失效：
 *   ① 面板默认模型是 "auto"，服务端把它展开成优先级表，首位恒为
 *      vod-og25-sunburst-medium，即梦排第 6 永远轮不到 →「选了 auto
 *      实际用别的模型」；
 *   ② 服务端 editViaReferenceGeneration 对普通 edit 没关 VOD 的
 *      EnhancePrompt，增强器把「保持原图主体/构图」的约束整段重写掉，
 *      模型退化成照着提示词重画一张 →「完全没基于原图」。
 * ─────────────────────────────────────────────────────────────
 */
describe("缺陷修复：局部重绘必须基于原图，且默认走即梦 4.0", () => {
  // 2026-09-21：handleSkillChange 随 Skill 按钮一起删除，切片尾锚改为 iconRowButton。
  const bar = sliceBetween(
    "function AssetEditPromptBar(",
    "const iconRowButton ="
  );

  it("切片非空", () => {
    expect(bar.length, "AssetEditPromptBar 头部片段为空，锚点失效").toBeGreaterThan(300);
  });

  it("默认模型必须是即梦 4.0 常量，绝不能是 auto", () => {
    expect(
      bar,
      '默认模型退回了 "auto" —— 服务端会展开成优先级表，首位是 image2.5，'
        + "即梦永远轮不到，且全程零报错"
    ).toContain("useState(NODE_COMPOSER_EDIT_AI_MODEL_ID)");
    expect(
      bar,
      '不允许 useState("auto")：auto 把选型权交给了按性价比排序的优先级表，'
        + "而局部重绘要的是保真度"
    ).not.toContain('const [model, setModel] = useState("auto")');
  });

  it("默认模型常量必须真的解析到 vod-jimeng（不能只是改了个名字）", async () => {
    const shared = readFileSync(
      join(__dirname, "..", "..", "..", "..", "shared", "image-models.ts"),
      "utf8"
    );
    expect(
      shared,
      "NODE_COMPOSER_EDIT_MODEL_ID 不存在或不指向 vod-jimeng"
    ).toMatch(/export const NODE_COMPOSER_EDIT_MODEL_ID = "vod-jimeng";/);
    // vod-jimeng 必须是注册表里的合法 id，否则前端选择器选不中、
    // 服务端 isVodModelId 也会走错分支。
    expect(shared, "vod-jimeng 不在优先级表里，属于无效 id").toContain(
      '"vod-jimeng",'
    );
  });

  it("常量必须从 workspace-data 正确导出并被 InfiniteCanvas 导入", () => {
    const workspaceData = readFileSync(
      join(__dirname, "..", "..", "lib", "workspace-data.ts"),
      "utf8"
    );
    expect(workspaceData).toContain(
      "export const NODE_COMPOSER_EDIT_AI_MODEL_ID = NODE_COMPOSER_EDIT_MODEL_ID;"
    );
    expect(source, "InfiniteCanvas 没导入该常量，编译期就会炸").toContain(
      "NODE_COMPOSER_EDIT_AI_MODEL_ID,"
    );
  });

  it("提交链路必须把选中图片的最新像素作为编辑源传下去", () => {
    const quickEdit = sliceBetween(
      "const handleAssetEditSubmit = useCallback(",
      "const handleNodeComposerSubmit = useCallback("
    );
    // 原图来源：优先取节点当前可见像素，回落到 target.src。
    expect(
      quickEdit,
      "没有取节点最新可见图像 —— 会拿一张过期的图去做局部重绘"
    ).toContain("(await getVisibleAssetImageSource(target.nodeId)) || target.src");
    // 前台与后台两条链路都必须把它当作 imageSrc 传下去，少一条就是
    // 「只改一个出口等于没做」。
    expect(
      quickEdit,
      "前台单次编辑没传 imageSrc，服务端会当成纯文生图"
    ).toContain("imageSrc: latestImageSrc,");
    expect(
      (quickEdit.match(/imageSrc: latestImageSrc,/g) || []).length,
      "imageSrc 只在一条链路上传了 —— 前台 runSingleEdit 与后台 backgroundTaskInput 必须都传"
    ).toBeGreaterThanOrEqual(2);
  });
});

describe("缺陷修复：服务端必须把原图当作编辑画布，而不是风格参考", () => {
  const serverSource = readFileSync(
    join(__dirname, "..", "..", "..", "..", "server", "image-generation.ts"),
    "utf8"
  );
  const block = serverSource.match(
    /const editViaReferenceGeneration = async \(\) => \{[\s\S]*?\n {2}\};/
  )?.[0];

  const emitted = (block || "")
    .split("\n")
    .filter(line => {
      const trimmed = line.trim();
      return (
        trimmed.length > 0 &&
        !trimmed.startsWith("//") &&
        !trimmed.startsWith("*") &&
        !trimmed.startsWith("/*")
      );
    })
    .join("\n");

  it("切片非空（锚点失效会让下面全部恒绿）", () => {
    expect(block, "editViaReferenceGeneration 切片失败").toBeTruthy();
    expect(emitted.length).toBeGreaterThan(500);
  });

  it("原图必须作为第一张参考图下发", () => {
    expect(
      emitted,
      "原图没作为参考图 1 传下去 —— VOD 侧拿不到要编辑的那张图"
    ).toContain('{ src: sourceDataUrl, title: "target image" }');
  });

  it("必须显式告诉模型「参考图 1 是目标画布」", () => {
    expect(
      emitted,
      "缺少 target canvas 指令，模型会把原图当成普通风格参考"
    ).toContain("Use reference image 1 as the target canvas");
  });

  it("VOD 服务端提示词增强必须恒关", () => {
    expect(
      emitted,
      "增强开启会把「保持原图主体/构图」的约束整段重写掉，"
        + "模型退化成照着提示词重画一张，且零报错"
    ).toContain("enhancePrompt: false");
    expect(
      emitted,
      "不允许退回按 operation 分类 —— 上次正是这样漏判了普通 edit"
    ).not.toMatch(/enhancePrompt:\s*isCameraViewOperation/);
  });
});

/**
 * 2026-09-21 根因回归锁：悬浮面板局部重绘出的图与原图毫无关系。
 *
 * 用户原话：「悬浮提示面板中，局部重绘提示词生成的图片完全没有基于原图的内容结合」。
 *
 * 真实根因（实测取证，不是猜的）：
 *   `handleAssetEditSubmit` 是「先 dispatch pending 占位 → await OCR（数秒）
 *    → 才 runDerivedImageGeneration 起真任务」的**双出口**写法。
 *   占位如果不带链路身份字段，AI 任务恢复守护器（`startTask`）会在这数秒里
 *   判定它是纯文生图，用**同一个 taskId** 抢先 `startBackgroundImageGeneration`；
 *   等真正带原图的请求再来，服务端已有该 taskId → **整份载荷被丢弃**。
 *   线上判据：后端日志 `refImages: 0 | enhancePrompt: Enabled`，
 *   落库任务 `capability: text_to_image`，出图尺寸与原图完全对不上，且零报错。
 *
 * ⚠️ 变异自证已逐条做过：把 `editMode: true`、`sourceImageSrc`、
 *    `backgroundTaskInput` 任意一条从 placeholderPayload 删掉，
 *    对应的 it 必须变红。全绿不代表安全，只有变异红过才算这把锁是活的。
 */
describe("局部重绘：pending 占位必须携带链路身份，不能被守护器误判成文生图", () => {
  it("锚点唯一（切错位置会让下面全部恒绿）", () => {
    expect(
      countOf("const placeholderPayload: ImageGeneratorPayload = {"),
      "placeholderPayload 锚点不唯一或已消失"
    ).toBe(1);
    expect(
      countOf('{ ...placeholderPayload, status: "pending" },'),
      "pending 派发锚点不唯一或已消失"
    ).toBe(1);
  });

  const placeholderBlock = sliceBetween(
    "const placeholderPayload: ImageGeneratorPayload = {",
    '{ ...placeholderPayload, status: "pending" },'
  );

  it("切片非空", () => {
    expect(placeholderBlock.length).toBeGreaterThan(400);
  });

  it("占位必须声明 editMode: true", () => {
    expect(
      placeholderBlock,
      "占位缺 editMode → 恢复守护器走 else 分支起文生图，"
        + "抢占同名 taskId，真正的编辑请求被整份丢弃（零报错）"
    ).toContain("editMode: true,");
  });

  it("占位必须带上原图 sourceImageSrc", () => {
    expect(
      placeholderBlock,
      "占位没有原图，恢复出来的任务就是一张凭空文生图"
    ).toContain("sourceImageSrc: latestImageSrc");
  });

  it("单图占位必须带 image_edit 的 backgroundTaskInput", () => {
    expect(
      placeholderBlock,
      "缺 backgroundTaskInput，守护器无法按编辑链路复原"
    ).toContain("backgroundTaskInput:");
    expect(
      placeholderBlock,
      "capability 必须是 image_edit —— text_to_image 就是本次缺陷的落库特征"
    ).toContain('capability: "image_edit"');
    expect(
      placeholderBlock,
      "恢复任务必须把原图作为 imageSrc 下发，否则后端日志恒为 refImages: 0"
    ).toContain("imageSrc: latestImageSrc,");
  });

  it("恢复守护器不允许在 editMode/sourceImageSrc 存在时退回文生图", () => {
    const guard = sliceBetween(
      "if (task.backgroundTaskInput) {",
      "const pollTask = async () => {"
    );
    expect(
      guard,
      "少了这道兜底，将来别处再写出「占位缺字段」的双出口时又会静默退化成文生图"
    ).toContain("} else if (task.editMode || task.sourceImageSrc) {");
    expect(
      guard,
      "必须显式抛错而不是默默走文生图"
    ).toContain("避免把原图编辑误当成文生图");
  });
});

describe("悬浮面板左上角紫色标签：固定文案「已引用」，不回显节点标题", () => {
  const headerBlock = sliceBetween(
    "{/* Header: asset chip + close */}",
    "{/* Prompt textarea */}"
  );

  it("切片锚点必须唯一，否则断言可能落在别的组件上", () => {
    expect(countOf("{/* Header: asset chip + close */}")).toBe(1);
    expect(countOf("{/* Prompt textarea */}")).toBe(1);
  });

  it("标签正文必须是固定文案「已引用」", () => {
    expect(
      headerBlock,
      "用户点名要把左上角紫色标签改成「已引用」"
    ).toContain("已引用");
  });

  it("标签正文不能再回显节点标题", () => {
    /*
     * ⚠️ 只能取 span 的**正文**（`>` 之后到 `</span>` 之前），
     * 不能连属性一起切 —— 属性里的 title={asset.title} 是我们**刻意保留**的
     * 悬停提示，把它算进正文会让这条断言恒红（第一次写就踩了）。
     */
    const spanStart = headerBlock.indexOf('className="type-caption truncate"');
    expect(spanStart, "type-caption 这个 span 必须存在").toBeGreaterThan(-1);
    const afterAttrs = headerBlock.indexOf(">", headerBlock.indexOf("\n", spanStart));
    const rendered = headerBlock.slice(
      afterAttrs + 1,
      headerBlock.indexOf("</span>", afterAttrs)
    );
    expect(rendered, "正文必须是固定文案").toContain("已引用");
    expect(
      rendered.includes("{asset.title}"),
      "标签正文一旦改回 {asset.title}，用户看到的又会是「粘贴图片 1」这类节点名"
    ).toBe(false);
  });

  it("节点标题仍要通过 title 属性保留，不能整段丢掉", () => {
    expect(
      headerBlock,
      "标题信息应降级为悬停提示而不是直接删掉"
    ).toContain("title={asset.title}");
  });

  it("紫色配色与尺寸常量不能被顺手改掉", () => {
    expect(headerBlock).toContain("COMPOSER_REF_TOKEN_SIZE.labelMaxWidth");
    expect(headerBlock).toContain("oklch(0.80 0.18 290)");
  });
});
