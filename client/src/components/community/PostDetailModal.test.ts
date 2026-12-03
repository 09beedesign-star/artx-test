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
          return React.createElement(React.Fragment, null,
            React.createElement("button", { id: "open-detail", onClick: () => setOpen(true) }, "查看作品"),
            React.createElement(PostDetailModal, {
              post: window.testPost, open, onOpenChange: setOpen, isDark: false,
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
        builder.onLoad({ filter: /.*/, namespace: "test" }, () => ({ contents: 'export const useAuth = () => ({ user: { id: "reader" } });' }));
      },
    }],
  });
  bundle = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true });
}, 30000);

afterAll(async () => { await browser?.close(); });

async function mount(width = 1280, height = 800, imageWidth = 1600, imageHeight = 900) {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(3000);
  page.on("pageerror", error => { console.error("详情测试页面错误", error.message); });
  await page.setContent('<style>:root{--space-xs:4px;--space-sm:8px;--space-md:16px;--space-lg:24px;--radius-lg:12px;--radius-xl:16px}*{box-sizing:border-box}body{margin:0;font:14px sans-serif}</style><div style="transform:translate(20px,20px);overflow:hidden;width:260px;height:160px"><div id="app"></div></div>');
  await page.evaluate(({ imageWidth, imageHeight }) => {
    const state = window as any;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${imageWidth}" height="${imageHeight}"><rect width="100%" height="100%" fill="#5471ff"/><rect x="1" y="1" width="${imageWidth - 2}" height="${imageHeight - 2}" fill="none" stroke="#ff5353" stroke-width="2"/></svg>`;
    state.testPost = {
      id: "post-1", userId: "author", username: "创作者", title: "完整作品", description: "完整描述",
      imageUrl: `data:image/svg+xml,${encodeURIComponent(svg)}`, prompt: "测试提示词",
      creativeProcess: "第一步\n第二步", tags: ["minimalist", "自定义标签"],
      createdAt: "2026-12-03T00:00:00.000Z", siteRecommended: true,
      isOriginal: true, likes: 0, commentsCount: 1, favoritesCount: 0, viewsCount: 0,
    };
    state.copied = []; state.applied = []; state.requests = [];
    window.fetch = async (url, init) => {
      state.requests.push({ url, method: init?.method || "GET", body: init?.body });
      return new Response(JSON.stringify(init?.method === "POST"
        ? { id: "new-comment", username: "读者", content: JSON.parse(String(init.body)).content, createdAt: "2026-12-03T00:00:00.000Z" }
        : [{ id: "old-comment", username: "已有读者", content: "已有评论", createdAt: "2026-12-03T00:00:00.000Z" }]), { headers: { "Content-Type": "application/json" } });
    };
  }, { imageWidth, imageHeight });
  await page.addScriptTag({ content: bundle });
  await page.locator("#open-detail").click();
  await page.getByRole("dialog").waitFor();
  await page.locator(".community-post-detail-image img").evaluate(async (image: HTMLImageElement) => { await image.decode(); });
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
