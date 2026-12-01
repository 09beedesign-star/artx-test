import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildCommunityBadges,
  COMMUNITY_BADGE_GEOMETRY,
  COMMUNITY_CARD_ROWS,
  estimateBadgeWidth,
  fitCommunityBadges,
} from "./community-card-layout";

const pageSource = readFileSync(resolve(__dirname, "../../pages/CommunityPage.tsx"), "utf8");
const detailSource = readFileSync(resolve(__dirname, "PostDetailModal.tsx"), "utf8");
const badgesSource = readFileSync(resolve(__dirname, "CommunityBadges.tsx"), "utf8");

const all = { isAiGenerated: true, isOriginal: true, isOpenSource: true, allowCommercialUse: true };

describe("社区卡片标签单一事实源", () => {
  it("标签按固定顺序构建，未勾选不产生标签", () => {
    expect(buildCommunityBadges(all).map(b => b.label)).toEqual(["AI生成", "原创", "开源", "可商用"]);
    expect(buildCommunityBadges({})).toEqual([]);
    expect(buildCommunityBadges({ isOriginal: true })).toHaveLength(1);
  });

  it("标签尺寸显著缩小：字号 9px、横向内边距 4px、单行行高 18px", () => {
    expect(COMMUNITY_BADGE_GEOMETRY.fontSize).toBe(9);
    expect(COMMUNITY_BADGE_GEOMETRY.horizontalPadding).toBe(4);
    expect(COMMUNITY_BADGE_GEOMETRY.rowHeight).toBe(18);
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
    expect(estimateBadgeWidth("原创")).toBe(9 * 2 + 8);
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
