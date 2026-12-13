import type { ReactNode } from "react";
import { Heart, MessageCircle, Star } from "lucide-react";
import CommunityBadges, { CommunityPromotionBadge } from "@/components/community/CommunityBadges";
import { COMMUNITY_CARD_ROWS } from "@/components/community/community-card-layout";
import type { CommunityPost } from "@/shared/community-types";

interface CommunityPostCardProps {
  post: CommunityPost;
  isDark: boolean;
  pendingLike: boolean;
  pendingFavorite: boolean;
  applyingSameStyle: boolean;
  onOpen: (post: CommunityPost) => void;
  onComments: (post: CommunityPost) => void;
  onReaction: (postId: string, kind: "like" | "favorite") => void;
  onApplySameStyle: (post: CommunityPost) => void;
  owner?: boolean;
  ownerActions?: ReactNode;
  ownerMeta?: ReactNode;
}

export default function CommunityPostCard({
  post,
  isDark,
  pendingLike,
  pendingFavorite,
  applyingSameStyle,
  onOpen,
  onComments,
  onReaction,
  onApplySameStyle,
  owner = false,
  ownerActions,
  ownerMeta,
}: CommunityPostCardProps) {
  const cardBg = isDark ? "#1e1e1e" : "#ffffff";
  const text = isDark ? "#e5e5e5" : "#161616";
  const subText = isDark ? "#999" : "#666";
  const border = isDark ? "#2a2a2a" : "#e5e5e5";

  return (
    <div
      data-artx-community-card={post.id}
      data-artx-own-post={owner ? post.id : undefined}
      style={{
        display: "flex",
        flexDirection: "column",
        background: cardBg,
        borderRadius: "var(--radius-lg)",
        overflow: "hidden",
        border: `1px solid ${border}`,
        transition: "transform 0.2s ease, box-shadow 0.2s ease",
      }}
      onMouseEnter={event => {
        const el = event.currentTarget;
        el.style.transform = "translateY(-4px)";
        el.style.boxShadow = isDark ? "0 8px 24px rgba(0, 0, 0, 0.4)" : "0 8px 24px rgba(0, 0, 0, 0.1)";
      }}
      onMouseLeave={event => {
        const el = event.currentTarget;
        el.style.transform = "translateY(0)";
        el.style.boxShadow = "none";
      }}
    >
      <button
        type="button"
        data-artx-community-cover={post.id}
        data-artx-own-post-cover={owner ? post.id : undefined}
        aria-label={`查看作品详情：${post.title || "未命名作品"}`}
        onClick={() => onOpen(post)}
        className="focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
        style={{ display: "block", width: "100%", position: "relative", padding: 0, paddingTop: "100%", flexShrink: 0, background: "#f5f5f5", border: "none", cursor: "pointer" }}
      >
        <img
          src={post.imageUrl}
          alt={post.title || ""}
          style={{ position: "absolute", top: 0, left: 0, width: "100%", height: "100%", objectFit: "cover" }}
        />
        <CommunityPromotionBadge post={post} />
      </button>

      {/* 空文本不占位；剩余空间放在底部操作区上方，确保按钮始终贴底。 */}
      <div data-artx-community-card-content style={{ padding: "12px var(--space-md)", display: "flex", flexDirection: "column", flex: 1 }}>
        {post.title?.trim() && (
          <div data-artx-community-title style={{ height: COMMUNITY_CARD_ROWS.titleHeight, overflow: "hidden", display: "flex", alignItems: "center" }}>
            <h3 className="type-body-strong" style={{ color: text, margin: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{post.title}</h3>
          </div>
        )}
        {post.description?.trim() && (
          <div data-artx-community-description style={{ height: COMMUNITY_CARD_ROWS.descriptionHeight, overflow: "hidden", display: "flex", alignItems: "center" }}>
            <p className="type-caption" style={{ color: subText, margin: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{post.description}</p>
          </div>
        )}
        <div style={{ marginBottom: "var(--space-sm)" }}>
          <CommunityBadges post={post} />
        </div>

        <div style={{ display: "flex", gap: "var(--space-md)", alignItems: "center", height: COMMUNITY_CARD_ROWS.actionsHeight, minHeight: 32 }}>
          <button
            type="button"
            aria-label={`${post.hasLiked ? "取消点赞" : "点赞"}：${post.title || "未命名作品"}`}
            aria-pressed={!!post.hasLiked}
            disabled={pendingLike}
            onClick={event => { event.stopPropagation(); onReaction(post.id, "like"); }}
            style={{ display: "flex", alignItems: "center", minHeight: 32, padding: "0 2px", gap: "var(--space-xs)", background: "none", border: "none", cursor: "pointer", color: post.hasLiked ? "#ef4444" : subText }}
          >
            <Heart size={16} fill={post.hasLiked ? "#ef4444" : "none"} />
            <span className="type-caption">{post.likes}</span>
          </button>
          <button
            type="button"
            aria-label={`查看评论：${post.title || "未命名作品"}`}
            onClick={event => { event.stopPropagation(); onComments(post); }}
            style={{ display: "flex", alignItems: "center", minHeight: 32, padding: "0 2px", gap: "var(--space-xs)", background: "none", border: "none", cursor: "pointer", color: subText }}
          >
            <MessageCircle size={16} />
            <span className="type-caption">{post.commentsCount}</span>
          </button>
          <button
            type="button"
            aria-label={`${post.hasFavorited ? "取消收藏" : "收藏"}：${post.title || "未命名作品"}`}
            aria-pressed={!!post.hasFavorited}
            disabled={pendingFavorite}
            onClick={event => { event.stopPropagation(); onReaction(post.id, "favorite"); }}
            style={{ display: "flex", alignItems: "center", minHeight: 32, padding: "0 2px", gap: "var(--space-xs)", background: "none", border: "none", cursor: "pointer", color: post.hasFavorited ? "#eab308" : subText }}
          >
            <Star size={16} fill={post.hasFavorited ? "#eab308" : "none"} />
            <span className="type-caption">{post.favoritesCount}</span>
          </button>
        </div>
        {ownerMeta && <div data-artx-community-owner-meta className="type-caption" style={{ marginTop: "var(--space-xs)", color: subText }}>{ownerMeta}</div>}

        <div data-artx-community-card-footer style={{ marginTop: "auto", paddingTop: "var(--space-sm)", flexShrink: 0 }}>
          <div style={{ paddingTop: "var(--space-sm)", borderTop: `1px solid ${border}`, height: COMMUNITY_CARD_ROWS.authorHeight + 12, boxSizing: "border-box" }}>
            <p className="type-micro" style={{ color: subText, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>by {post.username}</p>
          </div>
          <button
            type="button"
            onClick={event => { event.stopPropagation(); onApplySameStyle(post); }}
            disabled={applyingSameStyle}
            className="type-body-strong"
            style={{
              width: "100%",
              minHeight: COMMUNITY_CARD_ROWS.buttonHeight,
              padding: "var(--space-sm)",
              marginTop: "var(--space-md)",
              background: applyingSameStyle ? "#999" : "#161616",
              color: "#ffffff",
              border: "none",
              borderRadius: "var(--radius-md)",
              cursor: applyingSameStyle ? "not-allowed" : "pointer",
              transition: "background 0.2s ease",
              opacity: applyingSameStyle ? 0.6 : 1,
            }}
          >
            {applyingSameStyle ? "处理中..." : "一键复刻"}
          </button>
          {ownerActions && <div data-artx-community-owner-actions style={{ display: "flex", justifyContent: "flex-end", gap: "var(--space-sm)", paddingTop: "var(--space-sm)" }}>{ownerActions}</div>}
        </div>
      </div>
    </div>
  );
}
