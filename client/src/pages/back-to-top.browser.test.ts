import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const evidenceDir = path.join(root, "outputs");
const results: Array<Record<string, unknown>> = [];
let server: ViteDevServer;
let browser: Browser;
let page: Page;
let cache: string;
let origin: string;
const pageErrors: string[] = [];
const requests: Array<{ url: string; method: string }> = [];
const unexpectedRequests: string[] = [];
type View = "home" | "community";

// 页面、滚动容器、按钮、社区卡片和详情弹层均用真实实现；只隔离无关重组件与服务。
const harness = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import HomePage from '/client/src/pages/HomePage.tsx';
import CommunityPage from '/client/src/pages/CommunityPage.tsx';
import '/client/src/index.css';
window.React = React;
const params = new URLSearchParams(location.search);
window.theme = params.get('theme') || 'light';
document.documentElement.classList.add(window.theme);
localStorage.clear();
sessionStorage.clear();
localStorage.setItem('artx-auth-session', JSON.stringify({token: 'back-to-top-token', user: {id: 'owner'}}));
createRoot(document.getElementById('app')).render(React.createElement(params.get('view') === 'community' ? CommunityPage : HomePage));
`;

const image = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#8db4d8"/><circle cx="300" cy="300" r="150" fill="#d1e5f5"/></svg>');
const posts = Array.from({ length: 32 }, (_, index) => ({
  id: `post-${index}`, userId: "owner", username: "测试作者", imageUrl: image,
  title: `回顶测试作品 ${index}`, description: "真实卡片滚动验证", prompt: "测试提示词",
  tags: ["minimalist"], isAiGenerated: true, isOriginal: true, isOpenSource: true,
  allowCommercialUse: false, likes: 7, commentsCount: 0, favoritesCount: 3,
  viewsCount: 12, createdAt: "2026-12-01T00:00:00.000Z", status: "active",
}));
const feed = posts.map((post, rank) => ({ ...post, rank, field: "设计", group: "设计", subcategory: "极简" }));

const stubs: Record<string, string> = {
  "contexts/AuthContext": "export const useAuth = () => ({isAuthenticated: true, user: {id: 'owner', username: '测试作者'}, openLoginModal: () => {}}); export const rememberInviteCodeFromUrl = () => '';",
  "contexts/ThemeContext": "export const useTheme = () => ({resolvedTheme: window.theme});",
  "components/billing/BillingDialogProvider": "export const useBillingDialog = () => ({openBilling: () => {}});",
  "components/home/HomeFirstTopUpBanner": "export default () => null; export const dismissFirstTopUpBannerForToday = () => {}; export const isFirstTopUpBannerDismissedToday = () => true;",
  "components/announcement/AnnouncementModal": "export default () => null;",
  "components/announcement/announcement-content": "export const HOME_ANNOUNCEMENT = {id: 'back-to-top'};",
  "components/announcement/announcement-seen-store": "export const hasSeenAnnouncement = () => true; export const markAnnouncementSeen = () => {}; export const hasAnnouncementForcePending = () => false; export const clearAnnouncementForcePending = () => {}; export const ANNOUNCEMENT_REPLAY_EVENT = 'back-to-top-unused';",
  "components/announcement/announcement-gate": "export const setAnnouncementBlocking = () => {};",
  "components/canvas/ModelSelector": "const options = []; export const useImageModelOptions = () => options; export const ModelSelector = () => null;",
  "components/theme/ThemeModeSwitcher": "export const ThemeModeSwitcher = () => null;",
  "components/auth/CenteredAuthDialog": "export const CenteredAuthDialog = () => null;",
  "components/home/CenteredPromptPanel": "export const CenteredPromptPanel = () => window.React.createElement('p', null, '首页提示词区域');",
  "components/community/UploadDialog": "export default () => null;",
  "components/inspiration/InspirationReactionButton": "export const InspirationReactionButton = () => null;",
  "hooks/useInspirationReactions": "export const useInspirationReactions = () => ({isActive: () => false, toggle: () => {}});",
  "hooks/usePromptDocuments": "const entries = []; export const usePromptDocuments = () => ({entries, busy: false, hasErrors: false, remove: () => {}, clear: () => {}, assertReady: () => entries});",
  "lib/project-history": "export const createWorkspaceHistoryProject = () => {throw new Error('不应创建画布')};",
  "lib/ai": "export const requestAiAuth = () => true;",
  "lib/ai-intent": "export const getExplicitReferenceSearchDecision = () => false;",
  "lib/assistant-model-preference": "export const readPreferredAssistantModelId = () => 'auto'; export const writePreferredAssistantModelId = () => {};",
  "lib/home-prompt-handoff": "export const fitReferencesToBudget = references => ({accepted: references, droppedCount: 0}); export const writeHomePromptHandoff = () => {throw new Error('不应发送提示词')};",
  "lib/prompt-documents": "export const isPromptDocumentFile = () => false; export const formatDocumentsForPrompt = () => '';",
  "lib/workspace-data": "export const BG_GLOW = '';",
  "lib/inspiration-same-style": "export const applyInspirationSameStyle = () => {throw new Error('不应复刻作品')};",
  "lib/inspiration-feed": `export const getInspirationFallbackFeed = () => ${JSON.stringify(feed)}; export const fetchInspirationFeed = async signal => (await fetch('/api/__back-to-top-feed', {signal})).json();`,
};

beforeAll(async () => {
  cache = await mkdtemp(path.join(root, ".tmp-probe/back-to-top-cache-"));
  server = await createServer({
    configFile: false, root, cacheDir: cache,
    optimizeDeps: { noDiscovery: true, include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime", "lucide-react", "wouter", "@radix-ui/react-dialog", "@radix-ui/react-slot", "clsx", "tailwind-merge", "class-variance-authority"] },
    resolve: { alias: { "@": path.join(root, "client/src"), "@shared": path.join(root, "shared") } },
    esbuild: { jsx: "automatic" }, server: { host: "127.0.0.1", port: 0 },
    plugins: [tailwindcss(), {
      name: "返回顶部真实页面浏览器测试", enforce: "pre",
      configureServer(vite) {
        vite.middlewares.use((req, res, next) => {
          if (req.url?.split("?")[0] !== "/__back_to_top") return next();
          res.setHeader("Content-Type", "text/html");
          res.end('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="app" style="position:fixed;inset:0"></div><aside id="independent-scroll" style="position:fixed;left:0;top:0;width:8px;height:100px;overflow:auto;z-index:40"><div style="height:2000px"></div></aside><div style="height:2400px;pointer-events:none"></div><script type="module" src="/__back_to_top_harness.ts"></script></body></html>');
        });
      },
      resolveId(id) {
        if (id === "/__back_to_top_harness.ts") return id;
        const key = Object.keys(stubs).find(key => id.endsWith(`/${key}`) || id.endsWith(`/${key}.tsx`) || id.endsWith(`/${key}.ts`));
        if (key) return `\0back-to-top:${key}`;
      },
      load(id) {
        if (id === "/__back_to_top_harness.ts") return harness;
        if (id.startsWith("\0back-to-top:")) return stubs[id.slice("\0back-to-top:".length)];
      },
    }],
  });
  await server.listen();
  origin = `http://127.0.0.1:${(server.httpServer!.address() as { port: number }).port}`;
  browser = await chromium.launch({ headless: true });
}, 60000);

beforeEach(async () => {
  pageErrors.length = 0;
  requests.length = 0;
  unexpectedRequests.length = 0;
  page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "no-preference" });
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin && url.protocol !== "data:") return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const request = { url: url.pathname, method: route.request().method() };
    requests.push(request);
    let body: unknown;
    if (url.pathname === "/api/community/posts") body = posts;
    else if (url.pathname === "/api/community/settings") body = { isArtist: true, emergencySwitch: false };
    else if (/^\/api\/community\/posts\/post-\d+\/comments$/.test(url.pathname)) body = [];
    else if (url.pathname === "/api/__back-to-top-feed") body = feed;
    else { unexpectedRequests.push(url.pathname); body = { error: "未声明的测试 API" }; }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
});

afterEach(async context => {
  try {
    expect(pageErrors).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
    expect(requests.filter(request => !["GET", "HEAD"].includes(request.method))).toEqual([]);
    results.push({ test: context.task.name, state: context.task.result?.state, requests: [...requests], pageErrors: [...pageErrors] });
  } finally {
    await page?.close();
  }
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (cache) await rm(cache, { recursive: true, force: true });
  await writeFile(path.join(evidenceDir, "back-to-top-evidence.json"), JSON.stringify({ scope: "真实 HomePage、CommunityPage、BackToTopButton、社区卡片和 PostDetailModal；认证/API/非目标重组件隔离，非完整站点 E2E", origin, count: results.filter(result => typeof result.test === "string").length, results }, null, 2));
});

const button = () => page.getByRole("button", { name: "返回顶部", exact: true });
async function openView(view: View, theme = "light", width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${origin}/__back_to_top?view=${view}&theme=${theme}`);
  await button().waitFor({ state: "visible", timeout: 30000 });
  if (view === "community") await page.locator('[data-artx-community-card="post-0"]').waitFor();
  else await page.getByRole("heading", { name: "灵感模板", exact: true }).waitFor();
  return view === "home" ? page.locator("main") : page.locator('[data-artx-community-card="post-0"]').locator("xpath=../..");
}
async function frames() {
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}
async function scrollDeep(scroll: Locator) {
  await scroll.evaluate(element => element.scrollTo({ top: 1200, behavior: "instant" }));
  await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBeGreaterThan(500);
  await frames();
}
async function outsideScroll() {
  return page.evaluate(() => ({ window: window.scrollY, sibling: document.getElementById("independent-scroll")!.scrollTop }));
}
async function seedOutsideScroll() {
  await page.evaluate(() => {
    document.documentElement.style.overflow = "auto";
    document.body.style.overflow = "auto";
    window.scrollTo({ top: 120, behavior: "instant" });
    document.getElementById("independent-scroll")!.scrollTop = 333;
  });
  const state = await outsideScroll();
  expect(state).toEqual({ window: 120, sibling: 333 });
  return state;
}
async function geometry() {
  return button().evaluate(element => {
    const r = element.getBoundingClientRect();
    const css = getComputedStyle(element);
    const owner = element.parentElement!;
    const p = owner.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom,
      ownerPosition: getComputedStyle(owner).position, position: css.position, zIndex: css.zIndex,
      ownerRightGap: p.right - r.right, ownerBottomGap: p.bottom - r.bottom,
      background: css.backgroundColor, color: css.color,
      hit: element.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) };
  });
}

for (const view of ["home", "community"] as const) {
  describe(`${view} 返回顶部真实 Chromium`, () => {
    for (const trigger of ["click", "Enter", "Space"] as const) {
      it(`内部滚动超过500后 ${trigger} 回0，window与独立兄弟保留非零滚动`, async () => {
        const scroll = await openView(view);
        const outside = await seedOutsideScroll();
        await scrollDeep(scroll);
        const before = await geometry();
        if (trigger === "click") await button().click();
        else { await button().focus(); await page.keyboard.press(trigger); }
        await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBe(0);
        expect(await outsideScroll()).toEqual(outside);
        expect(await geometry()).toMatchObject({ x: before.x, y: before.y, hit: true });
      });
    }

    for (const theme of ["light", "dark"] as const) {
      for (const width of [390, 1280]) {
        it(`${theme} ${width}px 顶部及深滚动始终可见、44px且真实命中`, async () => {
          const scroll = await openView(view, theme, width);
          expect(await button().getAttribute("title")).toBe("返回顶部");
          expect(await button().getAttribute("type")).toBe("button");
          const top = await geometry();
          expect(top).toMatchObject({ width: 44, height: 44, position: "absolute", ownerPosition: "relative", zIndex: "30", hit: true,
            background: theme === "dark" ? "rgb(41, 41, 41)" : "rgb(255, 255, 255)",
            color: theme === "dark" ? "rgb(245, 245, 245)" : "rgb(38, 38, 38)" });
          expect(top.ownerRightGap).toBe(24);
          expect(top.ownerBottomGap).toBe(24);
          expect(top.x).toBeGreaterThanOrEqual(0);
          expect(top.y).toBeGreaterThanOrEqual(0);
          expect(top.right).toBeLessThanOrEqual(width);
          expect(top.bottom).toBeLessThanOrEqual(900);
          await scrollDeep(scroll);
          expect(await geometry()).toEqual(top);
          await page.screenshot({ path: path.join(evidenceDir, `back-to-top-${view}-${theme}${width === 390 ? "-390" : ""}.png`) });
          results.push({ view, theme, width, geometry: top, deepScrollTop: await scroll.evaluate(element => element.scrollTop) });
          await button().click();
          await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBe(0);
          expect(await geometry()).toEqual(top);
        });
      }
    }

    it("顶部重复鼠标和键盘激活安全幂等且不触发API变更", async () => {
      const scroll = await openView(view);
      const outside = await seedOutsideScroll();
      for (const trigger of ["click", "click", "Enter", "Space"] as const) {
        if (trigger === "click") await button().click();
        else { await button().focus(); await page.keyboard.press(trigger); }
        await frames();
        expect(await scroll.evaluate(element => element.scrollTop)).toBe(0);
        expect(await outsideScroll()).toEqual(outside);
      }
    });

    it("prefers-reduced-motion 在点击同一任务内立即回0而非平滑动画", async () => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      const scroll = await openView(view);
      const outside = await seedOutsideScroll();
      await scrollDeep(scroll);
      expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(true);
      const immediate = await scroll.evaluate(element => {
        const before = element.scrollTop;
        (document.querySelector('button[aria-label="返回顶部"]') as HTMLButtonElement).click();
        return { before, after: element.scrollTop };
      });
      expect(immediate.before).toBeGreaterThan(500);
      expect(immediate.after).toBe(0);
      expect(await outsideScroll()).toEqual(outside);
      await frames();
      expect(await scroll.evaluate(element => element.scrollTop)).toBe(0);
      results.push({ view, reducedMotion: immediate });
    });

    it("真实滚轮滚动内容后按钮留在原位并可返回顶部", async () => {
      const scroll = await openView(view);
      const before = await geometry();
      const bounds = (await scroll.boundingBox())!;
      await page.mouse.move(bounds.x + Math.min(150, bounds.width / 2), bounds.y + 300);
      await page.mouse.wheel(0, 1200);
      await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBeGreaterThan(500);
      expect(await geometry()).toEqual(before);
      await button().click();
      await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBe(0);
    });
  });
}

for (const theme of ["light", "dark"] as const) {
  it(`community ${theme} 真实详情弹层覆盖按钮，背景回顶不能穿透，关闭后恢复`, async () => {
    const scroll = await openView("community", theme);
    await scrollDeep(scroll);
    const cover = page.locator('[data-artx-community-card="post-8"] button[aria-label^="查看作品"]');
    await cover.scrollIntoViewIfNeeded();
    expect(await scroll.evaluate(element => element.scrollTop)).toBeGreaterThan(500);
    await cover.click();
    const modal = page.getByRole("dialog", { name: "作品详情", exact: true });
    await modal.waitFor();
    const backgroundButton = page.locator('button[aria-label="返回顶部"]');
    const point = await backgroundButton.evaluate(element => {
      const r = element.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, hitButton: element.contains(hit), hitModal: !!hit?.closest('[role="dialog"]') };
    });
    expect(point.hitButton).toBe(false);
    expect(point.hitModal).toBe(true);
    const before = await scroll.evaluate(element => element.scrollTop);
    await page.mouse.click(point.x, point.y);
    await frames();
    expect(await scroll.evaluate(element => element.scrollTop)).toBe(before);
    expect(await modal.count()).toBe(1);
    await page.keyboard.press("Tab");
    expect(await modal.evaluate(element => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });
    expect((await geometry()).hit).toBe(true);
    await button().click();
    await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBe(0);
    results.push({ view: "community", theme, modal: point, backgroundScrollTop: before });
  });
}
