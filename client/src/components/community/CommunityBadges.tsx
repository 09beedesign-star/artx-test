/**
 * CommunityBadges — 社区卡片/详情复用的标签行
 * 统一使用 community-card-layout 的单一事实源：小尺寸、单行、超出用「…」。
 */
import React, { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  buildCommunityBadges,
  COMMUNITY_BADGE_GEOMETRY,
  fitCommunityBadges,
  getCommunityPromotion,
  type CommunityPromotionSource,
  type CommunityBadgeSource,
} from "./community-card-layout";

/** 图片左上角的推广角标，与下方作品声明标签分离，始终只显示一项。 */
export function CommunityPromotionBadge({ post }: { post: CommunityPromotionSource }) {
  const promotion = getCommunityPromotion(post);
  if (!promotion) return null;
  return (
    <span
      data-artx-community-promotion={promotion}
      style={{
        position: "absolute", top: 10, left: 10, zIndex: 1,
        display: "inline-flex", alignItems: "center", gap: 4,
        padding: "5px 9px", borderRadius: 7, fontSize: 12, fontWeight: 600,
        lineHeight: "16px", whiteSpace: "nowrap", pointerEvents: "none",
        color: "#fff", background: promotion === "site" ? "#6d5ce7" : "#e85d2a",
        boxShadow: "0 2px 8px rgba(0,0,0,0.16)",
      }}
    >
      {promotion === "site" ? "站点推荐" : "热门"}
    </span>
  );
}

interface Props {
  post: CommunityBadgeSource;
  availableWidth?: number;
}

export default function CommunityBadges({ post, availableWidth }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [measuredWidth, setMeasuredWidth] = useState(0);

  useEffect(() => {
    if (availableWidth !== undefined) return;
    const element = containerRef.current;
    if (!element) return;
    const update = () => setMeasuredWidth(element.clientWidth);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [availableWidth, post]);

  const badges = buildCommunityBadges(post);
  const width = availableWidth ?? measuredWidth;
  const { visible, truncated } = fitCommunityBadges(badges, width);
  const geometry = COMMUNITY_BADGE_GEOMETRY;

  const rowStyle: CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: geometry.gap,
    height: geometry.rowHeight,
    minHeight: geometry.rowHeight,
    maxHeight: geometry.rowHeight,
    flexWrap: "nowrap",
    overflow: "hidden",
    whiteSpace: "nowrap",
  };

  const badgeStyle = (color: string, background: string): CSSProperties => ({
    flexShrink: 0,
    fontSize: geometry.fontSize,
    lineHeight: 1.2,
    padding: `1.2px ${geometry.horizontalPadding}px`,
    background,
    color,
    borderRadius: 4,
  });

  return (
    <div ref={containerRef} data-artx-community-badges style={rowStyle}>
      {visible.map(badge => (
        <span key={badge.key} className="type-micro" style={badgeStyle(badge.color, badge.background)}>
          {badge.label}
        </span>
      ))}
      {truncated && (
        <span data-artx-community-badges-ellipsis style={{ flexShrink: 0, fontSize: geometry.fontSize, color: "#999" }}>
          …
        </span>
      )}
    </div>
  );
}
