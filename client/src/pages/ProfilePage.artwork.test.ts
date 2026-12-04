import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
let server: ViteDevServer;
let browser: Browser;
let page: Page;
let temp: string;
let origin: string;
const pageErrors: string[] = [];

const harness = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import ProfilePage from '/client/src/pages/ProfilePage.tsx';
import '/client/src/index.css';
window.React = React;
localStorage.clear();
window.theme = 'light';
window.requests = [];
window.toasts = [];
window.heldLists = [];
window.heldMutations = [];
window.listMode = 'success';
window.mutationMode = 'success';
const image = (width, height, color) => 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '"><rect width="100%" height="100%" fill="' + color + '"/><rect x="1" y="1" width="' + (width - 2) + '" height="' + (height - 2) + '" fill="none" stroke="black" stroke-width="2"/></svg>');
const makePost = (id, title, width, height) => ({id, userId: 'owner', username: '作者', imageUrl: image(width, height, '#8db4d8'), title, description: title + '文案', creativeProcess: '原思路', prompt: '原提示词', tags: ['minimalist', '旧自定义标签'], isAiGenerated: true, isOriginal: false, isOpenSource: true, allowCommercialUse: false, likes: 7, commentsCount: 1, favoritesCount: 3, viewsCount: 12, createdAt: '2026-12-01T00:00:00.000Z', status: 'active'});
window.originalPosts = [makePost('wide', '宽幅作品', 2400, 600), makePost('portrait', '竖幅作品', 600, 1800), makePost('long', '超长作品', 320, 6400)];
window.database = {owner: structuredClone(window.originalPosts), other: [{...makePost('other-post', '另一个账号作品', 600, 600), userId: 'other'}]};
window.auth = {isAuthenticated: true, user: {id: 'owner', username: '作者'}, changePassword: async () => ({success: true}), logout: () => {}};
localStorage.setItem('artx-auth-session', JSON.stringify({token: 'token-owner', user: {id: 'owner'}}));
const response = (data, status = 200) => new Response(JSON.stringify(data), {status, headers: {'Content-Type': 'application/json'}});
const originalFetch = window.fetch.bind(window);
window.fetch = async (input, options = {}) => {
 const url = String(input);
 if (!url.startsWith('/api/')) return originalFetch(input, options);
 const authorization = new Headers(options.headers).get('Authorization');
 const owner = authorization === 'Bearer token-other' ? 'other' : 'owner';
 const entries = options.body instanceof FormData ? Object.fromEntries([...options.body.entries()].map(([key, value]) => [key, value instanceof File ? {name: value.name, type: value.type, size: value.size} : value])) : null;
 window.requests.push({url, method: options.method || 'GET', authorization, entries});
 if (url === '/api/community/artist-invitations') return response([]);
 if (url === '/api/community/my/posts') {
  const snapshot = structuredClone(window.database[owner]);
  if (window.listMode === 'hold') return new Promise(resolve => window.heldLists.push(() => resolve(response(snapshot))));
  return response(snapshot);
 }
 if (url.startsWith('/api/community/posts/')) {
  const id = decodeURIComponent(url.split('/').pop());
  const finish = () => {
   if (window.mutationMode === 'fail') return response({error: '服务暂不可用'}, 500);
   if (window.mutationMode === 'invalid') return response({success: false});
   if (options.method === 'DELETE') {window.database[owner] = window.database[owner].filter(post => post.id !== id); return response({success: true});}
   const post = {...window.database[owner].find(post => post.id === id), ...entries, tags: JSON.parse(entries.tags)};
   for (const key of ['isAiGenerated', 'isOriginal', 'isOpenSource', 'allowCommercialUse']) post[key] = entries[key] === 'true';
   if (entries.image) post.imageUrl = image(800, 1200, '#dc8d67');
   delete post.image;
   window.database[owner] = window.database[owner].map(old => old.id === id ? post : old);
   return response(post);
  };
  if (window.mutationMode === 'hold') return new Promise(resolve => window.heldMutations.push(() => resolve(finish())));
  return finish();
 }
 throw new Error('未声明的测试 API：' + url);
};
const app = createRoot(document.getElementById('app'));
window.render = () => flushSync(() => app.render(React.createElement(ProfilePage)));
window.switchAccount = (id, token = 'token-' + id) => {
 window.auth = {...window.auth, user: {id, username: id}};
 localStorage.setItem('artx-auth-session', JSON.stringify({token, user: {id}}));
 window.render();
};
window.render();
`;

beforeAll(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), "profile-artwork-test-"));
  server = await createServer({
    configFile: false,
    root,
    cacheDir: path.join(temp, "cache"),
    optimizeDeps: {
      noDiscovery: true,
      include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime", "lucide-react", "wouter", "@radix-ui/react-dialog", "@radix-ui/react-alert-dialog", "@radix-ui/react-slot", "clsx", "tailwind-merge", "class-variance-authority"],
    },
    resolve: { alias: { "@": path.join(root, "client/src"), "@shared": path.join(root, "shared") } },
    esbuild: { jsx: "automatic" },
    server: { host: "127.0.0.1", port: 0 },
    plugins: [tailwindcss(), {
      name: "个人作品隔离浏览器行为测试",
      enforce: "pre",
      configureServer(vite) {
        vite.middlewares.use((req, res, next) => {
          if (req.url !== "/__profile_artwork") return next();
          res.setHeader("Content-Type", "text/html");
          res.end('<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app"></div><script type="module" src="/__profile_artwork_harness.ts"></script></body></html>');
        });
      },
      resolveId(id) {
        if (id === "/__profile_artwork_harness.ts") return id;
        if (/\/contexts\/AuthContext(?:\.tsx)?$/.test(id)) return "\0profile-artwork-auth";
        if (/\/contexts\/ThemeContext(?:\.tsx)?$/.test(id)) return "\0profile-artwork-theme";
        if (/\/components\/community\/UploadDialog(?:\.tsx)?$/.test(id)) return "\0profile-artwork-upload";
        if (/\/hooks\/useInspirationReactions(?:\.ts)?$/.test(id)) return "\0profile-artwork-reactions";
        if (/\/components\/inspiration\/InspirationCard(?:\.tsx)?$/.test(id)) return "\0profile-artwork-card";
        if (/\/components\/inspiration\/InspirationReactionButton(?:\.tsx)?$/.test(id)) return "\0profile-artwork-reaction-button";
        if (/\/lib\/inspiration-same-style(?:\.ts)?$/.test(id)) return "\0profile-artwork-same-style";
        if (/\/lib\/workspace-data(?:\.ts)?$/.test(id)) return "\0profile-artwork-background";
        if (id === "sonner") return "\0profile-artwork-toast";
      },
      load(id) {
        if (id === "/__profile_artwork_harness.ts") return harness;
        if (id === "\0profile-artwork-auth") return "export const useAuth = () => window.auth;";
        if (id === "\0profile-artwork-theme") return "export const useTheme = () => ({resolvedTheme: window.theme});";
        if (id === "\0profile-artwork-upload") return "export default function UploadDialog(props) { window.finishUpload = () => props.onOpenChange(false); return null; }";
        if (id === "\0profile-artwork-reactions") return "const empty = []; export const useInspirationReactions = () => ({likedItems: empty, favoriteItems: empty});";
        if (id === "\0profile-artwork-card") return "export const InspirationCard = () => null;";
        if (id === "\0profile-artwork-reaction-button") return "export const InspirationReactionButton = () => null;";
        if (id === "\0profile-artwork-same-style") return "export const applyInspirationSameStyle = () => {};";
        if (id === "\0profile-artwork-background") return "export const BG_GLOW = '';";
        if (id === "\0profile-artwork-toast") return "export const toast = Object.fromEntries(['success', 'error', 'warning'].map(kind => [kind, message => window.toasts.push({kind, message})]));";
      },
    }],
  });
  await server.listen();
  origin = `http://127.0.0.1:${(server.httpServer!.address() as { port: number }).port}`;
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(5000);
  page.on("pageerror", error => pageErrors.push(error.message));
}, 60000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (temp) await rm(temp, { recursive: true, force: true });
});

beforeEach(async () => {
  pageErrors.length = 0;
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${origin}/__profile_artwork`);
  await page.getByTestId("profile-reaction-tab-myPosts").click({ timeout: 20000 });
  await page.locator('[data-artx-own-post="wide"]').waitFor();
}, 30000);

afterEach(() => {
  expect(pageErrors).toEqual([]);
});

const card = (id = "wide") => page.locator(`[data-artx-own-post="${id}"]`);
const preview = () => page.locator("[data-artx-artwork-fullscreen]");
// 二次确认会把编辑层 aria-hidden；等待关闭必须检查真实节点，而非可访问树。
const edit = () => page.locator('[role="dialog"]:has(#edit-post-title)');
const editButton = (title = "宽幅作品") => page.getByRole("button", { name: `编辑作品：${title}`, exact: true });
const deleteButton = (title = "宽幅作品") => page.getByRole("button", { name: `删除作品：${title}`, exact: true });
const confirmation = () => page.getByRole("alertdialog", { name: "删除作品", exact: true });
async function settleMutation() {
  await page.waitForFunction(() => !document.querySelector('[role="dialog"][aria-busy="true"], [role="alertdialog"][aria-busy="true"]'));
  await settleFrames();
}
async function requests() {
  return page.evaluate(() => (window as any).requests as Array<{ url: string; method: string; authorization: string; entries: Record<string, any> }>);
}
async function mutations() {
  return (await requests()).filter(request => request.method !== "GET");
}
async function closePreview() {
  await page.keyboard.press("Escape");
  await preview().waitFor({ state: "detached" });
  await settleFrames();
}
async function settleFrames() {
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(pageErrors).toEqual([]);
}
async function beginDelayedList() {
  // 模拟已打开的上传组件异步完成；真实父页回调启动刷新，编辑弹窗仍然挂载。
  await page.evaluate(() => { const w = window as any; w.listMode = "hold"; w.finishUpload(); });
  await page.waitForFunction(() => (window as any).heldLists.length === 1);
}
async function releaseLists() {
  // 故意不响应 AbortSignal，检验业务层自身的过期响应隔离。
  await page.evaluate(() => { const w = window as any; w.listMode = "success"; w.heldLists.splice(0).forEach((release: () => void) => release()); });
  await settleFrames();
}

async function assertContainedGeometry(width: number, height: number) {
  const image = preview().locator("img");
  await image.evaluate(async element => { await (element as HTMLImageElement).decode(); });
  const geometry = await image.evaluate(element => {
    const img = element as HTMLImageElement;
    const rect = img.getBoundingClientRect();
    const dialog = img.closest('[role="dialog"]')!;
    const bounds = dialog.getBoundingClientRect();
    const scale = Math.min(rect.width / img.naturalWidth, rect.height / img.naturalHeight);
    const renderedWidth = img.naturalWidth * scale;
    const renderedHeight = img.naturalHeight * scale;
    const left = rect.left + (rect.width - renderedWidth) / 2;
    const top = rect.top + (rect.height - renderedHeight) / 2;
    const header = dialog.querySelector("header")!.getBoundingClientRect();
    return {
      fit: getComputedStyle(img).objectFit,
      natural: [img.naturalWidth, img.naturalHeight],
      portal: dialog.parentElement === document.body,
      dialog: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
      imageBox: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
      painted: { left, top, right: left + renderedWidth, bottom: top + renderedHeight, width: renderedWidth, height: renderedHeight },
      headerBottom: header.bottom,
      viewport: { width: innerWidth, height: innerHeight },
      scroll: { height: dialog.scrollHeight, clientHeight: dialog.clientHeight },
    };
  });
  expect(geometry.natural).toEqual([width, height]);
  expect(geometry.fit).toBe("contain");
  expect(geometry.portal).toBe(true);
  expect(geometry.dialog.x).toBeCloseTo(0, 0);
  expect(geometry.dialog.y).toBeCloseTo(0, 0);
  expect(geometry.dialog.width).toBeCloseTo(geometry.viewport.width, 0);
  expect(geometry.dialog.height).toBeCloseTo(geometry.viewport.height, 0);
  expect(geometry.painted.width).toBeGreaterThan(0);
  expect(geometry.painted.height).toBeGreaterThan(0);
  expect(geometry.painted.width / geometry.painted.height).toBeCloseTo(width / height, 4);
  expect(geometry.painted.left).toBeGreaterThanOrEqual(geometry.imageBox.left - 1);
  expect(geometry.painted.right).toBeLessThanOrEqual(geometry.imageBox.right + 1);
  expect(geometry.painted.top).toBeGreaterThanOrEqual(geometry.headerBottom);
  expect(geometry.painted.bottom).toBeLessThanOrEqual(geometry.viewport.height);
  expect(geometry.scroll.height).toBeLessThanOrEqual(geometry.scroll.clientHeight + 1);
  expect(Math.min(geometry.imageBox.right - geometry.painted.right, geometry.viewport.height - geometry.painted.bottom)).toBeGreaterThanOrEqual(-1);
}

describe("ProfilePage 我的作品真实浏览器行为", () => {
  it("读取本人专用接口并携带当前会话认证，不调用社区公共列表", async () => {
    const list = (await requests()).filter(request => request.url === "/api/community/my/posts");
    expect(list).toEqual([{ url: "/api/community/my/posts", method: "GET", authorization: "Bearer token-owner", entries: null }]);
    expect((await requests()).some(request => request.url === "/api/community/posts")).toBe(false);
    expect(await page.locator("[data-artx-own-post]").count()).toBe(3);
    expect(pageErrors).toEqual([]);
  });

  for (const [id, width, height, trigger] of [
    ["wide", 2400, 600, "click"],
    ["portrait", 600, 1800, "Enter"],
    ["long", 320, 6400, "Space"],
  ] as const) {
    it(`${id} 卡片${trigger}打开 body 全屏，完整 contain 几何、焦点圈定与 ESC 回焦`, async () => {
      if (trigger === "click") await card(id).locator("img").click();
      else { await card(id).focus(); await page.keyboard.press(trigger); }
      await preview().waitFor();
      await assertContainedGeometry(width, height);
      await page.getByRole("button", { name: "关闭全屏预览" }).focus();
      await page.keyboard.press("Tab");
      expect(await preview().evaluate(element => element.contains(document.activeElement))).toBe(true);
      await closePreview();
      expect(await card(id).evaluate(element => document.activeElement === element)).toBe(true);
      expect(await page.locator("[data-artx-own-post]").count()).toBe(3);
      await settleFrames();
    });
  }

  it("小屏深色全屏仍完整显示超长图，关闭按钮回到卡片", async () => {
    await page.setViewportSize({ width: 390, height: 740 });
    await page.evaluate(() => { const w = window as any; w.theme = "dark"; w.render(); });
    await card("long").locator("img").click();
    await assertContainedGeometry(320, 6400);
    expect(await preview().evaluate(element => getComputedStyle(element).backgroundColor)).toBe("rgb(17, 17, 17)");
    await page.getByRole("button", { name: "关闭全屏预览" }).click();
    await preview().waitFor({ state: "detached" });
    expect(await card("long").evaluate(element => document.activeElement === element)).toBe(true);
  });

  it("右下角编辑点击和键盘不冒泡，不打开全屏；ESC 恢复编辑入口焦点", async () => {
    const positions = await card().evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const actions = element.querySelector('button[aria-label^="编辑作品："]')!.parentElement!.getBoundingClientRect();
      return { cardRight: bounds.right, cardBottom: bounds.bottom, buttonRight: actions.right, buttonBottom: actions.bottom };
    });
    expect(positions.cardRight - positions.buttonRight).toBeLessThan(32);
    expect(positions.cardBottom - positions.buttonBottom).toBeLessThan(32);
    for (const trigger of ["click", "Enter", "Space"]) {
      if (trigger === "click") await editButton().click();
      else { await editButton().focus(); await page.keyboard.press(trigger); }
      await edit().waitFor();
      expect(await preview().count()).toBe(0);
      expect(await page.getByRole("dialog").count()).toBe(1);
      await page.keyboard.press("Escape");
      await edit().waitFor({ state: "detached" });
      await expect.poll(() => editButton().evaluate(element => document.activeElement === element)).toBe(true);
    }
    expect(await mutations()).toEqual([]);
  });

  for (const [width, height, theme] of [[1280, 900, "light"], [1280, 577, "light"], [390, 740, "dark"], [844, 390, "dark"]] as const) {
    it(`编辑面板 ${width}×${height} ${theme} 标题底栏不裁切，真实滚轮只滚内容`, async () => {
      await page.setViewportSize({ width, height });
      await page.evaluate(theme => { const w = window as any; w.theme = theme; w.render(); }, theme);
      await editButton().click();
      const measure = () => edit().evaluate(element => {
        const rect = (node: Element) => { const r = node.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height }; };
        const form = element.querySelector("form")!;
        const scroll = form.firstElementChild as HTMLElement;
        const save = form.querySelector('button[type="submit"]')!;
        const r = save.getBoundingClientRect();
        return { dialog: rect(element), header: rect(element.querySelector("header")!), footer: rect(form.querySelector("footer")!), scroll: rect(scroll), scrollTop: scroll.scrollTop, scrollHeight: scroll.scrollHeight, clientHeight: scroll.clientHeight, clientWidth: scroll.clientWidth, scrollWidth: scroll.scrollWidth, outerScroll: element.scrollTop, formScroll: form.scrollTop, backgroundScroll: window.scrollY, hit: save.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)), imageHeight: element.querySelector("img")!.getBoundingClientRect().height };
      });
      const initial = await measure();
      expect(initial.dialog.top).toBeGreaterThanOrEqual(0);
      expect(initial.dialog.bottom).toBeLessThanOrEqual(height);
      expect(initial.header.top).toBeGreaterThanOrEqual(initial.dialog.top);
      expect(initial.header.bottom).toBeLessThanOrEqual(initial.scroll.top + 1);
      expect(initial.footer.top).toBeGreaterThanOrEqual(initial.scroll.bottom - 1);
      expect(initial.footer.bottom).toBeCloseTo(initial.dialog.bottom - 1, 0);
      expect(initial.scroll.height).toBeGreaterThan(30);
      expect(initial.scrollHeight).toBeGreaterThan(initial.clientHeight + 200);
      expect(initial.scrollWidth).toBeLessThanOrEqual(initial.clientWidth);
      expect(initial.scrollTop).toBe(0);
      expect(initial.outerScroll).toBe(0);
      expect(initial.formScroll).toBe(0);
      expect(initial.imageHeight).toBe(280);
      expect(initial.hit).toBe(true);
      const x = initial.scroll.left + 12, y = (initial.scroll.top + initial.scroll.bottom) / 2;
      await page.mouse.move(x, y);
      await page.mouse.wheel(0, 900);
      await expect.poll(async () => (await measure()).scrollTop).toBeGreaterThan(100);
      const moved = await measure();
      expect(moved.header).toEqual(initial.header);
      expect(moved.footer).toEqual(initial.footer);
      expect(moved.outerScroll).toBe(0);
      expect(moved.formScroll).toBe(0);
      expect(moved.backgroundScroll).toBe(initial.backgroundScroll);
      expect(moved.hit).toBe(true);
      await page.mouse.wheel(0, 10000);
      await expect.poll(async () => { const m = await measure(); return m.scrollHeight - m.clientHeight - m.scrollTop; }).toBeLessThanOrEqual(1);
      const remove = page.getByRole("button", { name: "删除作品", exact: true });
      expect(await remove.evaluate(element => { const r = element.getBoundingClientRect(); return element.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })).toBe(true);
      await remove.click();
      await confirmation().waitFor();
      await page.getByRole("button", { name: "我再想想", exact: true }).click();
      await confirmation().waitFor({ state: "detached" });
      await page.mouse.move(x, y);
      await page.mouse.wheel(0, -10000);
      await expect.poll(async () => (await measure()).scrollTop).toBe(0);
      const reset = await measure();
      expect(reset.header).toEqual(initial.header);
      expect(reset.footer).toEqual(initial.footer);
      expect(reset.hit).toBe(true);
      expect(await mutations()).toEqual([]);
      if (process.env.ARTX_EDIT_LAYOUT_SCREENSHOT && width === 1280 && height === 577) await page.screenshot({ path: process.env.ARTX_EDIT_LAYOUT_SCREENSHOT });
      await page.getByRole("button", { name: "取消", exact: true }).click();
    });
  }

  it("卡片删除与编辑并列，鼠标和键盘均不冒泡、不提前请求，取消及 ESC 回焦", async () => {
    const positions = await card().evaluate(element => {
      const edit = element.querySelector('button[aria-label^="编辑作品："]')!.getBoundingClientRect();
      const remove = element.querySelector('button[aria-label^="删除作品："]')!.getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      return { edit: { right: edit.right, top: edit.top, bottom: edit.bottom }, remove: { left: remove.left, right: remove.right, top: remove.top, bottom: remove.bottom }, right: bounds.right, bottom: bounds.bottom };
    });
    expect(Math.abs(positions.edit.top - positions.remove.top)).toBeLessThan(2);
    expect(positions.remove.left).toBeGreaterThanOrEqual(positions.edit.right);
    expect(positions.right - positions.remove.right).toBeLessThan(32);
    expect(positions.bottom - positions.remove.bottom).toBeLessThan(32);
    for (const trigger of ["click", "Enter", "Space"] as const) {
      if (trigger === "click") await deleteButton().click();
      else { await deleteButton().focus(); await page.keyboard.press(trigger); }
      await confirmation().waitFor();
      expect(await edit().count()).toBe(0);
      expect(await preview().count()).toBe(0);
      expect(await mutations()).toEqual([]);
      expect(await confirmation().locator("p").innerText()).toBe("删除该作品同时也会在社区下架，你确定吗？");
      if (trigger === "Space") await page.keyboard.press("Escape");
      else await page.getByRole("button", { name: "我再想想", exact: true }).click();
      await confirmation().waitFor({ state: "detached" });
      await expect.poll(() => deleteButton().evaluate(element => element === document.activeElement)).toBe(true);
    }
    expect(await page.locator("[data-artx-own-post]").count()).toBe(3);
    expect(await mutations()).toEqual([]);
    expect(await page.evaluate(() => (window as any).toasts)).toEqual([]);
  });

  for (const entry of ["card", "edit"] as const) {
    it(`${entry} 入口确认层的真实样式、body portal、遮挡命中、底部按钮和焦点圈定一致`, async () => {
      if (entry === "card") await deleteButton().click();
      else {
        await editButton().click();
        expect(await page.getByRole("region", { name: "删除作品", exact: true }).count()).toBe(1);
        expect(await page.getByText("危险区", { exact: true }).count()).toBe(0);
        await page.getByRole("button", { name: "删除作品", exact: true }).click();
      }
      const geometry = await confirmation().evaluate(element => {
        const rect = element.getBoundingClientRect();
        const footer = element.querySelector("footer")!;
        const footerRect = footer.getBoundingClientRect();
        const description = document.getElementById(element.getAttribute("aria-describedby")!)!;
        return { portal: element.parentElement === document.body, background: getComputedStyle(element).backgroundColor, description: description.textContent, hit: element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)), footerBelow: footerRect.top >= description.getBoundingClientRect().bottom, footerInside: footerRect.bottom <= rect.bottom, buttons: [...footer.querySelectorAll("button")].map(button => { const css = getComputedStyle(button); const bounds = button.getBoundingClientRect(); return { text: button.textContent, background: css.backgroundColor, color: css.color, borderColor: css.borderTopColor, borderStyle: css.borderTopStyle, borderWidth: css.borderTopWidth, hit: button.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)) }; }) };
      });
      expect(geometry).toMatchObject({ portal: true, background: "rgb(255, 255, 255)", description: "删除该作品同时也会在社区下架，你确定吗？", hit: true, footerBelow: true, footerInside: true });
      expect(geometry.buttons).toEqual([
        { text: "确定删除", background: "rgb(180, 49, 49)", color: "rgb(255, 255, 255)", borderColor: "rgb(180, 49, 49)", borderStyle: "solid", borderWidth: "1px", hit: true },
        { text: "我再想想", background: "rgba(0, 0, 0, 0)", color: "rgb(22, 22, 22)", borderColor: "rgb(22, 22, 22)", borderStyle: "solid", borderWidth: "1px", hit: true },
      ]);
      expect(await page.getByRole("button", { name: "我再想想", exact: true }).evaluate(element => element === document.activeElement)).toBe(true);
      for (const key of ["Tab", "Tab", "Shift+Tab"]) {
        await page.keyboard.press(key);
        expect(await confirmation().evaluate(element => element.contains(document.activeElement))).toBe(true);
      }
      await page.mouse.click(3, 3);
      expect(await confirmation().count()).toBe(1);
      expect(await mutations()).toEqual([]);
      if (entry === "edit") expect(await page.locator('[role="dialog"]').getAttribute("aria-hidden")).toBe("true");
      await page.getByRole("button", { name: "我再想想", exact: true }).click();
      if (entry === "edit") await page.getByRole("button", { name: "取消", exact: true }).click();
    });
  }

  it("小屏深色确认层仍完整可见、按钮可命中且焦点不逃逸", async () => {
    await page.setViewportSize({ width: 390, height: 320 });
    await page.evaluate(() => { const w = window as any; w.theme = "dark"; w.render(); });
    const contrast = await deleteButton().evaluate(element => {
      const css = getComputedStyle(element);
      const luminance = (color: string) => {
        const rgb = color.match(/[\d.]+/g)!.slice(0, 3).map(Number).map(value => {
          const channel = value / 255;
          return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        });
        return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
      };
      const foreground = luminance(css.color), background = luminance(css.backgroundColor);
      return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
    });
    expect(contrast).toBeGreaterThanOrEqual(4.5);
    await deleteButton().click();
    const geometry = await confirmation().evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom, width: innerWidth, height: innerHeight, background: getComputedStyle(element).backgroundColor, color: getComputedStyle(element).color, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth };
    });
    expect(geometry.background).toBe("rgb(30, 30, 30)");
    expect(geometry.color).toBe("rgb(229, 229, 229)");
    expect(geometry.left).toBeGreaterThanOrEqual(15);
    expect(geometry.top).toBeGreaterThanOrEqual(15);
    expect(geometry.right).toBeLessThanOrEqual(geometry.width - 15);
    expect(geometry.bottom).toBeLessThanOrEqual(geometry.height - 15);
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth);
    for (const name of ["确定删除", "我再想想"]) {
      const button = page.getByRole("button", { name, exact: true });
      expect(await button.evaluate(element => { const bounds = element.getBoundingClientRect(); return element.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)); })).toBe(true);
    }
    await page.keyboard.press("Shift+Tab");
    expect(await confirmation().evaluate(element => element.contains(document.activeElement))).toBe(true);
    await page.getByRole("button", { name: "我再想想", exact: true }).click();
    await expect.poll(() => deleteButton().evaluate(element => element === document.activeElement)).toBe(true);
  });

  it("卡片确认成功只删除目标，发送认证 DELETE 并精确提示下架", async () => {
    await deleteButton("竖幅作品").click();
    expect(await mutations()).toEqual([]);
    await page.getByRole("button", { name: "确定删除", exact: true }).click();
    await confirmation().waitFor({ state: "detached" });
    await settleMutation();
    expect(await card("portrait").count()).toBe(0);
    expect(await card().count()).toBe(1);
    expect(await card("long").count()).toBe(1);
    expect(await mutations()).toEqual([{ url: "/api/community/posts/portrait", method: "DELETE", authorization: "Bearer token-owner", entries: null }]);
    expect(await page.getByTestId("profile-reaction-tab-myPosts").innerText()).toContain("2");
    expect(await page.evaluate(() => (window as any).toasts)).toEqual([{ kind: "success", message: "该作品已删除并从社区下架" }]);
  });

  it("卡片删除 hold 防重入，ESC/取消禁用，失败保留列表且恢复重试", async () => {
    await deleteButton().click();
    await page.evaluate(() => { (window as any).mutationMode = "hold"; });
    const confirm = page.getByRole("button", { name: "确定删除", exact: true });
    await confirm.evaluate(element => { (element as HTMLButtonElement).click(); (element as HTMLButtonElement).click(); });
    await page.waitForFunction(() => (window as any).heldMutations.length === 1);
    expect(await confirmation().getAttribute("aria-busy")).toBe("true");
    expect(await confirm.isDisabled()).toBe(true);
    expect(await page.getByRole("button", { name: "我再想想", exact: true }).isDisabled()).toBe(true);
    await page.keyboard.press("Escape");
    expect(await confirmation().count()).toBe(1);
    expect(await mutations()).toHaveLength(1);
    await page.evaluate(() => { const w = window as any; w.mutationMode = "fail"; w.heldMutations.splice(0).forEach((release: () => void) => release()); });
    await settleMutation();
    expect(await page.getByRole("alert").innerText()).toBe("服务暂不可用");
    expect(await page.locator("[data-artx-own-post]").count()).toBe(3);
    expect(await page.evaluate(() => (window as any).toasts)).toEqual([]);
    expect(await confirm.isEnabled()).toBe(true);
    await page.evaluate(() => { (window as any).mutationMode = "success"; });
    await confirm.click();
    await confirmation().waitFor({ state: "detached" });
    expect(await card().count()).toBe(0);
    expect(await mutations()).toHaveLength(2);
    expect(await page.evaluate(() => (window as any).toasts)).toEqual([{ kind: "success", message: "该作品已删除并从社区下架" }]);
  });

  for (const entry of ["card", "edit"] as const) {
    it(`${entry} 入口异常成功响应不得删除列表或触发成功提示`, async () => {
      if (entry === "card") await deleteButton().click();
      else { await editButton().click(); await page.getByRole("button", { name: "删除作品", exact: true }).click(); }
      await page.evaluate(() => { (window as any).mutationMode = "invalid"; });
      await page.getByRole("button", { name: "确定删除", exact: true }).click();
      await settleMutation();
      expect(await page.getByRole("alert").innerText()).toContain("删除结果异常");
      expect(await confirmation().count()).toBe(1);
      expect(await page.locator("[data-artx-own-post]").count()).toBe(3);
      expect(await page.evaluate(() => (window as any).toasts)).toEqual([]);
      await page.getByRole("button", { name: "我再想想", exact: true }).click();
      if (entry === "edit") await page.getByRole("button", { name: "取消", exact: true }).click();
    });
  }

  it("卡片旧删除响应在换号后不能提示成功或污染新账号列表", async () => {
    await deleteButton().click();
    await page.evaluate(() => { (window as any).mutationMode = "hold"; });
    await page.getByRole("button", { name: "确定删除", exact: true }).click();
    await page.waitForFunction(() => (window as any).heldMutations.length === 1);
    await page.evaluate(() => (window as any).switchAccount("other"));
    await confirmation().waitFor({ state: "detached" });
    await card("other-post").waitFor();
    await page.evaluate(() => { const w = window as any; w.mutationMode = "success"; w.heldMutations.splice(0).forEach((release: () => void) => release()); });
    await settleMutation();
    expect(await page.locator("[data-artx-own-post]").count()).toBe(1);
    expect(await card("other-post").innerText()).toContain("另一个账号作品");
    expect(await page.evaluate(() => (window as any).toasts)).toEqual([]);
    expect(await mutations()).toEqual([{ url: "/api/community/posts/wide", method: "DELETE", authorization: "Bearer token-owner", entries: null }]);
  });

  it("保存全部文本、标签和声明并换图后，卡片及再次编辑/全屏均使用服务端新值", async () => {
    await editButton().click();
    await page.getByLabel("作品名称", { exact: false }).fill("  更新后的作品  ");
    await page.getByLabel("描述文案", { exact: false }).fill("  更新后的文案  ");
    await page.getByLabel("创作思路", { exact: true }).fill("新的创作思路");
    await page.getByLabel("提示词", { exact: true }).fill("新的提示词");
    await page.getByLabel("极简", { exact: true }).uncheck();
    await page.getByLabel("此作品为 AI 生成", { exact: true }).uncheck();
    await page.getByLabel("此作品为原创", { exact: true }).check();
    await page.getByLabel("愿意开源/分享此作品", { exact: true }).uncheck();
    await page.getByLabel("允许他人商用此作品", { exact: true }).check();
    const png = await page.evaluate(() => { const canvas = document.createElement("canvas"); canvas.width = 8; canvas.height = 12; return canvas.toDataURL("image/png").split(",")[1]; });
    await page.getByLabel("更换作品图片", { exact: true }).setInputFiles({ name: "replacement.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    await edit().waitFor({ state: "detached" });
    const sent = await mutations();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: "/api/community/posts/wide", method: "PATCH", authorization: "Bearer token-owner", entries: { title: "更新后的作品", description: "更新后的文案", creativeProcess: "新的创作思路", prompt: "新的提示词", tags: '["旧自定义标签"]', isAiGenerated: "false", isOriginal: "true", isOpenSource: "false", allowCommercialUse: "true", image: { name: "replacement.png", type: "image/png" } } });
    expect(sent[0].entries.image.size).toBeGreaterThan(0);
    expect(await card().innerText()).toContain("更新后的作品");
    expect(await card().innerText()).toContain("更新后的文案");
    const newUrl = await card().locator("img").getAttribute("src");
    expect(newUrl).not.toBe(await page.evaluate(() => (window as any).originalPosts[0].imageUrl));
    await editButton("更新后的作品").click();
    expect(await page.getByLabel("创作思路", { exact: true }).inputValue()).toBe("新的创作思路");
    expect(await page.getByLabel("提示词", { exact: true }).inputValue()).toBe("新的提示词");
    expect(await page.getByLabel("旧自定义标签", { exact: true }).isChecked()).toBe(true);
    for (const [label, checked] of [["此作品为 AI 生成", false], ["此作品为原创", true], ["愿意开源/分享此作品", false], ["允许他人商用此作品", true]] as const) {
      expect(await page.getByLabel(label, { exact: true }).isChecked()).toBe(checked);
    }
    await page.keyboard.press("Escape");
    await card().locator("img").click();
    expect(await preview().locator("img").getAttribute("src")).toBe(newUrl);
    await assertContainedGeometry(800, 1200);
  });

  it("删除二次确认可取消，失败保留列表，成功认证删除只移除目标卡片", async () => {
    await editButton().click();
    await page.getByRole("button", { name: "删除作品", exact: true }).click();
    await page.getByRole("button", { name: "我再想想", exact: true }).click();
    expect(await mutations()).toEqual([]);
    await page.getByRole("button", { name: "取消", exact: true }).click();
    expect(await card().count()).toBe(1);
    await editButton().click();
    await page.getByRole("button", { name: "删除作品", exact: true }).click();
    await page.evaluate(() => { (window as any).mutationMode = "fail"; });
    await page.getByRole("button", { name: "确定删除", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "服务暂不可用" }).waitFor();
    expect(await page.locator("#edit-post-title").inputValue()).toBe("宽幅作品");
    await page.getByRole("button", { name: "我再想想", exact: true }).click();
    await page.getByRole("button", { name: "关闭编辑作品" }).click();
    expect(await page.locator("[data-artx-own-post]").count()).toBe(3);
    await editButton().click();
    await page.getByRole("button", { name: "删除作品", exact: true }).click();
    await page.evaluate(() => { (window as any).mutationMode = "success"; });
    await page.getByRole("button", { name: "确定删除", exact: true }).click();
    await edit().waitFor({ state: "detached" });
    expect(await card().count()).toBe(0);
    expect(await card("portrait").count()).toBe(1);
    expect(await card("long").count()).toBe(1);
    expect(await page.getByTestId("profile-reaction-tab-myPosts").innerText()).toContain("2");
    const sent = await mutations();
    expect(sent).toHaveLength(2);
    for (const request of sent) expect(request).toEqual({ url: "/api/community/posts/wide", method: "DELETE", authorization: "Bearer token-owner", entries: null });
    expect(await page.evaluate(() => (window as any).toasts)).toEqual([{ kind: "success", message: "该作品已删除并从社区下架" }]);
  });

  for (const action of ["save", "delete"] as const) {
    it(`延迟旧列表不能${action === "save" ? "覆盖保存后的内容" : "复活已删除作品"}`, async () => {
      await editButton().click();
      await beginDelayedList();
      if (action === "save") {
        await page.getByLabel("作品名称", { exact: false }).fill("竞态保存后的作品");
        await page.getByRole("button", { name: "保存修改", exact: true }).click();
      } else {
        await page.getByRole("button", { name: "删除作品", exact: true }).click();
        await page.getByRole("button", { name: "确定删除", exact: true }).click();
      }
      await edit().waitFor({ state: "detached" });
      await releaseLists();
      expect(await page.locator("[data-artx-own-post]").count()).toBe(action === "save" ? 3 : 2);
      if (action === "save") expect(await card().innerText()).toContain("竞态保存后的作品");
      else expect(await card().count()).toBe(0);
    });
  }

  it("换号立即关闭旧预览，旧账号延迟列表不能覆盖新账号作品", async () => {
    await card().locator("img").click();
    await beginDelayedList();
    await page.evaluate(() => { const w = window as any; w.listMode = "success"; w.switchAccount("other"); });
    await preview().waitFor({ state: "detached" });
    await card("other-post").waitFor();
    await releaseLists();
    expect(await page.locator("[data-artx-own-post]").count()).toBe(1);
    expect(await card().count()).toBe(0);
    expect(await card("other-post").innerText()).toContain("另一个账号作品");
    expect((await requests()).filter(request => request.url === "/api/community/my/posts").map(request => request.authorization)).toEqual(["Bearer token-owner", "Bearer token-owner", "Bearer token-other"]);
  });

  for (const action of ["save", "delete"] as const) {
    it(`换号关闭旧编辑弹窗，旧${action}响应不能影响新号列表或触发成功提示`, async () => {
      await editButton().click();
      await page.evaluate(() => { (window as any).mutationMode = "hold"; });
      if (action === "save") {
        await page.getByLabel("作品名称", { exact: false }).fill("旧账号未完成保存");
        await page.getByRole("button", { name: "保存修改", exact: true }).click();
      } else {
        await page.getByRole("button", { name: "删除作品", exact: true }).click();
        await page.getByRole("button", { name: "确定删除", exact: true }).click();
      }
      await page.waitForFunction(() => (window as any).heldMutations.length === 1);
      await page.evaluate(() => (window as any).switchAccount("other"));
      await edit().waitFor({ state: "detached" });
      await card("other-post").waitFor();
      await page.evaluate(() => { const w = window as any; w.mutationMode = "success"; w.heldMutations.splice(0).forEach((release: () => void) => release()); });
      await settleFrames();
      expect(await page.locator("[data-artx-own-post]").count()).toBe(1);
      expect(await card("other-post").innerText()).toContain("另一个账号作品");
      expect(await page.evaluate(() => (window as any).toasts)).toEqual([]);
      expect((await mutations())[0].authorization).toBe("Bearer token-owner");
    });
  }
});
