import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";

type Element = { type: string; props: Record<string, any> };
type User = { id: string; role?: string } | null;

function deferred() {
  let resolve!: (value: any) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<any>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const response = (data: unknown, status = 200) => ({
  ok: status >= 200 && status < 300, status, json: async () => data,
});
const artist = { isArtist: true, isSuperAdmin: false, emergencySwitch: false };

function mount(initialUser: User = { id: "artist-a" }, search = "", posts: any[] = []) {
  const slots: any[] = [];
  let cursor = 0;
  let user = initialUser;
  let tree: Element;
  let writes = 0;
  let postRequests = 0;
  let holdPosts = false;
  const heldPosts: Array<ReturnType<typeof deferred>> = [];
  const pendingEffects: Array<() => void> = [];
  const intervals = new Map<number, () => void>();
  const listeners = new Map<string, () => void>();
  const requests: Array<ReturnType<typeof deferred> & { userId?: string; options: any }> = [];
  const location = { pathname: "/community", search, hash: "#works" };
  const replaced: string[] = [];
  const equalDeps = (a: unknown[] | undefined, b: unknown[]) => a?.length === b.length && a.every((item, i) => Object.is(item, b[i]));
  const jsx = (type: any, props: Record<string, any>) => typeof type === "function" ? type(props) : ({ type, props });
  const sameStyleCalls: any[] = [];
  const exported: Record<string, any> = {};
  const source = readFileSync(resolve(__dirname, "CommunityPage.tsx"), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  runInNewContext(output, {
    exports: exported, URLSearchParams, console,
    window: {
      location,
      history: { replaceState: (_state: unknown, _title: string, path: string) => {
        replaced.push(path);
        location.search = path.includes("?") ? `?${path.split("?")[1].split("#")[0]}` : "";
      } },
      setInterval: (callback: () => void) => { const id = intervals.size + 1; intervals.set(id, callback); return id; },
      clearInterval: (id: number) => intervals.delete(id),
      addEventListener: (name: string, callback: () => void) => listeners.set(name, callback),
      removeEventListener: (name: string) => listeners.delete(name),
    },
    fetch: (url: string, options: any) => {
      if (url === "/api/community/posts") {
        postRequests++;
        if (holdPosts) { const request = deferred(); heldPosts.push(request); return request.promise; }
        return Promise.resolve(response(posts));
      }
      if (url !== "/api/community/settings") throw new Error(`未模拟的请求：${url}`);
      const request = { ...deferred(), userId: user?.id, options };
      requests.push(request);
      return request.promise;
    },
    require: function requireDependency(id: string): any {
      if (id === "@/components/ui/BackToTopButton") return { default: "BackToTopButton", scrollPageToTop: () => {} };
      if (id === "@/components/community/CommunityPostCard") {
        const cardExports: Record<string, any> = {};
        const cardSource = readFileSync(resolve(__dirname, "../components/community/CommunityPostCard.tsx"), "utf8");
        const cardOutput = ts.transpileModule(cardSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
        runInNewContext(cardOutput, { exports: cardExports, require: requireDependency });
        return cardExports;
      }
      if (id === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (id === "react") return {
        useState: (initial: unknown) => {
          const index = cursor++;
          if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
          return [slots[index], (next: any) => { writes++; slots[index] = typeof next === "function" ? next(slots[index]) : next; }];
        },
        useRef: (initial: unknown) => slots[cursor++] ??= { current: initial },
        useMemo: (factory: () => unknown, deps: unknown[]) => {
          const index = cursor++;
          if (!equalDeps(slots[index]?.deps, deps)) slots[index] = { value: factory(), deps };
          return slots[index].value;
        },
        useEffect: (effect: () => void | (() => void), deps: unknown[]) => {
          const index = cursor++;
          const old = slots[index];
          if (equalDeps(old?.deps, deps)) return;
          pendingEffects.push(() => { old?.cleanup?.(); slots[index] = { deps, cleanup: effect() }; });
        },
      };
      if (id === "@/contexts/AuthContext") return { useAuth: () => ({ user }) };
      if (id === "@/contexts/ThemeContext") return { useTheme: () => ({ resolvedTheme: "light" }) };
      if (id === "@/lib/community-client") return { communityAuthHeaders: () => ({ Authorization: `Bearer ${user?.id ?? "guest"}` }), readCommunityToken: () => user?.id ?? "" };
      if (id === "sonner") return { toast: { error: () => {} } };
      if (id === "lucide-react") return Object.fromEntries(["Users", "Upload", "Heart", "MessageCircle", "Star", "AlertCircle"].map(name => [name, name]));
      if (id === "@/lib/workspace-data") return { BG_GLOW: "" };
      if (id === "wouter") return { useLocation: () => ["/community", () => {}] };
      if (id === "@/components/community/UploadDialog") return { default: "UploadDialog" };
      if (id === "@/components/community/PostDetailModal") return { default: "PostDetailModal" };
      if (id === "@/components/community/CommunityBadges") return { default: "CommunityBadges", CommunityPromotionBadge: "CommunityPromotionBadge" };
      if (id === "@/components/community/community-card-layout") return { COMMUNITY_CARD_ROWS: { titleHeight: 20, descriptionHeight: 18, badgeRowHeight: 18, actionsHeight: 24, authorHeight: 20, buttonHeight: 44 } };
      if (id === "@/lib/inspiration-same-style") return { applyInspirationSameStyle: async (...args: any[]) => { sameStyleCalls.push(args); } };
      throw new Error(`未模拟的依赖：${id}`);
    },
  });
  const render = () => {
    cursor = 0;
    tree = exported.default();
    pendingEffects.splice(0).forEach(effect => effect());
  };
  const visitElements = (root: any): Element[] => {
    if (!root || typeof root !== "object") return [];
    if (Array.isArray(root)) return root.flatMap(child => visitElements(child));
    return [root, ...visitElements(root.props?.children)];
  };
  const elements = (root: any = tree): Element[] => visitElements(root);
  const button = () => elements().find(node => node.type === "button" && elements(node).some(child => child.type === "Upload"));
  const dialog = () => elements().find(node => node.type === "UploadDialog")!;
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    render();
  };
  render();
  return {
    requests, replaced, location, render, flush, button, dialog, elements, heldPosts, sameStyleCalls,
    holdLists: () => { holdPosts = true; },
    click: () => button()!.props.onClick(),
    text: () => elements().flatMap(node => typeof node.props.children === "string" ? [node.props.children] : []).join(" "),
    switchUser: (next: User) => { user = next; render(); },
    refresh: () => intervals.forEach(callback => callback()),
    focus: () => listeners.get("focus")?.(),
    close: () => { dialog().props.onOpenChange(false); render(); },
    unmount: () => slots.forEach(slot => slot?.cleanup?.()),
    writes: () => writes,
    postRequests: () => postRequests,
  };
}

describe("社区卡片紧凑布局", () => {
  it("真实共享卡片把复刻交回页面原共享命令并保留作品社区名称", async () => {
    const view = mount(null, "", [{ id: "p", title: "复刻作品", imageUrl: "data:image/png;base64,test", username: "创作者" }]);
    await view.flush();
    expect(view.text()).toContain("作品社区");
    const apply = view.elements().find(node => node.type === "button" && node.props.children === "一键复刻")!;
    await apply.props.onClick({ stopPropagation() {} });
    expect(view.sameStyleCalls).toHaveLength(1);
    expect(view.sameStyleCalls[0][0]).toEqual({ title: "复刻作品", imageUrl: "data:image/png;base64,test" });
    expect(typeof view.sameStyleCalls[0][1]).toBe("function");
    view.unmount();
  });
  it.each([undefined, "", "   "])("空标题/描述 %s 不产生占位节点，推广信息透传到图片角标", async value => {
    const view = mount(null, "", [{ id: "p", title: value, description: value, siteRecommended: true }]);
    await view.flush();
    expect(view.elements().filter(node => node.props["data-artx-community-title"] !== undefined || node.props["data-artx-community-description"] !== undefined)).toHaveLength(0);
    const badge = view.elements().find(node => node.type === "CommunityPromotionBadge");
    expect(badge?.props.post.siteRecommended).toBe(true);
    view.unmount();
  });
  it("不同标题/描述组合共用纵向伸展卡片，作者和复刻按钮固定在底部操作区", async () => {
    const variants = [
      { id: "empty" },
      { id: "title", title: "只有标题" },
      { id: "description", description: "只有描述" },
      { id: "both", title: "作品标题", description: "创作描述" },
      { id: "spaces", title: "   ", description: "   " },
    ];
    const view = mount(null, "", variants);
    await view.flush();
    const cards = view.elements().filter(node => node.props["data-artx-community-card"] !== undefined);
    expect(cards).toHaveLength(variants.length);
    for (const card of cards) {
      expect(card.props.style).toMatchObject({ display: "flex", flexDirection: "column" });
      const content = view.elements(card).find(node => node.props["data-artx-community-card-content"] !== undefined)!;
      expect(content.props.style).toMatchObject({ display: "flex", flexDirection: "column", flex: 1 });
      const footer = view.elements(content).find(node => node.props["data-artx-community-card-footer"] !== undefined)!;
      expect(footer.props.style).toMatchObject({ marginTop: "auto", flexShrink: 0 });
      const button = view.elements(footer).find(node => node.type === "button")!;
      expect(button.props.children).toBe("一键复刻");
      expect(content.props.children.filter(Boolean).at(-1)).toBe(footer);
      expect(footer.props.children.filter(Boolean).at(-1)).toBe(button);
      expect(button.props.style.minHeight).toBe(44);
    }
    view.unmount();
  });
  it("有标题/描述时仍展示真实内容", async () => {
    const view = mount(null, "", [{ id: "p", title: "作品标题", description: "创作描述" }]);
    await view.flush();
    expect(view.elements().filter(node => node.props["data-artx-community-title"] !== undefined)).toHaveLength(1);
    expect(view.elements().filter(node => node.props["data-artx-community-description"] !== undefined)).toHaveLength(1);
    expect(view.text()).toContain("作品标题");
    expect(view.text()).toContain("创作描述");
    view.unmount();
  });
});

describe("社区上传入口实时权限检查", () => {
  it("初次 settings 延迟期间点击仍重新读取，以本次结果放行且旧轮询不能覆盖", async () => {
    const view = mount();
    await view.flush();
    const click = view.click();
    view.render();
    expect(view.requests).toHaveLength(2);
    expect(view.button()!.props.disabled).toBe(true);
    expect(view.text()).not.toContain("未获邀");
    view.requests[1].resolve(response(artist));
    await click;
    view.render();
    expect(view.dialog().props.open).toBe(true);
    view.requests[0].resolve(response({ ...artist, emergencySwitch: true }));
    await view.flush();
    expect(view.text()).not.toContain("维护中");
    expect(view.dialog().props.open).toBe(true);
    expect(view.requests[1].options.cache).toBe("no-store");
  });

  it("500 与网络失败仅报权限读取失败，可重新点击并成功，不使用缓存角色放行", async () => {
    const view = mount({ id: "admin-a", role: "super_admin" });
    view.requests[0].resolve(response(artist, 500));
    await view.flush();
    const first = view.click();
    view.requests[1].resolve(response({}, 500));
    await first;
    view.render();
    expect(view.dialog().props.open).toBe(false);
    expect(view.text()).toContain("上传权限读取失败，请重试");
    expect(view.text()).not.toContain("未获邀");
    const second = view.click();
    view.requests[2].reject(new Error("网络断开"));
    await second;
    view.render();
    expect(view.text()).toContain("上传权限读取失败，请重试");
    const retry = view.click();
    view.requests[3].resolve(response(artist));
    await retry;
    view.render();
    expect(view.dialog().props.open).toBe(true);
    expect(view.text()).not.toContain("读取失败");
  });

  it.each([
    ["普通账号", { ...artist, isArtist: false }, "未获邀"],
    ["被冻结的超管", { ...artist, isArtist: false, isSuperAdmin: true }, "被冻结/停用"],
    ["应急关闭", { ...artist, emergencySwitch: true }, "维护中"],
  ])("%s 不打开上传弹窗", async (_name, settings, message) => {
    const view = mount();
    await view.flush();
    const click = view.click();
    view.requests[1].resolve(response(settings));
    await click;
    view.render();
    expect(view.dialog().props.open).toBe(false);
    expect(view.text()).toContain(message);
  });

  it("服务端 401 单独显示请先登录", async () => {
    const view = mount();
    await view.flush();
    const click = view.click();
    view.requests[1].resolve(response({}, 401));
    await click;
    view.render();
    expect(view.text()).toContain("请先登录");
    expect(view.text()).not.toContain("未获邀");
    expect(view.dialog().props.open).toBe(false);
  });

  it("重复点击、轮询和 focus 不打断本次检查，已打开时不重复请求，关闭后可重开并刷新列表", async () => {
    const view = mount();
    await view.flush();
    const first = view.click();
    await view.click();
    view.refresh();
    view.focus();
    expect(view.requests).toHaveLength(2);
    view.requests[1].resolve(response(artist));
    await first;
    view.render();
    await view.click();
    expect(view.requests).toHaveLength(2);
    const before = view.postRequests();
    view.close();
    expect(view.postRequests()).toBe(before + 1);
    const retry = view.click();
    expect(view.requests).toHaveLength(3);
    view.requests[2].resolve(response(artist));
    await retry;
    view.render();
    expect(view.dialog().props.open).toBe(true);
  });

  it("上传完成触发的旧列表延迟返回，换号后不能覆盖新账号作品", async () => {
    const view = mount({ id: "artist-a" }, "", [{ id: "old-post", title: "旧账号作品" }]);
    await view.flush();
    expect(view.text()).toContain("旧账号作品");
    const click = view.click();
    view.requests[1].resolve(response(artist));
    await click;
    view.render();
    expect(view.dialog().props.open).toBe(true);
    view.holdLists();
    view.close();
    expect(view.heldPosts).toHaveLength(1);
    view.switchUser({ id: "viewer-b" });
    expect(view.heldPosts).toHaveLength(2);
    view.heldPosts[1].resolve(response([{ id: "new-post", title: "新账号作品" }]));
    await view.flush();
    expect(view.text()).toContain("新账号作品");
    expect(view.text()).not.toContain("旧账号作品");
    view.heldPosts[0].resolve(response([{ id: "old-post", title: "旧账号作品" }]));
    await view.flush();
    expect(view.text()).toContain("新账号作品");
    expect(view.text()).not.toContain("旧账号作品");
    expect(view.dialog().props.open).toBe(false);
    view.unmount();
  });

  it("换号后旧成功/失败响应均不能开窗、改权限或解除新账号的检查锁", async () => {
    const view = mount();
    await view.flush();
    const oldClick = view.click();
    view.switchUser({ id: "viewer-b" });
    await view.flush();
    const newClick = view.click();
    expect(view.requests[3].userId).toBe("viewer-b");
    expect(view.requests[3].options.headers.Authorization).toBe("Bearer viewer-b");
    view.requests[1].resolve(response(artist));
    view.requests[0].resolve(response({ ...artist, emergencySwitch: true }));
    await oldClick;
    await view.flush();
    expect(view.dialog().props.open).toBe(false);
    expect(view.button()!.props.disabled).toBe(true);
    await view.click();
    expect(view.requests).toHaveLength(4);
    view.requests[3].resolve(response({ ...artist, isArtist: false }));
    await newClick;
    view.requests[2].reject(new Error("旧后台请求失败"));
    await view.flush();
    expect(view.text()).toContain("未获邀");
    expect(view.text()).not.toContain("读取失败");
    expect(view.dialog().props.open).toBe(false);
  });

  it("账号 A→B→A 后最早的 A 响应仍失效，旧错误不覆盖当前状态", async () => {
    const view = mount();
    await view.flush();
    const oldClick = view.click();
    view.switchUser({ id: "viewer-b" });
    await view.flush();
    view.switchUser({ id: "artist-a" });
    await view.flush();
    view.requests[1].resolve(response(artist));
    await oldClick;
    view.render();
    expect(view.dialog().props.open).toBe(false);
    const click = view.click();
    view.requests[4].resolve(response(artist));
    await click;
    view.requests[0].reject(new Error("旧账号请求失败"));
    await view.flush();
    expect(view.dialog().props.open).toBe(true);
    expect(view.text()).not.toContain("读取失败");
  });

  it("损坏的成功响应不当作非艺术家或授权，仍允许重试", async () => {
    const view = mount();
    await view.flush();
    const click = view.click();
    view.requests[1].resolve(response({ isSuperAdmin: true, emergencySwitch: false }));
    await click;
    view.render();
    expect(view.dialog().props.open).toBe(false);
    expect(view.text()).toContain("上传权限读取失败，请重试");
    expect(view.text()).not.toContain("未获邀");
    expect(view.button()!.props.disabled).toBe(false);
  });

  it("卸载后在途请求不再写入状态", async () => {
    const view = mount();
    await view.flush();
    const click = view.click();
    view.unmount();
    const writes = view.writes();
    view.requests[0].resolve(response({ ...artist, emergencySwitch: true }));
    view.requests[1].reject(new Error("网络失败"));
    await click;
    expect(view.writes()).toBe(writes);
  });

  it("URL upload=true 等待 user 恢复后走同一权限检查，并保留其他查询及 hash", async () => {
    const view = mount(null, "?upload=true&tag=design");
    await view.flush();
    expect(view.replaced).toEqual([]);
    expect(view.dialog().props.open).toBe(false);
    expect(view.text()).toContain("请先登录");
    view.switchUser({ id: "artist-a" });
    await view.flush();
    expect(view.replaced).toEqual(["/community?tag=design#works"]);
    expect(view.requests).toHaveLength(3);
    expect(view.dialog().props.open).toBe(false);
    view.requests[2].resolve(response(artist));
    await view.flush();
    expect(view.dialog().props.open).toBe(true);
  });

  it("URL 入口同样拒绝非艺术家，不会被初始默认值直接打开", async () => {
    const view = mount({ id: "viewer-a" }, "?upload=true");
    await view.flush();
    expect(view.dialog().props.open).toBe(false);
    view.requests[1].resolve(response({ ...artist, isArtist: false }));
    await view.flush();
    expect(view.text()).toContain("未获邀");
    expect(view.dialog().props.open).toBe(false);
  });
});
