/**
 * ProfilePage — personal homepage detail page
 * Presents the current user's public profile overview while preserving the artx visual language.
 */
import { getOwnedItem, ownerScopedKey } from "@/lib/owner-storage";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Camera, Heart, KeyRound, LogOut, Mail, MapPin, Pencil, Sparkles, Star, Upload, UserRound, X, Bell, Image, Trash2 } from "lucide-react";
import { useLocation } from "wouter";
import { InspirationCard } from "@/components/inspiration/InspirationCard";
import UploadDialog from "@/components/community/UploadDialog";
import EditPostDialog from "@/components/community/EditPostDialog";
import DeletePostDialog from "@/components/community/DeletePostDialog";
import PostDetailModal from "@/components/community/PostDetailModal";
import CommunityPostCard from "@/components/community/CommunityPostCard";
import { InspirationReactionButton } from "@/components/inspiration/InspirationReactionButton";
import { useInspirationReactions } from "@/hooks/useInspirationReactions";
import type { InspirationReactionItem } from "@/lib/inspiration-reactions";
import { applyInspirationSameStyle } from "@/lib/inspiration-same-style";
import { BG_GLOW } from "@/lib/workspace-data";
import { useTheme } from "@/contexts/ThemeContext";
import { useAuth } from "@/contexts/AuthContext";
import { toast } from "sonner";
import { communityAuthHeaders, readCommunityToken, toggleCommunityReaction } from "@/lib/community-client";
import type { CommunityPost } from "@/shared/community-types";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

interface ProfileDraft {
  displayName: string;
  description: string;
  bio: string;
  email: string;
  location: string;
  projects: string;
  tags: string;
  avatar: string;
}

const PROFILE_STORAGE_BASE_KEY = "artx:creator-profile";
// 账号隔离：资料按 userId 分桶，见 @/lib/owner-storage。
const profileStorageKey = () => ownerScopedKey(PROFILE_STORAGE_BASE_KEY);
const DEFAULT_DESCRIPTION = "这是您的 ArtXStudio 创作者主页";

/* ------------------------------------------------------------------ *
 * 艺术家上传权限邀请（个人中心通知）
 * 超管发邀请 -> 这里接受 -> 超管确认 -> 权限生效。只读自己的邀请，
 * 取 token 必须用 artx-auth-session（与 AdminCommunityPage 同口径）。
 * ------------------------------------------------------------------ */

type ArtistInvitation = {
  id: string;
  username: string;
  invitedByUsername: string;
  status: "pending" | "accepted" | "granted" | "declined" | "revoked";
  note?: string;
  createdAt: string;
};

function ArtistInvitationNotice({
  isDark, border, cardBg, textPrimary, textSecondary,
}: {
  isDark: boolean;
  border: string;
  cardBg: string;
  textPrimary: string;
  textSecondary: string;
}) {
  const { user } = useAuth();
  const [, navigate] = useLocation();
  const [invitations, setInvitations] = useState<ArtistInvitation[]>([]);
  const [busyId, setBusyId] = useState("");
  const [loadError, setLoadError] = useState("");

  const load = useCallback(async () => {
    const token = readCommunityToken();
    if (!token) return;
    try {
      const response = await fetch("/api/community/artist-invitations", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (response.ok) {
        const data = await response.json();
        setInvitations(Array.isArray(data.invitations) ? data.invitations : []);
        setLoadError("");
      } else {
        setLoadError("邀请通知暂时无法读取，请点击刷新重试");
      }
    } catch {
      setLoadError("邀请通知暂时无法读取，请点击刷新重试");
    }
  }, [user?.id]);

  useEffect(() => {
    setInvitations([]);
    if (!user?.id) return;
    void load();
    const refresh = () => { void load(); };
    const timer = window.setInterval(refresh, 15000);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [load, user?.id]);

  async function respond(id: string, action: "accept" | "decline") {
    setBusyId(id);
    try {
      const response = await fetch(`/api/community/artist-invitations/${id}/${action}`, {
        method: "POST",
        headers: communityAuthHeaders(),
      });
      const data = await response.json();
      if (response.ok) {
        toast.success(action === "accept"
          ? "已接受邀请，等待管理员确认后上传权限生效"
          : "已拒绝邀请");
        await load();
      } else {
        toast.error(data.error || "操作失败");
      }
    } catch {
      toast.error("操作失败，请重试");
    } finally {
      setBusyId("");
    }
  }

  const visible = invitations.filter(item =>
    item.status === "pending" || item.status === "accepted" || item.status === "granted"
  );
  if (visible.length === 0 && !loadError) return null;

  return (
    <section
      className="mb-5 rounded-[var(--radius-lg)]"
      style={{ background: cardBg, border: `1px solid ${border}`, padding: "var(--space-lg)" }}
      aria-label="艺术家邀请通知"
    >
      <div className="mb-3 flex items-center gap-2">
        <Bell size={16} style={{ color: isDark ? "#e5e5e5" : "#161616" }} />
        <h2 className="type-headline" style={{ color: textPrimary }}>艺术家邀请</h2>
        <button type="button" onClick={() => void load()} className="type-caption ml-auto" style={{ color: textSecondary }}>刷新通知</button>
      </div>
      {loadError && <p role="alert" className="type-caption mb-3" style={{ color: textSecondary }}>{loadError}</p>}
      <div className="grid gap-3">
        {visible.map(item => (
          <div
            key={item.id}
            className="flex flex-wrap items-center gap-3 rounded-[var(--radius-md)]"
            style={{ padding: "var(--space-sm)", background: isDark ? "#242424" : "#f7f7f7" }}
          >
            <div style={{ flex: 1, minWidth: 200 }}>
              <p className="type-body" style={{ color: textPrimary }}>
                {item.status === "pending" && `${item.invitedByUsername} 邀请你开通作品社区的作品上传权限`}
                {item.status === "accepted" && "你已接受邀请，正在等待管理员确认通过"}
                {item.status === "granted" && "艺术家上传权限已生效，现在可以上传作品了"}
              </p>
              <p className="type-caption" style={{ color: textSecondary }}>
                {new Date(item.createdAt).toLocaleString("zh-CN")}
                {item.note ? ` · ${item.note}` : ""}
              </p>
            </div>
            {item.status === "pending" && (
              <>
                <button
                  type="button"
                  disabled={busyId === item.id}
                  onClick={() => void respond(item.id, "accept")}
                  className="type-body-strong"
                  style={{ padding: "var(--space-xs) var(--space-md)", background: "#161616", color: "#fff", border: "none", borderRadius: "var(--radius-md)", cursor: "pointer" }}
                >
                  {busyId === item.id ? "处理中..." : "接受邀请"}
                </button>
                <button
                  type="button"
                  disabled={busyId === item.id}
                  onClick={() => void respond(item.id, "decline")}
                  className="type-caption"
                  style={{ padding: "var(--space-xs) var(--space-sm)", background: "transparent", color: textSecondary, border: `1px solid ${border}`, borderRadius: "var(--radius-md)", cursor: "pointer" }}
                >
                  拒绝
                </button>
              </>
            )}
            {item.status === "accepted" && (
              <span className="type-caption" style={{ color: "#22c55e" }}>待管理员确认</span>
            )}
            {item.status === "granted" && (
              <button type="button" onClick={() => navigate("/community")} className="type-body-strong" style={{ padding: "var(--space-xs) var(--space-md)", background: "#161616", color: "#fff", borderRadius: "var(--radius-md)" }}>去上传作品</button>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

function readStoredProfile(): Partial<ProfileDraft> {
  try {
    const raw = getOwnedItem(localStorage, profileStorageKey());
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function isQuotaExceededError(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const storageError = error as { name?: string; code?: number };
  return (
    storageError.name === "QuotaExceededError" ||
    storageError.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    storageError.code === 22 ||
    storageError.code === 1014
  );
}

function writeStoredProfile(profile: ProfileDraft) {
  try {
    localStorage.setItem(profileStorageKey(), JSON.stringify(profile));
    return { ok: true, avatarDropped: false };
  } catch (error) {
    if (!isQuotaExceededError(error)) return { ok: false, avatarDropped: false };
    try {
      localStorage.setItem(
        profileStorageKey(),
        JSON.stringify({
          ...profile,
          avatar: "",
        })
      );
      return { ok: true, avatarDropped: true };
    } catch {
      return { ok: false, avatarDropped: true };
    }
  }
}

export default function ProfilePage() {
  const { resolvedTheme } = useTheme();
  const { user, changePassword, logout } = useAuth();
  const [, navigate] = useLocation();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const editAvatarInputRef = useRef<HTMLInputElement>(null);
  const isDark = resolvedTheme === "dark";
  const fallbackName = user?.username || "09bee";
  const [profile, setProfile] = useState<ProfileDraft>(() => {
    const stored = readStoredProfile();
    return {
      displayName: stored.displayName || fallbackName,
      description: stored.description || DEFAULT_DESCRIPTION,
      bio: stored.bio || "专注品牌视觉、社媒内容与 AI 辅助创作流程。这里用于展示用户的公开信息、创作偏好与项目概览，后续可接入真实账号资料和作品数据。",
      email: stored.email || fallbackName,
      location: stored.location || "中国 · 远程协作",
      projects: stored.projects || "已创建 12 个项目",
      tags: stored.tags || "品牌视觉、AI 创作、模板设计、灵感整理",
      avatar: stored.avatar || "",
    };
  });
  const [editOpen, setEditOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [draft, setDraft] = useState<ProfileDraft>(profile);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [avatarEditor, setAvatarEditor] = useState<{
    src: string;
    target: "profile" | "draft";
  } | null>(null);
  /**
   * 「我赞过的 / 我的收藏 / 我的作品」三个 tab。
   *
   * ⚠️ 数据来自与首页、专题页**同一份唯一事实源**（`useInspirationReactions`），
   * 用户在专题页取消点赞后，这里必须同步消失 —— 靠 hook 内的事件订阅实现，
   * 📌 若这里自己读一次 localStorage 就完事，取消后本页不会重渲染，
   *    表现就是用户说的「取消了它还在」。
   */
  const [reactionTab, setReactionTab] = useState<"like" | "favorite" | "myPosts">("like");
  const inspirationReactions = useInspirationReactions();
  const reactionItems = useMemo(
    () =>
      (reactionTab === "like"
        ? inspirationReactions.likedItems
        : inspirationReactions.favoriteItems
      )
        .slice()
        // 最近操作的排前面,符合「沉淀」的直觉。
        .sort((a, b) => b.reactedAt - a.reactedAt),
    [reactionTab, inspirationReactions.likedItems, inspirationReactions.favoriteItems]
  );
  const [hoveredReactionId, setHoveredReactionId] = useState<string | null>(null);

  /**
   * 「我的作品」- 用户自己上传的社区作品列表
   */
  const [myPosts, setMyPosts] = useState<CommunityPost[]>([]);
  const [myPostsLoading, setMyPostsLoading] = useState(false);
  const [myPostsError, setMyPostsError] = useState("");
  /**
   * 个人中心「我的作品」就地打开上传面板。
   * ⚠️ 复用与创作历史 / 作品社区完全同一个 UploadDialog（含 prefilledData 协议），
   *    不跳转、不复制一份 UI —— 否则批量多图（一次最多 6 张）的能力会在这里静默缺位。
   */
  const [uploadDialogOpen, setUploadDialogOpen] = useState(false);

  const [selectedPost, setSelectedPost] = useState<CommunityPost | null>(null);
  const [detailMode, setDetailMode] = useState<"detail" | "comments">("detail");
  const [editingPost, setEditingPost] = useState<CommunityPost | null>(null);
  const [deletingPost, setDeletingPost] = useState<CommunityPost | null>(null);
  const postsToken = readCommunityToken();
  const postsSession = useMemo(() => ({ userId: user?.id, token: postsToken, active: true }), [user?.id, postsToken]);
  const currentPostsSession = useRef(postsSession);
  currentPostsSession.current = postsSession;
  const postsRequest = useRef(0);
  const postsAbort = useRef<AbortController | null>(null);
  const detailSession = useRef<typeof postsSession | null>(null);
  const reactionRequests = useRef(new Map<string, typeof postsSession>());
  const [pendingReactions, setPendingReactions] = useState<Set<string>>(new Set());
  const [applyingSameStyle, setApplyingSameStyle] = useState(false);

  const isCurrentPostsSession = () => postsSession.active && currentPostsSession.current === postsSession && readCommunityToken() === postsSession.token;

  function invalidatePostsSnapshot() {
    ++postsRequest.current;
    postsAbort.current?.abort();
    setMyPostsLoading(false);
  }

  async function handleCommunityReaction(postId: string, kind: "like" | "favorite") {
    if (!isCurrentPostsSession()) return;
    if (!postsSession.userId || !postsSession.token) {
      toast.error("请先登录");
      return;
    }
    const key = `${postId}:${kind}`;
    if (reactionRequests.current.get(key) === postsSession) return;
    reactionRequests.current.set(key, postsSession);
    setPendingReactions(previous => new Set(previous).add(key));
    try {
      const patch = await toggleCommunityReaction(postId, kind, postsSession.token);
      if (!isCurrentPostsSession()) return;
      invalidatePostsSnapshot();
      setMyPosts(previous => previous.map(post => post.id === postId ? { ...post, ...patch } : post));
      setSelectedPost(previous => previous?.id === postId ? { ...previous, ...patch } : previous);
    } catch (error) {
      if (isCurrentPostsSession()) toast.error(error instanceof Error ? error.message : "操作失败，请重试");
    } finally {
      if (reactionRequests.current.get(key) === postsSession) reactionRequests.current.delete(key);
      if (isCurrentPostsSession()) {
        setPendingReactions(previous => {
          const next = new Set(previous);
          next.delete(key);
          return next;
        });
      }
    }
  }

  function handleCommentAdded(postId: string) {
    if (!isCurrentPostsSession()) return;
    invalidatePostsSnapshot();
    const increment = (post: CommunityPost) => post.id === postId ? { ...post, commentsCount: (post.commentsCount || 0) + 1 } : post;
    setMyPosts(previous => previous.map(increment));
    setSelectedPost(previous => previous ? increment(previous) : previous);
  }

  function handlePostClick(post: CommunityPost) {
    if (!isCurrentPostsSession()) return;
    detailSession.current = postsSession;
    setSelectedPost(post);
    setDetailMode("detail");
  }

  function handleCommentsClick(post: CommunityPost) {
    if (!isCurrentPostsSession()) return;
    detailSession.current = postsSession;
    setSelectedPost(post);
    setDetailMode("comments");
  }

  function handleCopyPrompt(prompt: string) {
    sessionStorage.setItem("communityPrompt", prompt);
    navigate("/workspace");
  }

  async function handleCardSameStyle(post: CommunityPost) {
    if (!isCurrentPostsSession() || applyingSameStyle) return;
    setApplyingSameStyle(true);
    try {
      await applyInspirationSameStyle(
        { title: post.title || "社区作品", imageUrl: post.imageUrl },
        navigate
      );
    } finally {
      setApplyingSameStyle(false);
    }
  }

  const loadMyPosts = useCallback(async () => {
    if (currentPostsSession.current !== postsSession) return;
    if (!postsSession.userId || !postsSession.token) {
      setMyPosts([]);
      setMyPostsError("请先登录后查看自己的作品");
      setMyPostsLoading(false);
      return;
    }
    postsAbort.current?.abort();
    const controller = new AbortController();
    postsAbort.current = controller;
    const request = ++postsRequest.current;
    const isCurrent = () => postsSession.active && currentPostsSession.current === postsSession &&
      readCommunityToken() === postsSession.token && request === postsRequest.current && !controller.signal.aborted;
    setMyPostsLoading(true);
    setMyPostsError("");
    try {
      const response = await fetch("/api/community/my/posts", {
        headers: communityAuthHeaders(),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error("作品列表暂时无法读取，请稍后重试");
      const data = await response.json();
      if (!Array.isArray(data)) throw new Error("作品列表返回异常，请稍后重试");
      if (isCurrent()) {
        const posts: CommunityPost[] = data.map((post: CommunityPost & { isLiked?: boolean; isFavorited?: boolean }) => ({
          ...post,
          hasLiked: post.isLiked ?? post.hasLiked,
          hasFavorited: post.isFavorited ?? post.hasFavorited,
        }));
        setMyPosts(posts);
        setSelectedPost(previous => previous ? posts.find(post => post.id === previous.id) ?? null : null);
      }
    } catch (error) {
      if (isCurrent()) setMyPostsError(error instanceof Error ? error.message : "作品列表暂时无法读取，请稍后重试");
    } finally {
      if (isCurrent()) setMyPostsLoading(false);
    }
  }, [postsSession]);

  useEffect(() => {
    postsSession.active = true;
    setMyPosts([]);
    setSelectedPost(null);
    setDetailMode("detail");
    reactionRequests.current.clear();
    setPendingReactions(new Set());
    setEditingPost(null);
    setDeletingPost(null);
    setMyPostsError("");
    setMyPostsLoading(false);
    return () => {
      postsSession.active = false;
      ++postsRequest.current;
      postsAbort.current?.abort();
    };
  }, [postsSession]);

  useEffect(() => {
    if (reactionTab === "myPosts") void loadMyPosts();
  }, [reactionTab, loadMyPosts]);

  const handlePostSaved = (updated: CommunityPost) => {
    if (updated.userId !== currentPostsSession.current.userId) return;
    ++postsRequest.current;
    postsAbort.current?.abort();
    setMyPostsLoading(false);
    // 编辑接口返回作品内容，不携带当前账号的互动标记；保留已确认的状态与计数。
    const mergeSavedPost = (previous: CommunityPost): CommunityPost => ({
      ...previous,
      ...updated,
      hasLiked: previous.hasLiked,
      hasFavorited: previous.hasFavorited,
      likes: previous.likes,
      favoritesCount: previous.favoritesCount,
      commentsCount: previous.commentsCount,
    });
    setMyPosts(previous => previous.map(item => item.id === updated.id ? mergeSavedPost(item) : item));
    setSelectedPost(previous => previous?.id === updated.id ? mergeSavedPost(previous) : previous);
    toast.success("作品已保存，社区内容同步更新");
  };

  const handlePostDeleted = (id: string) => {
    ++postsRequest.current;
    postsAbort.current?.abort();
    setMyPostsLoading(false);
    setMyPosts(previous => previous.filter(item => item.id !== id));
    setSelectedPost(previous => previous?.id === id ? null : previous);
    toast.success("该作品已删除并从社区下架");
  };

  // 卡片配色与灵感推荐专题页保持同源，确保「所有信息保持一致」。
  const inspirationCardBg = isDark ? "#161616" : "#ffffff";
  const inspirationText = isDark ? "#161616" : "#161616";
  const inspirationSub = isDark ? "#161616" : "#666666";
  const inspirationBorder = isDark ? "rgba(255,255,255,0.09)" : "rgba(0,0,0,0.08)";
  const inspirationActiveBg = isDark ? "rgba(22,22,22,0.20)" : "rgba(22,22,22,0.10)";
  const inspirationShadow = isDark ? "0 18px 46px rgba(0,0,0,0.24)" : "0 14px 34px rgba(0,0,0,0.08)";

  /**
   * 一键同款。与专题页**同一个实现**（`@/lib/inspiration-same-style`），
   * 这里只负责把本页的数据结构喂进去 —— 两页各写一遍的话，
   * 改了一边另一边就静默失效。
   */
  const applyReactionSameStyle = (item: InspirationReactionItem) => {
    void applyInspirationSameStyle(
      { title: item.title, imageUrl: item.imageUrl },
      navigate
    );
  };

  /**
   * 在个人中心就地打开上传面板（与创作历史同一个 UploadDialog）。
   * 早期实现要跳到社区页才能上传，用户会离开「我的」页面；
   * 现在直接在本页挂载，多图选择 / 卡片网格 / 计数 / 重试全部一致。
   */
  const goToUploadInCommunity = () => {
    setUploadDialogOpen(true);
  };




  useEffect(() => {
    const result = writeStoredProfile(profile);
    if (result.avatarDropped) {
      toast.warning("头像图片过大", {
        description: "文字资料已保存；头像仅在当前页面显示，请换用更小的图片。",
      });
      return;
    }
    if (!result.ok) {
      toast.error("个人资料保存失败，请稍后重试");
    }
  }, [profile]);

  const textPrimary = isDark ? "rgba(255,255,255,0.88)" : "rgba(20,20,36,0.88)";
  const textSecondary = isDark ? "rgba(255,255,255,0.69)" : "rgba(20,20,36,0.56)";
  const textMuted = isDark ? "rgba(255,255,255,0.69)" : "rgba(20,20,36,0.36)";
  const cardBg = isDark ? "#222222" : "#ffffff";
  const border = isDark ? "rgba(255,255,255,0.10)" : "rgba(20,20,36,0.10)";
  const panelBg = isDark ? "#222222" : "rgba(255,255,255,0.98)";
  const inputBg = isDark ? "#222222" : "rgba(20,20,36,0.045)";
  const tags = profile.tags.split(/[、,，]/).map(tag => tag.trim()).filter(Boolean);

  const handleAvatarFile = (file: File | undefined, target: "profile" | "draft") => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      toast.error("请选择图片文件");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const src = String(reader.result || "");
      if (src) setAvatarEditor({ src, target });
    };
    reader.readAsDataURL(file);
  };

  const applyAvatarCrop = (avatar: string) => {
    if (!avatarEditor) return;
    if (avatarEditor.target === "profile") {
      setProfile(current => ({ ...current, avatar }));
      setDraft(current => ({ ...current, avatar }));
    } else {
      setDraft(current => ({ ...current, avatar }));
    }
    setAvatarEditor(null);
    toast.success("头像已更新");
  };

  const openEdit = () => {
    setDraft(profile);
    setEditOpen(true);
  };

  const saveProfile = () => {
    setProfile({
      ...draft,
      displayName: draft.displayName.trim() || fallbackName,
      description: draft.description.trim() || DEFAULT_DESCRIPTION,
      tags: draft.tags.trim() || "品牌视觉、AI 创作、模板设计、灵感整理",
    });
    setEditOpen(false);
    toast.success("个人资料已更新");
  };

  const openPasswordDialog = () => {
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setPasswordError("");
    setPasswordBusy(false);
    setPasswordOpen(true);
  };

  const passwordMismatch = Boolean(confirmPassword && newPassword !== confirmPassword);
  const passwordReady =
    currentPassword.trim().length > 0 &&
    newPassword.trim().length >= 8 &&
    confirmPassword.trim().length >= 8 &&
    !passwordMismatch &&
    !passwordBusy;

  const submitPasswordChange = async () => {
    if (!passwordReady) return;
    setPasswordBusy(true);
    setPasswordError("");
    const result = await changePassword(currentPassword, newPassword);
    setPasswordBusy(false);
    if (!result.ok) {
      setPasswordError(result.error || "密码修改失败");
      return;
    }
    setPasswordOpen(false);
    toast.success("密码修改成功", { description: "请使用新密码重新登录。" });
    logout();
    navigate("/");
  };

  // 2026-11-13：主卡片右上角「退出登录」→ 二次确认 → 退出并回首页
  const handleConfirmLogout = () => {
    setLogoutConfirmOpen(false);
    logout();
    navigate("/");
    toast.success("已退出登录");
  };

  return (
    <div
      className="flex h-screen flex-col overflow-hidden"
      style={{
        background: isDark ? "#222222" : "var(--design-surface-soft)",
        color: textPrimary,
      }}
    >
      <main className="relative flex-1 overflow-y-auto px-8 py-8">
        <div className="pointer-events-none absolute inset-0 opacity-0" style={{ background: BG_GLOW }} />
        <div className="relative mx-auto max-w-5xl">
          {user && <ArtistInvitationNotice key={user.id} isDark={isDark} border={border} cardBg={cardBg} textPrimary={textPrimary} textSecondary={textSecondary} />}
          <section
            className="relative overflow-hidden rounded-[var(--radius-xl-design)]"
            style={{
              background: cardBg,
              border: `1px solid ${border}`,
              boxShadow: isDark ? "0 24px 72px rgba(0,0,0,0.34)" : "0 24px 72px rgba(20,20,36,0.10)",
              backdropFilter: "blur(20px)",
            }}
          >
            {/* 2026-11-13：白天横幅改纯白，与下方卡片同色，不再出现上灰下白两截 */}
            <div className="h-40" style={{ background: isDark ? "#222222" : "#ffffff" }} />
            {/* 2026-11-13：主卡片右上角淡红色退出登录按钮，点击只打开二次确认 */}
            <button
              type="button"
              data-profile-logout=""
              onClick={() => setLogoutConfirmOpen(true)}
              className="absolute right-5 top-5 z-10 flex items-center gap-1.5 rounded-[var(--radius-lg-design)] px-3.5 py-1.5 type-caption transition-colors hover:bg-[rgba(180,49,49,0.14)]"
              style={{
                background: "rgba(180,49,49,0.08)",
                border: "1px solid rgba(180,49,49,0.20)",
                color: "#b43131",
              }}
            >
              <LogOut size={14} />
              退出登录
            </button>
            <div className="px-8 pb-8">
              <div className="-mt-12 flex flex-col gap-6 md:flex-row md:items-end md:justify-between">
                <div className="flex items-end gap-5">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="group relative flex h-24 w-24 items-center justify-center overflow-hidden rounded-full"
                    style={{
                      background: "linear-gradient(135deg, #161616, #888888)",
                      border: `4px solid ${isDark ? "#222222" : "white"}`,
                      boxShadow: "0 18px 36px rgba(22,22,22,0.28)",
                    }}
                    aria-label="上传个人头像"
                  >
                    {profile.avatar ? (
                      <img src={profile.avatar} alt="个人头像" className="h-full w-full object-cover" />
                    ) : (
                      <UserRound size={34} color="white" />
                    )}
                    <span className="absolute inset-0 flex items-center justify-center bg-[#222222]/45 opacity-0 transition-opacity group-hover:opacity-100">
                      <Camera size={18} color="white" />
                    </span>
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={event => {
                      handleAvatarFile(event.target.files?.[0], "profile");
                      event.currentTarget.value = "";
                    }}
                  />
                  <div className="pb-2">
                    <h1 className="type-title-sm" style={{ color: textPrimary, fontSize: 26, fontWeight: 680 }}>{profile.displayName}</h1>
                    <p className="type-body-sm mt-1" style={{ color: textSecondary }}>{profile.description}</p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    onClick={openPasswordDialog}
                    className="flex items-center gap-2 rounded-[var(--radius-lg-design)] px-4 py-2 type-caption transition-opacity hover:opacity-85"
                    style={{
                      background: "var(--artx-action-bg)",
                      border: "1px solid var(--artx-action-border)",
                      color: "var(--artx-action-fg)",
                    }}
                  >
                    <KeyRound size={14} />
                    修改密码
                  </button>
                  <button
                    onClick={openEdit}
                    className="flex items-center gap-2 rounded-[var(--radius-lg-design)] px-4 py-2 type-caption transition-opacity hover:opacity-85"
                    style={{
                      background: "var(--artx-action-bg)",
                      border: "1px solid var(--artx-action-border)",
                      color: "var(--artx-action-fg)",
                    }}
                  >
                    <Pencil size={14} />
                    编辑资料
                  </button>
                </div>
              </div>

              <div className="mt-7 grid gap-4 md:grid-cols-[1.1fr_0.9fr]">
                <div
                  className="rounded-[var(--radius-lg-design)] p-5"
                  style={{ background: isDark ? "#222222" : "rgba(255,255,255,0.92)", border: `1px solid ${border}` }}
                >
                  <p className="type-body-sm mb-3" style={{ color: textPrimary, fontWeight: 560 }}>个人简介</p>
                  <p className="type-body-sm leading-7" style={{ color: textSecondary }}>
                    {profile.bio}
                  </p>
                  <div className="mt-5 flex flex-wrap gap-2">
                    {tags.map(tag => (
                      <span
                        key={tag}
                        className="rounded-[var(--radius-pill)] px-3 py-1 type-caption"
                        style={{
                          background: "var(--artx-action-bg)",
                          border: "1px solid var(--artx-action-border)",
                          color: "var(--artx-action-fg)",
                        }}
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>

                <div
                  className="rounded-[var(--radius-lg-design)] p-5"
                  style={{ background: isDark ? "#222222" : "rgba(255,255,255,0.92)", border: `1px solid ${border}` }}
                >
                  <p className="type-body-sm mb-4" style={{ color: textPrimary, fontWeight: 560 }}>账号信息</p>
                  <div className="space-y-3 type-caption" style={{ color: textSecondary }}>
                    <div className="flex items-center gap-2"><Mail size={14} style={{ color: textMuted }} /> {profile.email}</div>
                    <div className="flex items-center gap-2"><MapPin size={14} style={{ color: textMuted }} /> {profile.location}</div>
                    <div className="flex items-center gap-2"><Sparkles size={14} style={{ color: textMuted }} /> {profile.projects}</div>
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/*
            需求 2：「我赞过的 / 我的收藏 / 我的作品」三个 tab。
            卡片直接复用专题页的 `InspirationCard`（含右上角「一键同款」），
            ⚠️ 不复制一份 JSX 过来 —— 否则专题页改样式这里不会跟着改。
          */}
          <section className="mt-6" data-testid="profile-reaction-section">
            <div className="mb-4 flex items-center gap-2">
              {([
                { key: "like" as const, label: "我赞过的", Icon: Heart, count: inspirationReactions.likedItems.length },
                { key: "favorite" as const, label: "我的收藏", Icon: Star, count: inspirationReactions.favoriteItems.length },
                { key: "myPosts" as const, label: "我的作品", Icon: Image, count: myPosts.length },
              ]).map(tab => {
                const isActive = reactionTab === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    data-testid={`profile-reaction-tab-${tab.key}`}
                    aria-pressed={isActive}
                    onClick={() => setReactionTab(tab.key)}
                    className="flex items-center gap-2 rounded-[var(--radius-pill)] px-4 py-2 type-caption transition-all"
                    style={{
                      background: isActive
                        ? "var(--artx-action-active-bg)"
                        : "var(--artx-action-bg)",
                      border: `1px solid ${isActive ? "var(--artx-action-active-border)" : "var(--artx-action-border)"}`,
                      color: isActive ? "var(--artx-action-active-fg)" : "var(--artx-action-fg)",
                      letterSpacing: 0,
                      textTransform: "none",
                    }}
                  >
                    <tab.Icon size={14} />
                    {tab.label}
                    <span style={{ color: isActive ? "var(--artx-action-active-fg)" : textMuted, opacity: isActive ? 0.64 : 1 }}>{tab.count}</span>
                  </button>
                );
              })}
              {reactionTab === "myPosts" && (
                <button
                  type="button"
                  onClick={goToUploadInCommunity}
                  className="ml-auto flex items-center gap-2 rounded-[var(--radius-pill)] px-4 py-2 type-caption transition-opacity hover:opacity-85"
                  style={{ background: "var(--artx-action-bg)", color: "var(--artx-action-fg)", border: "1px solid var(--artx-action-border)", letterSpacing: 0, textTransform: "none" }}
                >
                  <Upload size={14} />
                  上传作品
                </button>
              )}
            </div>

            {reactionTab === "myPosts" ? (
              // 我的作品标签页
              myPostsLoading ? (
                <div
                  className="rounded-[var(--radius-lg-design)] p-10 text-center"
                  style={{ background: cardBg, border: `1px solid ${border}` }}
                >
                  <p className="type-body-sm" style={{ color: textSecondary }}>加载中...</p>
                </div>
              ) : myPostsError ? (
                <div
                  className="rounded-[var(--radius-lg-design)] p-10 text-center"
                  style={{ background: cardBg, border: `1px solid ${border}` }}
                >
                  <p className="type-body-sm" style={{ color: textPrimary, fontWeight: 620 }}>{myPostsError}</p>
                  <button
                    type="button"
                    onClick={() => void loadMyPosts()}
                    className="mt-5 rounded-[var(--radius-pill)] px-4 py-2 type-caption transition-opacity hover:opacity-85"
                    style={{ background: "var(--artx-action-bg)", color: "var(--artx-action-fg)", border: "1px solid var(--artx-action-border)", letterSpacing: 0, textTransform: "none" }}
                  >
                    重试
                  </button>
                </div>
              ) : myPosts.length === 0 ? (
                <div
                  className="rounded-[var(--radius-lg-design)] p-10 text-center"
                  data-testid="profile-my-posts-empty"
                  style={{ background: cardBg, border: `1px solid ${border}` }}
                >
                  <p className="type-body-sm" style={{ color: textPrimary, fontWeight: 620 }}>还没有上传过作品</p>
                  <p className="type-caption mt-2" style={{ color: textSecondary, letterSpacing: 0, textTransform: "none" }}>
                    去作品社区上传你的第一个作品吧
                  </p>
                  <button
                    type="button"
                    onClick={goToUploadInCommunity}
                    className="mt-5 rounded-[var(--radius-pill)] px-4 py-2 type-caption transition-opacity hover:opacity-85"
                    style={{ background: "var(--artx-action-bg)", color: "var(--artx-action-fg)", border: "1px solid var(--artx-action-border)", letterSpacing: 0, textTransform: "none" }}
                  >
                    去上传作品
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {myPosts.map(post => (
                    <CommunityPostCard
                      key={post.id}
                      post={post}
                      isDark={isDark}
                      owner
                      pendingLike={pendingReactions.has(`${post.id}:like`)}
                      pendingFavorite={pendingReactions.has(`${post.id}:favorite`)}
                      applyingSameStyle={applyingSameStyle}
                      onOpen={handlePostClick}
                      onComments={handleCommentsClick}
                      onReaction={handleCommunityReaction}
                      onApplySameStyle={handleCardSameStyle}
                      ownerMeta={
                        <>
                          <span>{post.viewsCount} 浏览</span>
                          <span className="ml-3">{new Date(post.createdAt).toLocaleDateString("zh-CN")}</span>
                          {post.status === "removed" && <span className="ml-2">已下架</span>}
                        </>
                      }
                      ownerActions={
                        <>
                          <button
                            type="button"
                            aria-label={`编辑作品：${post.title || "未命名作品"}`}
                            onClick={event => { event.stopPropagation(); setEditingPost(post); }}
                            onKeyDown={event => event.stopPropagation()}
                            className="inline-flex items-center gap-1.5 rounded-[var(--radius-md-design)] px-3 py-2 type-caption"
                            style={{ color: textPrimary, background: inputBg, border: `1px solid ${border}` }}
                          >
                            <Pencil size={14} />编辑
                          </button>
                          <button
                            type="button"
                            aria-label={`删除作品：${post.title || "未命名作品"}`}
                            onClick={event => { event.stopPropagation(); setDeletingPost(post); }}
                            onKeyDown={event => event.stopPropagation()}
                            className="inline-flex items-center gap-1.5 rounded-[var(--radius-md-design)] px-3 py-2 type-caption"
                            style={{ color: isDark ? "#ff9090" : "#b43131", background: inputBg, border: `1px solid ${border}` }}
                          >
                            <Trash2 size={14} />删除
                          </button>
                        </>
                      }
                    />
                  ))}
                </div>
              )
            ) : reactionItems.length === 0 ? (
              <div
                className="rounded-[var(--radius-lg-design)] p-10 text-center"
                data-testid="profile-reaction-empty"
                style={{ background: cardBg, border: `1px solid ${border}` }}
              >
                <p className="type-body-sm" style={{ color: textPrimary, fontWeight: 620 }}>
                  {reactionTab === "like" ? "还没有赞过的灵感" : "还没有收藏的灵感"}
                </p>
                <p className="type-caption mt-2" style={{ color: textSecondary, letterSpacing: 0, textTransform: "none" }}>
                  去灵感模板里点亮{reactionTab === "like" ? "爱心" : "星标"}，内容会自动沉淀到这里。
                </p>
                <button
                  type="button"
                  onClick={() => navigate("/inspiration")}
                  className="mt-5 rounded-[var(--radius-pill)] px-4 py-2 type-caption transition-opacity hover:opacity-85"
                  style={{ background: "var(--artx-action-bg)", color: "var(--artx-action-fg)", border: "1px solid var(--artx-action-border)", letterSpacing: 0, textTransform: "none" }}
                >
                  去逛灵感模板
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {reactionItems.map(item => (
                  <InspirationCard
                    key={`${reactionTab}-${item.id}`}
                    item={item}
                    isDark={isDark}
                    cardBg={inspirationCardBg}
                    border={inspirationBorder}
                    shadow={inspirationShadow}
                    text={inspirationText}
                    sub={inspirationSub}
                    activeBg={inspirationActiveBg}
                    hovered={hoveredReactionId === item.id}
                    // 提示词全站不展示（2026-11-13）：点卡片不再复制提示词，改为一键同款
                    onOpen={() => applyReactionSameStyle(item)}
                    onMouseEnter={() => setHoveredReactionId(item.id)}
                    onMouseLeave={() => setHoveredReactionId(null)}
                    onApplySameStyle={() => applyReactionSameStyle(item)}
                    reactionSlot={
                      /*
                        就地取消：用户在这里点掉，卡片立刻从本 tab 消失
                        （状态变更会广播，列表跟着重算）。
                      */
                      <InspirationReactionButton
                        kind={reactionTab}
                        active={inspirationReactions.isActive(reactionTab, item.id)}
                        idleColor={inspirationSub}
                        onToggle={() =>
                          inspirationReactions.toggle(reactionTab, {
                            id: item.id,
                            title: item.title,
                            field: item.field,
                            group: item.group,
                            subcategory: item.subcategory,
                            description: item.description,
                            prompt: item.prompt,
                            imageUrl: item.imageUrl,
                          })
                        }
                      />
                    }
                  />
                ))}
              </div>
            )}
          </section>
        </div>
      </main>

      {/* 与创作历史共用的多图上传面板：一次最多 6 张，关闭后刷新「我的作品」 */}
      <UploadDialog
        open={uploadDialogOpen}
        onOpenChange={open => {
          setUploadDialogOpen(open);
          if (!open) void loadMyPosts();
        }}
      />

      <PostDetailModal
        post={detailSession.current === postsSession ? selectedPost : null}
        open={!!selectedPost && detailSession.current === postsSession && selectedPost.userId === user?.id}
        mode={detailMode}
        onOpenChange={open => { if (!open) setSelectedPost(null); }}
        onCommentAdded={handleCommentAdded}
        isDark={isDark}
        onCopyPrompt={handleCopyPrompt}
        onApplySameStyle={handleCardSameStyle}
      />
      <EditPostDialog
        post={editingPost?.userId === user?.id ? editingPost : null}
        open={!!editingPost && editingPost.userId === user?.id}
        onOpenChange={open => { if (!open) setEditingPost(null); }}
        onSaved={handlePostSaved}
        onDeleted={handlePostDeleted}
      />
      <DeletePostDialog
        post={deletingPost?.userId === user?.id ? deletingPost : null}
        open={!!deletingPost && deletingPost.userId === user?.id}
        onOpenChange={open => { if (!open) setDeletingPost(null); }}
        onDeleted={handlePostDeleted}
      />

      {editOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#222222]/35 px-6"
          onMouseDown={event => {
            if (event.target === event.currentTarget) setEditOpen(false);
          }}
        >
          <div
            data-artx-dialog-surface
            className="w-[min(620px,calc(100vw-32px))] rounded-[var(--radius-xl-design)] p-5 shadow-2xl"
            style={{
              background: panelBg,
              border: `1px solid ${border}`,
              color: textPrimary,
              backdropFilter: "blur(18px)",
            }}
            onMouseDown={event => event.stopPropagation()}
          >
            <div className="mb-5 flex items-center justify-between">
              <div>
                <p className="type-title-sm" style={{ fontSize: 18, fontWeight: 680 }}>编辑资料</p>
                <p className="type-caption mt-1" style={{ color: textSecondary }}>保存后会立即更新您的创作者主页。</p>
              </div>
              <button
                type="button"
                onClick={() => setEditOpen(false)}
                className="flex h-8 w-8 items-center justify-center rounded-[var(--radius-md-design)]"
                style={{ background: inputBg, color: textSecondary }}
                aria-label="关闭编辑资料"
              >
                <X size={15} />
              </button>
            </div>

            <div className="mb-5 flex items-center gap-4">
              <button
                type="button"
                onClick={() => editAvatarInputRef.current?.click()}
                className="relative flex h-16 w-16 items-center justify-center overflow-hidden rounded-full"
                style={{
                  background: "linear-gradient(135deg, #161616, #888888)",
                  border: `1px solid ${border}`,
                }}
              >
                {draft.avatar ? (
                  <img src={draft.avatar} alt="个人头像预览" className="h-full w-full object-cover" />
                ) : (
                  <UserRound size={24} color="white" />
                )}
              </button>
              <input
                ref={editAvatarInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={event => {
                  handleAvatarFile(event.target.files?.[0], "draft");
                  event.currentTarget.value = "";
                }}
              />
              <button
                type="button"
                onClick={() => editAvatarInputRef.current?.click()}
                className="flex h-9 items-center gap-2 rounded-[var(--radius-md-design)] px-3 type-caption"
                style={{ background: inputBg, border: `1px solid ${border}`, color: textPrimary }}
              >
                <Upload size={14} />
                上传头像
              </button>
            </div>

            <div className="grid gap-3">
              <ProfileInput label="主页名称" value={draft.displayName} onChange={value => setDraft(current => ({ ...current, displayName: value }))} inputBg={inputBg} border={border} textPrimary={textPrimary} />
              <ProfileInput label="主页描述" value={draft.description} onChange={value => setDraft(current => ({ ...current, description: value }))} inputBg={inputBg} border={border} textPrimary={textPrimary} />
              <ProfileInput label="个人简介" value={draft.bio} onChange={value => setDraft(current => ({ ...current, bio: value }))} inputBg={inputBg} border={border} textPrimary={textPrimary} multiline />
              <div className="grid gap-3 sm:grid-cols-2">
                <ProfileInput label="邮箱/账号" value={draft.email} onChange={value => setDraft(current => ({ ...current, email: value }))} inputBg={inputBg} border={border} textPrimary={textPrimary} />
                <ProfileInput label="所在地" value={draft.location} onChange={value => setDraft(current => ({ ...current, location: value }))} inputBg={inputBg} border={border} textPrimary={textPrimary} />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <ProfileInput label="项目信息" value={draft.projects} onChange={value => setDraft(current => ({ ...current, projects: value }))} inputBg={inputBg} border={border} textPrimary={textPrimary} />
                <ProfileInput label="标签" value={draft.tags} onChange={value => setDraft(current => ({ ...current, tags: value }))} inputBg={inputBg} border={border} textPrimary={textPrimary} />
              </div>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditOpen(false)}
                className="h-9 min-w-[88px] rounded-[var(--radius-md-design)] type-caption"
                style={{ background: inputBg, border: `1px solid ${border}`, color: textPrimary }}
              >
                取消
              </button>
              <button
                type="button"
                onClick={saveProfile}
                className="h-9 min-w-[96px] rounded-[var(--radius-md-design)] type-caption"
                style={{
                  background: "linear-gradient(135deg, #161616, #333333)",
                  color: "white",
                  boxShadow: "0 8px 24px rgba(22,22,22,0.22)",
                }}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {passwordOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#222222]/35 px-6"
          onMouseDown={event => {
            if (event.target === event.currentTarget) setPasswordOpen(false);
          }}
        >
          <div
            data-artx-dialog-surface
            className="w-[min(460px,calc(100vw-32px))] rounded-[var(--radius-xl-design)] p-5 shadow-2xl"
            style={{
              background: panelBg,
              border: `1px solid ${border}`,
              color: textPrimary,
              backdropFilter: "blur(18px)",
            }}
            onMouseDown={event => event.stopPropagation()}
          >
            <div className="mb-5 flex items-center justify-between">
              <div>
                <p className="type-title-sm" style={{ fontSize: 18, fontWeight: 680 }}>修改密码</p>
                <p className="type-caption mt-1" style={{ color: textSecondary }}>修改成功后需要重新登录。</p>
              </div>
              <button
                type="button"
                onClick={() => setPasswordOpen(false)}
                className="flex h-8 w-8 items-center justify-center rounded-[var(--radius-md-design)]"
                style={{ background: inputBg, color: textSecondary }}
                aria-label="关闭修改密码"
              >
                <X size={15} />
              </button>
            </div>

            <div className="grid gap-3">
              <ProfilePasswordInput
                label="当前密码"
                value={currentPassword}
                onChange={setCurrentPassword}
                inputBg={inputBg}
                border={border}
                textPrimary={textPrimary}
                autoComplete="current-password"
              />
              <ProfilePasswordInput
                label="新密码"
                value={newPassword}
                onChange={setNewPassword}
                inputBg={inputBg}
                border={border}
                textPrimary={textPrimary}
                autoComplete="new-password"
                placeholder="至少 8 位，支持中英文和大小写"
              />
              <ProfilePasswordInput
                label="再次输入新密码"
                value={confirmPassword}
                onChange={setConfirmPassword}
                inputBg={inputBg}
                border={border}
                textPrimary={textPrimary}
                autoComplete="new-password"
                placeholder="请再次输入新密码"
              />
            </div>

            <div className="mt-3 min-h-5 type-caption text-red-300">
              {passwordMismatch ? "两次密码不一致" : passwordError}
            </div>

            <button
              type="button"
              disabled={!passwordReady}
              onClick={() => void submitPasswordChange()}
              className="mt-3 h-10 w-full rounded-[var(--radius-md-design)] type-caption transition-opacity hover:opacity-90 disabled:opacity-45"
              style={{
                background: passwordReady
                  ? "linear-gradient(135deg, #161616, #333333)"
                  : inputBg,
                border: `1px solid ${passwordReady ? "transparent" : border}`,
                color: passwordReady ? "white" : textSecondary,
                boxShadow: passwordReady ? "0 8px 24px rgba(22,22,22,0.22)" : "none",
              }}
            >
              {passwordBusy ? "修改中..." : "修改密码"}
            </button>
          </div>
        </div>
      )}

      {avatarEditor && (
        <AvatarCropDialog
          src={avatarEditor.src}
          isDark={isDark}
          panelBg={panelBg}
          border={border}
          inputBg={inputBg}
          textPrimary={textPrimary}
          textSecondary={textSecondary}
          onCancel={() => setAvatarEditor(null)}
          onConfirm={applyAvatarCrop}
        />
      )}

      {/* 退出登录二次确认（与侧边栏账号菜单同款文案与红色确认键） */}
      <AlertDialog open={logoutConfirmOpen} onOpenChange={setLogoutConfirmOpen}>
        <AlertDialogContent
          data-profile-logout-confirm=""
          className="w-[min(400px,calc(100vw-32px))] rounded-[var(--radius-lg-design)] border p-6"
          style={{ background: "#ffffff", borderColor: "rgba(22,22,22,0.08)", boxShadow: "0 24px 80px rgba(0,0,0,0.25)" }}
        >
          <AlertDialogHeader className="gap-2 text-center sm:text-center">
            <AlertDialogTitle style={{ color: "#262627", fontSize: 18, fontWeight: 650 }}>
              确认退出当前账号？
            </AlertDialogTitle>
            <AlertDialogDescription className="leading-6" style={{ color: "#777472", fontSize: 13 }}>
              退出后将回到未登录首页，你可以随时重新登录并继续当前创作。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="mt-4 flex-row justify-center gap-3 sm:justify-center">
            <AlertDialogCancel
              className="h-9 min-w-[96px] rounded-[var(--radius-md-design)]"
              style={{ background: "#ffffff", borderColor: "rgba(22,22,22,0.16)", color: "#262627", fontSize: 13 }}
            >
              取消
            </AlertDialogCancel>
            <AlertDialogAction
              data-profile-logout-confirm-action=""
              onClick={handleConfirmLogout}
              className="h-9 min-w-[112px] rounded-[var(--radius-md-design)]"
              style={{ background: "#b43131", color: "#ffffff", boxShadow: "none", fontSize: 13 }}
            >
              确认退出
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function ProfilePasswordInput({
  label,
  value,
  onChange,
  inputBg,
  border,
  textPrimary,
  autoComplete,
  placeholder = "请输入密码",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  inputBg: string;
  border: string;
  textPrimary: string;
  autoComplete: string;
  placeholder?: string;
}) {
  return (
    <label className="grid gap-1.5">
      <span className="type-caption" style={{ color: "rgba(20,20,36,0.56)" }}>{label}</span>
      <input
        type="password"
        value={value}
        onChange={event => onChange(event.target.value)}
        autoComplete={autoComplete}
        placeholder={placeholder}
        className="h-10 rounded-[var(--radius-md-design)] px-3 outline-none placeholder:text-[rgba(20,20,36,0.35)]"
        style={{ background: inputBg, border: `1px solid ${border}`, color: textPrimary, fontSize: 13 }}
      />
    </label>
  );
}

function AvatarCropDialog({
  src,
  isDark,
  panelBg,
  border,
  inputBg,
  textPrimary,
  textSecondary,
  onCancel,
  onConfirm,
}: {
  src: string;
  isDark: boolean;
  panelBg: string;
  border: string;
  inputBg: string;
  textPrimary: string;
  textSecondary: string;
  onCancel: () => void;
  onConfirm: (avatar: string) => void;
}) {
  const previewSize = 260;
  const outputSize = 512;
  const imageRef = useRef<HTMLImageElement>(null);
  const dragRef = useRef<{
    startX: number;
    startY: number;
    offsetX: number;
    offsetY: number;
  } | null>(null);
  const [imageSize, setImageSize] = useState({ width: 1, height: 1 });
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const minScale = Math.max(
    previewSize / Math.max(1, imageSize.width),
    previewSize / Math.max(1, imageSize.height)
  );
  const maxScale = Math.max(minScale * 4, minScale + 0.1);

  const clampOffset = (nextOffset: { x: number; y: number }, nextScale = scale) => {
    const drawW = imageSize.width * nextScale;
    const drawH = imageSize.height * nextScale;
    const maxX = Math.max(0, (drawW - previewSize) / 2);
    const maxY = Math.max(0, (drawH - previewSize) / 2);
    return {
      x: Math.max(-maxX, Math.min(maxX, nextOffset.x)),
      y: Math.max(-maxY, Math.min(maxY, nextOffset.y)),
    };
  };

  useEffect(() => {
    const image = new window.Image();
    image.onload = () => {
      const width = image.naturalWidth || 1;
      const height = image.naturalHeight || 1;
      const nextMinScale = Math.max(previewSize / width, previewSize / height);
      setImageSize({ width, height });
      setScale(nextMinScale);
      setOffset({ x: 0, y: 0 });
    };
    image.src = src;
  }, [src]);

  const handleScaleChange = (nextScale: number) => {
    const boundedScale = Math.max(minScale, Math.min(maxScale, nextScale));
    setScale(boundedScale);
    setOffset(current => clampOffset(current, boundedScale));
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      offsetX: offset.x,
      offsetY: offset.y,
    };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const nextOffset = {
      x: drag.offsetX + event.clientX - drag.startX,
      y: drag.offsetY + event.clientY - drag.startY,
    };
    setOffset(clampOffset(nextOffset));
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const confirmCrop = () => {
    const image = imageRef.current;
    if (!image) return;
    const canvas = document.createElement("canvas");
    canvas.width = outputSize;
    canvas.height = outputSize;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const ratio = outputSize / previewSize;
    const drawW = imageSize.width * scale * ratio;
    const drawH = imageSize.height * scale * ratio;
    const drawX = outputSize / 2 - drawW / 2 + offset.x * ratio;
    const drawY = outputSize / 2 - drawH / 2 + offset.y * ratio;
    ctx.clearRect(0, 0, outputSize, outputSize);
    ctx.save();
    ctx.beginPath();
    ctx.arc(outputSize / 2, outputSize / 2, outputSize / 2, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(image, drawX, drawY, drawW, drawH);
    ctx.restore();
    onConfirm(canvas.toDataURL("image/jpeg", 0.86));
  };

  const drawW = imageSize.width * scale;
  const drawH = imageSize.height * scale;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[#222222]/45 px-6"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        data-artx-dialog-surface
        className="w-[min(480px,calc(100vw-32px))] rounded-[var(--radius-xl-design)] p-5 shadow-2xl"
        style={{
          background: panelBg,
          border: `1px solid ${border}`,
          color: textPrimary,
          backdropFilter: "blur(18px)",
        }}
        onMouseDown={event => event.stopPropagation()}
      >
        <div className="mb-5 flex items-center justify-between">
          <div>
            <p className="type-title-sm" style={{ fontSize: 18, fontWeight: 680 }}>编辑头像</p>
            <p className="type-caption mt-1" style={{ color: textSecondary }}>拖拽图片调整位置，使用滑杆放大或缩小。</p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="flex h-8 w-8 items-center justify-center rounded-[var(--radius-md-design)]"
            style={{ background: inputBg, color: textSecondary }}
            aria-label="关闭头像编辑"
          >
            <X size={15} />
          </button>
        </div>

        <div className="flex flex-col items-center gap-5">
          <div
            className="relative overflow-hidden rounded-full"
            style={{
              width: previewSize,
              height: previewSize,
              background: isDark ? "#191919" : "rgba(20,20,36,0.06)",
              border: `1px solid ${border}`,
              boxShadow: "0 18px 48px rgba(0,0,0,0.26)",
              cursor: "grab",
              touchAction: "none",
            }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          >
            <img
              ref={imageRef}
              src={src}
              alt="头像裁剪预览"
              draggable={false}
              style={{
                position: "absolute",
                left: previewSize / 2 - drawW / 2 + offset.x,
                top: previewSize / 2 - drawH / 2 + offset.y,
                width: drawW,
                height: drawH,
                maxWidth: "none",
                maxHeight: "none",
                objectFit: "fill",
                userSelect: "none",
                pointerEvents: "none",
              }}
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 rounded-full"
              style={{ boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.34)" }}
            />
          </div>

          <label className="grid w-full gap-2">
            <span className="type-caption" style={{ color: textSecondary }}>缩放</span>
            <input
              type="range"
              min={minScale}
              max={maxScale}
              step={(maxScale - minScale) / 100}
              value={scale}
              onChange={event => handleScaleChange(Number(event.target.value))}
              className="w-full accent-[#C5ED47]"
            />
          </label>
        </div>

        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="h-9 min-w-[88px] rounded-[var(--radius-md-design)] type-caption"
            style={{ background: inputBg, border: `1px solid ${border}`, color: textPrimary }}
          >
            取消
          </button>
          <button
            type="button"
            onClick={confirmCrop}
            className="h-9 min-w-[96px] rounded-[var(--radius-md-design)] type-caption"
            style={{
              background: "var(--artx-action-bg)",
              color: "var(--artx-action-fg)", border: "1px solid var(--artx-action-border)",
              boxShadow: "none",
              fontWeight: 700,
            }}
          >
            保存头像
          </button>
        </div>
      </div>
    </div>
  );
}

function ProfileInput({
  label,
  value,
  onChange,
  inputBg,
  border,
  textPrimary,
  multiline = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  inputBg: string;
  border: string;
  textPrimary: string;
  multiline?: boolean;
}) {
  return (
    <label className="grid gap-1.5">
      <span className="type-caption" style={{ color: "rgba(20,20,36,0.56)" }}>{label}</span>
      {multiline ? (
        <textarea
          value={value}
          onChange={event => onChange(event.target.value)}
          rows={4}
          className="resize-none rounded-[var(--radius-md-design)] px-3 py-2 outline-none"
          style={{ background: inputBg, border: `1px solid ${border}`, color: textPrimary, fontSize: 13, lineHeight: 1.7 }}
        />
      ) : (
        <input
          value={value}
          onChange={event => onChange(event.target.value)}
          className="h-10 rounded-[var(--radius-md-design)] px-3 outline-none"
          style={{ background: inputBg, border: `1px solid ${border}`, color: textPrimary, fontSize: 13 }}
        />
      )}
    </label>
  );
}
