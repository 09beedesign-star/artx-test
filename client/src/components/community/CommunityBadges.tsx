/**
 * CommunityBadges — 社区卡片/详情复用的标签行
 * 统一使用 community-card-layout 的单一事实源：小尺寸、单行、超出用「…」。
 */
import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  buildCommunityBadges,
  COMMUNITY_BADGE_GEOMETRY,
  fitCommunityBadges,
  type CommunityBadgeSource,
} from "./community-card-layout";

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
    padding: `1px ${geometry.horizontalPadding}px`,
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
