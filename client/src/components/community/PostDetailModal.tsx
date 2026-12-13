/**
 * PostDetailModal — 作品详情浮窗
 */
import { useState, useEffect, useLayoutEffect, useRef } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { DESIGN_TAGS } from "@/shared/design-tags";
import { X, MessageSquare, Copy } from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import { communityAuthHeaders, readCommunityToken } from "@/lib/community-client";
import type { CommunityPost } from "@/pages/CommunityPage";
import CommunityBadges, { CommunityPromotionBadge } from "@/components/community/CommunityBadges";

interface Comment {
  id: string;
  postId: string;
  userId: string;
  username: string;
  content: string;
  createdAt: string;
  status: string;
}

interface PostDetailModalProps {
  post: CommunityPost | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isDark: boolean;
  onCopyPrompt: (prompt: string) => void;
  onApplySameStyle?: (post: CommunityPost) => void;
  mode?: "detail" | "comments";
  onCommentAdded?: (postId: string) => void;
}

export default function PostDetailModal({
  post,
  open,
  onOpenChange,
  isDark,
  onCopyPrompt,
  onApplySameStyle,
  mode = "detail",
  onCommentAdded,
}: PostDetailModalProps) {
  const { user } = useAuth();
  const commentsOnly = mode === "comments";
  const token = readCommunityToken();
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const commentInputRef = useRef<HTMLTextAreaElement | null>(null);
  const requestScopeRef = useRef<object | null>(null);
  const submittingScopeRef = useRef<object | null>(null);
  const accountScopeRef = useRef<object | null>(null);
  const currentViewRef = useRef({ open, postId: post?.id, userId: user?.id, token });
  // 账号作用域不随面板关闭而失效，但换号、换 token 或卸载后永久失效，避免切回时复用旧请求。
  useLayoutEffect(() => {
    accountScopeRef.current = {};
    return () => { accountScopeRef.current = null; };
  }, [user?.id, token]);
  useLayoutEffect(() => {
    currentViewRef.current = { open, postId: post?.id, userId: user?.id, token };
    requestScopeRef.current = null;
    return () => { requestScopeRef.current = null; };
  }, [open, post?.id, user?.id, token]);
  const [comments, setComments] = useState<Comment[]>([]);
  const [newComment, setNewComment] = useState("");
  const [loadingComments, setLoadingComments] = useState(false);
  const [submittingComment, setSubmittingComment] = useState(false);

  const bg = isDark ? "#161616" : "#f5f5f5";
  const cardBg = isDark ? "#1e1e1e" : "#ffffff";
  const text = isDark ? "#e5e5e5" : "#161616";
  const subText = isDark ? "#999" : "#666";
  const border = isDark ? "#2a2a2a" : "#e5e5e5";
  const inputBg = isDark ? "#2a2a2a" : "#f9f9f9";

  const isCurrentRequest = (scope: object, postId: string, userId: string | undefined, requestToken: string) => {
    const current = currentViewRef.current;
    return requestScopeRef.current === scope && current.open && current.postId === postId
      && current.userId === userId && current.token === requestToken && readCommunityToken() === requestToken;
  };

  // 每次切换作品或登录态都建立新作用域；即使请求忽略 abort，也不能写回旧页面。
  useEffect(() => {
    setComments([]);
    setNewComment("");
    setSubmittingComment(false);
    setLoadingComments(false);
    submittingScopeRef.current = null;
    if (!open || !post?.id) return;

    const scope = {};
    requestScopeRef.current = scope;
    const postId = post.id;
    const userId = user?.id;
    const controller = new AbortController();
    const isCurrent = () => isCurrentRequest(scope, postId, userId, token);

    const loadComments = async () => {
      try {
        const response = await fetch(`/api/community/posts/${postId}/comments`, {
          headers: communityAuthHeaders(),
          signal: controller.signal,
        });
        if (!isCurrent()) return;
        if (response.ok) {
          const data = await response.json() as Comment[];
          if (isCurrent()) setComments(prev => [...prev.filter(comment => !data.some(item => item.id === comment.id)), ...data]);
        } else {
          console.error("加载评论失败:", response.statusText);
        }
      } catch (err) {
        if (isCurrent() && err instanceof Error && err.name !== "AbortError") {
          console.error("加载评论出错:", err);
        }
      } finally {
        if (isCurrent()) setLoadingComments(false);
      }
    };

    setLoadingComments(true);
    void loadComments();
    return () => {
      if (requestScopeRef.current === scope) requestScopeRef.current = null;
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, post?.id, user?.id, token]);

  const handleAddComment = async () => {
    const scope = requestScopeRef.current;
    if (!newComment.trim() || !user || !post || !scope || submittingScopeRef.current === scope) return;
    const postId = post.id;
    const userId = user.id;
    if (!isCurrentRequest(scope, postId, userId, token)) return;
    const isCurrent = () => isCurrentRequest(scope, postId, userId, token);
    const accountScope = accountScopeRef.current;
    const notifyCommentAdded = onCommentAdded;
    const isSameAccount = () => accountScope !== null && accountScopeRef.current === accountScope
      && currentViewRef.current.userId === userId && currentViewRef.current.token === token
      && readCommunityToken() === token;

    submittingScopeRef.current = scope;
    setSubmittingComment(true);
    try {
      const response = await fetch(`/api/community/posts/${postId}/comments`, {
        method: "POST",
        headers: communityAuthHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ content: newComment }),
      });
      if (!isSameAccount()) return;

      if (response.ok) {
        const savedComment = await response.json() as Comment;
        if (!isSameAccount()) return;
        if (isCurrent()) {
          setComments(prev => [savedComment, ...prev.filter(comment => comment.id !== savedComment.id)]);
          setNewComment("");
        }
        notifyCommentAdded?.(postId);
      } else {
        if (!isCurrent()) return;
        const error = await response.json();
        if (!isCurrent()) return;
        console.error("发布评论失败:", error);
        alert(error.error || "发布评论失败");
      }
    } catch (err) {
      if (!isCurrent()) return;
      console.error("发布评论出错:", err);
      alert("发布评论出错");
    } finally {
      if (isCurrent()) {
        submittingScopeRef.current = null;
        setSubmittingComment(false);
      }
    }
  };

  const formatDate = (dateString: string) => {
    try {
      return new Date(dateString).toLocaleString("zh-CN");
    } catch {
      return dateString;
    }
  };

  if (!open || !post) return null;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0, 0, 0, 0.5)",
            zIndex: 999,
          }}
        />
      <Dialog.Content
        aria-describedby={undefined}
        onOpenAutoFocus={event => {
          returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          if (commentsOnly) {
            event.preventDefault();
            commentInputRef.current?.focus({ preventScroll: true });
          }
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          returnFocusRef.current?.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={event => {
          if (event.isComposing) event.preventDefault();
        }}
        style={{
          position: "fixed",
          top: "50%",
          left: "50%",
          transform: "translate(-50%, -50%)",
          width: "calc(100% - 24px)",
          maxWidth: commentsOnly ? "560px" : "1200px",
          height: commentsOnly ? "min(600px, calc(100dvh - 24px))" : "min(900px, calc(100dvh - 24px))",
          maxHeight: "calc(100dvh - 24px)",
          overflow: "hidden",
          background: cardBg,
          borderRadius: "var(--radius-xl)",
          display: "flex",
          flexDirection: "column",
          zIndex: 1000,
          boxShadow: "0 20px 60px rgba(0, 0, 0, 0.3)",
          border: `1px solid ${border}`,
        }}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            padding: "clamp(12px, 3vw, 24px)",
            gap: 12,
            flexShrink: 0,
            borderBottom: `1px solid ${border}`,
          }}
        >
          <Dialog.Title className="type-headline" style={{ color: text }}>
            {commentsOnly ? "作品评论" : "作品详情"}
          </Dialog.Title>
          <div style={{ display: "flex", gap: "var(--space-md)", alignItems: "center" }}>
            {!commentsOnly && onApplySameStyle && post && (
              <button
                onClick={() => onApplySameStyle(post)}
                className="type-body-strong"
                style={{
                  padding: "var(--space-sm) var(--space-md)",
                  background: "#161616",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "var(--radius-md)",
                  cursor: "pointer",
                  transition: "background 0.2s ease",
                }}
              >
                一键复刻
              </button>
            )}
            <Dialog.Close asChild>
            <button
              aria-label={commentsOnly ? "关闭作品评论" : "关闭作品详情"}
              style={{
                background: "none",
                border: "none",
                cursor: "pointer",
                color: subText,
                display: "flex",
                alignItems: "center",
              }}
            >
              <X size={24} />
            </button>
            </Dialog.Close>
          </div>
        </div>

        <style>{`
          .community-post-detail-content {
            display: grid;
            grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
            gap: var(--space-lg);
            flex: 1;
            min-height: 0;
            overflow: hidden;
            padding: clamp(12px, 3vw, 24px);
          }
          .community-post-detail-column { min-width: 0; min-height: 0; overflow: auto; }
          .community-post-detail-image { height: min(60dvh, 640px); }
          @media (max-width: 767px) {
            .community-post-detail-content { display: flex; flex-direction: column; overflow-y: auto; }
            .community-post-detail-column { flex-shrink: 0; overflow: visible; }
            .community-post-detail-image { height: min(50dvh, 440px); }
          }
          .community-post-comments-content { display: flex; flex: 1; min-height: 0; overflow: hidden; padding: clamp(12px, 3vw, 24px); }
          .community-post-comments-content > .community-post-detail-column { flex: 1; overflow: hidden; }
        `}</style>
        {/* Content */}
        <div className={commentsOnly ? "community-post-comments-content" : "community-post-detail-content"}>
          {/* 左侧：图片 */}
          {!commentsOnly && <div
            className="community-post-detail-column"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "var(--space-md)",
            }}
          >
            <div
              className="community-post-detail-image"
              style={{
                position: "relative",
                flexShrink: 0,
                minWidth: 0,
                background: bg,
                borderRadius: "var(--radius-lg)",
                overflow: "hidden",
              }}
            >
              <img
                src={post.imageUrl}
                alt={post.title || ""}
                style={{
                  display: "block",
                  width: "100%",
                  height: "100%",
                  objectFit: "contain",
                }}
              />
              <CommunityPromotionBadge post={post} />
            </div>
            {post.description && (
              <div>
                <p className="type-body-strong" style={{ color: text, marginBottom: "var(--space-xs)" }}>
                  描述
                </p>
                <p className="type-body" style={{ color: subText, lineHeight: 1.6 }}>
                  {post.description}
                </p>
              </div>
            )}
          </div>}

          {/* 右侧：属性和评论 */}
          <div
            className="community-post-detail-column"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "var(--space-lg)",
              overflowWrap: "anywhere",
            }}
          >
            {/* 属性信息 */}
            {!commentsOnly && <div
              style={{
                padding: "var(--space-md)",
                background: inputBg,
                borderRadius: "var(--radius-lg)",
              }}
            >
              {post.title && (
                <div style={{ marginBottom: "var(--space-md)" }}>
                  <p className="type-micro" style={{ color: subText, marginBottom: "var(--space-xs)" }}>
                    作品名称
                  </p>
                  <p className="type-body-strong" style={{ color: text }}>
                    {post.title}
                  </p>
                </div>
              )}

              <div style={{ marginBottom: "var(--space-md)" }}>
                <p className="type-micro" style={{ color: subText, marginBottom: "var(--space-xs)" }}>
                  上传账号
                </p>
                <p className="type-body" style={{ color: text }}>
                  {post.username}
                </p>
              </div>

              <div style={{ marginBottom: "var(--space-md)" }}>
                <p className="type-micro" style={{ color: subText, marginBottom: "var(--space-xs)" }}>
                  上传时间
                </p>
                <p className="type-body" style={{ color: text }}>
                  {formatDate(post.createdAt)}
                </p>
              </div>

              {post.creativeProcess && (
                <div style={{ marginBottom: "var(--space-md)" }}>
                  <p className="type-micro" style={{ color: subText, marginBottom: "var(--space-xs)" }}>创作过程</p>
                  <p className="type-body" style={{ color: text, whiteSpace: "pre-wrap" }}>{post.creativeProcess}</p>
                </div>
              )}
              {!!post.tags?.length && (
                <div style={{ marginBottom: "var(--space-md)" }}>
                  <p className="type-micro" style={{ color: subText, marginBottom: "var(--space-xs)" }}>设计标签</p>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {post.tags.map(tag => (
                      <span key={tag} className="type-caption" style={{ color: text }}>
                        {DESIGN_TAGS.find(item => item.id === tag)?.label || tag}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* 标签：与社区卡片共用单一事实源，单行 + 超出「…」 */}
              <CommunityBadges post={post} />

              {/* 一键同款按钮 */}
              {post.prompt && (
                <button
                  onClick={() => onCopyPrompt(post.prompt || "")}
                  style={{
                    width: "100%",
                    marginTop: "var(--space-md)",
                    padding: "var(--space-sm) var(--space-md)",
                    background: "#6366f1",
                    color: "#ffffff",
                    border: "none",
                    borderRadius: "var(--radius-md)",
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: "var(--space-xs)",
                    fontSize: "14px",
                    fontWeight: 600,
                  }}
                >
                  <Copy size={16} />
                  一键同款
                </button>
              )}
            </div>}

            {/* 评论区 */}
            <div
              style={{
                borderTop: commentsOnly ? undefined : `1px solid ${border}`,
                paddingTop: commentsOnly ? 0 : "var(--space-md)",
                minHeight: commentsOnly ? 0 : undefined,
                flex: 1,
                display: "flex",
                flexDirection: "column",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "var(--space-xs)", marginBottom: "var(--space-sm)" }}>
                <MessageSquare size={16} style={{ color: text }} />
                <p className="type-body-strong" style={{ color: text }}>
                  评论 ({comments.length})
                </p>
              </div>

              {/* 评论列表 */}
              <div
                aria-busy={loadingComments}
                style={{
                  flex: 1,
                  overflowY: "auto",
                  marginBottom: "var(--space-md)",
                  display: "flex",
                  flexDirection: "column",
                  gap: "var(--space-sm)",
                }}
              >
                {comments.length === 0 ? (
                  <p className="type-caption" style={{ color: subText, textAlign: "center", padding: "var(--space-md) 0" }}>
                    暂无评论
                  </p>
                ) : (
                  comments.map(comment => (
                    <div
                      key={comment.id}
                      style={{
                        padding: "var(--space-sm)",
                        background: inputBg,
                        borderRadius: "var(--radius-md)",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "var(--space-xs)" }}>
                        <p className="type-body-strong" style={{ color: text }}>
                          {comment.username}
                        </p>
                        <p className="type-micro" style={{ color: subText }}>
                          {formatDate(comment.createdAt)}
                        </p>
                      </div>
                      <p className="type-body" style={{ color: text }}>
                        {comment.content}
                      </p>
                    </div>
                  ))
                )}
              </div>

              {/* 评论输入框 */}
              <div style={{ display: "flex", gap: "var(--space-sm)" }}>
                <textarea
                  ref={commentInputRef}
                  aria-label="评论内容"
                  rows={1}
                  placeholder="添加评论..."
                  value={newComment}
                  onChange={e => setNewComment(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleAddComment();
                    }
                  }}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontFamily: "inherit",
                    resize: "none",
                    padding: "var(--space-sm) var(--space-md)",
                    background: inputBg,
                    border: `1px solid ${border}`,
                    borderRadius: "var(--radius-md)",
                    color: text,
                    fontSize: "14px",
                  }}
                />
                <button
                  onClick={handleAddComment}
                  disabled={!newComment.trim() || submittingComment || !user}
                  className="type-body-strong"
                  style={{
                    padding: "var(--space-sm) var(--space-md)",
                    background: (newComment.trim() && !submittingComment && user) ? "#6366f1" : "#999",
                    color: "#ffffff",
                    border: "none",
                    borderRadius: "var(--radius-md)",
                    cursor: (newComment.trim() && !submittingComment && user) ? "pointer" : "not-allowed",
                  }}
                >
                  {submittingComment ? "发送中..." : "发送"}
                </button>
              </div>
            </div>
          </div>
        </div>
      </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
