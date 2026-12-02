import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripSourceComments } from "../../../shared/strip-source-comments";

const raw = readFileSync(resolve(__dirname, "AdminCommunityPage.tsx"), "utf8");
const src = stripSourceComments(raw);

/** 只切「作品管理」tab，避免把用户管理/系统设置里的同名写法算进来。 */
function postsTab() {
  const start = src.indexOf('{activeTab === "posts" && (');
  const end = src.indexOf('{activeTab === "settings" && (', start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

const gridConst = () => src.slice(src.indexOf("const POST_GRID_CLASS"), src.indexOf("const cardButtonBase"));
const describePostFn = () => src.slice(src.indexOf("function describePost"), src.indexOf("export default function AdminCommunityPage"));
const removeDialogBlock = () => src.slice(src.indexOf("data-artx-admin-remove-dialog"));

describe("社区管理 · 作品管理卡片化", () => {
  it("注释剥离生效且没有误删实现代码", () => {
    expect(raw.length).toBeGreaterThan(src.length);
    expect(src).toContain("export default function AdminCommunityPage()");
    expect(src).toContain("data-artx-admin-post-grid");
    expect(src).toContain("data-artx-admin-remove-dialog");
  });

  it("作品列表改为卡片网格，一行最多 5 个，旧纵向列表已移除", () => {
    const tab = postsTab();
    expect(tab).toContain("className={POST_GRID_CLASS}");
    expect(tab).toContain('data-artx-admin-post-grid=""');
    expect(tab).toContain('data-artx-admin-post-card=""');
    expect(tab).toContain('aspectRatio: "4 / 3"');

    const grid = gridConst();
    expect(grid).toMatch(/grid-cols-2[\s\S]*md:grid-cols-3[\s\S]*lg:grid-cols-4[\s\S]*xl:grid-cols-5/);
    expect(grid).not.toMatch(/grid-cols-(?:[6-9]|1[0-9])/);

    // 旧实现：一列纵向 flex 列表 + 60px 缩略图，改回它就等于没做卡片化。
    expect(tab).not.toContain('display: "flex", flexDirection: "column", gap: "var(--space-sm)"');
    expect(tab).not.toContain('width: "60px"');
    expect(tab).not.toContain('placeholder="post-xxx"');
  });

  it("每张卡片都有一键下架 / 站点推荐 / 上热门三个按钮和状态描述", () => {
    const tab = postsTab();
    expect(tab).toContain('data-artx-admin-remove=""');
    expect(tab).toContain('data-artx-admin-site=""');
    expect(tab).toContain('data-artx-admin-hot=""');
    expect(tab).toContain("一键下架");
    expect(tab).toContain("站点推荐");
    expect(tab).toContain("上热门");
    expect(tab).toContain('data-artx-admin-post-status=""');
    expect(tab).toContain("{describePost(post)}");

    const fn = describePostFn();
    expect(fn.length).toBeGreaterThan(80);
    expect(fn).toContain("已下架 · 原因");
    expect(fn).toContain("违反社区公约");
    expect(fn).toContain("站点推荐");
    expect(fn).toContain("热门");
  });

  it("一键下架先弹出下架原因通知，确认后才提交下架并通知艺术家", () => {
    const block = removeDialogBlock();
    expect(block).toContain('data-artx-admin-remove-reason=""');
    expect(block).toContain('data-artx-admin-remove-confirm=""');
    expect(block).toContain("确认下架并通知艺术家");
    expect(block).toContain("document.body");
    expect(block).toContain('aria-label="下架原因通知"');

    expect(src).toContain("function openRemoveDialog(post: Post)");
    expect(src).toContain("setRemoveDialogPost(post)");
    expect(src).toContain('"/api/community/admin/remove-post"');
    expect(src).toContain('reason: removeReason.trim() || "违反社区公约"');
    expect(src).toContain("艺术家端将收到下架原因通知");

    // 旧的「手填作品 ID」表单必须彻底不存在，否则卡片按钮只是摆设。
    expect(src).not.toContain("value={removePostId}");
    expect(src).not.toContain('placeholder="post-xxx"');
  });

  it("推荐 / 热门走超管标记接口，作品列表读取含已下架的全量", () => {
    expect(src).toContain("`/api/community/admin/posts/${post.id}/flag`");
    expect(src).toContain("JSON.stringify({ kind, enabled })");
    expect(src).toContain('kind: "site" | "hot"');
    expect(src).toContain('"/api/community/posts?includeRemoved=true"');
    expect(src).toContain("describePost(post)");
    const tab = postsTab();
    expect(tab).toContain('aria-pressed={promotion === "site"}');
    expect(tab).toContain('aria-pressed={promotion === "hot"}');
    expect(tab).toContain('handleSetFlag(post, "site", promotion !== "site")');
    expect(tab).toContain('handleSetFlag(post, "hot", promotion !== "hot")');
    expect(tab).toContain("站点推荐与热门二选一，选择后自动替换");
  });
});
