import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { AlertCircle, Trash2, Upload, X } from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import { useTheme } from "@/contexts/ThemeContext";
import { communityAuthHeaders } from "@/lib/community-client";
import { DESIGN_TAGS, TAG_CATEGORIES } from "@/shared/design-tags";
import type { CommunityPost } from "@/shared/community-types";

interface EditPostDialogProps {
  post: CommunityPost | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (post: CommunityPost) => void;
  onDeleted: (id: string) => void;
}

const DECLARATIONS = [
  ["isAiGenerated", "此作品为 AI 生成"],
  ["isOriginal", "此作品为原创"],
  ["isOpenSource", "愿意开源/分享此作品"],
  ["allowCommercialUse", "允许他人商用此作品"],
] as const;

export default function EditPostDialog(props: EditPostDialogProps) {
  const { user, isAuthenticated } = useAuth();
  const authorization = communityAuthHeaders().Authorization ?? "";
  if (!props.open || !props.post) return null;

  // 每次打开、换作品或换会话都是独立编辑周期，普通父层重渲染不覆盖草稿。
  return <EditPostSession key={JSON.stringify([props.post.id, user?.id, isAuthenticated, authorization])}
    {...props} post={props.post} userId={isAuthenticated ? user?.id : undefined} authorization={authorization} />;
}

function EditPostSession({ post, onOpenChange, onSaved, onDeleted, userId, authorization }: EditPostDialogProps & {
  post: CommunityPost;
  userId?: string;
  authorization: string;
}) {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";
  const bg = isDark ? "#1e1e1e" : "#fff";
  const text = isDark ? "#e5e5e5" : "#161616";
  const subText = isDark ? "#999" : "#666";
  const border = isDark ? "#363636" : "#e5e5e5";
  const inputBg = isDark ? "#2a2a2a" : "#f5f5f5";
  const [title, setTitle] = useState(post.title ?? "");
  const [description, setDescription] = useState(post.description ?? "");
  const [creativeProcess, setCreativeProcess] = useState(post.creativeProcess ?? "");
  const [prompt, setPrompt] = useState(post.prompt ?? "");
  const [tags, setTags] = useState<string[]>(() => [...(post.tags ?? [])]);
  const [declarations, setDeclarations] = useState(() => ({
    isAiGenerated: post.isAiGenerated,
    isOriginal: post.isOriginal,
    isOpenSource: post.isOpenSource,
    allowCommercialUse: post.allowCommercialUse,
  }));
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState(post.imageUrl);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<"save" | "delete" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [dragging, setDragging] = useState(false);
  const busy = useRef(false);
  const active = useRef(true);
  const controller = useRef<AbortController | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const canEdit = !!userId && userId === post.userId && !!authorization;

  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      controller.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  function selectFile(files: FileList | File[]) {
    if (busy.current || !canEdit || !files.length) return;
    if (files.length !== 1) { setError("每次只能更换一张图片"); return; }
    const next = files[0];
    if (!["image/jpeg", "image/png", "image/webp"].includes(next.type)) {
      setError("仅支持 JPG、PNG、WEBP 格式的图片"); return;
    }
    if (!next.size || next.size > 10 * 1024 * 1024) {
      setError(next.size ? "图片大小不能超过 10MB" : "图片不能为空，请重新选择"); return;
    }
    setFile(next);
    setError("");
  }

  function toggleTag(tag: string) {
    if (!tags.includes(tag) && tags.length >= 20) { setError("作品标签最多选择 20 个"); return; }
    setTags(previous => previous.includes(tag) ? previous.filter(value => value !== tag) : [...previous, tag]);
    setError("");
  }

  async function submit(action: "save" | "delete") {
    if (busy.current || !active.current) return;
    if (!canEdit || (communityAuthHeaders().Authorization ?? "") !== authorization) {
      setError("登录身份已变化，请关闭弹窗后重新打开自己的作品"); return;
    }
    if (action === "delete" && !confirmDelete) return;
    if (action === "save") {
      if (post.status && post.status !== "active") { setError("此作品已下架，不能编辑重新上架；仍可删除作品"); return; }
      if (!title.trim() || title.trim().length > 200) { setError("作品名称必填，且不能超过 200 字"); titleInput.current?.focus(); return; }
      if (!description.trim() || description.trim().length > 10000) { setError("描述文案必填，且不能超过 10000 字"); return; }
      if (creativeProcess.length > 10000) { setError("创作思路不能超过 10000 字"); return; }
      if (prompt.length > 20000) { setError("提示词不能超过 20000 字"); return; }
      if (!tags.length || tags.length > 20 || tags.some(tag => !tag.trim() || tag.length > 50)) {
        setError("请选择 1–20 个作品标签，每个标签不能超过 50 字"); return;
      }
    }
    busy.current = true;
    setPending(action);
    setError("");
    const request = new AbortController();
    controller.current = request;
    const isCurrent = () => active.current && !request.signal.aborted && (communityAuthHeaders().Authorization ?? "") === authorization;
    try {
      let body: FormData | undefined;
      if (action === "save") {
        body = new FormData();
        if (file) body.append("image", file);
        body.append("title", title.trim());
        body.append("description", description.trim());
        body.append("creativeProcess", creativeProcess);
        body.append("prompt", prompt);
        body.append("tags", JSON.stringify(tags));
        DECLARATIONS.forEach(([key]) => body!.append(key, String(!!declarations[key])));
      }
      const response = await fetch(`/api/community/posts/${encodeURIComponent(post.id)}`, {
        method: action === "save" ? "PATCH" : "DELETE",
        headers: communityAuthHeaders(),
        body,
        signal: request.signal,
      });
      const data = await response.json().catch(() => null);
      if (!isCurrent()) return;
      if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : `${action === "save" ? "保存" : "删除"}失败（HTTP ${response.status}），请重试`);
      if (action === "save") {
        if (!data || data.id !== post.id) throw new Error("保存结果异常，请刷新后确认作品状态");
        onSaved(data as CommunityPost);
      } else {
        if (data?.success !== true) throw new Error("删除结果异常，请刷新后确认作品状态");
        onDeleted(post.id);
      }
      onOpenChange(false);
    } catch (err) {
      if (isCurrent()) setError(err instanceof Error ? err.message : "操作失败，请重试");
    } finally {
      if (active.current) {
        busy.current = false;
        setPending(null);
        if (!isCurrent()) setError("登录身份已变化，请关闭弹窗后重新打开自己的作品");
      }
    }
  }

  function close() {
    if (!busy.current) onOpenChange(false);
  }

  const inputStyle: CSSProperties = { width: "100%", padding: "var(--space-sm, 10px)", background: inputBg, border: `1px solid ${border}`, borderRadius: "var(--radius-md, 8px)", color: text };
  const buttonStyle: CSSProperties = { padding: "8px 16px", background: "transparent", border: `1px solid ${border}`, borderRadius: "var(--radius-md, 8px)", color: text, cursor: pending ? "not-allowed" : "pointer" };
  const labelStyle: CSSProperties = { display: "block", marginBottom: 6, fontWeight: 600 };
  const customTags = tags.filter(tag => !DESIGN_TAGS.some(known => known.id === tag));

  return <Dialog.Root open onOpenChange={value => { if (!value) close(); }}>
    <Dialog.Portal container={document.body}>
      <Dialog.Overlay style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", zIndex: 9999 }} />
      <Dialog.Content
        aria-busy={!!pending}
        onOpenAutoFocus={event => { event.preventDefault(); titleInput.current?.focus(); }}
        onCloseAutoFocus={event => { event.preventDefault(); if (returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true }); }}
        onEscapeKeyDown={event => {
          if (busy.current || event.isComposing) event.preventDefault();
          else if (confirmDelete) { event.preventDefault(); setConfirmDelete(false); }
        }}
        onInteractOutside={event => event.preventDefault()}
        style={{ position: "fixed", left: "50%", top: "50%", transform: "translate(-50%, -50%)", zIndex: 10000, width: "min(600px, 90vw)", maxHeight: "90dvh", display: "flex", flexDirection: "column", overflow: "hidden", background: bg, color: text, border: `1px solid ${border}`, borderRadius: "var(--radius-lg, 12px)" }}
      >
        <header style={{ padding: "var(--space-lg, 24px)", borderBottom: `1px solid ${border}`, display: "flex", alignItems: "center", justifyContent: "space-between", flexShrink: 0 }}>
          <div>
            <Dialog.Title className="type-headline">编辑作品</Dialog.Title>
            <Dialog.Description className="type-caption" style={{ color: subText, marginTop: 6 }}>保存后将同步更新社区中的作品内容。</Dialog.Description>
          </div>
          <button type="button" aria-label="关闭编辑作品" disabled={!!pending} onClick={close} style={{ ...buttonStyle, padding: 6, border: 0 }}><X size={20} /></button>
        </header>
        <form onSubmit={(event: FormEvent) => { event.preventDefault(); void submit("save"); }} style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
          <fieldset disabled={!!pending || !canEdit} style={{ border: 0, margin: 0, minHeight: 0, overflowY: "auto", padding: "var(--space-lg, 24px)", display: "flex", flexDirection: "column", gap: "var(--space-lg, 24px)" }}>
            <div onDragOver={event => { event.preventDefault(); if (!busy.current && canEdit) setDragging(true); }}
              onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
              onDrop={event => { event.preventDefault(); setDragging(false); selectFile(event.dataTransfer.files); }}
              style={{ border: `1px ${dragging ? "dashed" : "solid"} ${dragging ? text : border}`, borderRadius: 8, overflow: "hidden", background: inputBg }}>
              <img src={preview} alt="作品图片完整预览" style={{ width: "100%", height: 280, objectFit: "contain", display: "block", background: isDark ? "#111" : "#eee" }} />
              <div style={{ padding: 12, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                <span className="type-caption" style={{ color: subText }}>可选更换：JPG / PNG / WEBP，最大 10MB，可拖入单张图片</span>
                <button type="button" onClick={() => fileInput.current?.click()} style={{ ...buttonStyle, whiteSpace: "nowrap", display: "flex", alignItems: "center", gap: 6 }}><Upload size={14} />更换图片</button>
              </div>
              <input ref={fileInput} aria-label="更换作品图片" type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={event => {
                selectFile(event.target.files ?? []); event.target.value = "";
              }} />
            </div>
            <div>
              <label htmlFor="edit-post-title" style={labelStyle}>作品名称 *</label>
              <input ref={titleInput} id="edit-post-title" value={title} maxLength={200} required onChange={event => setTitle(event.target.value)} style={inputStyle} />
            </div>
            <div>
              <label htmlFor="edit-post-description" style={labelStyle}>描述文案 *</label>
              <textarea id="edit-post-description" value={description} maxLength={10000} required onChange={event => setDescription(event.target.value)} rows={3} style={{ ...inputStyle, resize: "vertical" }} />
            </div>
            <div>
              <label htmlFor="edit-post-process" style={labelStyle}>创作思路</label>
              <textarea id="edit-post-process" value={creativeProcess} maxLength={10000} onChange={event => setCreativeProcess(event.target.value)} rows={3} style={{ ...inputStyle, resize: "vertical" }} />
            </div>
            <div>
              <label htmlFor="edit-post-prompt" style={labelStyle}>提示词</label>
              <textarea id="edit-post-prompt" value={prompt} maxLength={20000} onChange={event => setPrompt(event.target.value)} rows={3} style={{ ...inputStyle, resize: "vertical" }} />
            </div>
            <fieldset style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
              <legend style={labelStyle}>作品标签 *</legend>
              <p className="type-caption" style={{ color: subText, marginBottom: 10 }}>已选择 {tags.length} / 20 个，至少保留 1 个；已有自定义标签会保留。</p>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(90px, 1fr))", gap: 8 }}>
                {Object.entries(TAG_CATEGORIES).map(([category, label]) => <div key={category}>
                  <p className="type-caption" style={{ color: subText, marginBottom: 8 }}>{label}</p>
                  {DESIGN_TAGS.filter(tag => tag.category === category).map(tag => <label key={tag.id} className="type-caption" style={{ display: "flex", alignItems: "center", gap: 6, padding: "6px 4px", marginBottom: 4, border: `1px solid ${tags.includes(tag.id) ? tag.color : border}`, borderRadius: 6, background: tags.includes(tag.id) ? `${tag.color}20` : "transparent" }}>
                    <input type="checkbox" checked={tags.includes(tag.id)} onChange={() => toggleTag(tag.id)} />{tag.label}
                  </label>)}
                </div>)}
              </div>
              {customTags.length > 0 && <div style={{ marginTop: 12 }}><p className="type-caption" style={{ color: subText }}>已有自定义标签</p>
                {customTags.map(tag => <label key={tag} style={{ display: "inline-flex", gap: 6, margin: "8px 8px 0 0", overflowWrap: "anywhere" }}>
                  <input type="checkbox" checked onChange={() => toggleTag(tag)} />{tag}
                </label>)}
              </div>}
            </fieldset>
            <fieldset style={{ border: `1px solid ${border}`, padding: 16, borderRadius: 8, margin: 0, background: inputBg }}>
              <legend style={labelStyle}>作品声明</legend>
              <p className="type-caption" style={{ color: subText, marginBottom: 12 }}>自愿选择；未勾选不代表同意开源或授权他人商用。</p>
              {DECLARATIONS.map(([key, label]) => <label key={key} style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8 }}>
                <input type="checkbox" checked={!!declarations[key]} onChange={event => setDeclarations(previous => ({ ...previous, [key]: event.target.checked }))} />{label}
              </label>)}
            </fieldset>
            <section aria-label="危险区" style={{ borderTop: `1px solid ${border}`, paddingTop: 16 }}>
              <p className="type-body-strong" style={{ color: "#ef4444", marginBottom: 8 }}>危险区</p>
              <p className="type-caption" style={{ color: subText, marginBottom: 12 }}>删除后作品将从社区同步下架，不会物理删除图片文件。</p>
              {!confirmDelete ? <button type="button" onClick={() => { setError(""); setConfirmDelete(true); }} style={{ ...buttonStyle, color: "#ef4444", display: "flex", gap: 6, alignItems: "center" }}><Trash2 size={16} />删除作品</button>
                : <div role="group" aria-label="删除作品二次确认" style={{ padding: 12, border: "1px solid #ef4444", borderRadius: 8 }}>
                  <p style={{ marginBottom: 12 }}>确定删除此作品？作品会从个人主页与社区同步下架，图片文件不会被物理删除。</p>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    <button type="button" onClick={() => setConfirmDelete(false)} style={buttonStyle}>保留作品</button>
                    <button type="button" onClick={() => void submit("delete")} style={{ ...buttonStyle, background: "#b91c1c", color: "#fff", border: 0 }}>确认删除并同步下架</button>
                  </div>
                </div>}
            </section>
          </fieldset>
          <footer style={{ borderTop: `1px solid ${border}`, padding: "var(--space-lg, 24px)", flexShrink: 0 }}>
            {post.status && post.status !== "active" && <p className="type-caption" style={{ color: subText, marginBottom: 12 }}>此作品已下架，不能通过编辑重新上架，仍可在危险区删除。</p>}
            {(error || !canEdit) && <p role="alert" className="type-caption" style={{ color: "#ef4444", display: "flex", alignItems: "flex-start", gap: 6, marginBottom: 12, maxHeight: 80, overflowY: "auto" }}><AlertCircle size={16} style={{ flexShrink: 0 }} />{error || "请登录作品所属账号后再编辑"}</p>}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 8 }}>
              {pending && <span role="status" className="type-caption" style={{ color: subText, marginRight: "auto" }}>{pending === "save" ? "正在保存…" : "正在删除…"}</span>}
              <button type="button" disabled={!!pending} onClick={close} style={buttonStyle}>取消</button>
              <button type="submit" disabled={!!pending || !canEdit || confirmDelete || (!!post.status && post.status !== "active")} style={{ ...buttonStyle, background: isDark ? "#e5e5e5" : "#161616", color: bg, opacity: pending || !canEdit || confirmDelete ? 0.5 : 1 }}>保存修改</button>
            </div>
          </footer>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
