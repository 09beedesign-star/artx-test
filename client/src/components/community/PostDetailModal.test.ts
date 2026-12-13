import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
let browser: Browser;
let bundle: string;

beforeAll(async () => {
  const result = await build({
    absWorkingDir: root,
    stdin: {
      contents: `
        import React, { useState } from "react";
        import { createRoot } from "react-dom/client";
        import PostDetailModal from "./client/src/components/community/PostDetailModal";
        function App() {
          const [open, setOpen] = useState(false);
          const [post, setPost] = useState(window.testPost);
          const [mounted, setMounted] = useState(true);
          const [, setTokenRevision] = useState(0);
          window.changePost = id => setPost(id ? { ...window.testPost, id } : null);
          window.closeModal = () => setOpen(false);
          window.unmountModal = () => setMounted(false);
          window.changeToken = token => {
            localStorage.setItem("artx-auth-session", JSON.stringify({ token }));
            setTokenRevision(revision => revision + 1);
          };
          const callbackPostId = post?.id;
          return React.createElement(React.Fragment, null,
            React.createElement("button", { id: "open-detail", onClick: () => setOpen(true) }, "查看作品"),
            mounted && React.createElement(PostDetailModal, {
              post, open, onOpenChange: setOpen, isDark: false, mode: window.testMode,
              onCommentAdded: postId => {
                window.commentAdded.push(postId);
                window.commentCallbacks.push({ callbackPostId, postId });
              },
              onCopyPrompt: prompt => window.copied.push(prompt),
              onApplySameStyle: post => window.applied.push(post.id),
            })
          );
        }
        createRoot(document.getElementById("app")).render(React.createElement(App));
      `,
      resolveDir: root,
      loader: "tsx",
    },
    bundle: true,
    jsx: "automatic",
    write: false,
    format: "iife",
    alias: { "@": `${root}client/src` },
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{
      name: "详情测试登录态",
      setup(builder) {
        builder.onResolve({ filter: /^@\/contexts\/AuthContext$/ }, () => ({ path: "test-auth", namespace: "test" }));
        builder.onLoad({ filter: /.*/, namespace: "test" }, () => ({ contents: `
          import { useState } from "react";
          export const useAuth = () => {
            const [user, setUser] = useState({ id: "reader" });
            window.changeUser = id => setUser(id ? { id } : null);
            return { user };
          };
        `, resolveDir: root }));
      },
    }],
  });
  bundle = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true });
}, 30000);

afterAll(async () => { await browser?.close(); });

interface MountOptions {
  mode?: "comments";
  deferGet?: boolean;
  deferPost?: boolean;
  deferPostBody?: boolean;
}

async function mount(width = 1280, height = 800, imageWidth = 1600, imageHeight = 900, options: MountOptions = {}) {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(3000);
  page.on("pageerror", error => { console.error("详情测试页面错误", error.message); });
  const html = '<style>:root{--space-xs:4px;--space-sm:8px;--space-md:16px;--space-lg:24px;--radius-lg:12px;--radius-xl:16px}*{box-sizing:border-box}body{margin:0;font:14px sans-serif}</style><div style="transform:translate(20px,20px);overflow:hidden;width:260px;height:160px"><div id="app"></div></div>';
  await page.route("**/*", route => route.request().url() === "http://127.0.0.1/post-detail-test"
    ? route.fulfill({ contentType: "text/html", body: html })
    : route.abort("blockedbyclient"));
  await page.goto("http://127.0.0.1/post-detail-test");
  await page.evaluate(({ imageWidth, imageHeight, options }) => {
    const state = window as any;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${imageWidth}" height="${imageHeight}"><rect width="100%" height="100%" fill="#5471ff"/><rect x="1" y="1" width="${imageWidth - 2}" height="${imageHeight - 2}" fill="none" stroke="#ff5353" stroke-width="2"/></svg>`;
    state.testPost = {
      id: "post-1", userId: "author", username: "创作者", title: "完整作品", description: "完整描述",
      imageUrl: `data:image/svg+xml,${encodeURIComponent(svg)}`, prompt: "测试提示词",
      creativeProcess: "第一步\n第二步", tags: ["minimalist", "自定义标签"],
      createdAt: "2026-12-03T00:00:00.000Z", siteRecommended: true,
      isOriginal: true, likes: 0, commentsCount: 1, favoritesCount: 0, viewsCount: 0,
    };
    state.testMode = options.mode;
    state.copied = []; state.applied = []; state.requests = []; state.commentAdded = []; state.commentCallbacks = [];
    state.pending = []; state.deferGet = options.deferGet; state.deferPost = options.deferPost; state.deferPostBody = options.deferPostBody;
    localStorage.setItem("artx-auth-session", JSON.stringify({ token: "reader-token" }));
    window.fetch = async (url, init) => {
      if (!/^\/api\/community\/posts\/[^/]+\/comments$/.test(String(url))) throw new Error("禁止未隔离请求");
      const method = init?.method || "GET";
      state.requests.push({ url, method, body: init?.body });
      const postId = String(url).split("/")[4];
      const data = method === "POST"
        ? { id: `new-comment-${postId}`, postId, username: "读者", content: JSON.parse(String(init?.body)).content, createdAt: "2026-12-03T00:00:00.000Z" }
        : [{ id: `old-comment-${postId}`, postId, username: "已有读者", content: `已有评论${postId === "post-1" ? "" : postId}`, createdAt: "2026-12-03T00:00:00.000Z" }];
      const respond = () => {
        const response = new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
        if (method === "POST" && state.deferPostBody) {
          response.json = () => new Promise(resolve => state.pending.push({ method: "POST_BODY", postId, resolve: () => resolve(data) }));
        }
        return response;
      };
      if (method === "POST" ? state.deferPost : state.deferGet) {
        return new Promise<Response>(resolve => state.pending.push({ method, postId, resolve: () => resolve(respond()) }));
      }
      return respond();
    };
  }, { imageWidth, imageHeight, options });
  await page.addScriptTag({ content: bundle });
  await page.locator("#open-detail").click();
  await page.getByRole("dialog").waitFor();
  if (!options.mode) await page.locator(".community-post-detail-image img").evaluate(async (image: HTMLImageElement) => { await image.decode(); });
  return page;
}

async function imageMetrics(page: Page) {
  return page.locator(".community-post-detail-image img").evaluate((image: HTMLImageElement) => {
    const rect = image.getBoundingClientRect();
    const frame = image.parentElement!.getBoundingClientRect();
    const dialog = document.querySelector('[role="dialog"]')!.getBoundingClientRect();
    return {
      fit: getComputedStyle(image).objectFit,
      naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight,
      image: { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
      frame: { width: frame.width, height: frame.height },
      dialog: { x: dialog.x, y: dialog.y, right: dialog.right, bottom: dialog.bottom },
      portalEscaped: !document.getElementById("app")!.contains(image),
    };
  });
}

async function resolvePending(page: Page, method: string, postId = "post-1") {
  await page.evaluate(({ method, postId }) => {
    const pending = (window as any).pending;
    const index = pending.findIndex((request: any) => request.method === method && request.postId === postId);
    if (index < 0) throw new Error("未找到待响应请求");
    pending.splice(index, 1)[0].resolve();
  }, { method, postId });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

describe("独立作品评论面板", () => {
  it.each([[1280, 800], [320, 568]])("视口 %i×%i 只显示评论并自动聚焦输入", async (width, height) => {
    const page = await mount(width, height, 1600, 900, { mode: "comments" });
    try {
      const dialog = page.getByRole("dialog", { name: "作品评论" });
      await dialog.getByText("已有评论", { exact: true }).waitFor();
      expect(await dialog.locator("img").count()).toBe(0);
      expect(await dialog.getByRole("button", { name: /一键同款|一键复刻|复制提示词/ }).count()).toBe(0);
      expect(await dialog.innerText()).not.toMatch(/完整作品|完整描述|第一步|上传账号|测试提示词/);
      expect(await page.getByRole("textbox", { name: "评论内容" }).evaluate(element => element === document.activeElement)).toBe(true);
      const rect = await dialog.boundingBox();
      expect(rect!.width).toBeLessThanOrEqual(560);
      expect(rect!.height).toBeLessThanOrEqual(height - 24);
      await page.getByRole("textbox", { name: "评论内容" }).fill("评论模式发送");
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await dialog.getByText("评论模式发送", { exact: true }).waitFor();
      await expect.poll(() => page.evaluate(() => (window as any).commentAdded)).toEqual(["post-1"]);
      expect(await page.evaluate(() => (window as any).requests.filter((request: any) => request.method === "POST"))).toEqual([
        { url: "/api/community/posts/post-1/comments", method: "POST", body: '{"content":"评论模式发送"}' },
      ]);
      for (const close of ["Escape", "button", "overlay"]) {
        if (close === "Escape") await page.keyboard.press("Escape");
        if (close === "button") await page.getByRole("button", { name: "关闭作品评论" }).click();
        if (close === "overlay") {
          await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
          await page.mouse.click(2, 2);
        }
        await dialog.waitFor({ state: "detached" });
        await expect.poll(() => page.locator("#open-detail").evaluate(element => element === document.activeElement)).toBe(true);
        if (close !== "overlay") {
          await page.locator("#open-detail").click();
          await dialog.waitFor();
        }
      }
    } finally { await page.close(); }
  });

  it("连续 Enter 在请求进行中只提交一次，成功只计数一次", async () => {
    const page = await mount(1280, 800, 1600, 900, { mode: "comments", deferPost: true });
    try {
      await page.getByRole("textbox", { name: "评论内容" }).fill("一次提交");
      await page.getByRole("textbox", { name: "评论内容" }).evaluate(element => {
        element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(await page.evaluate(() => (window as any).requests.filter((request: any) => request.method === "POST").length)).toBe(1);
      await resolvePending(page, "POST");
      await page.getByText("一次提交", { exact: true }).waitFor();
      await expect.poll(() => page.evaluate(() => (window as any).commentAdded)).toEqual(["post-1"]);
      expect(await page.getByRole("textbox", { name: "评论内容" }).inputValue()).toBe("");
    } finally { await page.close(); }
  });

  it("列表晚于发布返回时不覆盖刚发出的评论", async () => {
    const page = await mount(1280, 800, 1600, 900, { mode: "comments", deferGet: true });
    try {
      await page.getByRole("textbox", { name: "评论内容" }).fill("比列表先返回");
      await page.keyboard.press("Enter");
      await page.getByText("比列表先返回", { exact: true }).waitFor();
      await resolvePending(page, "GET");
      expect(await page.getByRole("dialog").innerText()).toContain("比列表先返回");
      expect(await page.getByRole("dialog").innerText()).toContain("已有评论");
      await expect.poll(() => page.evaluate(() => (window as any).commentAdded)).toEqual(["post-1"]);
    } finally { await page.close(); }
  });

  it.each(["post", "close", "user", "token"])("%s 变化后旧请求不污染新面板，同账号成功评论仍通知原作品", async change => {
    const page = await mount(1280, 800, 1600, 900, { mode: "comments", deferGet: true, deferPost: true });
    try {
      await page.getByRole("textbox", { name: "评论内容" }).fill("旧请求评论");
      await page.keyboard.press("Enter");
      await expect.poll(() => page.evaluate(() => (window as any).pending.length)).toBe(2);
      await page.evaluate(change => {
        const state = window as any;
        state.deferGet = false; state.deferPost = false;
        if (change === "post") state.changePost("post-2");
        if (change === "close") state.closeModal();
        if (change === "user") state.changeUser("reader-2");
        if (change === "token") localStorage.setItem("artx-auth-session", JSON.stringify({ token: "new-token" }));
      }, change);
      if (change === "close") {
        await page.getByRole("dialog").waitFor({ state: "detached" });
        await page.locator("#open-detail").click();
      }
      if (change !== "token") await page.getByText(change === "post" ? "已有评论post-2" : "已有评论", { exact: true }).waitFor();
      const expectedNotifications = change === "post" || change === "close" ? ["post-1"] : [];
      if (change !== "token") await page.getByRole("textbox", { name: "评论内容" }).fill("新面板草稿");
      await resolvePending(page, "GET");
      await resolvePending(page, "POST");
      const text = await page.getByRole("dialog").innerText();
      expect(text).not.toContain("旧请求评论");
      if (change !== "token") expect(await page.getByRole("textbox", { name: "评论内容" }).inputValue()).toBe("新面板草稿");
      if (change === "post") expect(await page.getByText("已有评论", { exact: true }).count()).toBe(0);
      if (change === "token") expect(await page.getByText("已有评论", { exact: true }).count()).toBe(0);
      expect(await page.evaluate(() => (window as any).commentAdded)).toEqual(expectedNotifications);
      expect(await page.evaluate(() => (window as any).commentCallbacks)).toEqual(expectedNotifications.map(postId => ({ callbackPostId: "post-1", postId })));
      if (change !== "token") {
        await page.getByRole("textbox", { name: "评论内容" }).fill("新页面评论");
        await page.keyboard.press("Enter");
        await page.getByText("新页面评论", { exact: true }).waitFor();
        await expect.poll(() => page.evaluate(() => (window as any).commentAdded)).toEqual([...expectedNotifications, change === "post" ? "post-2" : "post-1"]);
      }
    } finally { await page.close(); }
  });

  it.each([
    ["close", "POST"], ["null", "POST"],
    ["close", "POST_BODY"], ["null", "POST_BODY"],
  ])("%s 关闭且 %s 晚返回时仍通知提交时回调，重开不写入旧评论", async (close, phase) => {
    const page = await mount(1280, 800, 1600, 900, { mode: "comments", deferPost: phase === "POST", deferPostBody: phase === "POST_BODY" });
    try {
      await page.getByText("已有评论", { exact: true }).waitFor();
      await page.getByRole("textbox", { name: "评论内容" }).fill("关闭前提交");
      await page.keyboard.press("Enter");
      await expect.poll(() => page.evaluate(() => (window as any).pending.map((request: any) => request.method))).toContain(phase);
      await page.evaluate(close => {
        if (close === "null") (window as any).changePost(null);
        else (window as any).closeModal();
      }, close);
      await page.getByRole("dialog").waitFor({ state: "detached" });
      await resolvePending(page, phase);
      expect(await page.evaluate(() => (window as any).commentAdded)).toEqual(["post-1"]);
      expect(await page.evaluate(() => (window as any).commentCallbacks)).toEqual([{ callbackPostId: "post-1", postId: "post-1" }]);
      await page.evaluate(() => {
        (window as any).changePost("post-1");
        (window as any).deferGet = true;
      });
      if (close === "close") await page.locator("#open-detail").click();
      await page.getByRole("dialog").waitFor();
      expect(await page.getByRole("dialog").innerText()).not.toContain("关闭前提交");
      expect(await page.getByRole("textbox", { name: "评论内容" }).inputValue()).toBe("");
      expect(await page.evaluate(() => (window as any).commentAdded)).toEqual(["post-1"]);
    } finally { await page.close(); }
  });

  it.each([
    ["user", "POST"], ["logout", "POST"], ["token", "POST"],
    ["user", "POST_BODY"], ["logout", "POST_BODY"], ["token", "POST_BODY"],
  ])("%s 切出再切回后拒绝旧 %s 成功通知且保留新草稿", async (change, phase) => {
    const page = await mount(1280, 800, 1600, 900, { mode: "comments", deferPost: phase === "POST", deferPostBody: phase === "POST_BODY" });
    try {
      await page.getByText("已有评论", { exact: true }).waitFor();
      await page.getByRole("textbox", { name: "评论内容" }).fill("旧账号请求");
      await page.keyboard.press("Enter");
      await expect.poll(() => page.evaluate(() => (window as any).pending.map((request: any) => request.method))).toContain(phase);
      await page.evaluate(change => {
        const state = window as any;
        if (change === "token") state.changeToken("other-token");
        else state.changeUser(change === "logout" ? null : "reader-2");
      }, change);
      await expect.poll(() => page.evaluate(() => (window as any).requests.filter((request: any) => request.method === "GET").length)).toBe(2);
      await page.evaluate(change => {
        if (change === "token") (window as any).changeToken("reader-token");
        else (window as any).changeUser("reader");
      }, change);
      await expect.poll(() => page.evaluate(() => (window as any).requests.filter((request: any) => request.method === "GET").length)).toBe(3);
      await page.getByRole("textbox", { name: "评论内容" }).fill("切回后的草稿");
      await resolvePending(page, phase);
      expect(await page.evaluate(() => (window as any).commentAdded)).toEqual([]);
      expect(await page.evaluate(() => (window as any).commentCallbacks)).toEqual([]);
      expect(await page.getByRole("dialog").innerText()).not.toContain("旧账号请求");
      expect(await page.getByRole("textbox", { name: "评论内容" }).inputValue()).toBe("切回后的草稿");
      expect(await page.getByRole("button", { name: "发送", exact: true }).isEnabled()).toBe(true);
    } finally { await page.close(); }
  });

  it.each(["POST", "POST_BODY"])("卸载后拒绝旧 %s 成功通知", async phase => {
    const page = await mount(1280, 800, 1600, 900, { mode: "comments", deferPost: phase === "POST", deferPostBody: phase === "POST_BODY" });
    try {
      await page.getByRole("textbox", { name: "评论内容" }).fill("卸载前提交");
      await page.keyboard.press("Enter");
      await expect.poll(() => page.evaluate(() => (window as any).pending.map((request: any) => request.method))).toContain(phase);
      await page.evaluate(() => (window as any).unmountModal());
      await page.getByRole("dialog").waitFor({ state: "detached" });
      await resolvePending(page, phase);
      expect(await page.evaluate(() => (window as any).commentAdded)).toEqual([]);
      expect(await page.evaluate(() => (window as any).commentCallbacks)).toEqual([]);
    } finally { await page.close(); }
  });
});

describe("社区详情完整看图", () => {
  it.each([
    [1280, 800, 2400, 600], [1280, 800, 600, 2400],
    [1280, 800, 12000, 100], [1280, 800, 100, 12000],
    [320, 568, 100, 12000], [375, 667, 12000, 100],
  ])("视口 %i×%i 完整展示 %i×%i，不被祖先裁切", async (width, height, imageWidth, imageHeight) => {
    const page = await mount(width, height, imageWidth, imageHeight);
    try {
      const metrics = await imageMetrics(page);
      expect(metrics.fit).toBe("contain");
      expect([metrics.naturalWidth, metrics.naturalHeight]).toEqual([imageWidth, imageHeight]);
      expect(metrics.image.width).toBeGreaterThan(0);
      expect(metrics.image.height).toBeGreaterThan(0);
      expect(metrics.image.width).toBeLessThanOrEqual(metrics.frame.width);
      expect(metrics.image.height).toBeLessThanOrEqual(metrics.frame.height);
      expect(metrics.image.x).toBeGreaterThanOrEqual(0);
      expect(metrics.image.y).toBeGreaterThanOrEqual(0);
      expect(metrics.image.right).toBeLessThanOrEqual(width);
      expect(metrics.image.bottom).toBeLessThanOrEqual(height);
      expect(metrics.dialog.x).toBeGreaterThanOrEqual(0);
      expect(metrics.dialog.y).toBeGreaterThanOrEqual(0);
      expect(metrics.dialog.right).toBeLessThanOrEqual(width);
      expect(metrics.dialog.bottom).toBeLessThanOrEqual(height);
      expect(metrics.portalEscaped).toBe(true);
      expect(await page.locator('[data-artx-community-promotion="site"]').innerText()).toBe("站点推荐");
      if (width < 768) {
        const layout = await page.locator(".community-post-detail-content").evaluate(element => {
          const columns = element.querySelectorAll(".community-post-detail-column");
          return { overflow: getComputedStyle(element).overflowY, first: columns[0].getBoundingClientRect().bottom, second: columns[1].getBoundingClientRect().top };
        });
        expect(layout.overflow).toBe("auto");
        expect(layout.second).toBeGreaterThanOrEqual(layout.first);
      }
    } finally { await page.close(); }
  });

  it("Esc、关闭按钮和遮罩关闭，焦点恢复且不逃出弹窗", async () => {
    const page = await mount();
    try {
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press("Tab");
        expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(true);
      }
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "detached" });
      await expect.poll(() => page.locator("#open-detail").evaluate(element => element === document.activeElement)).toBe(true);
      await page.locator("#open-detail").click();
      await page.getByRole("button", { name: "关闭作品详情" }).click();
      await page.getByRole("dialog").waitFor({ state: "detached" });
      await page.locator("#open-detail").click();
      await page.getByRole("dialog").waitFor();
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await page.mouse.click(2, 2);
      await page.getByRole("dialog").waitFor({ state: "detached" });
    } finally { await page.close(); }
  });

  it("窄屏仍能查看创作信息、复制复刻和发布评论", async () => {
    const page = await mount(320, 568);
    try {
      await page.getByRole("button", { name: "一键复刻" }).click();
      await page.getByRole("button", { name: "一键同款" }).click();
      expect(await page.evaluate(() => (window as any).copied)).toEqual(["测试提示词"]);
      expect(await page.evaluate(() => (window as any).applied)).toEqual(["post-1"]);
      expect(await page.getByRole("dialog").innerText()).toContain("第一步\n第二步");
      expect(await page.getByRole("dialog").innerText()).toContain("极简");
      expect(await page.getByRole("dialog").innerText()).toContain("自定义标签");
      await page.getByPlaceholder("添加评论...").fill("新的评论");
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await page.getByText("新的评论", { exact: true }).waitFor();
      expect(await page.getByRole("dialog").innerText()).toContain("已有评论");
      expect(await page.evaluate(() => (window as any).requests.filter((request: any) => request.method === "POST"))).toEqual([
        { url: "/api/community/posts/post-1/comments", method: "POST", body: '{"content":"新的评论"}' },
      ]);
    } finally { await page.close(); }
  });
});
