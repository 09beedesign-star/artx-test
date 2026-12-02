import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { assertStripKeptSource, stripSourceComments } from "../../../../shared/strip-source-comments";
import { CommunityPromotionBadge } from "./CommunityBadges";
import {
  buildCommunityBadges,
  COMMUNITY_BADGE_GEOMETRY,
  COMMUNITY_CARD_ROWS,
  estimateBadgeWidth,
  fitCommunityBadges,
  getCommunityPromotion,
} from "./community-card-layout";

function source(file: string) {
  const raw = readFileSync(resolve(__dirname, file), "utf8");
  const stripped = stripSourceComments(raw);
  assertStripKeptSource(raw, stripped);
  return stripped;
}
const pageSource = source("../../pages/CommunityPage.tsx");
const detailSource = source("PostDetailModal.tsx");
const badgesSource = source("CommunityBadges.tsx");

const all = { isAiGenerated: true, isOriginal: true, isOpenSource: true, allowCommercialUse: true };

describe("社区卡片标签单一事实源", () => {
  it("标签按固定顺序构建，未勾选不产生标签", () => {
    expect(buildCommunityBadges(all).map(b => b.label)).toEqual(["AI生成", "原创", "开源", "可商用"]);
    expect(buildCommunityBadges({})).toEqual([]);
    expect(buildCommunityBadges({ isOriginal: true })).toHaveLength(1);
  });

  it("标签在紧凑版基础上放大20%，保持单行", () => {
    expect(COMMUNITY_BADGE_GEOMETRY.fontSize).toBeCloseTo(9 * 1.2);
    expect(COMMUNITY_BADGE_GEOMETRY.horizontalPadding).toBeCloseTo(4 * 1.2);
    expect(COMMUNITY_BADGE_GEOMETRY.rowHeight).toBeCloseTo(18 * 1.2);
    // 原内联样式为 2px 6px 且依赖未定义的 type-micro（继承更大字号）。
    expect(pageSource).not.toContain('padding: "2px 6px"');
    expect(detailSource).not.toContain('padding: "2px 6px"');
    expect(pageSource).not.toContain("flexWrap: \"wrap\"");
  });

  it("宽度不足时按单行截断，超出用省略号，宽卡片全部显示", () => {
    const badges = buildCommunityBadges(all);
    const narrow = fitCommunityBadges(badges, 70);
    expect(narrow.truncated).toBe(true);
    expect(narrow.visible.length).toBeLessThan(4);

    const wide = fitCommunityBadges(badges, 1000);
    expect(wide.truncated).toBe(false);
    expect(wide.visible).toHaveLength(4);

    expect(fitCommunityBadges(badges, 0)).toEqual({ visible: badges, truncated: false });
    expect(fitCommunityBadges([], 30)).toEqual({ visible: [], truncated: false });
  });

  it("宽度估算随字号缩小而变小", () => {
    expect(estimateBadgeWidth("原创")).toBe(Math.ceil(10.8 * 2 + 9.6));
    expect(estimateBadgeWidth("AI生成")).toBeGreaterThan(estimateBadgeWidth("原创"));
  });

  it("卡片内容区每行固定高度，标签数量不影响内部布局", () => {
    expect(COMMUNITY_CARD_ROWS.titleHeight).toBeGreaterThan(0);
    expect(COMMUNITY_CARD_ROWS.badgeRowHeight).toBe(COMMUNITY_BADGE_GEOMETRY.rowHeight);
    expect(pageSource).toContain("data-artx-community-card-content");
    for (const row of ["titleHeight", "descriptionHeight", "actionsHeight", "authorHeight"]) {
      expect(pageSource).toContain(`COMMUNITY_CARD_ROWS.${row}`);
    }
    expect(pageSource).toContain("minHeight: COMMUNITY_CARD_ROWS.buttonHeight");
  });

  it("图片到标签之间没有空标题或空描述的固定占位，顶部间距收紧", () => {
    const start = pageSource.indexOf("data-artx-community-card-content");
    const end = pageSource.indexOf("<CommunityBadges post={post} />", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const content = pageSource.slice(start, end);
    expect(content).toContain('padding: "12px var(--space-md)"');
    expect(content).toMatch(/\{post\.title\?\.trim\(\) && \(\s*<div data-artx-community-title/);
    expect(content).toMatch(/\{post\.description\?\.trim\(\) && \(\s*<div data-artx-community-description/);
    expect(content).not.toContain("minHeight: COMMUNITY_CARD_ROWS.titleHeight");
    expect(content).not.toContain("minHeight: COMMUNITY_CARD_ROWS.descriptionHeight");
  });

  it.each([
    ["无标记", {}, null],
    ["推荐", { siteRecommended: true }, "site"],
    ["热门", { hot: true }, "hot"],
    ["旧双标数据", { siteRecommended: true, hot: true }, "site"],
  ] as const)("推广角标：%s只显示一个且定位图片左上角", (_name, post, kind) => {
    expect(getCommunityPromotion(post)).toBe(kind);
    const node = CommunityPromotionBadge({ post });
    if (!kind) { expect(node).toBeNull(); return; }
    expect(node!.props["data-artx-community-promotion"]).toBe(kind);
    expect(node!.props.children).toBe(kind === "site" ? "站点推荐" : "热门");
    expect(node!.props.style).toMatchObject({ position: "absolute", top: 10, left: 10, pointerEvents: "none" });
  });

  it.each([
    "../../pages/CommunityPage.tsx", "../../pages/ProfilePage.tsx",
    "../../pages/AdminCommunityPage.tsx", "PostDetailModal.tsx",
  ])("%s 的作品图片接入共享推广角标", file => {
    const code = source(file);
    expect(code.match(/<CommunityPromotionBadge post=\{post\} \/>/g)).toHaveLength(1);
  });

  it("卡片与详情都接入共享标签组件，不再各自内联四枚标签", () => {
    expect(pageSource).toContain('<CommunityBadges post={post} />');
    expect(detailSource).toContain('<CommunityBadges post={post} />');
    for (const label of ["AI生成", "原创", "开源", "可商用"]) {
      expect(pageSource).not.toContain(`>${label}<`);
      expect(detailSource).not.toContain(`>${label}<`);
    }
    expect(badgesSource).toContain("data-artx-community-badges-ellipsis");
    expect(badgesSource).toContain("flexWrap: \"nowrap\"");
  });
});
