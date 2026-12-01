import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";

type Element = { type: string; props: Record<string, any> };

function mount(
  overrides: Record<string, unknown> = {},
  metrics?: Record<string, number>,
  imageModels = [
    { id: "auto", label: "自动", disabled: false, unavailableReason: "" },
    { id: "default-image", label: "普通文生图", disabled: false, unavailableReason: "" },
    { id: "alternative", label: "另一个模型", disabled: false, unavailableReason: "" },
    { id: "blocked", label: "不可用模型", disabled: true, unavailableReason: "需升级套餐" },
  ],
) {
  const slots: any[] = [];
  let cursor = 0;
  const effects: Array<() => void> = [];
  const submissions: unknown[] = [];
  let closes = 0;
  const jsx = (type: string, props: Record<string, any>) => ({ type, props });
  const exported: Record<string, any> = {};
  const source = readFileSync(resolve(__dirname, "FrameGenerationPromptBar.tsx"), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  runInNewContext(output, {
    exports: exported,
    require: (id: string) => {
      if (id === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (id === "react") return {
        useState: (initial: unknown) => {
          const index = cursor++;
          if (!(index in slots)) slots[index] = index === 5 && metrics ? metrics : initial;
          return [slots[index], (next: any) => {
            slots[index] = typeof next === "function" ? next(slots[index]) : next;
          }];
        },
        useRef: (initial: unknown) => {
          const index = cursor++;
          return slots[index] ??= { current: initial };
        },
        useLayoutEffect: (effect: () => void) => effects.push(effect),
      };
      if (id === "lucide-react") return {
        ChevronDown: "ChevronDown", Loader2: "Loader2", Send: "Send", Sparkles: "Sparkles", X: "X",
      };
      if (id === "../ui/send-action-button") return { SendActionButton: "SendActionButton" };
      if (id === "../../lib/workspace-data") return { DEFAULT_IMAGE_AI_MODEL_ID: "default-image" };
      if (id === "./ModelSelector") return { useImageModelOptions: () => imageModels };
      throw new Error(`未模拟的依赖：${id}`);
    },
  });
  const props = {
    isDark: false,
    anchor: { left: 400, top: 500, width: 400 },
    width: 1200,
    height: 800,
    busy: false,
    onClose: () => { closes++; },
    onSubmit: (payload: unknown) => submissions.push(payload),
    ...overrides,
  };
  let tree: Element;
  const render = () => {
    cursor = 0;
    tree = exported.FrameGenerationPromptBar(props);
    effects.splice(0).forEach(effect => effect());
    return tree;
  };
  const elements = (root: any = tree): Element[] => {
    if (!root || typeof root !== "object") return [];
    if (Array.isArray(root)) return root.flatMap(elements);
    return [root, ...elements(root.props?.children ?? null)];
  };
  const field = () => elements().find(node => node.type === "textarea")!;
  const send = () => elements().find(node => node.type === "SendActionButton")!;
  const enter = (extra = {}) => field().props.onKeyDown({
    key: "Enter", shiftKey: false, nativeEvent: {}, keyCode: 13,
    preventDefault() {}, stopPropagation() {}, ...extra,
  });
  render();
  return {
    props, submissions, render, elements, field, send, enter,
    tree: () => tree,
    closes: () => closes,
    input: (value: string) => { field().props.onChange({ target: { value } }); render(); },
  };
}

describe("画板专用生图提示框", () => {
  it("三段式大圆角卡片仅呈现画板尺寸约束、真实模型和圆形纸飞机发送", () => {
    const view = mount();
    const root = view.tree();
    expect(root.props.style.borderRadius).toBe(24);
    expect(root.props.children.map((node: Element) => Object.keys(node.props).find(key => [
      "data-artx-frame-generation-header", "data-artx-frame-generation-input", "data-artx-frame-generation-footer",
    ].includes(key)))).toEqual([
      "data-artx-frame-generation-header", "data-artx-frame-generation-input", "data-artx-frame-generation-footer",
    ]);
    const token = view.elements().find(node => node.props["data-artx-frame-size-token"])!;
    expect(token.props.title).toBe("已绑定当前画板，仅约束生成尺寸，不作为参考图");
    const labels = view.elements(token).map(node => node.props.children);
    expect(labels).toContain("已绑定画板");
    expect(labels).toContain("尺寸约束");
    expect(labels).not.toContain("已引用");
    expect(view.elements().some(node => node.type === "img")).toBe(false);
    expect(view.elements().filter(node => node.type === "button")).toHaveLength(1);
    expect(view.elements().filter(node => node.type === "SendActionButton")).toHaveLength(1);
    expect(view.send().props.size).toBe(44);
    expect(view.send().props.iconSize).toBe(20);
    expect(view.send().props.loading).toBe(false);
    expect(view.field().props.className).toContain("placeholder:text-[#A1A1AA]");
    expect(view.field().props.style.minHeight).toBe(92);
  });

  it("暗色表面与控件切换主题，画板轮廓按最新尺寸保持横竖比例", () => {
    const view = mount();
    const outline = () => view.elements().find(node => node.props["data-artx-frame-size-outline"])!;
    expect(outline().props.style.width).toBe(24);
    expect(outline().props.style.height).toBe(16);
    expect(view.tree().props.style.background).toBe("rgba(255,255,255,0.96)");
    view.props.isDark = true;
    view.props.width = 400;
    view.props.height = 1200;
    view.render();
    expect(outline().props.style.width).toBe(8);
    expect(outline().props.style.height).toBe(24);
    expect(view.tree().props.style.background).toBe("rgba(22,22,30,0.96)");
    expect(view.elements().find(node => node.type === "select")!.props.style.colorScheme).toBe("dark");
    expect(view.elements().find(node => node.props["data-artx-frame-size-token"])!.props.style.background).toBe("#2B2B33");
  });

  it("尺寸随 props 实时更新，默认是普通文生图模型且没有张数选项", () => {
    const view = mount();
    const size = () => view.elements().find(node => node.props["data-artx-frame-generation-size"])!.props.children.props.children;
    expect(size()).toEqual([1200, " × ", 800, " px"]);
    view.props.width = 640;
    view.props.height = 1536;
    view.render();
    expect(size()).toEqual([640, " × ", 1536, " px"]);
    const select = view.elements().find(node => node.type === "select")!;
    expect(select.props.value).toBe("default-image");
    expect(select.props.children.map((node: Element) => node.props.value)).toEqual(["default-image", "alternative", "blocked"]);
    expect(view.elements().filter(node => node.type === "select")).toHaveLength(1);
    expect(view.field().props.autoFocus).toBeUndefined();
  });

  it("Enter 与按钮共用提交保护，仅发送 prompt 和 model 并拦截同步双发", () => {
    const view = mount();
    view.input("  清晨山景  ");
    view.enter();
    view.send().props.onClick();
    expect(view.submissions).toEqual([{ prompt: "清晨山景", model: "default-image" }]);
    view.render();
    expect(view.field().props.value).toBe("");
  });

  it("模型可切换，Shift+Enter 和中文输入法确认都不发送", () => {
    const view = mount();
    view.input("山景");
    view.enter({ shiftKey: true });
    view.enter({ nativeEvent: { isComposing: true } });
    view.enter({ keyCode: 229 });
    view.field().props.onCompositionStart();
    view.enter();
    expect(view.submissions).toHaveLength(0);
    view.field().props.onCompositionEnd();
    view.elements().find(node => node.type === "select")!.props.onChange({ target: { value: "alternative" } });
    view.render();
    view.enter();
    expect(view.submissions).toEqual([{ prompt: "山景", model: "alternative" }]);
  });

  it("busy 和空白输入均不能发送", () => {
    const empty = mount();
    empty.input("  \n  ");
    empty.enter();
    empty.send().props.onClick();
    expect(empty.submissions).toHaveLength(0);
    const busy = mount({ busy: true });
    busy.input("山景");
    busy.enter();
    expect(busy.submissions).toHaveLength(0);
    expect(busy.field().props.disabled).toBe(true);
  });

  it("保留模型权益禁用原因，选中项失去权益后回退可用模型，无可用项时禁止提交", () => {
    const models = [
      { id: "default-image", label: "普通文生图", disabled: true, unavailableReason: "需升级套餐" },
      { id: "alternative", label: "另一个模型", disabled: false, unavailableReason: "" },
    ];
    const view = mount({}, undefined, models);
    view.input("山景");
    const select = () => view.elements().find(node => node.type === "select")!;
    expect(select().props.value).toBe("alternative");
    expect(select().props.children[0].props.disabled).toBe(true);
    expect(select().props.children[0].props.children).toEqual(["普通文生图", "（需升级套餐）"]);
    view.enter();
    expect(view.submissions).toEqual([{ prompt: "山景", model: "alternative" }]);
    models[1].disabled = true;
    view.input("湖泊");
    expect(select().props.disabled).toBe(true);
    expect(view.send().props.disabled).toBe(true);
    view.enter();
    expect(view.submissions).toHaveLength(1);
  });

  it("busy 期间禁用模型和发送并显示旋转图标，结束后允许再次提交", () => {
    const view = mount();
    view.input("山景");
    view.enter();
    view.props.busy = true;
    view.render();
    expect(view.tree().props["aria-busy"]).toBe(true);
    expect(view.elements().find(node => node.type === "select")!.props.disabled).toBe(true);
    const send = view.elements().find(node => node.props["aria-label"] === "正在生成")!;
    expect(send.props.disabled).toBe(true);
    expect(send.props.loading).toBe(true);
    send.props.onClick();
    expect(view.submissions).toHaveLength(1);
    view.props.busy = false;
    view.render();
    view.input("湖泊");
    view.enter();
    expect(view.submissions).toHaveLength(2);
  });

  it("按根层原点及实测高度夹取视口，窗口与画板变更仍更新位置", () => {
    const metrics = { panelWidth: 400, panelHeight: 240, originX: 80, originY: 60, viewportWidth: 800, viewportHeight: 600 };
    const view = mount({ anchor: { left: 900, top: 900, width: 400 } }, metrics);
    expect(view.tree().props.style.left).toBe(304);
    expect(view.tree().props.style.top).toBe(284);
    metrics.viewportWidth = 320;
    metrics.viewportHeight = 240;
    metrics.panelHeight = 208;
    view.props.anchor = { left: -100, top: -100, width: 500 };
    view.render();
    expect(view.tree().props.style.width).toBe(288);
    expect(view.tree().props.style.left).toBe(-64);
    expect(view.tree().props.style.top).toBe(-44);
    expect(view.tree().props.style.maxHeight).toBe(208);
  });

  it("根层隔离画布鼠标和快捷键事件，保留关闭入口", () => {
    const view = mount();
    const root = view.tree();
    expect(root.props.className).toBe("panel nodrag nopan nowheel");
    let stopped = 0;
    for (const name of [
      "onPointerDown", "onPointerUp", "onMouseDown", "onMouseUp", "onClick", "onDoubleClick",
      "onTouchStart", "onTouchMove", "onTouchEnd", "onWheel", "onKeyDown", "onKeyUp",
    ]) {
      root.props[name]({ stopPropagation() { stopped++; } });
    }
    expect(stopped).toBe(12);
    view.elements().find(node => node.type === "button" && node.props.title === "关闭")!.props.onClick();
    expect(view.closes()).toBe(1);
    view.field().props.onCompositionStart();
    view.enter({ key: "Escape" });
    expect(view.closes()).toBe(1);
    view.field().props.onCompositionEnd();
    view.enter({ key: "Escape" });
    expect(view.closes()).toBe(2);
  });
});
