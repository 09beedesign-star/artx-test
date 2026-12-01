/**
 * UploadDialog — 创意社区上传对话框
 * 支持单张和批量（最多 6 张）上传
 * 包含 4 项自愿作品声明 + 必选免责条款确认 + 标签选择
 */
import { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import { communityAuthHeaders } from "@/lib/community-client";
import { useTheme } from "@/contexts/ThemeContext";
import { X, Upload, AlertCircle } from "lucide-react";
import { DESIGN_TAGS, TAG_CATEGORIES } from "@/shared/design-tags";

type RequiredField = "images" | "title" | "description" | "tags" | "disclaimer";

const MAX_IMAGES = 6;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];

function validateImage(file: Blob): string {
  if (!IMAGE_TYPES.includes(file.type)) return "仅支持 JPG、PNG、WEBP 格式的图片";
  if (file.size === 0) return "图片不能为空，请重新选择";
  if (file.size > 10 * 1024 * 1024) return "图片大小不能超过 10MB";
  return "";
}

interface UploadDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  prefilledData?: {
    imageUrls?: string[];
    prompts?: string[];
    // 兼容旧的单图字段
    imageUrl?: string;
    prompt?: string;
    title?: string;
  };
  /** 全部图片发布成功后触发一次，供下架通知等外部流程判定「重新发布已完成」。 */
  onPublished?: (count: number) => void;
}

export default function UploadDialog({ open, onOpenChange, prefilledData, onPublished }: UploadDialogProps) {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";
  const bg = isDark ? "#1e1e1e" : "#ffffff";
  const text = isDark ? "#e5e5e5" : "#161616";
  const subText = isDark ? "#999" : "#666";
  const border = isDark ? "#2a2a2a" : "#e5e5e5";
  const inputBg = isDark ? "#2a2a2a" : "#f5f5f5";

  // 多图模式：files[i] 对应 previewUrls[i]
  const [files, setFiles] = useState<(File | null)[]>([null]);
  const [previewUrls, setPreviewUrls] = useState<string[]>([""]);

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [prompt, setPrompt] = useState("");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);

  // 作品声明由用户自愿选择，免责声明仍须确认。
  const [isAiGenerated, setIsAiGenerated] = useState(false);
  const [isOriginal, setIsOriginal] = useState(false);
  const [isOpenSource, setIsOpenSource] = useState(false);
  const [allowCommercialUse, setAllowCommercialUse] = useState(false);
  const [disclaimerAccepted, setDisclaimerAccepted] = useState(false);

  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<string>("");
  const [error, setError] = useState("");
  const [validationTarget, setValidationTarget] = useState<{ field: RequiredField; attempt: number } | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [scrollMetrics, setScrollMetrics] = useState({ top: 0, height: 0, viewport: 0 });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const replaceIndexRef = useRef<number | null>(null);
  const uploadingRef = useRef<number | null>(null);
  const sessionRef = useRef(0);
  const slotVersionsRef = useRef<number[]>([]);
  const [uploadedSlots, setUploadedSlots] = useState<boolean[]>([]);
  const [imageErrors, setImageErrors] = useState<string[]>([]);
  const prefilledRef = useRef(prefilledData);
  prefilledRef.current = prefilledData;
  const prefilledImagesKey = JSON.stringify(prefilledData?.imageUrls?.length
    ? prefilledData.imageUrls.slice(0, MAX_IMAGES)
    : prefilledData?.imageUrl ? [prefilledData.imageUrl] : []);

  // 计算实际图片数量（有预览 URL 的槽位）
  const imageCount = previewUrls.filter(u => u).length;
  const isBatch = imageCount > 1;

  // 仅在开关或图片来源变化时初始化，父组件的新对象不应覆盖用户输入。
  useEffect(() => {
    const session = ++sessionRef.current;
    uploadingRef.current = null;
    replaceIndexRef.current = null;
    slotVersionsRef.current = [];
    setUploading(false);
    setUploadProgress("");
    setUploadedSlots([]);
    setFiles([null]);
    setPreviewUrls([""]);
    setImageErrors([]);
    setError("");
    setValidationTarget(null);
    setTitle("");
    setPrompt("");
    setDescription("");
    setSelectedTags([]);
    setIsAiGenerated(false);
    setIsOriginal(false);
    setIsOpenSource(false);
    setAllowCommercialUse(false);
    setDisclaimerAccepted(false);
    if (!open) return;

    const urls: string[] = JSON.parse(prefilledImagesKey);
    const data = prefilledRef.current;
    setPrompt(data?.prompts?.[0] || data?.prompt || "");
    setTitle(data?.title || "");
    if (urls.length) {
      setPreviewUrls(urls);
      setFiles(urls.map(() => null));
    }
    slotVersionsRef.current = urls.map(() => 0);
    let cancelled = false;

    urls.forEach((imageUrl, idx) => {
      const version = slotVersionsRef.current[idx];
      const isCurrent = () => !cancelled && sessionRef.current === session && slotVersionsRef.current[idx] === version;
      (async () => {
        try {
          const res = await fetch(imageUrl);
          if (!res.ok) throw new Error(`图片 ${idx + 1} 加载失败 (${res.status})`);
          const blob = await res.blob();
          const validationError = validateImage(blob);
          if (validationError) throw new Error(`图片 ${idx + 1}：${validationError}`);
          if (!isCurrent()) return;
          const ext = blob.type === "image/jpeg" ? "jpg" : blob.type.split("/")[1];
          const file = new File([blob], `creation-${Date.now()}-${idx}.${ext}`, { type: blob.type });
          setFiles(prev => { const next = [...prev]; next[idx] = file; return next; });
        } catch (err) {
          if (!isCurrent()) return;
          const message = err instanceof Error ? err.message : `图片 ${idx + 1} 加载失败`;
          setImageErrors(prev => { const next = [...prev]; next[idx] = message; return next; });
          setError(message);
        }
      })();
    });

    return () => { cancelled = true; sessionRef.current++; };
  }, [open, prefilledImagesKey]);

  function updateScrollMetrics() {
    const content = contentRef.current;
    if (!content) return;
    setScrollMetrics({ top: content.scrollTop, height: content.scrollHeight, viewport: content.clientHeight });
  }

  useEffect(() => {
    const content = contentRef.current;
    if (!open || !content) return;
    content.scrollTop = 0;
    updateScrollMetrics();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateScrollMetrics);
    observer.observe(content);
    Array.from(content.children).forEach(child => observer.observe(child));
    return () => observer.disconnect();
  }, [open, prefilledImagesKey]);

  const canScrollUp = scrollMetrics.top > 2;
  const canScrollDown = scrollMetrics.height - scrollMetrics.viewport - scrollMetrics.top > 2;
  const hasOverflow = scrollMetrics.height > scrollMetrics.viewport + 2;
  const thumbHeight = scrollMetrics.height ? Math.min(100, Math.max(8, scrollMetrics.viewport / scrollMetrics.height * 100)) : 100;
  const thumbTop = hasOverflow ? Math.min(100 - thumbHeight, Math.max(0, scrollMetrics.top / (scrollMetrics.height - scrollMetrics.viewport) * (100 - thumbHeight))) : 0;

  function scrollContent(direction: number) {
    const content = contentRef.current;
    if (!content) return;
    content.scrollBy({ top: direction * content.clientHeight * 0.75, behavior: "auto" });
    updateScrollMetrics();
  }

  const missingFields: { field: RequiredField; message: string }[] = [];
  if (!files.some(Boolean) && imageCount === 0) missingFields.push({ field: "images", message: "选择图片" });
  else files.forEach((file, idx) => {
    if (!file) missingFields.push({ field: "images", message: imageErrors[idx] ? `更换第 ${idx + 1} 张图片（加载失败）` : `等待第 ${idx + 1} 张图片加载完成或更换` });
    else {
      const validationError = validateImage(file);
      if (validationError) missingFields.push({ field: "images", message: `第 ${idx + 1} 张：${validationError}` });
    }
  });
  if (!title.trim()) missingFields.push({ field: "title", message: "填写标题" });
  if (!description.trim()) missingFields.push({ field: "description", message: "填写描述" });
  if (!selectedTags.length) missingFields.push({ field: "tags", message: "至少选择一个标签" });
  if (!disclaimerAccepted) missingFields.push({ field: "disclaimer", message: "勾选「我已阅读并同意以上免责声明」" });
  const missingItems = missingFields.map(item => item.message);
  const feedbackError = error || (validationTarget && missingItems.length
    ? `必填项未完成，请填写/勾选：${missingItems.join("；")}`
    : "");

  function locateMissingField(field: RequiredField) {
    setValidationTarget(previous => ({ field, attempt: (previous?.attempt ?? 0) + 1 }));
  }

  // 校验反馈先完成布局，再只滚动弹窗内容，不移动背景页面或固定操作栏。
  useEffect(() => {
    if (!open || !validationTarget) return;
    const content = contentRef.current;
    const section = content?.querySelector<HTMLElement>(`[data-upload-field="${validationTarget.field}"]`);
    if (!content || !section) return;
    const control = section.querySelector<HTMLElement>('input:not([type="file"]), textarea, button') ?? section;
    control.focus({ preventScroll: true });
    content.scrollTo({
      top: Math.max(0, content.scrollTop + section.getBoundingClientRect().top - content.getBoundingClientRect().top - 12),
      behavior: "instant",
    });
    updateScrollMetrics();
  }, [open, validationTarget]);

  function fieldAttributes(field: RequiredField) {
    const invalid = !!validationTarget && missingFields.some(item => item.field === field);
    return { "data-upload-field": field, "data-upload-invalid": invalid, tabIndex: -1, "aria-describedby": invalid ? `upload-${field}-error` : undefined };
  }

  function fieldFeedback(field: RequiredField) {
    const issue = validationTarget && missingFields.find(item => item.field === field);
    return issue ? <p id={`upload-${field}-error`} className="type-caption" style={{ color: "#ef4444", marginTop: 6 }}>{issue.message}</p> : null;
  }

  function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(e.target.files || []);
    if (!selected.length) return;
    if (fileInputRef.current) fileInputRef.current.value = "";

    const idx = replaceIndexRef.current;

    // 替换单个槽位：只取第一张，保留其余槽位与已成功标记。
    if (idx !== null) {
      const file = selected[0];
      const validationError = validateImage(file);
      if (validationError) { setError(validationError); return; }
      slotVersionsRef.current[idx] = (slotVersionsRef.current[idx] || 0) + 1;
      setFiles(prev => { const next = [...prev]; next[idx] = file; return next; });
      setPreviewUrls(prev => { const next = [...prev]; next[idx] = URL.createObjectURL(file); return next; });
      setUploadedSlots(prev => { const next = [...prev]; next[idx] = false; return next; });
      setImageErrors(prev => { const next = [...prev]; next[idx] = ""; return next; });
      replaceIndexRef.current = null;
      setError("");
      return;
    }

    // 批量新增：一次最多 6 张；任一文件非法则整批拒绝，避免静默丢图。
    for (const file of selected) {
      const validationError = validateImage(file);
      if (validationError) { setError(validationError); return; }
    }
    const currentFiles = files.filter(Boolean) as File[];
    const currentUrls = previewUrls.filter(Boolean);
    const remaining = MAX_IMAGES - currentFiles.length;
    if (remaining <= 0) {
      setError(`一次最多上传 ${MAX_IMAGES} 张图片`);
      return;
    }
    const accepted = selected.slice(0, remaining);
    const nextFiles = [...currentFiles, ...accepted];
    const nextUrls = [...currentUrls, ...accepted.map(file => URL.createObjectURL(file))];
    slotVersionsRef.current = nextFiles.map(() => 0);
    setFiles(nextFiles);
    setPreviewUrls(nextUrls);
    setUploadedSlots([]);
    setImageErrors([]);
    replaceIndexRef.current = null;
    setError(selected.length > remaining ? `一次最多上传 ${MAX_IMAGES} 张图片，已添加前 ${remaining} 张` : "");
  }

  function toggleTag(tagId: string) {
    setSelectedTags(prev =>
      prev.includes(tagId) ? prev.filter(t => t !== tagId) : [...prev, tagId]
    );
  }

  async function handleSubmit() {
    if (!open || uploadingRef.current === sessionRef.current) return;
    if (missingItems.length) {
      setError("");
      locateMissingField(missingFields[0].field);
      return;
    }
    const session = sessionRef.current;
    uploadingRef.current = session;
    setUploading(true);
    setError("");
    setValidationTarget(null);

    const validFiles = files as File[];
    const versions = [...slotVersionsRef.current];
    let successCount = uploadedSlots.filter(Boolean).length;

    try {
      for (let i = 0; i < validFiles.length; i++) {
        if (sessionRef.current !== session || slotVersionsRef.current[i] !== versions[i]) return;
        if (uploadedSlots[i]) continue;
        setUploadProgress(validFiles.length > 1 ? `正在上传第 ${i + 1} / ${validFiles.length} 张...` : "");
        const formData = new FormData();
        formData.append("image", validFiles[i]);
        formData.append("title", title.trim());
        formData.append("description", description.trim());
        formData.append("prompt", prompt.trim());
        formData.append("tags", JSON.stringify(selectedTags));
        formData.append("isAiGenerated", String(isAiGenerated));
        formData.append("isOriginal", String(isOriginal));
        formData.append("isOpenSource", String(isOpenSource));
        formData.append("allowCommercialUse", String(allowCommercialUse));
        formData.append("disclaimerAccepted", String(disclaimerAccepted));

        const response = await fetch("/api/community/posts", {
          method: "POST",
          headers: communityAuthHeaders(),
          body: formData,
        });

        if (!response.ok) {
          const data = await response.json().catch(() => null);
          const message = typeof data?.error === "string" ? data.error : "";
          throw new Error(message || `第 ${i + 1} 张上传失败（HTTP ${response.status}），请稍后重试`);
        }
        if (sessionRef.current !== session || slotVersionsRef.current[i] !== versions[i]) return;
        setUploadedSlots(prev => { const next = [...prev]; next[i] = true; return next; });
        successCount++;
      }
      if (sessionRef.current === session && versions.every((version, idx) => slotVersionsRef.current[idx] === version)) {
        // 只在「全部槽位都成功」后才回调：中途失败 / 用户关掉面板都不算重新发布成功。
        onPublished?.(successCount);
        onOpenChange(false);
      }
    } catch (err) {
      if (sessionRef.current !== session) return;
      setError(
        (successCount > 0 ? `已成功上传 ${successCount} 张，` : "") +
        (err instanceof Error ? err.message : "上传失败，请重试")
      );
    } finally {
      if (sessionRef.current === session && uploadingRef.current === session) {
        uploadingRef.current = null;
        setUploading(false);
        setUploadProgress("");
      }
    }
  }

  if (!open) return null;

  // 计算网格列数
  const gridCols = imageCount <= 1 ? 1 : imageCount <= 2 ? 2 : imageCount <= 4 ? 2 : 3;
  const cellHeight = imageCount <= 1 ? 300 : imageCount <= 4 ? 160 : 120;

  // 挂在 body，避免页面过渡 transform 将 fixed 弹窗限制在侧栏右侧。
  return createPortal(
    <div style={{ position: "fixed", inset: 0, zIndex: 9999, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,0.6)" }}>
      <div style={{ background: bg, borderRadius: "var(--radius-lg)", width: "90%", maxWidth: "600px", maxHeight: "90vh", overflow: "hidden", display: "flex", flexDirection: "column", border: `1px solid ${border}` }}>
        <style>{`
          .community-upload-content > * { flex-shrink: 0; }
          .community-upload-content [data-upload-invalid="true"] { outline: 2px solid #ef4444; outline-offset: 4px; border-radius: 6px; }
          .community-upload-content [data-upload-field]:focus { outline-offset: 4px; }
          .community-upload-content { scrollbar-width: thin; scrollbar-color: ${isDark ? "#888 #333" : "#999 #eee"}; scrollbar-gutter: stable; }
          .community-upload-content::-webkit-scrollbar { width: 12px; }
          .community-upload-content::-webkit-scrollbar-track { background: ${isDark ? "#333" : "#eee"}; border-radius: 8px; }
          .community-upload-content::-webkit-scrollbar-thumb { background: ${isDark ? "#888" : "#999"}; border-radius: 8px; border: 2px solid ${isDark ? "#333" : "#eee"}; }
        `}</style>
        {/* Header */}
        <div style={{ padding: "var(--space-lg)", borderBottom: `1px solid ${border}`, display: "flex", alignItems: "center", justifyContent: "space-between", flexShrink: 0 }}>
          <h2 className="type-headline" style={{ color: text }}>
            发布到社区
            {isBatch && <span className="type-caption" style={{ color: subText, marginLeft: 8, fontWeight: 400 }}>共 {imageCount} 张</span>}
          </h2>
          <button onClick={() => onOpenChange(false)} style={{ background: "none", border: "none", cursor: "pointer", color: subText }}>
            <X size={20} />
          </button>
        </div>

        {/* 内容独立滚动；额外轨道不依赖 macOS 自动隐藏的系统滚动条。 */}
        <div style={{ flex: 1, minHeight: 0, position: "relative", display: "flex", overflow: "hidden" }}>
        <div id="community-upload-content" className="community-upload-content" ref={contentRef} onScroll={updateScrollMetrics} tabIndex={0} aria-label="发布作品必填内容" style={{ flex: 1, minHeight: 0, overflowY: "scroll", padding: "var(--space-lg)", paddingRight: "calc(var(--space-lg) + 16px)", display: "flex", flexDirection: "column", gap: "var(--space-lg)" }}>
          {/* File Upload 区域 */}
          <div {...fieldAttributes("images")}>
            <label className="type-body-strong" style={{ color: text, display: "block", marginBottom: "var(--space-xs)" }}>
              <span aria-hidden="true" style={{ color: "#ef4444", marginRight: 4 }}>*</span>上传图片{isBatch ? `（${imageCount} 张）` : ""}
            </label>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/jpeg,image/png,image/webp"
              data-upload-file-input
              onChange={handleFileSelect}
              style={{ display: "none" }}
            />

            {imageCount > 0 ? (
              <>
                {/* 复用创作历史多张上传的卡片网格布局 */}
                <div data-upload-image-grid style={{
                  display: "grid",
                  gridTemplateColumns: `repeat(${gridCols}, 1fr)`,
                  gap: "var(--space-sm)",
                }}>
                  {previewUrls.map((url, idx) => (
                    url ? (
                      <div key={idx} data-upload-image-card style={{ position: "relative", borderRadius: "var(--radius-md)", overflow: "hidden", border: `1px solid ${border}`, background: inputBg }}>
                        <div style={{ position: "relative", height: cellHeight, background: "#000" }}>
                          <img
                            src={url}
                            alt={`图片 ${idx + 1}`}
                            style={{ width: "100%", height: "100%", objectFit: "cover" }}
                          />
                          {/* 创作历史风格的右上角勾选序号徽标 */}
                          <span data-upload-image-badge style={{
                            position: "absolute", right: 8, top: 8,
                            display: "flex", alignItems: "center", justifyContent: "center",
                            minWidth: 24, height: 24, padding: "0 6px", borderRadius: 6,
                            background: text, color: bg, fontSize: 11, fontWeight: 600,
                            border: `1px solid ${border}`,
                          }}>{idx + 1}</span>
                          {!files[idx] && (
                            <div style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                              <span role="status" style={{ color: "#fff", fontSize: 11, padding: 8 }}>{imageErrors[idx] ? "加载失败，请点击更换" : "加载中..."}</span>
                            </div>
                          )}
                          {uploadedSlots[idx] && (
                            <span role="status" style={{ position: "absolute", bottom: 6, left: 6, padding: "2px 6px", background: "rgba(0,0,0,0.65)", color: "#fff", borderRadius: 4, fontSize: 11 }}>
                              已上传，重试时跳过
                            </span>
                          )}
                        </div>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "6px 8px" }}>
                          <span className="type-caption" style={{ color: subText }}>图片 {idx + 1}</span>
                          <button
                            type="button"
                            onClick={() => { replaceIndexRef.current = idx; fileInputRef.current?.click(); }}
                            className="type-caption"
                            style={{ padding: "4px 8px", height: 28, background: "none", border: `1px solid ${border}`, borderRadius: 8, color: text, cursor: "pointer" }}
                          >
                            更换
                          </button>
                        </div>
                      </div>
                    ) : null
                  ))}
                </div>
                <div data-upload-image-toolbar style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: "var(--space-sm)" }}>
                  <span className="type-caption" style={{ color: subText }}>已选 {imageCount} / {MAX_IMAGES} 张</span>
                  {imageCount < MAX_IMAGES && (
                    <button
                      type="button"
                      onClick={() => { replaceIndexRef.current = null; fileInputRef.current?.click(); }}
                      className="type-caption"
                      style={{ display: "flex", alignItems: "center", gap: 6, height: 32, padding: "0 12px", borderRadius: 8, border: `1px solid ${border}`, color: text, cursor: "pointer" }}
                    >
                      <Upload size={13} />继续添加
                    </button>
                  )}
                </div>
              </>
            ) : (
              <button
                onClick={() => { replaceIndexRef.current = null; fileInputRef.current?.click(); }}
                style={{ width: "100%", padding: "var(--space-lg)", border: `2px dashed ${border}`, borderRadius: "var(--radius-md)", background: "none", cursor: "pointer", display: "flex", flexDirection: "column", alignItems: "center", gap: "var(--space-sm)" }}
              >
                <Upload size={32} style={{ color: subText }} />
                <span className="type-body" style={{ color: subText }}>点击选择图片</span>
                <span className="type-caption" style={{ color: subText }}>支持 JPG、PNG、WEBP，最大 10MB</span>
              </button>
            )}
            {fieldFeedback("images")}
          </div>

          {/* Title */}
          <div {...fieldAttributes("title")}>
            <label className="type-body-strong" style={{ color: text, display: "block", marginBottom: "var(--space-xs)" }}><span aria-hidden="true" style={{ color: "#ef4444", marginRight: 4 }}>*</span>标题</label>
            <input
              type="text"
              required
              aria-required="true"
              value={title}
              onChange={e => setTitle(e.target.value)}
              aria-invalid={!!validationTarget && !title.trim()}
              aria-describedby={validationTarget && !title.trim() ? "upload-title-error" : undefined}
              placeholder="为你的作品起个标题"
              className="type-body"
              style={{ width: "100%", padding: "var(--space-sm)", background: inputBg, border: `1px solid ${border}`, borderRadius: "var(--radius-md)", color: text }}
            />
            {fieldFeedback("title")}
          </div>

          {/* Description */}
          <div {...fieldAttributes("description")}>
            <label className="type-body-strong" style={{ color: text, display: "block", marginBottom: "var(--space-xs)" }}><span aria-hidden="true" style={{ color: "#ef4444", marginRight: 4 }}>*</span>描述</label>
            <textarea
              required
              aria-required="true"
              value={description}
              onChange={e => setDescription(e.target.value)}
              aria-invalid={!!validationTarget && !description.trim()}
              aria-describedby={validationTarget && !description.trim() ? "upload-description-error" : undefined}
              placeholder="介绍一下你的创作思路"
              className="type-body"
              style={{ width: "100%", padding: "var(--space-sm)", background: inputBg, border: `1px solid ${border}`, borderRadius: "var(--radius-md)", color: text, minHeight: "80px", resize: "vertical" }}
            />
            {fieldFeedback("description")}
          </div>

          {/* Prompt */}
          <div>
            <label className="type-body-strong" style={{ color: text, display: "block", marginBottom: "var(--space-xs)" }}>提示词（选填）</label>
            <textarea
              value={prompt}
              onChange={e => setPrompt(e.target.value)}
              placeholder="分享你的提示词,帮助他人学习"
              className="type-body"
              style={{ width: "100%", padding: "var(--space-sm)", background: inputBg, border: `1px solid ${border}`, borderRadius: "var(--radius-md)", color: text, minHeight: "60px", resize: "vertical" }}
            />
          </div>

          {/* Tags Selection */}
          <div {...fieldAttributes("tags")}>
            <label className="type-body-strong" style={{ color: text, display: "block", marginBottom: "var(--space-sm)" }}>
              <span aria-hidden="true" style={{ color: "#ef4444", marginRight: 4 }}>*</span>设计标签
            </label>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(100px, 1fr))", gap: "var(--space-sm)" }}>
              {Object.entries(TAG_CATEGORIES).map(([catKey, catLabel]) => (
                <div key={catKey} style={{ display: "flex", flexDirection: "column", gap: "var(--space-xs)" }}>
                  <p className="type-micro" style={{ color: subText, fontWeight: 500 }}>{catLabel}</p>
                  <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-xs)" }}>
                    {DESIGN_TAGS.filter(t => t.category === catKey).map(tag => (
                      <label key={tag.id} style={{ display: "flex", alignItems: "center", gap: "var(--space-xs)", cursor: "pointer", padding: "var(--space-xs) var(--space-sm)", borderRadius: "var(--radius-sm)", background: selectedTags.includes(tag.id) ? tag.color + "20" : "transparent", border: `1px solid ${selectedTags.includes(tag.id) ? tag.color : border}`, transition: "all 0.2s" }}>
                        <input
                          type="checkbox"
                          checked={selectedTags.includes(tag.id)}
                          onChange={() => toggleTag(tag.id)}
                          style={{ width: "14px", height: "14px", cursor: "pointer" }}
                        />
                        <span className="type-caption" style={{ color: text, fontSize: "12px" }}>{tag.label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            {selectedTags.length === 0 && (
              <p className="type-caption" style={{ color: "#ef4444", marginTop: "var(--space-sm)" }}>请至少选择一个标签</p>
            )}
            {selectedTags.length > 0 && (
              <div style={{ marginTop: "var(--space-sm)", display: "flex", flexWrap: "wrap", gap: "var(--space-xs)" }}>
                {selectedTags.map(tagId => {
                  const tag = DESIGN_TAGS.find(t => t.id === tagId);
                  return (
                    <span key={tagId} className="type-caption" style={{ padding: "2px 8px", background: tag?.color + "20", color: tag?.color, borderRadius: "var(--radius-xs)", border: `1px solid ${tag?.color}` }}>
                      {tag?.label}
                    </span>
                  );
                })}
              </div>
            )}
            {fieldFeedback("tags")}
          </div>

          {/* 作品声明 */}
          <div style={{ padding: "var(--space-md)", background: isDark ? "#2a2a2a" : "#f9f9f9", borderRadius: "var(--radius-md)", display: "flex", flexDirection: "column", gap: "var(--space-sm)" }}>
            <p className="type-body-strong" style={{ color: text, marginBottom: "var(--space-xs)" }}>作品声明（自愿选择）</p>
            <p className="type-caption" style={{ color: subText }}>以下选项均可不勾选，不影响发布；未勾选不代表同意开源或授权他人商用。</p>
            {[
              { label: "此作品为 AI 生成", value: isAiGenerated, setter: setIsAiGenerated },
              { label: "此作品为原创", value: isOriginal, setter: setIsOriginal },
              { label: "愿意开源/分享此作品", value: isOpenSource, setter: setIsOpenSource },
              { label: "允许他人商用此作品", value: allowCommercialUse, setter: setAllowCommercialUse },
            ].map(({ label, value, setter }) => (
              <label key={label} style={{ display: "flex", alignItems: "center", gap: "var(--space-sm)", cursor: "pointer" }}>
                <input type="checkbox" checked={value} onChange={e => setter(e.target.checked)} style={{ width: "16px", height: "16px" }} />
                <span className="type-body" style={{ color: text }}>{label}</span>
              </label>
            ))}
          </div>

          {/* 免责声明 */}
          <div {...fieldAttributes("disclaimer")} style={{ padding: "var(--space-md)", background: isDark ? "#2a2a2a" : "#f9f9f9", borderRadius: "var(--space-md)", border: `1px solid ${border}` }}>
            <div style={{ display: "flex", gap: "var(--space-sm)", marginBottom: "var(--space-sm)" }}>
              <AlertCircle size={20} style={{ color: subText, flexShrink: 0, marginTop: "2px" }} />
              <div>
                <p className="type-body-strong" style={{ color: text, marginBottom: "var(--space-xs)" }}><span aria-hidden="true" style={{ color: "#ef4444", marginRight: 4 }}>*</span>免责声明</p>
                <p className="type-caption" style={{ color: subText, lineHeight: 1.6 }}>
                  我明确知晓并同意:图片分享和素材上传为用户个人行为,与平台无关。平台只承担素材展示和呈现的义务,一旦产生版权纠纷和责任,平台概不负责。上传即表示我拥有完整的知识产权或已获得必要的授权,并对内容的合法性承担全部责任。
                </p>
              </div>
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: "var(--space-sm)", cursor: "pointer" }}>
              <input type="checkbox" checked={disclaimerAccepted} onChange={e => setDisclaimerAccepted(e.target.checked)} style={{ width: "16px", height: "16px" }} />
              <span className="type-body-strong" style={{ color: text }}>我已阅读并同意以上免责声明</span>
            </label>
            {fieldFeedback("disclaimer")}
          </div>
        </div>

          <div data-upload-scroll-track aria-hidden="true" style={{ position: "absolute", top: 8, bottom: 8, right: 5, width: 8, borderRadius: 8, background: isDark ? "#383838" : "#e5e5e5", pointerEvents: "none" }}>
            <div data-upload-scroll-thumb style={{ position: "absolute", top: `${thumbTop}%`, height: `${thumbHeight}%`, width: "100%", borderRadius: 8, background: isDark ? "#a3a3a3" : "#737373" }} />
          </div>
        </div>

        {/* Footer */}
        <div style={{ padding: "var(--space-lg)", borderTop: `1px solid ${border}`, flexShrink: 0, display: "flex", flexDirection: "column", gap: "var(--space-sm)" }}>
          <div data-upload-scroll-hints style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, minHeight: 24 }}>
            {canScrollUp && <button type="button" aria-controls="community-upload-content" onClick={() => scrollContent(-1)} className="type-caption" style={{ color: text, background: inputBg, border: `1px solid ${border}`, borderRadius: 4, padding: "4px 8px", cursor: "pointer" }}>↑ 向上滚动，查看已填内容</button>}
            {canScrollDown ? <button type="button" aria-controls="community-upload-content" onClick={() => scrollContent(1)} className="type-caption" style={{ color: text, background: inputBg, border: `1px solid ${border}`, borderRadius: 4, padding: "4px 8px", cursor: "pointer", marginLeft: "auto" }}>↓ 向下滚动，继续填写</button> : hasOverflow && <span role="status" className="type-caption" style={{ color: subText, marginLeft: "auto" }}>已到底，请确认必填项后发布</span>}
          </div>
          <div data-upload-feedback style={{ maxHeight: "min(100px, 14vh)", overflowY: "auto", overflowWrap: "anywhere" }}>
          {feedbackError && (
            <div role="alert" style={{ padding: "var(--space-sm)", background: "rgba(239, 68, 68, 0.1)", borderRadius: "var(--radius-md)", color: "#ef4444" }}>
              <span className="type-caption">{feedbackError}</span>
            </div>
          )}
          {missingItems.length > 0 && (
            <p id="community-upload-requirements" role="status" className="type-caption" style={{ color: subText, margin: 0 }}>
              必填项尚需完成：{missingFields.map((item, index) => <span key={`${item.field}-${index}`}>
                {index > 0 && "；"}<button type="button" onClick={() => locateMissingField(item.field)} style={{ color: "inherit", textDecoration: "underline", background: "none", border: 0, padding: "2px 0", cursor: "pointer", font: "inherit" }}>{item.message}</button>
              </span>)}
            </p>
          )}
          </div>
          <div style={{ display: "flex", gap: "var(--space-sm)", justifyContent: "flex-end", alignItems: "center" }}>
            {uploading && uploadProgress && (
              <span className="type-caption" style={{ color: subText, flex: 1 }}>{uploadProgress}</span>
            )}
            <button
              onClick={() => onOpenChange(false)}
              className="type-body"
              style={{ padding: "var(--space-sm) var(--space-lg)", background: "none", border: `1px solid ${border}`, borderRadius: "var(--radius-md)", color: text, cursor: "pointer" }}
            >
              取消
            </button>
            <button
              onClick={handleSubmit}
              disabled={uploading}
              aria-describedby={missingItems.length ? "community-upload-requirements" : undefined}
              className="type-body-strong"
              style={{ padding: "var(--space-sm) var(--space-lg)", background: !uploading ? "#161616" : "#555", color: "#fff", border: "none", borderRadius: "var(--radius-md)", cursor: !uploading ? "pointer" : "not-allowed", display: "flex", alignItems: "center", gap: "var(--space-xs)" }}
            >
              {uploading ? (
                <>正在上传...</>
              ) : (
                <>
                  <Upload size={16} />
                  {isBatch ? `发布 ${imageCount} 张到社区` : "发布到社区"}
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
