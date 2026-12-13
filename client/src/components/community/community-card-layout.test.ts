import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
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
const profileSource = source("../../pages/ProfilePage.tsx");
const cardSource = source("CommunityPostCard.tsx");
const detailSource = source("PostDetailModal.tsx");
const badgesSource = source("CommunityBadges.tsx");

const all = { isAiGenerated: true, isOriginal: true, isOpenSource: true, allowCommercialUse: true };

function assertSharedCardConsumer(code: string) {
  const ast = ts.createSourceFile("consumer.tsx", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let imports = 0;
  let mounts = 0;
  const duplicatedModules: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "@/components/community/CommunityPostCard" &&
      node.importClause?.name?.text === "CommunityPostCard") imports++;
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(ast);
      if (tag === "CommunityPostCard") mounts++;
      if (tag === "CommunityPromotionBadge" || tag === "CommunityBadges") duplicatedModules.push(tag);
      if (node.attributes.properties.some(attribute => ts.isJsxAttribute(attribute) &&
        attribute.name.getText(ast) === "data-artx-community-card-content")) duplicatedModules.push("content");
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  expect(imports).toBe(1);
  expect(mounts).toBe(1);
  expect(duplicatedModules).toEqual([]);
}

describe("社区卡片标签单一事实源", () => {
  it.each([["作品社区", pageSource], ["个人作品", profileSource]])("%s 直接消费同一共享卡片而非重复骨架", (_name, code) => {
    assertSharedCardConsumer(code);
  });

  it.each([["作品社区", pageSource], ["个人作品", profileSource]])("%s 消费断言能拦截移除引用与挂载的变异，注释不能伪装成接入", (_name, code) => {
    const withoutImport = code.replace(/import CommunityPostCard from [^;]+;/, "");
    const withoutMount = code.replace("<CommunityPostCard", "<DuplicatedPostCard");
    expect(withoutImport).not.toBe(code);
    expect(withoutMount).not.toBe(code);
    expect(() => assertSharedCardConsumer(withoutImport)).toThrow();
    expect(() => assertSharedCardConsumer(withoutMount)).toThrow();
    const commentOnly = stripSourceComments(withoutMount + "\n// <CommunityPostCard");
    expect(() => assertSharedCardConsumer(commentOnly)).toThrow();
    const inlineCommentOnly = withoutMount + "\nconst marker = null /* <CommunityPostCard */;";
    expect(() => assertSharedCardConsumer(inlineCommentOnly)).toThrow();
  });

  it("共享卡片保留正方形封面、作者、互动及 owner 插槽，个人作品沿用共享详情", () => {
    expect(cardSource).toContain('paddingTop: "100%"');
    expect(cardSource).toContain('objectFit: "cover"');
    expect(cardSource).toContain("by {post.username}");
    expect(cardSource).toContain("data-artx-community-owner-meta");
    expect(cardSource).toContain("data-artx-community-owner-actions");
    expect(profileSource).toContain("<PostDetailModal");
    expect(profileSource).not.toContain("ArtworkFullscreen");
    expect(profileSource).toContain("ownerMeta=");
    expect(profileSource).toContain("ownerActions=");
  });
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
    expect(cardSource).not.toContain('padding: "2px 6px"');
    expect(detailSource).not.toContain('padding: "2px 6px"');
    expect(cardSource).not.toContain("flexWrap: \"wrap\"");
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
    expect(cardSource).toContain("data-artx-community-card-content");
    for (const row of ["titleHeight", "descriptionHeight", "actionsHeight", "authorHeight"]) {
      expect(cardSource).toContain(`COMMUNITY_CARD_ROWS.${row}`);
    }
    expect(cardSource).toContain("minHeight: COMMUNITY_CARD_ROWS.buttonHeight");
  });

  it("图片到标签之间没有空标题或空描述的固定占位，顶部间距收紧", () => {
    const start = cardSource.indexOf("data-artx-community-card-content");
    const end = cardSource.indexOf("<CommunityBadges post={post} />", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const content = cardSource.slice(start, end);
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
    "CommunityPostCard.tsx", "../../pages/AdminCommunityPage.tsx", "PostDetailModal.tsx",
  ])("%s 的作品图片接入共享推广角标", file => {
    const code = source(file);
    expect(code.match(/<CommunityPromotionBadge post=\{post\} \/>/g)).toHaveLength(1);
  });

  it("卡片与详情都接入共享标签组件，不再各自内联四枚标签", () => {
    expect(cardSource).toContain('<CommunityBadges post={post} />');
    expect(detailSource).toContain('<CommunityBadges post={post} />');
    for (const label of ["AI生成", "原创", "开源", "可商用"]) {
      expect(cardSource).not.toContain(`>${label}<`);
      expect(detailSource).not.toContain(`>${label}<`);
    }
    expect(badgesSource).toContain("data-artx-community-badges-ellipsis");
    expect(badgesSource).toContain("flexWrap: \"nowrap\"");
  });
});
