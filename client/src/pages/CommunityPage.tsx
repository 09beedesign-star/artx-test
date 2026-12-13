/**
 * CommunityPage — 作品社区
 */
import { useState, useEffect, useMemo, useRef } from "react";
import { communityAuthHeaders, readCommunityToken, toggleCommunityReaction } from "@/lib/community-client";
import { toast } from "sonner";
import { useTheme } from "@/contexts/ThemeContext";
import { useAuth } from "@/contexts/AuthContext";
import { Users, Upload, AlertCircle } from "lucide-react";
import { BG_GLOW } from "@/lib/workspace-data";
import { useLocation } from "wouter";
import UploadDialog from "@/components/community/UploadDialog";
import PostDetailModal from "@/components/community/PostDetailModal";
import CommunityPostCard from "@/components/community/CommunityPostCard";
import BackToTopButton, { scrollPageToTop } from "@/components/ui/BackToTopButton";
import { applyInspirationSameStyle } from "@/lib/inspiration-same-style";

import type { CommunityPost } from "@/shared/community-types";
export type { CommunityPost } from "@/shared/community-types";

export default function CommunityPage() {
  const { resolvedTheme } = useTheme();
  const { user } = useAuth();
  const [, navigate] = useLocation();
  const isDark = resolvedTheme === "dark";
  const bg = isDark ? "#161616" : "var(--design-surface-soft)";
  const text = isDark ? "#e5e5e5" : "#161616";
  const subText = isDark ? "#999" : "#666";
  const border = isDark ? "#2a2a2a" : "#e5e5e5";

  const postsScrollRef = useRef<HTMLDivElement>(null);
  const [posts, setPosts] = useState<CommunityPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [emergencyMode, setEmergencyMode] = useState(false);
  const [checkingUpload, setCheckingUpload] = useState(false);
  const token = readCommunityToken();
  const account = useMemo(() => ({ userId: user?.id, token, active: true }), [user?.id, token]);
  const currentAccount = useRef(account);
  currentAccount.current = account;
  const settingsRequest = useRef(0);
  const postsRequest = useRef(0);
  const uploadAttempt = useRef<typeof account | null>(null);
  const [permissionError, setPermissionError] = useState("");
  const [selectedPost, setSelectedPost] = useState<CommunityPost | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailMode, setDetailMode] = useState<"detail" | "comments">("detail");
  const detailAccount = useRef<typeof account | null>(null);
  const reactionRequests = useRef(new Map<string, typeof account>());
  const [pendingReactions, setPendingReactions] = useState<Set<string>>(new Set());
  const [applyingSameStyle, setApplyingSameStyle] = useState(false);

  const uploadDialogAccount = useRef<typeof account | null>(null);

  useEffect(() => {
    account.active = true;
    setUploadOpen(false);
    setCheckingUpload(false);
    setPermissionError("");
    setEmergencyMode(false);
    setPosts([]);
    setLoading(true);
    setSelectedPost(null);
    setDetailOpen(false);
    setDetailMode("detail");
    reactionRequests.current.clear();
    setPendingReactions(new Set());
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
    const request = ++postsRequest.current;
    const isCurrent = () => isCurrentAccount(account) && request === postsRequest.current;
    try {
      const response = await fetch("/api/community/posts", {
        headers: communityAuthHeaders(),
      });
      if (response.ok) {
        const data = await response.json();
        if (!isCurrent()) return;
        const nextPosts: CommunityPost[] = (Array.isArray(data) ? data : data.posts || []).map((post: CommunityPost & { isLiked?: boolean; isFavorited?: boolean }) => ({ ...post, hasLiked: post.isLiked ?? post.hasLiked, hasFavorited: post.isFavorited ?? post.hasFavorited }));
        setPosts(nextPosts);
        setSelectedPost(previous => previous ? nextPosts.find(post => post.id === previous.id) ?? null : null);
      }
    } catch (error) {
      console.error("Failed to load posts:", error);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }

  function invalidatePostsSnapshot() {
    // 已成功的互动比在途 GET 快照更新；旧列表不能撤销本地确认状态。
    ++postsRequest.current;
    setLoading(false);
  }

  function isCurrentAccount(requestAccount: typeof account) {
    return requestAccount.active && currentAccount.current === requestAccount && readCommunityToken() === requestAccount.token;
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

  async function handleReaction(postId: string, kind: "like" | "favorite") {
    if (!isCurrentAccount(account)) return;
    if (!account.userId || !account.token) {
      toast.error("请先登录");
      return;
    }
    const key = `${postId}:${kind}`;
    if (reactionRequests.current.get(key) === account) return;
    reactionRequests.current.set(key, account);
    setPendingReactions(previous => new Set(previous).add(key));
    try {
      const patch = await toggleCommunityReaction(postId, kind, account.token);
      if (!isCurrentAccount(account)) return;
      invalidatePostsSnapshot();
      setPosts(previous => previous.map(post => post.id === postId ? { ...post, ...patch } : post));
      setSelectedPost(previous => previous?.id === postId ? { ...previous, ...patch } : previous);
    } catch (error) {
      if (isCurrentAccount(account)) toast.error(error instanceof Error ? error.message : "操作失败，请重试");
    } finally {
      if (reactionRequests.current.get(key) === account) reactionRequests.current.delete(key);
      if (isCurrentAccount(account)) {
        setPendingReactions(previous => {
          const next = new Set(previous);
          next.delete(key);
          return next;
        });
      }
    }
  }

  function handleCommentAdded(postId: string) {
    if (!isCurrentAccount(account)) return;
    invalidatePostsSnapshot();
    const increment = (post: CommunityPost) => post.id === postId ? { ...post, commentsCount: (post.commentsCount || 0) + 1 } : post;
    setPosts(previous => previous.map(increment));
    setSelectedPost(previous => previous ? increment(previous) : previous);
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
    if (!isCurrentAccount(account)) return;
    detailAccount.current = account;
    setSelectedPost(post);
    setDetailMode("detail");
    setDetailOpen(true);
  }

  function handleCommentsClick(post: CommunityPost) {
    if (!isCurrentAccount(account)) return;
    detailAccount.current = account;
    setSelectedPost(post);
    setDetailMode("comments");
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
            <h1 className="type-headline" style={{ color: text }}>作品社区</h1>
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
      <div ref={postsScrollRef} className="min-h-0 flex-1 overflow-y-auto" style={{ position: "relative", zIndex: 1, padding: "var(--space-lg)", paddingBottom: "calc(88px + env(safe-area-inset-bottom, 0px))" }}>
        {posts.length === 0 ? (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100%", gap: "var(--space-md)" }}>
            <Users size={48} style={{ color: subText }} />
            <p className="type-body" style={{ color: subText }}>暂无作品,期待第一位艺术家的分享</p>
          </div>
        ) : (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))", gap: "var(--space-lg)" }}>
            {posts.map(post => (
              <CommunityPostCard
                key={post.id}
                post={post}
                isDark={isDark}
                pendingLike={pendingReactions.has(`${post.id}:like`)}
                pendingFavorite={pendingReactions.has(`${post.id}:favorite`)}
                applyingSameStyle={applyingSameStyle}
                onOpen={handlePostClick}
                onComments={handleCommentsClick}
                onReaction={handleReaction}
                onApplySameStyle={handleCardSameStyle}
              />
            ))}
          </div>
        )}
      </div>

      <BackToTopButton isDark={isDark} onClick={() => scrollPageToTop(postsScrollRef.current)} />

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
        post={detailAccount.current === account ? selectedPost : null}
        open={detailOpen && detailAccount.current === account}
        mode={detailMode}
        onCommentAdded={handleCommentAdded}
        onOpenChange={setDetailOpen}
        isDark={isDark}
        onCopyPrompt={handleCopyPrompt}
        onApplySameStyle={handleCardSameStyle}
      />
    </div>
  );
}
