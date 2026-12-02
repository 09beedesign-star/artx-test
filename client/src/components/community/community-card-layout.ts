/**
 * 社区卡片标签布局的单一事实源。
 *
 * 2026-12-01：原卡片/详情各自内联四枚标签，padding 2px 6px + 继承字号，
 * 数量不同会把内容区撑成不同高度。这里统一：
 * - 标签基于紧凑版放大 20%，提升可读性；
 * - 单行 nowrap + 固定行高，超出按可用宽度用「…」替代；
 * - 卡片内容区每行固定高度，标签数量不再影响卡片内部布局。
 */

export interface CommunityBadgeSource {
  isAiGenerated?: boolean;
  isOriginal?: boolean;
  isOpenSource?: boolean;
  allowCommercialUse?: boolean;
}

export interface CommunityBadge {
  key: string;
  label: string;
  color: string;
  background: string;
}

export const COMMUNITY_BADGE_DEFS: ReadonlyArray<Omit<CommunityBadge, "key">> = [
  { label: "AI生成", color: "#6366f1", background: "rgba(99, 102, 241, 0.1)" },
  { label: "原创", color: "#22c55e", background: "rgba(34, 197, 94, 0.1)" },
  { label: "开源", color: "#eab308", background: "rgba(234, 179, 8, 0.1)" },
  { label: "可商用", color: "#a855f7", background: "rgba(168, 85, 247, 0.1)" },
];

export interface CommunityBadgeGeometry {
  fontSize: number;
  horizontalPadding: number;
  gap: number;
  rowHeight: number;
  ellipsisWidth: number;
}

/** 缩小后的标签尺寸口径；测试与渲染都从这里读，避免两处漂移。 */
export const COMMUNITY_BADGE_GEOMETRY: CommunityBadgeGeometry = {
  fontSize: 10.8,
  horizontalPadding: 4.8,
  gap: 4.8,
  rowHeight: 21.6,
  ellipsisWidth: 14.4,
};

const BADGE_FLAGS: ReadonlyArray<{ key: keyof CommunityBadgeSource; index: number }> = [
  { key: "isAiGenerated", index: 0 },
  { key: "isOriginal", index: 1 },
  { key: "isOpenSource", index: 2 },
  { key: "allowCommercialUse", index: 3 },
];

export function buildCommunityBadges(post: CommunityBadgeSource): CommunityBadge[] {
  const badges: CommunityBadge[] = [];
  for (const { key, index } of BADGE_FLAGS) {
    if (!post[key]) continue;
    const def = COMMUNITY_BADGE_DEFS[index];
    badges.push({ key: String(key), label: def.label, color: def.color, background: def.background });
  }
  return badges;
}

/** 单个标签的估算占位宽度（中文按 1 字宽 ≈ fontSize，ASCII 按 0.6）。 */
export function estimateBadgeWidth(label: string, geometry = COMMUNITY_BADGE_GEOMETRY): number {
  const ascii = (label.match(/[\x00-\x7f]/g) || []).length;
  const cjk = label.length - ascii;
  return Math.ceil(ascii * geometry.fontSize * 0.6 + cjk * geometry.fontSize + geometry.horizontalPadding * 2);
}

export interface FittedBadges {
  visible: CommunityBadge[];
  truncated: boolean;
}

/**
 * 按可用宽度计算单行能显示的标签；放不下的部分统一用「…」表示。
 * 宽度为 0/无效时按全部可见处理（首帧未测量完成不能把标签闪没）。
 */
export function fitCommunityBadges(
  badges: CommunityBadge[],
  availableWidth: number,
  geometry = COMMUNITY_BADGE_GEOMETRY
): FittedBadges {
  if (badges.length === 0 || !Number.isFinite(availableWidth) || availableWidth <= 0) {
    return { visible: badges, truncated: false };
  }
  const visible: CommunityBadge[] = [];
  let used = 0;
  for (let i = 0; i < badges.length; i++) {
    const badgeWidth = estimateBadgeWidth(badges[i].label, geometry);
    const nextWidth = used + (visible.length ? geometry.gap : 0) + badgeWidth;
    // 为可能存在的省略号预留位置：只要还有后续标签，就先扣掉省略号宽度。
    const reserved = i < badges.length - 1 ? geometry.ellipsisWidth + geometry.gap : 0;
    if (nextWidth + reserved > availableWidth) {
      return { visible, truncated: true };
    }
    used = nextWidth;
    visible.push(badges[i]);
  }
  return { visible, truncated: false };
}

export interface CommunityPromotionSource {
  siteRecommended?: boolean;
  hot?: boolean;
}

/** 旧数据若同时带两项，统一只展示站点推荐；下次后台选择由服务端收敛。 */
export function getCommunityPromotion(post: CommunityPromotionSource): "site" | "hot" | null {
  return post.siteRecommended ? "site" : post.hot ? "hot" : null;
}

/** 有内容的行保持固定行高，空标题/描述不再预留空白。 */
export const COMMUNITY_CARD_ROWS = {
  titleHeight: 20,
  descriptionHeight: 18,
  badgeRowHeight: COMMUNITY_BADGE_GEOMETRY.rowHeight,
  actionsHeight: 24,
  authorHeight: 20,
  buttonHeight: 44,
} as const;
