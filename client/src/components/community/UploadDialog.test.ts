import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { File } from "node:buffer";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

type Element = { type: string; props: Record<string, any> };
const source = readFileSync(resolve(__dirname, "UploadDialog.tsx"), "utf8");
const output = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function image(type = "image/png", size = 10) {
  return new File([new Uint8Array(size)], "art.png", { type });
}

function mount(prefilledData?: Record<string, unknown>, fetcher = vi.fn(async (..._args: any[]) => new Response(null, { status: 201 })), theme = "light", onPublished = vi.fn()) {
  const slots: any[] = [];
  let cursor = 0;
  let dirty = false;
  const effects: Array<() => void> = [];
  const resizeCallbacks = new Set<() => void>();
  const portals: Array<{ child: Element; target: any }> = [];
  const fieldNodes: Record<string, { control: { focus: ReturnType<typeof vi.fn> }; querySelector: ReturnType<typeof vi.fn>; getBoundingClientRect: () => { top: number } }> = Object.fromEntries(["images", "title", "description", "tags", "disclaimer"].map((field, index) => {
    const control = { focus: vi.fn() };
    return [field, { control, querySelector: vi.fn(() => control), getBoundingClientRect: () => ({ top: 100 + index * 180 - scrollContent.scrollTop }) }];
  }));
  const scrollContent = {
    scrollTop: 0, scrollHeight: 1200, clientHeight: 400, children: [],
    getBoundingClientRect: () => ({ top: 100 }),
    querySelector: vi.fn((selector: string) => fieldNodes[selector.match(/data-upload-field="([^"]+)"/)?.[1] ?? ""]),
    scrollTo: vi.fn(({ top }: { top: number }) => { scrollContent.scrollTop = top; }),
    scrollBy: vi.fn(({ top }: { top: number }) => {
      scrollContent.scrollTop = Math.max(0, Math.min(scrollContent.scrollHeight - scrollContent.clientHeight, scrollContent.scrollTop + top));
    }),
  };
  const jsx = (type: string, props: Record<string, any>) => ({ type, props });
  const exported: Record<string, any> = {};
  runInNewContext(output, {
    exports: exported, File, Blob, FormData, fetch: fetcher,
    document: { body: { testPortalTarget: true } },
    ResizeObserver: class {
      constructor(private callback: () => void) { resizeCallbacks.add(callback); }
      observe() {}
      disconnect() { resizeCallbacks.delete(this.callback); }
    },
    URL: { createObjectURL: () => "blob:selected" },
    require: (id: string) => {
      if (id === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (id === "react-dom") return { createPortal: (child: Element, target: any) => {
        expect(target.testPortalTarget).toBe(true);
        portals.push({ child, target });
        return child;
      } };
      if (id === "react") return {
        useState: (initial: unknown) => {
          const index = cursor++;
          if (!(index in slots)) slots[index] = initial;
          return [slots[index], (next: any) => {
            slots[index] = typeof next === "function" ? next(slots[index]) : next;
            dirty = true;
          }];
        },
        useRef: (initial: unknown) => slots[cursor++] ??= { current: initial },
        useEffect: (effect: () => (() => void) | void, deps: unknown[]) => {
          const index = cursor++;
          const previous = slots[index];
          if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
            effects.push(() => {
              previous?.cleanup?.();
              slots[index] = { deps, cleanup: effect() };
            });
          }
        },
      };
      if (id === "@/contexts/ThemeContext") return { useTheme: () => ({ resolvedTheme: theme }) };
      if (id === "@/lib/community-client") return { communityAuthHeaders: () => ({ Authorization: "Bearer test" }) };
      if (id === "lucide-react") return { X: "X", Upload: "Upload", AlertCircle: "AlertCircle" };
      if (id === "@/shared/design-tags") return {
        TAG_CATEGORIES: { style: "风格" },
        DESIGN_TAGS: [{ id: "modern", category: "style", label: "现代", color: "#123456" }],
      };
      throw new Error(`未模拟的依赖：${id}`);
    },
  });
  const onOpenChange = vi.fn();
  const props = { open: true, onOpenChange, prefilledData, onPublished };
  let tree: Element | null = null;
  const render = () => {
    do {
      dirty = false;
      cursor = 0;
      tree = exported.default(props);
      const content = elements().find(node => node.props.id === "community-upload-content");
      if (content) content.props.ref.current = scrollContent;
      effects.splice(0).forEach(effect => effect());
    } while (dirty);
    return tree;
  };
  const elements = (root: any = tree): Element[] => {
    if (!root || typeof root !== "object") return [];
    if (Array.isArray(root)) return root.flatMap(child => elements(child ?? null));
    return [root, ...elements(root.props?.children ?? null)];
  };
  const text = (root: any = tree): string => {
    if (root == null || typeof root === "boolean") return "";
    if (Array.isArray(root)) return root.map(child => text(child ?? null)).join("");
    if (typeof root === "object") return text(root.props?.children ?? null);
    return String(root);
  };
  const send = () => elements().find(node => node.type === "button" && node.props.className === "type-body-strong")!;
  const checkboxes = () => elements().filter(node => node.type === "input" && node.props.type === "checkbox");
  const select = (file: File) => {
    elements().find(node => node.props.type === "file")!.props.onChange({ target: { files: [file] } });
    render();
  };
  const selectMany = (files: File[]) => {
    elements().find(node => node.props.type === "file")!.props.onChange({ target: { files } });
    render();
  };
  const fields = () => [
    elements().find(node => node.type === "input" && node.props.type === "text")!,
    ...elements().filter(node => node.type === "textarea"),
  ];
  const completeRequiredFields = () => {
    fields().forEach((node, index) => {
      if (!node.props.value) node.props.onChange({ target: { value: ["测试标题", "测试描述", "测试提示词"][index] } });
    });
    checkboxes().forEach(node => node.props.onChange({ target: { checked: true } }));
    render();
  };
  const scroll = (top: number) => {
    scrollContent.scrollTop = top;
    elements().find(node => node.props.id === "community-upload-content")!.props.onScroll();
    render();
  };
  const resize = () => { resizeCallbacks.forEach(callback => callback()); render(); };
  const submit = async () => { await send().props.onClick(); render(); };
  const settle = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
    render();
  };
  render();
  return { props, render, elements, text, send, checkboxes, fields, select, selectMany, completeRequiredFields, submit, settle, fetcher, onOpenChange, onPublished, scrollContent, scroll, resize, portals, fieldNodes };
}

describe("社区上传表单", () => {
  it("弹窗实际挂在 body，避免页面 transform 和侧栏限制可用宽度", () => {
    const view = mount();
    expect(view.portals.length).toBeGreaterThan(0);
    const portal = view.portals.at(-1)!;
    expect(portal.target.testPortalTarget).toBe(true);
    expect(portal.child.props.style.position).toBe("fixed");
    expect(portal.child.props.style.inset).toBe(0);
  });

  it.each([
    [0, "标题", ""], [1, "描述", ""],
    [0, "标题", " \t\n "], [1, "描述", " \t\n "],
  ])("第 %i 个文本必填项%s为空或纯空白时零 POST", async (index, label, value) => {
    const view = mount();
    view.select(image());
    view.completeRequiredFields();
    view.fields()[index as number].props.onChange({ target: { value } });
    view.render();
    expect(view.send().props.disabled).toBe(false);
    await view.submit();
    expect(view.fetcher).not.toHaveBeenCalled();
    const alert = view.elements().find(node => node.props.role === "alert")!;
    expect(view.text(alert)).toBe(`必填项未完成，请填写/勾选：填写${label}`);
  });

  it("五项必填前显示红星，提示词选填且作品声明不自动勾选", () => {
    const view = mount();
    const headings = view.elements().filter(node => ["label", "p"].includes(node.type) && node.props.className === "type-body-strong");
    expect(headings.map(node => view.text(node))).toEqual(["*上传图片", "*标题", "*描述", "提示词（选填）", "*设计标签", "作品声明（自愿选择）", "*免责声明"]);
    headings.filter(node => view.text(node).startsWith("*")).forEach(node => {
      const star = node.props.children[0];
      expect(view.text(star)).toBe("*");
      expect(star.props.style.color).toBe("#ef4444");
    });
    expect(view.fields().slice(0, 2).every(node => node.props.required && node.props["aria-required"] === "true")).toBe(true);
    expect(view.fields()[2].props.required).toBeUndefined();
    expect(view.fields()[2].props["aria-required"]).toBeUndefined();
    expect(view.checkboxes().every(node => node.props.checked === false)).toBe(true);
    expect(view.text()).toContain("未勾选不代表同意开源或授权他人商用");
  });

  it.each(["", " \t\n "])("提示词为 %j 时仍能提交且保存为空字符串", async value => {
    const view = mount();
    view.select(image());
    view.completeRequiredFields();
    view.fields()[2].props.onChange({ target: { value } });
    view.render();
    expect(view.elements().some(node => node.props.id === "community-upload-requirements")).toBe(false);
    await view.submit();
    expect(view.fetcher).toHaveBeenCalledTimes(1);
    expect((view.fetcher.mock.calls[0][1].body as FormData).get("prompt")).toBe("");
  });

  it("提交按表单顺序定位首个缺项，补齐后定位下一项并清除已填项高亮", async () => {
    const view = mount();
    view.scroll(800);
    await view.submit();
    expect(view.scrollContent.scrollTop).toBe(0);
    expect(view.fieldNodes.images.control.focus).toHaveBeenCalledWith({ preventScroll: true });
    view.select(image());
    await view.submit();
    expect(view.scrollContent.scrollTop).toBe(168);
    expect(view.fieldNodes.title.control.focus).toHaveBeenCalledWith({ preventScroll: true });
    view.fields()[0].props.onChange({ target: { value: "标题" } });
    view.render();
    expect(view.elements().find(node => node.props["data-upload-field"] === "title")!.props["data-upload-invalid"]).toBe(false);
    await view.submit();
    expect(view.fieldNodes.description.control.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(view.scrollContent.scrollTop).toBe(348);
    view.fields()[1].props.onChange({ target: { value: "描述" } });
    view.render();
    await view.submit();
    expect(view.fieldNodes.tags.control.focus).toHaveBeenCalledWith({ preventScroll: true });
    view.checkboxes()[0].props.onChange({ target: { checked: true } });
    view.render();
    await view.submit();
    expect(view.fieldNodes.disclaimer.control.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(view.fetcher).not.toHaveBeenCalled();
    expect(view.scrollContent.scrollTo).toHaveBeenLastCalledWith({ top: 708, behavior: "instant" });
  });

  it("缺项列表可点选定位，重复提交同一缺项仍重新定位，关闭重开清除校验态", async () => {
    const view = mount();
    view.elements().find(node => node.type === "button" && view.text(node) === "至少选择一个标签")!.props.onClick();
    view.render();
    expect(view.fieldNodes.tags.control.focus).toHaveBeenCalledTimes(1);
    await view.submit();
    view.scroll(800);
    await view.submit();
    expect(view.fieldNodes.images.control.focus).toHaveBeenCalledTimes(2);
    expect(view.scrollContent.scrollTop).toBe(0);
    view.props.open = false; view.render();
    view.props.open = true; view.render();
    expect(view.elements().some(node => node.props["data-upload-invalid"] === true)).toBe(false);
    expect(view.elements().some(node => node.props.role === "alert")).toBe(false);
  });

  it("文件输入支持一次多选，图片区复用创作历史风格的卡片网格与计数", () => {
    const view = mount();
    const input = view.elements().find(node => node.props.type === "file")!;
    expect(input.props.multiple).toBe(true);
    expect(input.props["data-upload-file-input"]).toBe(true);
    view.selectMany([image(), image("image/jpeg", 11), image("image/webp", 12)]);
    expect(view.elements().filter(node => "data-upload-image-card" in node.props)).toHaveLength(3);
    expect(view.elements().filter(node => "data-upload-image-badge" in node.props).map(node => view.text(node))).toEqual(["1", "2", "3"]);
    expect(view.text()).toContain("已选 3 / 6 张");
    expect(view.elements().some(node => "data-upload-image-toolbar" in node.props)).toBe(true);
    expect(view.elements().filter(node => view.text(node) === "更换")).toHaveLength(3);
  });

  it("一次选择超过 6 张只保留前 6 张并提示上限，继续添加按钮在满 6 张时消失", async () => {
    const view = mount();
    view.selectMany(Array.from({ length: 9 }, (_, i) => image("image/png", 10 + i)));
    expect(view.text()).toContain("一次最多上传 6 张图片，已添加前 6 张");
    expect(view.elements().filter(node => node.type === "img")).toHaveLength(6);
    expect(view.text()).toContain("已选 6 / 6 张");
    expect(view.elements().some(node => view.text(node) === "继续添加")).toBe(false);
    view.completeRequiredFields();
    await view.submit();
    const posts = view.fetcher.mock.calls.filter(([url]) => url === "/api/community/posts");
    expect(posts).toHaveLength(6);
  });

  it("全部图片发布成功后才回调 onPublished 并带上成功张数，下架通知据此终止流程", async () => {
    const published = vi.fn();
    const view = mount(undefined, undefined, "light", published);
    view.selectMany([image(), image("image/jpeg", 11), image("image/webp", 12)]);
    view.completeRequiredFields();
    await view.submit();
    expect(published).toHaveBeenCalledTimes(1);
    expect(published).toHaveBeenCalledWith(3);
    expect(view.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("批量中途失败时零回调，避免下架通知被「假发布成功」提前终止", async () => {
    let posts = 0;
    const fetcher = vi.fn(async (url: string) => {
      if (url !== "/api/community/posts") return new Response(image());
      return ++posts === 2 ? new Response('{"error":"存储配额不足"}', { status: 403 }) : new Response(null, { status: 201 });
    });
    const published = vi.fn();
    const view = mount({ imageUrls: ["first", "second"] }, fetcher, "light", published);
    await view.settle();
    view.completeRequiredFields();
    await view.submit();
    expect(view.text()).toContain("已成功上传 1 张，存储配额不足");
    expect(published).not.toHaveBeenCalled();
    expect(view.onOpenChange).not.toHaveBeenCalled();
    await view.submit();
    expect(published).toHaveBeenCalledTimes(1);
    expect(published).toHaveBeenCalledWith(2);
  });

  it("已有图片时继续添加会追加槽位而非覆盖，非法图片整批拒绝", () => {
    const view = mount();
    view.select(image("image/png", 10));
    view.selectMany([image("image/jpeg", 11), image("image/webp", 12)]);
    expect(view.elements().filter(node => node.type === "img")).toHaveLength(3);
    expect(view.text()).toContain("已选 3 / 6 张");
    view.selectMany([image("image/png", 13), image("image/gif", 14)]);
    expect(view.text()).toContain("仅支持 JPG、PNG、WEBP");
    expect(view.elements().filter(node => node.type === "img")).toHaveLength(3);
  });

  it("独立滚动内容、常驻轨道、固定头尾和有高度上限的提示区保留可用空间", async () => {
    const view = mount();
    const content = view.elements().find(node => node.props.id === "community-upload-content")!;
    expect(content.props.style.minHeight).toBe(0);
    expect(content.props.style.overflowY).toBe("scroll");
    const container = view.elements().find(node => Array.isArray(node.props.children) && node.props.children.includes(content))!;
    expect(container.props.style.minHeight).toBe(0);
    const track = view.elements().find(node => "data-upload-scroll-track" in node.props)!;
    expect(track.props.style.position).toBe("absolute");
    expect(track.props.style.width).toBe(8);
    expect(track.props.style.background).toBe("#e5e5e5");
    const scopedCss = view.text(view.elements().find(node => node.type === "style"));
    expect(scopedCss).toContain(".community-upload-content > * { flex-shrink: 0; }");
    expect(scopedCss).toContain(".community-upload-content::-webkit-scrollbar-track");
    const header = view.elements().find(node => node.props.children?.some?.((child: Element) => child?.type === "h2"))!;
    expect(header.props.style.flexShrink).toBe(0);
    const footer = view.elements().find(node => node.props.children?.some?.((child: Element) => child?.props && "data-upload-feedback" in child.props))!;
    expect(footer.props.style.flexShrink).toBe(0);
    await view.submit();
    const feedback = view.elements().find(node => "data-upload-feedback" in node.props)!;
    expect(feedback.props.style.maxHeight).toBe("min(100px, 14vh)");
    expect(feedback.props.style.overflowY).toBe("auto");
  });

  it("滚动提示、按钮和轨道随顶部、中段、底部及尺寸变化更新", () => {
    const view = mount();
    const hint = (label: string) => view.elements().find(node => node.type === "button" && view.text(node).includes(label));
    const thumb = () => view.elements().find(node => "data-upload-scroll-thumb" in node.props)!;
    expect(hint("向下滚动，继续填写")).toBeDefined();
    expect(hint("向上滚动")).toBeUndefined();
    expect(thumb().props.style.top).toBe("0%");
    hint("向下滚动")!.props.onClick();
    view.render();
    expect(view.scrollContent.scrollBy).toHaveBeenCalledWith({ top: 300, behavior: "auto" });
    expect(view.scrollContent.scrollTop).toBe(300);
    expect(hint("向上滚动")).toBeDefined();
    expect(hint("向下滚动")).toBeDefined();
    expect(parseFloat(thumb().props.style.top)).toBeGreaterThan(0);
    view.scroll(800);
    expect(hint("向下滚动")).toBeUndefined();
    expect(view.text()).toContain("已到底，请确认必填项后发布");
    hint("向上滚动")!.props.onClick();
    view.render();
    expect(view.scrollContent.scrollTop).toBe(500);
    expect(hint("向下滚动")).toBeDefined();
    view.scrollContent.scrollHeight = 400;
    view.scrollContent.scrollTop = 0;
    view.resize();
    expect(hint("向下滚动")).toBeUndefined();
    expect(hint("向上滚动")).toBeUndefined();
    expect(view.text()).not.toContain("已到底");
    expect(thumb().props.style.height).toBe("100%");
    expect(view.elements().some(node => "data-upload-scroll-track" in node.props)).toBe(true);
  });

  it("暗色主题的轨道、滑块、方向提示和原生滚动条适配暗色", () => {
    const view = mount(undefined, undefined, "dark");
    expect(view.elements().find(node => "data-upload-scroll-track" in node.props)!.props.style.background).toBe("#383838");
    expect(view.elements().find(node => "data-upload-scroll-thumb" in node.props)!.props.style.background).toBe("#a3a3a3");
    const down = view.elements().find(node => node.type === "button" && view.text(node).includes("向下滚动"))!;
    expect(down.props.style.color).toBe("#e5e5e5");
    expect(down.props.style.background).toBe("#2a2a2a");
    expect(view.text(view.elements().find(node => node.type === "style"))).toContain("scrollbar-color: #888 #333");
  });

  it("关闭重开时滚动位置与方向提示回到顶部", () => {
    const view = mount();
    view.scroll(800);
    view.props.open = false;
    view.render();
    view.props.open = true;
    view.render();
    expect(view.scrollContent.scrollTop).toBe(0);
    expect(view.text()).toContain("向下滚动，继续填写");
    expect(view.text()).not.toContain("向上滚动");
    expect(view.text()).not.toContain("已到底");
  });

  it("两个必填文本及选填提示词修剪后传入 POST，清除缺项提示", async () => {
    const view = mount();
    view.select(image());
    view.completeRequiredFields();
    view.fields().forEach((node, index) => node.props.onChange({ target: { value: `  内容${index}\n ` } }));
    view.render();
    expect(view.elements().some(node => node.props.id === "community-upload-requirements")).toBe(false);
    await view.submit();
    const body = view.fetcher.mock.calls[0][1].body as FormData;
    expect([body.get("title"), body.get("description"), body.get("prompt")]).toEqual(["内容0", "内容1", "内容2"]);
  });

  it("空表单的发布按钮可点击，固定页脚列出全部缺项，点击不发送请求", async () => {
    const view = mount();
    expect(view.send().props.disabled).toBe(false);
    expect(view.checkboxes().every(node => node.props.checked === false)).toBe(true);
    const requirements = view.elements().find(node => node.props.id === "community-upload-requirements")!;
    expect(view.text(requirements)).toContain("选择图片");
    expect(view.text(requirements)).toContain("至少选择一个标签");
    expect(view.text(requirements)).toContain("我已阅读并同意以上免责声明");
    for (const label of ["此作品为 AI 生成", "此作品为原创", "愿意开源/分享此作品", "允许他人商用此作品"]) {
      expect(view.text(requirements)).not.toContain(label);
    }
    await view.submit();
    expect(view.text(view.elements().find(node => node.props.role === "alert"))).toContain("必填项未完成，请填写/勾选");
    expect(view.fetcher).not.toHaveBeenCalled();
  });

  it.each([0, 5])("标签或免责声明第 %i 项勾选缺失阻止真实 POST", async index => {
    const view = mount();
    view.select(image());
    view.completeRequiredFields();
    view.checkboxes()[index].props.onChange({ target: { checked: false } });
    view.render();
    await view.submit();
    expect(view.fetcher).not.toHaveBeenCalled();
    expect(view.text()).toContain("必填项未完成，请填写/勾选");
    expect(view.send().props.disabled).toBe(false);
  });

  it.each([
    [false, false, false, false],
    [true, false, true, false],
    [false, true, false, true],
    [true, true, true, true],
  ])("作品声明自愿组合 %j / %j / %j / %j 不阻止发布且逐项真实传递", async (...values) => {
    const view = mount();
    view.select(image());
    view.completeRequiredFields();
    values.forEach((checked, index) => view.checkboxes()[index + 1].props.onChange({ target: { checked } }));
    view.render();
    expect(view.elements().some(node => node.props.id === "community-upload-requirements")).toBe(false);
    await view.submit();
    expect(view.fetcher).toHaveBeenCalledTimes(1);
    const body = view.fetcher.mock.calls[0][1].body as FormData;
    ["isAiGenerated", "isOriginal", "isOpenSource", "allowCommercialUse"].forEach((field, index) => {
      expect(body.get(field)).toBe(String(values[index]));
    });
    expect(body.get("disclaimerAccepted")).toBe("true");
    expect(view.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("条件齐全正常 POST，声明和标签真实传递，同步双击仅发一次", async () => {
    const pending = deferred<Response>();
    const fetcher = vi.fn(() => pending.promise);
    const view = mount(undefined, fetcher);
    view.select(image());
    view.completeRequiredFields();
    const click = view.send().props.onClick;
    const first = click();
    await click();
    view.render();
    expect(view.send().props.disabled).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/community/posts");
    expect(options.method).toBe("POST");
    const body = options.body as FormData;
    expect(body.get("tags")).toBe('["modern"]');
    for (const field of ["isAiGenerated", "isOriginal", "isOpenSource", "allowCommercialUse", "disclaimerAccepted"]) {
      expect(body.get(field)).toBe("true");
    }
    expect((body.get("image") as File).size).toBe(10);
    pending.resolve(new Response(null, { status: 201 }));
    await first;
    view.render();
    expect(view.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("批量预填保留可见槽位，所有图片完成前不能提前发布", async () => {
    const second = deferred<Response>();
    const fetcher = vi.fn(async (url: string) => url === "second" ? second.promise : url === "first" ? new Response(image()) : new Response(null, { status: 201 }));
    const view = mount({ imageUrls: ["first", "second"] }, fetcher);
    expect(view.elements().filter(node => node.type === "img").map(node => node.props.src)).toEqual(["first", "second"]);
    expect(view.text()).toContain("加载中");
    view.completeRequiredFields();
    await view.settle();
    await view.submit();
    expect(fetcher.mock.calls.filter(([url]) => url === "/api/community/posts")).toHaveLength(0);
    expect(view.text()).toContain("等待第 2 张图片加载完成");
    second.resolve(new Response(image("image/webp")));
    await view.settle();
    await view.submit();
    expect(fetcher.mock.calls.filter(([url]) => url === "/api/community/posts")).toHaveLength(2);
  });

  it.each([
    ["image/gif", 1, "仅支持 JPG、PNG、WEBP"],
    ["image/svg+xml", 1, "仅支持 JPG、PNG、WEBP"],
    ["image/png", 0, "图片不能为空"],
    ["image/jpeg", 10 * 1024 * 1024 + 1, "图片大小不能超过 10MB"],
  ])("手选和预填都拒绝 %s / %i 字节", async (type, size, message) => {
    const file = image(type, size);
    const manual = mount();
    expect(manual.elements().find(node => node.props.type === "file")!.props.accept).toBe("image/jpeg,image/png,image/webp");
    manual.select(file);
    expect(manual.text()).toContain(message);
    manual.completeRequiredFields();
    await manual.submit();
    expect(manual.fetcher).not.toHaveBeenCalled();
    const fetcher = vi.fn(async () => new Response(file));
    const prefilled = mount({ imageUrl: "invalid" }, fetcher);
    prefilled.completeRequiredFields();
    await prefilled.settle();
    expect(prefilled.text()).toContain(message);
    expect(prefilled.text()).toContain("加载失败，请点击更换");
    await prefilled.submit();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(["image/jpeg", "image/png", "image/webp"])("支持 %s 且允许恰好 10MB", async type => {
    const view = mount();
    view.select(image(type, 10 * 1024 * 1024));
    view.completeRequiredFields();
    await view.submit();
    expect(view.fetcher).toHaveBeenCalledTimes(1);
    expect(view.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("加载失败可更换对应槽位，不丢失其他批量图片", async () => {
    const fetcher = vi.fn(async (url: string) => url === "bad" ? new Response(null, { status: 500 }) : url === "good" ? new Response(image()) : new Response(null, { status: 201 }));
    const view = mount({ imageUrls: ["good", "bad"] }, fetcher);
    await view.settle();
    const replacements = view.elements().filter(node => node.type === "button" && view.text(node) === "更换");
    expect(replacements).toHaveLength(2);
    replacements[1].props.onClick();
    view.select(image("image/jpeg"));
    expect(view.elements().filter(node => node.type === "img").map(node => node.props.src)).toEqual(["good", "blob:selected"]);
    view.completeRequiredFields();
    await view.submit();
    expect(fetcher.mock.calls.filter(([url]) => url === "/api/community/posts")).toHaveLength(2);
  });

  it("更换期间旧预填响应不会覆盖新文件", async () => {
    const pending = deferred<Response>();
    const view = mount({ imageUrl: "old" }, vi.fn(() => pending.promise));
    view.elements().find(node => node.type === "button" && view.text(node) === "更换")!.props.onClick();
    view.select(image("image/webp", 7));
    pending.resolve(new Response(image("image/png", 20)));
    await view.settle();
    view.fetcher.mockResolvedValue(new Response(null, { status: 201 }));
    view.completeRequiredFields();
    await view.submit();
    const options = view.fetcher.mock.calls[1][1] as RequestInit;
    expect(((options.body as FormData).get("image") as File).size).toBe(7);
  });

  it("父级同值预填不重置输入，关闭重开清理旧文件并隔离旧异步", async () => {
    const pending = deferred<Response>();
    const view = mount({ imageUrl: "old", title: "初始" }, vi.fn(() => pending.promise));
    const title = () => view.elements().find(node => node.type === "input" && node.props.type === "text")!;
    const textareas = () => view.elements().filter(node => node.type === "textarea");
    title().props.onChange({ target: { value: "用户输入" } });
    textareas()[0].props.onChange({ target: { value: "创作描述" } });
    textareas()[1].props.onChange({ target: { value: "用户提示词" } });
    view.select(image());
    view.completeRequiredFields();
    view.props.prefilledData = { imageUrl: "old", title: "初始" };
    view.render();
    expect(title().props.value).toBe("用户输入");
    expect(textareas().map(node => node.props.value)).toEqual(["创作描述", "用户提示词"]);
    expect(view.checkboxes().every(node => node.props.checked === true)).toBe(true);
    view.props.open = false;
    view.render();
    view.props.prefilledData = undefined;
    view.props.open = true;
    view.render();
    pending.resolve(new Response(image()));
    await view.settle();
    expect(title().props.value).toBe("");
    expect(textareas().map(node => node.props.value)).toEqual(["", ""]);
    expect(view.checkboxes().every(node => node.props.checked === false)).toBe(true);
    expect(view.elements().filter(node => node.type === "img")).toHaveLength(0);
    await view.submit();
    expect(view.fetcher).toHaveBeenCalledTimes(1);
    expect(view.text()).toContain("选择图片");
  });

  it("同一来源关闭重开重新加载，上一轮异步不能使新槽位提前就绪", async () => {
    const old = deferred<Response>();
    const current = deferred<Response>();
    const fetcher = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const view = mount({ imageUrl: "same" }, fetcher);
    view.props.open = false;
    view.render();
    view.props.open = true;
    view.render();
    expect(view.checkboxes().every(node => node.props.checked === false)).toBe(true);
    view.completeRequiredFields();
    old.resolve(new Response(image()));
    await view.settle();
    await view.submit();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(view.text()).toContain("等待第 1 张图片加载完成");
    current.resolve(new Response(image()));
    await view.settle();
    fetcher.mockResolvedValue(new Response(null, { status: 201 }));
    await view.submit();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("上传时关闭重开，旧请求不关闭新表单且不继续发批量后续请求", async () => {
    const pending = deferred<Response>();
    const fetcher = vi.fn(async (url: string) => url === "/api/community/posts" ? pending.promise : new Response(image()));
    const view = mount({ imageUrls: ["first", "second"] }, fetcher);
    await view.settle();
    view.completeRequiredFields();
    const uploading = view.send().props.onClick();
    view.props.open = false;
    view.render();
    view.props.open = true;
    view.props.prefilledData = undefined;
    view.render();
    pending.resolve(new Response(null, { status: 201 }));
    await uploading;
    view.render();
    expect(fetcher.mock.calls.filter(([url]) => url === "/api/community/posts")).toHaveLength(1);
    expect(view.onOpenChange).not.toHaveBeenCalled();
    expect(view.send().props.disabled).toBe(false);
    expect(view.text()).toContain("选择图片");
  });

  it.each([
    ["关闭重开", 201],
    ["关闭重开", 500],
    ["更换图片来源", 201],
    ["更换图片来源", 500],
  ])("旧 POST 未完成时%s可开启新上传，旧 HTTP %i 的 finally 不释放新锁或清进度", async (mode, status) => {
    const oldPost = deferred<Response>();
    const newPost = deferred<Response>();
    let posts = 0;
    const fetcher = vi.fn(async (url: string) => {
      if (url !== "/api/community/posts") return new Response(image());
      posts++;
      if (posts === 1) return oldPost.promise;
      if (posts === 2) return newPost.promise;
      return new Response(null, { status: 201 });
    });
    const view = mount({ imageUrls: ["old-first", "old-second"] }, fetcher);
    await view.settle();
    view.completeRequiredFields();
    const oldUpload = view.send().props.onClick();
    view.render();
    expect(posts).toBe(1);
    if (mode === "关闭重开") {
      view.props.open = false;
      view.render();
    } else {
      view.props.prefilledData = { imageUrls: ["new-first", "new-second"] };
    }
    view.props.open = true;
    view.render();
    await view.settle();
    expect(view.send().props.disabled).toBe(false);
    expect(view.checkboxes().every(node => node.props.checked === false)).toBe(true);
    expect(view.text()).not.toContain("正在上传第");
    view.completeRequiredFields();
    const newClick = view.send().props.onClick;
    const newUpload = newClick();
    view.render();
    expect(posts).toBe(2);
    expect(view.send().props.disabled).toBe(true);
    expect(view.text()).toContain("正在上传第 1 / 2 张");
    oldPost.resolve(new Response(null, { status }));
    await oldUpload;
    view.render();
    expect(view.onOpenChange).not.toHaveBeenCalled();
    expect(view.send().props.disabled).toBe(true);
    expect(view.text()).toContain("正在上传第 1 / 2 张");
    expect(view.text()).not.toContain("已上传，重试时跳过");
    expect(view.elements().some(node => node.props.role === "alert")).toBe(false);
    await newClick();
    expect(posts).toBe(2);
    newPost.resolve(new Response(null, { status: 201 }));
    await newUpload;
    view.render();
    expect(posts).toBe(3);
    expect(view.send().props.disabled).toBe(false);
    expect(view.text()).not.toContain("正在上传第");
    expect(view.onOpenChange.mock.calls).toEqual([[false]]);
  });

  it("新会话失败的 finally 可释放自身锁，旧 POST 仍未完成时也能重试", async () => {
    const oldPost = deferred<Response>();
    let posts = 0;
    const fetcher = vi.fn(async (url: string) => {
      if (url !== "/api/community/posts") return new Response(image());
      if (++posts === 1) return oldPost.promise;
      return new Response(null, { status: posts === 2 ? 500 : 201 });
    });
    const view = mount({ imageUrl: "old" }, fetcher);
    await view.settle();
    view.completeRequiredFields();
    const oldUpload = view.send().props.onClick();
    view.props.prefilledData = { imageUrl: "new" };
    view.render();
    await view.settle();
    view.completeRequiredFields();
    await view.submit();
    expect(posts).toBe(2);
    expect(view.send().props.disabled).toBe(false);
    expect(view.text()).toContain("HTTP 500");
    await view.submit();
    expect(posts).toBe(3);
    expect(view.onOpenChange.mock.calls).toEqual([[false]]);
    oldPost.resolve(new Response(null, { status: 201 }));
    await oldUpload;
    expect(view.onOpenChange).toHaveBeenCalledTimes(1);
  });

  it("图片来源变化清空声明、标签与描述，并应用新会话预填标题和提示词", async () => {
    const view = mount({ imageUrl: "old", title: "旧标题", prompt: "旧提示词" }, vi.fn(async () => new Response(image())));
    view.completeRequiredFields();
    view.elements().find(node => node.type === "textarea")!.props.onChange({ target: { value: "旧描述" } });
    view.props.prefilledData = { imageUrls: ["new"], title: "新标题", prompts: ["新提示词"] };
    view.render();
    await view.settle();
    expect(view.checkboxes().every(node => node.props.checked === false)).toBe(true);
    expect(view.elements().find(node => node.props.type === "text")!.props.value).toBe("新标题");
    expect(view.elements().filter(node => node.type === "textarea").map(node => node.props.value)).toEqual(["", "新提示词"]);
    expect(view.text()).toContain("至少选择一个标签");
  });

  it("批量部分成功后保留成功数量和后端真实错误，重试只上传失败槽位", async () => {
    let posts = 0;
    const fetcher = vi.fn(async (url: string) => {
      if (url !== "/api/community/posts") return new Response(image());
      return ++posts === 2 ? new Response('{"error":"存储配额不足"}', { status: 403 }) : new Response(null, { status: 201 });
    });
    const view = mount({ imageUrls: ["first", "second"] }, fetcher);
    await view.settle();
    view.completeRequiredFields();
    await view.submit();
    expect(view.text()).toContain("已成功上传 1 张，存储配额不足");
    expect(view.text()).toContain("已上传，重试时跳过");
    expect(view.elements().filter(node => node.type === "img").map(node => node.props.src)).toEqual(["first", "second"]);
    expect(view.elements().some(node => node.props.id === "community-upload-requirements")).toBe(false);
    expect(view.onOpenChange).not.toHaveBeenCalled();
    await view.submit();
    const requests = fetcher.mock.calls.filter(([url]) => url === "/api/community/posts") as unknown as [string, RequestInit][];
    expect(requests).toHaveLength(3);
    const names = requests.map(([, options]) => ((options.body as FormData).get("image") as File).name);
    expect(names[0]).not.toBe(names[1]);
    expect(names[2]).toBe(names[1]);
    expect(view.onOpenChange.mock.calls).toEqual([[false]]);
  });

  it.each([0, 1])("部分成功后更换第 %i 个槽位，仅清除该槽位成功状态", async index => {
    let posts = 0;
    const fetcher = vi.fn(async (url: string) => {
      if (url !== "/api/community/posts") return new Response(image());
      return new Response(null, { status: ++posts === 2 ? 500 : 201 });
    });
    const view = mount({ imageUrls: ["first", "second"] }, fetcher);
    await view.settle();
    view.completeRequiredFields();
    await view.submit();
    const replacements = view.elements().filter(node => node.type === "button" && view.text(node) === "更换");
    replacements[index].props.onClick();
    view.select(image("image/webp", 7));
    expect(view.elements().filter(node => node.type === "img").map(node => node.props.src)).toEqual(index === 0 ? ["blob:selected", "second"] : ["first", "blob:selected"]);
    expect(view.text().includes("已上传，重试时跳过")).toBe(index === 1);
    expect(view.elements().some(node => node.props.id === "community-upload-requirements")).toBe(false);
    await view.submit();
    const requests = fetcher.mock.calls.filter(([url]) => url === "/api/community/posts") as unknown as [string, RequestInit][];
    const retryFiles = requests.slice(2).map(([, options]) => (options.body as FormData).get("image") as File);
    expect(retryFiles.map(file => file.size)).toEqual(index === 0 ? [7, 10] : [7]);
    expect(view.onOpenChange.mock.calls).toEqual([[false]]);
  });

  it.each([
    [403, '{"error":"当前账号社区状态已被停用"}', "当前账号社区状态已被停用"],
    [403, '{"error":"需要艺术家权限，请联系支持"}', "需要艺术家权限，请联系支持"],
    [500, '{"error":"存储服务暂不可用"}', "存储服务暂不可用"],
    [502, "<html>Bad Gateway</html>", "HTTP 502"],
  ])("保留 HTTP %i 后端错误，非 JSON 错误可读", async (status, body, message) => {
    const view = mount(undefined, vi.fn(async () => new Response(body, { status })));
    view.select(image());
    view.completeRequiredFields();
    await view.submit();
    expect(view.text()).toContain(message);
    expect(view.text()).not.toContain("您暂无上传权限，需要先获得艺术家认证");
    expect(view.onOpenChange).not.toHaveBeenCalled();
    expect(view.send().props.disabled).toBe(false);
  });
});
