/**
 * CommunityPage — 创意社区
 */
import { useState, useEffect, useMemo, useRef } from "react";
import { communityAuthHeaders } from "@/lib/community-client";
import { useTheme } from "@/contexts/ThemeContext";
import { useAuth } from "@/contexts/AuthContext";
import { Users, Upload, Heart, MessageCircle, Star, AlertCircle } from "lucide-react";
import { BG_GLOW } from "@/lib/workspace-data";
import { useLocation } from "wouter";
import UploadDialog from "@/components/community/UploadDialog";
import PostDetailModal from "@/components/community/PostDetailModal";
import CommunityBadges, { CommunityPromotionBadge } from "@/components/community/CommunityBadges";
import { COMMUNITY_CARD_ROWS } from "@/components/community/community-card-layout";
import { applyInspirationSameStyle } from "@/lib/inspiration-same-style";

interface CommunityPost {
  id: string;
  userId: string;
  username: string;
  imageUrl: string;
  prompt?: string;
  title?: string;
  description?: string;
  isAiGenerated: boolean;
  isOriginal: boolean;
  isOpenSource: boolean;
  allowCommercialUse: boolean;
  siteRecommended?: boolean;
  hot?: boolean;
  likes: number;
  commentsCount: number;
  favoritesCount: number;
  viewsCount: number;
  createdAt: string;
  hasLiked?: boolean;
  hasFavorited?: boolean;
}

export type { CommunityPost };

export default function CommunityPage() {
  const { resolvedTheme } = useTheme();
  const { user } = useAuth();
  const [, navigate] = useLocation();
  const isDark = resolvedTheme === "dark";
  const bg = isDark ? "#161616" : "var(--design-surface-soft)";
  const cardBg = isDark ? "#1e1e1e" : "#ffffff";
  const text = isDark ? "#e5e5e5" : "#161616";
  const subText = isDark ? "#999" : "#666";
  const border = isDark ? "#2a2a2a" : "#e5e5e5";

  const [posts, setPosts] = useState<CommunityPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [emergencyMode, setEmergencyMode] = useState(false);
  const [checkingUpload, setCheckingUpload] = useState(false);
  const account = useMemo(() => ({ userId: user?.id, active: true }), [user?.id]);
  const currentAccount = useRef(account);
  currentAccount.current = account;
  const settingsRequest = useRef(0);
  const uploadAttempt = useRef<typeof account | null>(null);
  const [permissionError, setPermissionError] = useState("");
  const [selectedPost, setSelectedPost] = useState<CommunityPost | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [applyingSameStyle, setApplyingSameStyle] = useState(false);

  const uploadDialogAccount = useRef<typeof account | null>(null);

  useEffect(() => {
    account.active = true;
    setUploadOpen(false);
    setCheckingUpload(false);
    setPermissionError("");
    setEmergencyMode(false);
    void loadPosts();
    const refresh = () => {
      if (uploadAttempt.current === account) return;
      void checkArtistStatus(account).catch(() => {
        // 后台刷新失败不代表用户没有上传权限，点击时会重新读取。
      });
    };
    refresh();
    const timer = window.setInterval(refresh, 15000);
    window.addEventListener("focus", refresh);
    return () => {
      account.active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [account]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    // 未恢复登录时保留请求，等 user 到位再走与按钮相同的权限检查。
    if (params.get("upload") !== "true") return;
    if (!user) {
      setPermissionError("请先登录");
      return;
    }
    void handleUploadClick();
    params.delete("upload");
    const query = params.toString();
    window.history.replaceState({}, "", `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`);
  }, [account]);

  async function loadPosts() {
    try {
      const response = await fetch("/api/community/posts", {
        headers: communityAuthHeaders(),
      });
      if (response.ok) {
        const data = await response.json();
        if (!isCurrentAccount(account)) return;
        setPosts((Array.isArray(data) ? data : data.posts || []).map((post: CommunityPost & { isLiked?: boolean; isFavorited?: boolean }) => ({ ...post, hasLiked: post.isLiked ?? post.hasLiked, hasFavorited: post.isFavorited ?? post.hasFavorited })));
      }
    } catch (error) {
      console.error("Failed to load posts:", error);
    } finally {
      if (isCurrentAccount(account)) setLoading(false);
    }
  }

  function isCurrentAccount(requestAccount: typeof account) {
    return requestAccount.active && currentAccount.current === requestAccount;
  }

  async function checkArtistStatus(requestAccount: typeof account) {
    const request = ++settingsRequest.current;
    const response = await fetch("/api/community/settings", {
      headers: communityAuthHeaders(),
      cache: "no-store",
    });
    if (!response.ok) {
      throw new Error(response.status === 401 ? "请先登录" : "上传权限读取失败，请重试");
    }
    const data = await response.json();
    if (!isCurrentAccount(requestAccount) || request !== settingsRequest.current) return null;
    if (typeof data?.isArtist !== "boolean" || typeof data?.emergencySwitch !== "boolean") {
      throw new Error("上传权限读取失败，请重试");
    }
    setEmergencyMode(data.emergencySwitch);
    return data as { isArtist: boolean; emergencySwitch: boolean };
  }

  async function toggleLike(postId: string) {
    try {
      const response = await fetch(`/api/community/posts/${postId}/like`, {
        method: "POST",
        headers: communityAuthHeaders(),
      });
      if (response.ok) {
        const data = await response.json();
        setPosts(prev => prev.map(p => p.id === postId ? { ...p, likes: data.count, hasLiked: data.liked } : p));
      }
    } catch (error) {
      console.error("Failed to toggle like:", error);
    }
  }

  async function toggleFavorite(postId: string) {
    try {
      const response = await fetch(`/api/community/posts/${postId}/favorite`, {
        method: "POST",
        headers: communityAuthHeaders(),
      });
      if (response.ok) {
        const data = await response.json();
        setPosts(prev => prev.map(p => p.id === postId ? { ...p, favoritesCount: data.count, hasFavorited: data.favorited } : p));
      }
    } catch (error) {
      console.error("Failed to toggle favorite:", error);
    }
  }

  async function handleUploadClick() {
    if (!user) {
      setPermissionError("请先登录");
      return;
    }
    if (!isCurrentAccount(account) || uploadAttempt.current === account || uploadDialogAccount.current === account) return;
    uploadAttempt.current = account;
    setCheckingUpload(true);
    setPermissionError("");
    try {
      const settings = await checkArtistStatus(account);
      if (!settings || !isCurrentAccount(account)) return;
      if (settings.emergencySwitch) {
        setPermissionError("社区功能暂时关闭，维护中，请稍后重试");
      } else if (!settings.isArtist) {
        // isArtist 是服务端计算的可上传能力，已包含超管及冻结/停用检查。
        setPermissionError("当前账号未获邀为艺术家或已被冻结/停用，无法上传作品，请联系管理员");
      } else {
        uploadDialogAccount.current = account;
        setUploadOpen(true);
      }
    } catch (error) {
      if (isCurrentAccount(account)) {
        setPermissionError(error instanceof Error && error.message === "请先登录" ? "请先登录" : "上传权限读取失败，请重试");
      }
    } finally {
      if (uploadAttempt.current === account) uploadAttempt.current = null;
      if (isCurrentAccount(account)) setCheckingUpload(false);
    }
  }

  function handlePostClick(post: CommunityPost) {
    setSelectedPost(post);
    setDetailOpen(true);
  }

  function handleCopyPrompt(prompt: string) {
    // 保存提示词到本地存储，以便在画布中使用
    sessionStorage.setItem("communityPrompt", prompt);
    // 跳转到画布
    navigate("/workspace");
  }

  async function handleCardSameStyle(post: CommunityPost) {
    if (applyingSameStyle) return;
    
    setApplyingSameStyle(true);
    try {
      void await applyInspirationSameStyle(
        {
          title: post.title || "社区作品",
          imageUrl: post.imageUrl,
        },
        navigate
      );
    } finally {
      setApplyingSameStyle(false);
    }
  }

  if (loading) {
    return (
      <div className="flex flex-col h-screen overflow-hidden" style={{ background: bg }}>
        <div className="flex-1 flex items-center justify-center">
          <p className="type-body" style={{ color: subText }}>加载中...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-screen overflow-hidden" style={{ background: bg, position: "relative", transition: "background 0.25s ease" }}>
      {isDark && (
        <div className="absolute inset-0 pointer-events-none" style={{ backgroundImage: `url(${BG_GLOW})`, backgroundSize: "cover", opacity: 0.10, zIndex: 0 }} />
      )}
      
      {/* Header */}
      <div style={{ padding: "var(--space-lg)", borderBottom: `1px solid ${border}`, position: "relative", zIndex: 1 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "var(--space-sm)" }}>
            <Users size={24} style={{ color: text }} />
            <h1 className="type-headline" style={{ color: text }}>创意社区</h1>
          </div>
          {user && !emergencyMode && (
            <button
              onClick={handleUploadClick}
              disabled={checkingUpload}
              className="flex items-center gap-2 px-4 py-2 rounded-lg type-body-strong"
              style={{ background: "#161616", color: "#ffffff", border: "none", cursor: "pointer" }}
            >
              <Upload size={16} />
              {checkingUpload ? "检查权限中..." : "上传作品"}
            </button>
          )}
        </div>
        {emergencyMode && (
          <div style={{ marginTop: "var(--space-sm)", padding: "var(--space-sm)", background: "rgba(239, 68, 68, 0.1)", borderRadius: "var(--radius-md)", display: "flex", alignItems: "center", gap: "var(--space-xs)" }}>
            <AlertCircle size={16} style={{ color: "#ef4444" }} />
            <p className="type-caption" style={{ color: "#ef4444" }}>社区功能暂时关闭,维护中</p>
          </div>
        )}
        {permissionError && (
          <div style={{ marginTop: "var(--space-sm)", padding: "var(--space-sm)", background: "rgba(239, 68, 68, 0.1)", borderRadius: "var(--radius-md)", display: "flex", alignItems: "center", gap: "var(--space-xs)" }}>
            <AlertCircle size={16} style={{ color: "#ef4444" }} />
            <p className="type-caption" style={{ color: "#ef4444" }}>{permissionError}</p>
          </div>
        )}
      </div>

      {/* Posts Grid */}
      <div className="flex-1 overflow-y-auto" style={{ position: "relative", zIndex: 1, padding: "var(--space-lg)" }}>
        {posts.length === 0 ? (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100%", gap: "var(--space-md)" }}>
            <Users size={48} style={{ color: subText }} />
            <p className="type-body" style={{ color: subText }}>暂无作品,期待第一位艺术家的分享</p>
          </div>
        ) : (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))", gap: "var(--space-lg)" }}>
            {posts.map(post => (
              <div
                key={post.id}
                data-artx-community-card={post.id}
                onClick={() => handlePostClick(post)}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  background: cardBg,
                  borderRadius: "var(--radius-lg)",
                  overflow: "hidden",
                  border: `1px solid ${border}`,
                  cursor: "pointer",
                  transition: "transform 0.2s ease, box-shadow 0.2s ease",
                }}
                onMouseEnter={e => {
                  const el = e.currentTarget as HTMLElement;
                  el.style.transform = "translateY(-4px)";
                  el.style.boxShadow = isDark ? "0 8px 24px rgba(0, 0, 0, 0.4)" : "0 8px 24px rgba(0, 0, 0, 0.1)";
                }}
                onMouseLeave={e => {
                  const el = e.currentTarget as HTMLElement;
                  el.style.transform = "translateY(0)";
                  el.style.boxShadow = "none";
                }}
              >
                {/* Image */}
                <div 
                  style={{ position: "relative", paddingTop: "100%", flexShrink: 0, background: "#f5f5f5" }}
                >
                  <img
                    src={post.imageUrl}
                    alt={post.title || ""}
                    style={{ position: "absolute", top: 0, left: 0, width: "100%", height: "100%", objectFit: "cover" }}
                  />
                  <CommunityPromotionBadge post={post} />
                </div>
                
                {/* 空文本不占位；剩余空间放在底部操作区上方，确保按钮始终贴底。 */}
                <div data-artx-community-card-content style={{ padding: "12px var(--space-md)", display: "flex", flexDirection: "column", flex: 1 }}>
                  {post.title?.trim() && (
                    <div data-artx-community-title style={{ height: COMMUNITY_CARD_ROWS.titleHeight, overflow: "hidden", display: "flex", alignItems: "center" }}>
                      <h3 className="type-body-strong" style={{ color: text, margin: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{post.title}</h3>
                    </div>
                  )}
                  {post.description?.trim() && (
                    <div data-artx-community-description style={{ height: COMMUNITY_CARD_ROWS.descriptionHeight, overflow: "hidden", display: "flex", alignItems: "center" }}>
                      <p className="type-caption" style={{ color: subText, margin: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {post.description}
                      </p>
                    </div>
                  )}

                  {/* Metadata：共享标签行，单行 + 超出「…」 */}
                  <div style={{ marginBottom: "var(--space-sm)" }}>
                    <CommunityBadges post={post} />
                  </div>

                  {/* Actions */}
                  <div style={{ display: "flex", gap: "var(--space-md)", alignItems: "center", height: COMMUNITY_CARD_ROWS.actionsHeight }}>
                    <button
                      onClick={() => toggleLike(post.id)}
                      style={{ display: "flex", alignItems: "center", gap: "var(--space-xs)", background: "none", border: "none", cursor: "pointer", color: post.hasLiked ? "#ef4444" : subText }}
                    >
                      <Heart size={16} fill={post.hasLiked ? "#ef4444" : "none"} />
                      <span className="type-caption">{post.likes}</span>
                    </button>
                    <button
                      style={{ display: "flex", alignItems: "center", gap: "var(--space-xs)", background: "none", border: "none", cursor: "pointer", color: subText }}
                    >
                      <MessageCircle size={16} />
                      <span className="type-caption">{post.commentsCount}</span>
                    </button>
                    <button
                      onClick={() => toggleFavorite(post.id)}
                      style={{ display: "flex", alignItems: "center", gap: "var(--space-xs)", background: "none", border: "none", cursor: "pointer", color: post.hasFavorited ? "#eab308" : subText }}
                    >
                      <Star size={16} fill={post.hasFavorited ? "#eab308" : "none"} />
                      <span className="type-caption">{post.favoritesCount}</span>
                    </button>
                  </div>

                  <div data-artx-community-card-footer style={{ marginTop: "auto", paddingTop: "var(--space-sm)", flexShrink: 0 }}>
                    {/* Author */}
                    <div style={{ paddingTop: "var(--space-sm)", borderTop: `1px solid ${border}`, height: COMMUNITY_CARD_ROWS.authorHeight + 12, boxSizing: "border-box" }}>
                      <p className="type-micro" style={{ color: subText, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>by {post.username}</p>
                    </div>

                    {/* Persistent "一键复刻" Button */}
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleCardSameStyle(post);
                      }}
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
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Upload Dialog */}
      <UploadDialog
        open={uploadOpen && uploadDialogAccount.current === account}
        onOpenChange={(open) => {
          if (!isCurrentAccount(account)) return;
          uploadDialogAccount.current = open ? account : null;
          setUploadOpen(open);
          // 当对话框关闭时，刷新帖子列表
          if (!open) {
            void loadPosts();
          }
        }}
      />

      {/* Post Detail Modal */}
      <PostDetailModal
        post={selectedPost}
        open={detailOpen}
        onOpenChange={setDetailOpen}
        isDark={isDark}
        onCopyPrompt={handleCopyPrompt}
        onApplySameStyle={handleCardSameStyle}
      />
    </div>
  );
}
