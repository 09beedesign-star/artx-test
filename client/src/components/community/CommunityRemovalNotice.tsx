/**
 * CommunityRemovalNotice — 艺术家端「作品下架通知」全局闭环
 *
 * 管理员在作品管理卡片点「一键下架」并填写原因后，被下架的艺术家下次进站
 * 会看到本弹窗。两个出口：
 *   - 「我知道了」：一次性确认全部未读下架通知，整个通知流程终止。
 *   - 「重新发布」：打开与创作历史 / 创意社区完全同一个 UploadDialog，
 *     只有全部图片发布成功（onPublished）才终止通知；中途关掉面板不算成功，
 *     通知会重新出现，避免「假终止」。
 *
 * 通知状态存在服务端帖子本身，本组件只读自己账号的未读通知，不信任本地缓存。
 * 弹窗挂 body portal，避开页面过渡 transform 把 fixed 容器挤窄的老问题。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bell, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/contexts/AuthContext";
import { useTheme } from "@/contexts/ThemeContext";
import { communityAuthHeaders, readCommunityToken } from "@/lib/community-client";
import UploadDialog from "@/components/community/UploadDialog";

type RemovalNotice = {
  id: string;
  title?: string;
  imageUrl: string;
  prompt?: string;
  removedReason?: string;
  removedAt?: string;
};

export default function CommunityRemovalNotice() {
  const { user } = useAuth();
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";
  const [notices, setNotices] = useState<RemovalNotice[]>([]);
  const [busy, setBusy] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const republishIdRef = useRef("");

  const load = useCallback(async () => {
    if (!readCommunityToken()) {
      setNotices([]);
      return;
    }
    try {
      const response = await fetch("/api/community/removal-notices", {
        headers: communityAuthHeaders(),
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      setNotices(Array.isArray(data.notices) ? data.notices : []);
    } catch {
      // 读取失败时保持现状、不弹窗：不能把「没读到」当成「没有通知」而终止流程。
      // 15 秒轮询 + 窗口聚焦会自动重试。
    }
  }, [user?.id]);

  useEffect(() => {
    setNotices([]);
    republishIdRef.current = "";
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

  const current = notices[0] || null;

  /** 「我知道了」= 终止整个下架通知流程（一次确认全部未读通知）。 */
  async function acknowledgeAll() {
    if (busy || !notices.length) return;
    setBusy(true);
    try {
      const results = await Promise.all(notices.map(item =>
        fetch(`/api/community/removal-notices/${item.id}/ack`, {
          method: "POST",
          headers: communityAuthHeaders(),
        })
      ));
      if (results.some(response => !response.ok)) throw new Error("部分通知确认失败");
      setNotices([]);
      toast.success("已确认下架通知");
    } catch {
      toast.error("确认失败，请重试");
      void load();
    } finally {
      setBusy(false);
    }
  }

  function startRepublish() {
    if (!current) return;
    republishIdRef.current = current.id;
    setUploadOpen(true);
  }

  /** 只有 UploadDialog 全部图片发布成功后才会走到这里。 */
  async function finishRepublish() {
    const id = republishIdRef.current;
    if (!id) return;
    republishIdRef.current = "";
    try {
      const response = await fetch(`/api/community/removal-notices/${id}/republished`, {
        method: "POST",
        headers: communityAuthHeaders(),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setNotices(previous => previous.filter(item => item.id !== id));
      toast.success("重新发布成功，下架通知已结束");
    } catch {
      // 发布已经成功，只是通知状态没同步上：保留通知让用户能重试，绝不谎报终止。
      toast.error("通知状态同步失败，请在弹窗里点「我知道了」重试");
      void load();
    }
  }

  const prefilledData = useMemo(() => current ? ({
    imageUrl: current.imageUrl,
    title: current.title || "",
    prompt: current.prompt || "",
  }) : undefined, [current?.id, current?.imageUrl, current?.title, current?.prompt]);

  const text = isDark ? "#e5e5e5" : "#161616";
  const subText = isDark ? "#999999" : "#666666";
  const border = isDark ? "#2a2a2a" : "#e5e5e5";
  const softBg = isDark ? "#242424" : "#f7f7f7";

  return (
    <>
      {uploadOpen && (
        <UploadDialog
          open={uploadOpen}
          onOpenChange={open => {
            setUploadOpen(open);
            // 中途关闭面板 = 发布未完成，通知保持未终止，弹窗会重新出现。
            if (!open) republishIdRef.current = "";
          }}
          prefilledData={prefilledData}
          onPublished={() => { void finishRepublish(); }}
        />
      )}

      {!uploadOpen && current && createPortal(
        <div
          data-artx-removal-notice=""
          role="dialog"
          aria-modal="true"
          aria-label="作品下架通知"
          style={{ position: "fixed", inset: 0, zIndex: 10001, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,0.6)", padding: 16 }}
        >
          <div
            style={{ width: "min(480px, 100%)", maxHeight: "90vh", overflowY: "auto", background: isDark ? "#1e1e1e" : "#ffffff", color: text, border: `1px solid ${border}`, borderRadius: "var(--radius-lg)", padding: 24, boxShadow: "0 24px 72px rgba(0,0,0,0.34)" }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 16 }}>
              <Bell size={18} style={{ color: "#ef4444" }} />
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 680 }}>作品下架通知</h2>
              {notices.length > 1 && (
                <span className="type-caption" style={{ color: subText, marginLeft: "auto" }}>共 {notices.length} 张作品</span>
              )}
            </div>

            {current.imageUrl && (
              <img src={current.imageUrl} alt="" style={{ width: "100%", height: 160, objectFit: "cover", borderRadius: 8, marginBottom: 16, background: softBg }} />
            )}

            <p className="type-body" style={{ color: text, margin: "0 0 10px", lineHeight: 1.7 }}>
              你的作品《{current.title || "未命名作品"}》因违反社区公约已被下架。
            </p>
            {current.removedReason && (
              <p className="type-body" style={{ color: "#ef4444", margin: "0 0 10px", lineHeight: 1.7 }}>
                下架原因：{current.removedReason}
              </p>
            )}
            {current.removedAt && (
              <p className="type-caption" style={{ color: subText, margin: "0 0 10px" }}>
                {new Date(current.removedAt).toLocaleString("zh-CN")}
              </p>
            )}
            <p className="type-caption" style={{ color: subText, margin: 0, lineHeight: 1.7 }}>
              你可以按社区公约调整后重新发布，作品发布成功后本通知自动结束；也可以直接确认知悉。
            </p>

            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 22, flexWrap: "wrap" }}>
              <button
                type="button"
                data-artx-removal-ack=""
                onClick={() => { void acknowledgeAll(); }}
                disabled={busy}
                className="type-body-strong"
                style={{ padding: "10px 18px", background: "transparent", color: text, border: `1px solid ${border}`, borderRadius: "var(--radius-md)", cursor: busy ? "not-allowed" : "pointer" }}
              >
                {busy ? "处理中..." : "我知道了"}
              </button>
              <button
                type="button"
                data-artx-removal-republish=""
                onClick={startRepublish}
                className="type-body-strong"
                style={{ padding: "10px 18px", background: "#161616", color: "#ffffff", border: "none", borderRadius: "var(--radius-md)", cursor: "pointer", display: "flex", alignItems: "center", gap: 6 }}
              >
                <RotateCcw size={14} />
                重新发布
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
