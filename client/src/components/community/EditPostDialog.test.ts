import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
let server: ViteDevServer;
let browser: Browser;
let page: Page;
let temp: string;
let origin: string;
const harness = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import EditPostDialog from '/client/src/components/community/EditPostDialog.tsx';
window.React = React;
window.auth = {isAuthenticated: true, user: {id: 'owner'}};
localStorage.setItem('artx-auth-session', JSON.stringify({token: 'token-owner', user: {id: 'owner'}}));
window.theme = 'light';
window.post = {id: 'post-1', userId: 'owner', username: '作者', imageUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', title: '原作品', description: '原文案', creativeProcess: '原思路', prompt: '原提示词', tags: ['minimalist', '旧自定义标签'], isAiGenerated: true, isOriginal: false, isOpenSource: true, allowCommercialUse: false, likes: 0, commentsCount: 0, favoritesCount: 0, viewsCount: 0, createdAt: ''};
window.open = true;
window.requests = [];
window.saved = [];
window.deleted = [];
window.closeCount = 0;
window.mode = 'success';
window.createdUrls = [];
window.revokedUrls = [];
const originalCreate = URL.createObjectURL.bind(URL);
const originalRevoke = URL.revokeObjectURL.bind(URL);
URL.createObjectURL = blob => { const url = originalCreate(blob); window.createdUrls.push(url); return url; };
URL.revokeObjectURL = url => { window.revokedUrls.push(url); originalRevoke(url); };
const originalFetch = window.fetch.bind(window);
window.fetch = async (url, options) => {
 if (!String(url).startsWith('/api/community/posts/')) return originalFetch(url, options);
 const entries = options.body ? Object.fromEntries([...options.body.entries()].map(([key, value]) => [key, value instanceof File ? {name: value.name, type: value.type, size: value.size} : value])) : null;
 window.requests.push({url, method: options.method, entries, headers: options.headers});
 const result = () => new Response(JSON.stringify(window.mode === 'fail' ? {error: '服务暂不可用'} : options.method === 'DELETE' ? {success: true} : {...window.post, id: String(url).split('/').pop(), title: entries.title}), {status: window.mode === 'fail' ? 500 : 200, headers: {'Content-Type': 'application/json'}});
 if (window.mode === 'hold') return new Promise(resolve => { window.release = () => resolve(result()); });
 return result();
};
const app = createRoot(document.getElementById('app'));
window.render = () => flushSync(() => app.render(React.createElement(EditPostDialog, {
 post: window.post, open: window.open,
 onOpenChange: open => {window.open = open; if (!open) window.closeCount++; window.render();},
 onSaved: post => window.saved.push(post), onDeleted: id => window.deleted.push(id),
})));
window.render();
`;

beforeAll(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), "edit-post-dialog-test-"));
  server = await createServer({
    configFile: false, root, cacheDir: path.join(temp, "cache"),
    resolve: { alias: { "@": path.join(root, "client/src") } },
    esbuild: { jsx: "automatic" },
    server: { host: "127.0.0.1", port: 0 },
    plugins: [{
      name: "编辑作品专用行为测试",
      enforce: "pre",
      configureServer(vite) {
        vite.middlewares.use((req, res, next) => {
          if (req.url !== "/__edit_post") return next();
          res.setHeader("Content-Type", "text/html");
          res.end('<button id="opener">编辑入口</button><div id="app"></div><script>document.getElementById("opener").focus()</script><script type="module" src="/__edit_post_harness.ts"></script>');
        });
      },
      resolveId(id) {
        if (id === "/__edit_post_harness.ts") return id;
        if (/\/contexts\/AuthContext(?:\.tsx)?$/.test(id)) return "\0edit-auth";
        if (/\/contexts\/ThemeContext(?:\.tsx)?$/.test(id)) return "\0edit-theme";
      },
      load(id) {
        if (id === "/__edit_post_harness.ts") return harness;
        if (id === "\0edit-auth") return "export const useAuth = () => window.auth;";
        if (id === "\0edit-theme") return "export const useTheme = () => ({resolvedTheme: window.theme});";
      },
    }],
  });
  await server.listen();
  origin = `http://127.0.0.1:${(server.httpServer!.address() as { port: number }).port}`;
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
  page.setDefaultTimeout(3000);
  page.on("pageerror", error => console.error("编辑弹窗测试页面异常", error.message));
  page.on("console", message => { if (message.type() === "error") console.error("编辑弹窗测试页面错误", message.text()); });
}, 60000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (temp) await rm(temp, { recursive: true, force: true });
});

beforeEach(async () => {
  await page.goto(`${origin}/__edit_post`);
  await page.getByRole("dialog").waitFor();
});

async function state() {
  return page.evaluate(() => {
    const w = window as any;
    return { requests: w.requests, saved: w.saved, deleted: w.deleted, closed: w.closeCount, created: w.createdUrls, revoked: w.revokedUrls };
  });
}
async function settle() {
  await page.waitForFunction(() => !document.querySelector('[role="dialog"][aria-busy="true"], [role="alertdialog"][aria-busy="true"]'));
}

// 所有断言均针对真实 DOM、表单请求或回调，不读取组件源码。
describe("EditPostDialog 真实浏览器行为", () => {
  it("完整回填，保留自定义标签，父层重渲染不覆盖草稿", async () => {
    expect(await page.getByLabel("作品名称", { exact: false }).inputValue()).toBe("原作品");
    expect(await page.getByLabel("描述文案", { exact: false }).inputValue()).toBe("原文案");
    expect(await page.getByLabel("创作思路", { exact: true }).inputValue()).toBe("原思路");
    expect(await page.getByLabel("提示词", { exact: true }).inputValue()).toBe("原提示词");
    expect(await page.getByLabel("旧自定义标签", { exact: true }).isChecked()).toBe(true);
    expect(await page.getByLabel("此作品为 AI 生成", { exact: true }).isChecked()).toBe(true);
    expect(await page.getByLabel("此作品为原创", { exact: true }).isChecked()).toBe(false);
    expect(await page.getByAltText("作品图片完整预览").evaluate(img => getComputedStyle(img).objectFit)).toBe("contain");
    await page.getByLabel("作品名称", { exact: false }).fill("未保存草稿");
    await page.evaluate(() => { const w = window as any; w.post = { ...w.post, title: "外部重渲染" }; w.render(); });
    expect(await page.getByLabel("作品名称", { exact: false }).inputValue()).toBe("未保存草稿");
  });

  it("未更换图片时不上传 image，保存所有字段和四个布尔字符串", async () => {
    await page.getByLabel("作品名称", { exact: false }).fill("  新作品  ");
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    await settle();
    const result = await state();
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]).toMatchObject({ url: "/api/community/posts/post-1", method: "PATCH", headers: { Authorization: "Bearer token-owner" }, entries: { title: "新作品", description: "原文案", creativeProcess: "原思路", prompt: "原提示词", tags: '["minimalist","旧自定义标签"]', isAiGenerated: "true", isOriginal: "false", isOpenSource: "true", allowCommercialUse: "false" } });
    expect(result.requests[0].entries.image).toBeUndefined();
    expect(result.saved).toHaveLength(1);
    expect(result.saved[0].title).toBe("新作品");
    expect(result.closed).toBe(1);
  });

  it("保存失败保留表单；禁止双击、ESC 和按钮关窗，允许重试", async () => {
    await page.evaluate(() => { (window as any).mode = "hold"; });
    await page.getByLabel("作品名称", { exact: false }).fill("保留草稿");
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    await page.evaluate(() => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await page.keyboard.press("Escape");
    expect(await page.getByRole("button", { name: "取消", exact: true }).isDisabled()).toBe(true);
    expect(await page.getByRole("dialog").count()).toBe(1);
    expect((await state()).requests).toHaveLength(1);
    await page.evaluate(() => { const w = window as any; w.mode = "fail"; w.release(); });
    await settle();
    expect(await page.getByRole("alert").innerText()).toContain("服务暂不可用");
    expect(await page.getByLabel("作品名称", { exact: false }).inputValue()).toBe("保留草稿");
    expect((await state()).saved).toHaveLength(0);
    await page.evaluate(() => { (window as any).mode = "success"; });
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    await settle();
    expect((await state()).saved).toHaveLength(1);
  });

  it("图片校验拒绝不支持格式、空文件、超 10MB，多图不静默取首张", async () => {
    for (const [name, mimeType, buffer, message] of [
      ["bad.gif", "image/gif", Buffer.from("gif"), "仅支持"],
      ["empty.png", "image/png", Buffer.alloc(0), "不能为空"],
      ["large.png", "image/png", Buffer.alloc(10 * 1024 * 1024 + 1), "不能超过 10MB"],
    ] as const) {
      await page.getByLabel("更换作品图片", { exact: true }).setInputFiles({ name, mimeType, buffer });
      expect(await page.getByRole("alert").innerText()).toContain(message);
    }
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.items.add(new File(["a"], "a.png", { type: "image/png" }));
      data.items.add(new File(["b"], "b.png", { type: "image/png" }));
      document.querySelector('img[alt="作品图片完整预览"]')!.parentElement!.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: data }));
    });
    expect(await page.getByRole("alert").innerText()).toContain("只能更换一张");
    expect((await state()).created).toHaveLength(0);
  });

  it("点击及拖入更换图片，撤销旧 Blob URL，关闭后释放当前 URL", async () => {
    await page.getByLabel("更换作品图片", { exact: true }).setInputFiles({ name: "one.png", mimeType: "image/png", buffer: Buffer.from("one") });
    await page.waitForFunction(() => (window as any).createdUrls.length === 1);
    await page.evaluate(() => {
      const data = new DataTransfer(); data.items.add(new File(["two"], "two.webp", { type: "image/webp" }));
      document.querySelector('img[alt="作品图片完整预览"]')!.parentElement!.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: data }));
    });
    await page.waitForFunction(() => (window as any).createdUrls.length === 2);
    let result = await state();
    expect(result.revoked).toContain(result.created[0]);
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    await settle();
    result = await state();
    expect(result.requests[0].entries.image).toMatchObject({ name: "two.webp", type: "image/webp", size: 3 });
    expect(result.revoked).toEqual(result.created);
  });

  it("切换作品与重新打开会重置，旧保存响应不回调也不关闭新作品", async () => {
    await page.evaluate(() => { (window as any).mode = "hold"; });
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    await page.evaluate(() => { const w = window as any; w.post = { ...w.post, id: "post-2", title: "另一作品" }; w.render(); w.release(); });
    await settle();
    expect(await page.getByLabel("作品名称", { exact: false }).inputValue()).toBe("另一作品");
    expect((await state()).saved).toHaveLength(0);
    expect((await state()).closed).toBe(0);
    await page.getByLabel("作品名称", { exact: false }).fill("临时修改");
    await page.getByRole("button", { name: "取消", exact: true }).click();
    await page.evaluate(() => { const w = window as any; w.open = true; w.render(); });
    expect(await page.getByLabel("作品名称", { exact: false }).inputValue()).toBe("另一作品");
  });

  it("换账号或令牌变化后的旧响应不能成功回调", async () => {
    await page.evaluate(() => { (window as any).mode = "hold"; });
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    await page.evaluate(() => {
      const w = window as any; w.auth = { isAuthenticated: true, user: { id: "someone-else" } };
      localStorage.setItem("artx-auth-session", JSON.stringify({ token: "new-token" }));
      w.render(); w.release();
    });
    await settle();
    expect((await state()).saved).toHaveLength(0);
    expect((await state()).closed).toBe(0);
    expect(await page.getByRole("button", { name: "保存修改", exact: true }).isDisabled()).toBe(true);
    expect(await page.getByRole("alert").innerText()).toContain("作品所属账号");
  });

  it("删除需二次确认，失败保留内容，成功发 DELETE 并通知下架", async () => {
    await page.getByRole("button", { name: "删除作品", exact: true }).click();
    expect((await state()).requests).toHaveLength(0);
    expect(await page.getByRole("alertdialog", { name: "删除作品", exact: true }).getAttribute("aria-describedby")).toBeTruthy();
    expect(await page.getByRole("alertdialog").locator("p").innerText()).toBe("删除该作品同时也会在社区下架，你确定吗？");
    await page.getByRole("button", { name: "我再想想", exact: true }).click();
    expect((await state()).requests).toHaveLength(0);
    await page.getByRole("button", { name: "删除作品", exact: true }).click();
    await page.evaluate(() => { (window as any).mode = "fail"; });
    await page.getByRole("button", { name: "确定删除", exact: true }).click();
    await settle();
    expect((await state()).deleted).toHaveLength(0);
    expect(await page.getByRole("alert").innerText()).toContain("服务暂不可用");
    expect(await page.locator("#edit-post-title").inputValue()).toBe("原作品");
    await page.evaluate(() => { (window as any).mode = "success"; });
    await page.getByRole("button", { name: "确定删除", exact: true }).click();
    await settle();
    expect((await state()).requests[1]).toMatchObject({ method: "DELETE", url: "/api/community/posts/post-1" });
    expect((await state()).deleted).toEqual(["post-1"]);
  });

  it("删除作品区域打开独立 body 确认层，遮挡编辑内容并将焦点安全归还", async () => {
    const section = page.getByRole("region", { name: "删除作品", exact: true });
    expect(await section.locator("p").first().innerText()).toBe("删除作品");
    expect(await page.getByText("危险区", { exact: true }).count()).toBe(0);
    await page.getByLabel("作品名称", { exact: false }).fill("确认时保留的草稿");
    const trigger = section.getByRole("button", { name: "删除作品", exact: true });
    await trigger.click();
    const confirmation = page.getByRole("alertdialog", { name: "删除作品", exact: true });
    expect(await confirmation.evaluate(element => element.parentElement === document.body)).toBe(true);
    expect(await page.locator('[role="dialog"]').getAttribute("aria-hidden")).toBe("true");
    expect(await page.getByRole("dialog").count()).toBe(0);
    expect(await page.locator("#edit-post-title").inputValue()).toBe("确认时保留的草稿");
    expect(await confirmation.evaluate(element => element.contains(document.activeElement))).toBe(true);
    await page.getByRole("button", { name: "确定删除", exact: true }).focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    expect(await confirmation.evaluate(element => element.contains(document.activeElement))).toBe(true);
    await page.mouse.click(3, 3);
    expect(await confirmation.count()).toBe(1);
    await page.evaluate(() => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect((await state()).requests).toEqual([]);
    await page.getByRole("button", { name: "我再想想", exact: true }).click();
    await confirmation.waitFor({ state: "detached" });
    await expect.poll(() => trigger.evaluate(element => element === document.activeElement)).toBe(true);
    expect(await page.getByLabel("作品名称", { exact: false }).inputValue()).toBe("确认时保留的草稿");
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "detached" });
    expect((await state()).closed).toBe(1);
  });

  it("删除等待时禁止重入、ESC 和取消，失败后恢复重试", async () => {
    await page.getByRole("button", { name: "删除作品", exact: true }).click();
    await page.evaluate(() => { (window as any).mode = "hold"; });
    const confirm = page.getByRole("button", { name: "确定删除", exact: true });
    await confirm.evaluate(element => { (element as HTMLButtonElement).click(); (element as HTMLButtonElement).click(); });
    await page.waitForFunction(() => (window as any).requests.length === 1);
    expect(await confirm.isDisabled()).toBe(true);
    expect(await page.getByRole("button", { name: "我再想想", exact: true }).isDisabled()).toBe(true);
    expect(await page.getByRole("alertdialog").getAttribute("aria-busy")).toBe("true");
    await page.keyboard.press("Escape");
    expect(await page.getByRole("alertdialog").count()).toBe(1);
    expect((await state()).closed).toBe(0);
    expect((await state()).requests).toHaveLength(1);
    await page.evaluate(() => { const w = window as any; w.mode = "fail"; w.release(); });
    await settle();
    expect(await page.getByRole("alert").innerText()).toBe("服务暂不可用");
    expect(await confirm.isEnabled()).toBe(true);
    expect(await page.getByRole("button", { name: "我再想想", exact: true }).isEnabled()).toBe(true);
    expect((await state()).deleted).toEqual([]);
    await page.getByRole("button", { name: "我再想想", exact: true }).click();
    await page.getByRole("button", { name: "取消", exact: true }).click();
    expect((await state()).closed).toBe(1);
  });

  for (const rerender of [false, true]) {
    it(`删除途中${rerender ? "换账号" : "仅换令牌"}后旧响应不删除也不关闭`, async () => {
      await page.getByRole("button", { name: "删除作品", exact: true }).click();
      await page.evaluate(() => { (window as any).mode = "hold"; });
      await page.getByRole("button", { name: "确定删除", exact: true }).click();
      await page.evaluate(rerender => {
        const w = window as any;
        localStorage.setItem("artx-auth-session", JSON.stringify({ token: "changed-token", user: { id: "other" } }));
        if (rerender) { w.auth = { isAuthenticated: true, user: { id: "other" } }; w.render(); }
        w.release();
      }, rerender);
      await settle();
      expect((await state()).deleted).toEqual([]);
      expect((await state()).closed).toBe(0);
      expect(await page.getByRole("alert").innerText()).toContain(rerender ? "作品所属账号" : "登录身份已变化");
      if (!rerender) {
        await page.getByRole("button", { name: "确定删除", exact: true }).click();
        expect((await state()).requests).toHaveLength(1);
      }
    });
  }

  it("必填内容与标签上限阻止请求，输入字段具有长度限制", async () => {
    const title = page.getByLabel("作品名称", { exact: false });
    await title.fill(" ");
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    expect(await page.getByRole("alert").innerText()).toContain("作品名称必填");
    expect((await state()).requests).toHaveLength(0);
    expect(await title.getAttribute("maxlength")).toBe("200");
    expect(await page.getByLabel("描述文案", { exact: false }).getAttribute("maxlength")).toBe("10000");
    expect(await page.getByLabel("创作思路", { exact: true }).getAttribute("maxlength")).toBe("10000");
    expect(await page.getByLabel("提示词", { exact: true }).getAttribute("maxlength")).toBe("20000");
    await title.fill("有效名称");
    await page.getByLabel("极简", { exact: true }).uncheck();
    await page.getByLabel("旧自定义标签", { exact: true }).click();
    expect(await page.getByLabel("旧自定义标签", { exact: true }).count()).toBe(0);
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    expect(await page.getByRole("alert").innerText()).toContain("请选择 1–20");
    expect((await state()).requests).toHaveLength(0);
  });

  it("管理员下架作品不可编辑复活，但本人仍能删除", async () => {
    await page.evaluate(() => {
      const w = window as any;
      w.open = false; w.render();
      w.post = { ...w.post, status: "removed" };
      w.open = true; w.render();
    });
    expect(await page.getByRole("button", { name: "保存修改", exact: true }).isDisabled()).toBe(true);
    await page.evaluate(() => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(await page.getByRole("alert").innerText()).toContain("已下架");
    expect((await state()).requests).toHaveLength(0);
    await page.getByRole("button", { name: "删除作品", exact: true }).click();
    await page.getByRole("button", { name: "确定删除", exact: true }).click();
    await settle();
    expect((await state()).deleted).toEqual(["post-1"]);
    expect((await state()).requests[0].method).toBe("DELETE");
  });

  it("已有 20 个标签时禁止继续添加，但不截断旧标签", async () => {
    await page.evaluate(() => {
      const w = window as any; w.open = false; w.render();
      w.post = { ...w.post, tags: Array.from({ length: 20 }, (_, i) => `自定义-${i}`) };
      w.open = true; w.render();
    });
    await page.getByLabel("极简", { exact: true }).click();
    expect(await page.getByRole("alert").innerText()).toContain("最多选择 20");
    expect(await page.getByLabel("极简", { exact: true }).isChecked()).toBe(false);
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    await settle();
    expect(JSON.parse((await state()).requests[0].entries.tags)).toHaveLength(20);
  });

  it("上下文尚未重渲染时令牌变化也会忽略旧响应并阻止继续提交", async () => {
    await page.evaluate(() => { (window as any).mode = "hold"; });
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    await page.evaluate(() => {
      localStorage.setItem("artx-auth-session", JSON.stringify({ token: "changed-without-render" }));
      (window as any).release();
    });
    await settle();
    expect((await state()).saved).toHaveLength(0);
    expect(await page.getByRole("alert").innerText()).toContain("登录身份已变化");
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    expect((await state()).requests).toHaveLength(1);
  });

  it("旧删除响应不能下架新作品，关闭重开后旧请求也不能回调", async () => {
    await page.getByRole("button", { name: "删除作品", exact: true }).click();
    await page.evaluate(() => { (window as any).mode = "hold"; });
    await page.getByRole("button", { name: "确定删除", exact: true }).click();
    await page.evaluate(() => {
      const w = window as any; w.open = false; w.render();
      w.post = { ...w.post, id: "post-2", title: "新作品" }; w.open = true; w.render(); w.release();
    });
    await settle();
    expect((await state()).deleted).toHaveLength(0);
    expect((await state()).closed).toBe(0);
    expect(await page.getByLabel("作品名称", { exact: false }).inputValue()).toBe("新作品");
  });

  it("异常成功响应不能假成功或关窗", async () => {
    await page.evaluate(() => {
      window.fetch = async () => new Response(JSON.stringify({ success: true }), { status: 200 });
    });
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    await settle();
    expect(await page.getByRole("alert").innerText()).toContain("保存结果异常");
    expect((await state()).saved).toHaveLength(0);
    expect((await state()).closed).toBe(0);
    await page.getByRole("button", { name: "删除作品", exact: true }).click();
    await page.evaluate(() => { window.fetch = async () => new Response("{}", { status: 200 }); });
    await page.getByRole("button", { name: "确定删除", exact: true }).click();
    await settle();
    expect(await page.getByRole("alert").innerText()).toContain("删除结果异常");
    expect((await state()).deleted).toHaveLength(0);
  });

  it("body portal 阻穿、焦点留在弹窗，ESC 关闭并恢复入口焦点，兼容深色", async () => {
    expect(await page.getByRole("dialog").evaluate(el => el.parentElement === document.body)).toBe(true);
    expect(await page.getByLabel("作品名称", { exact: false }).evaluate(el => el === document.activeElement)).toBe(true);
    await page.getByRole("button", { name: "保存修改", exact: true }).focus();
    await page.keyboard.press("Tab");
    expect(await page.getByRole("dialog").evaluate(el => el.contains(document.activeElement))).toBe(true);
    await page.mouse.click(3, 3);
    expect(await page.getByRole("dialog").count()).toBe(1);
    expect(await page.locator("body").evaluate(el => getComputedStyle(el).pointerEvents)).toBe("none");
    await page.evaluate(() => { const w = window as any; w.theme = "dark"; w.render(); });
    expect(await page.getByRole("dialog").evaluate(el => getComputedStyle(el).backgroundColor)).toBe("rgb(30, 30, 30)");
    await page.keyboard.press("Escape");
    expect(await page.getByRole("dialog").count()).toBe(0);
    await page.waitForFunction(() => document.activeElement?.id === "opener");
    expect(await page.locator("#opener").evaluate(el => el === document.activeElement)).toBe(true);
  });
});
