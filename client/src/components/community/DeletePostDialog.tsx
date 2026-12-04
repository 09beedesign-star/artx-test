import { useLayoutEffect, useRef, useState } from "react";
import * as AlertDialog from "@radix-ui/react-alert-dialog";
import { useAuth } from "@/contexts/AuthContext";
import { useTheme } from "@/contexts/ThemeContext";
import { communityAuthHeaders } from "@/lib/community-client";
import type { CommunityPost } from "@/shared/community-types";

interface DeletePostDialogProps {
  post: CommunityPost | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted: (id: string) => void;
}

// 卡片和编辑面板共用确认、认证、请求与失败处理，避免两个入口的删除规则漂移。
export default function DeletePostDialog(props: DeletePostDialogProps) {
  const { user, isAuthenticated } = useAuth();
  const authorization = communityAuthHeaders().Authorization ?? "";
  if (!props.open || !props.post) return null;
  return <DeletePostSession key={JSON.stringify([props.post.id, user?.id, isAuthenticated, authorization])}
    {...props} post={props.post} userId={isAuthenticated ? user?.id : undefined} authorization={authorization} />;
}

function DeletePostSession({ post, onOpenChange, onDeleted, userId, authorization }: DeletePostDialogProps & {
  post: CommunityPost;
  userId?: string;
  authorization: string;
}) {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";
  const text = isDark ? "#e5e5e5" : "#161616";
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const busy = useRef(false);
  const active = useRef(true);
  const controller = useRef<AbortController | null>(null);
  const returnFocus = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const canDelete = !!userId && userId === post.userId && !!authorization;

  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; controller.current?.abort(); };
  }, []);

  async function remove() {
    if (busy.current || !active.current) return;
    if (!canDelete || (communityAuthHeaders().Authorization ?? "") !== authorization) {
      setError("登录身份已变化，请关闭弹窗后重新打开自己的作品");
      return;
    }
    busy.current = true;
    setPending(true);
    setError("");
    const request = new AbortController();
    controller.current = request;
    const isCurrent = () => active.current && !request.signal.aborted &&
      (communityAuthHeaders().Authorization ?? "") === authorization;
    try {
      const response = await fetch(`/api/community/posts/${encodeURIComponent(post.id)}`, {
        method: "DELETE", headers: communityAuthHeaders(), signal: request.signal,
      });
      const data = await response.json().catch(() => null);
      if (!isCurrent()) return;
      if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : `删除失败（HTTP ${response.status}），请重试`);
      if (data?.success !== true) throw new Error("删除结果异常，请刷新后确认作品状态");
      onDeleted(post.id);
      onOpenChange(false);
    } catch (err) {
      if (isCurrent()) setError(err instanceof Error ? err.message : "删除失败，请重试");
    } finally {
      if (active.current) {
        busy.current = false;
        setPending(false);
        if (!isCurrent()) setError("登录身份已变化，请关闭弹窗后重新打开自己的作品");
      }
    }
  }

  const buttonStyle = { padding: "10px 18px", borderRadius: "var(--radius-md, 8px)", cursor: pending ? "not-allowed" : "pointer", flex: 1 };
  return <AlertDialog.Root open onOpenChange={open => { if (!open && !busy.current) onOpenChange(false); }}>
    <AlertDialog.Portal container={document.body}>
      <AlertDialog.Overlay style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", zIndex: 10001 }} />
      <AlertDialog.Content
        aria-busy={pending}
        onEscapeKeyDown={event => { if (busy.current || event.isComposing) event.preventDefault(); }}
        onCloseAutoFocus={event => { event.preventDefault(); if (returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true }); }}
        style={{ position: "fixed", top: "50%", left: "50%", transform: "translate(-50%, -50%)", zIndex: 10002, width: "min(420px, calc(100vw - 32px))", maxHeight: "calc(100dvh - 32px)", overflowY: "auto", padding: 24, borderRadius: "var(--radius-lg, 12px)", background: isDark ? "#1e1e1e" : "#fff", color: text, border: `1px solid ${isDark ? "#363636" : "#e5e5e5"}`, boxShadow: "0 24px 80px rgba(0,0,0,0.25)" }}
      >
        <AlertDialog.Title className="type-headline" style={{ marginBottom: 12 }}>删除作品</AlertDialog.Title>
        <AlertDialog.Description className="type-body" style={{ lineHeight: 1.7, color: isDark ? "#bbb" : "#555" }}>删除该作品同时也会在社区下架，你确定吗？</AlertDialog.Description>
        {(error || !canDelete) && <p role="alert" className="type-caption" style={{ color: "#ef4444", marginTop: 16 }}>{error || "请登录作品所属账号后再删除"}</p>}
        {pending && <p role="status" className="type-caption" style={{ marginTop: 16 }}>正在删除…</p>}
        <footer style={{ display: "flex", gap: 12, marginTop: 24 }}>
          <AlertDialog.Action asChild>
            <button type="button" disabled={pending || !canDelete} onClick={event => { event.preventDefault(); void remove(); }} style={{ ...buttonStyle, background: "#b43131", border: "1px solid #b43131", color: "#fff", opacity: pending || !canDelete ? 0.5 : 1 }}>确定删除</button>
          </AlertDialog.Action>
          <AlertDialog.Cancel asChild>
            <button type="button" disabled={pending} style={{ ...buttonStyle, background: "transparent", border: `1px solid ${text}`, color: text }}>我再想想</button>
          </AlertDialog.Cancel>
        </footer>
      </AlertDialog.Content>
    </AlertDialog.Portal>
  </AlertDialog.Root>;
}
