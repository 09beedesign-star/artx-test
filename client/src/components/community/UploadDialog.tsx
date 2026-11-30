/**
 * UploadDialog — 创意社区上传对话框
 * 支持单张和批量（最多 6 张）上传
 * 包含 5 项必选声明 + 免责条款确认 + 标签选择
 */
import { useState, useRef, useEffect } from "react";
import { communityAuthHeaders } from "@/lib/community-client";
import { useTheme } from "@/contexts/ThemeContext";
import { X, Upload, AlertCircle, CheckCircle2 } from "lucide-react";
import { DESIGN_TAGS, TAG_CATEGORIES } from "@/shared/design-tags";

const MAX_IMAGES = 6;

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
}

export default function UploadDialog({ open, onOpenChange, prefilledData }: UploadDialogProps) {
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

  // 5 项必选声明
  const [isAiGenerated, setIsAiGenerated] = useState(false);
  const [isOriginal, setIsOriginal] = useState(false);
  const [isOpenSource, setIsOpenSource] = useState(false);
  const [allowCommercialUse, setAllowCommercialUse] = useState(false);
  const [disclaimerAccepted, setDisclaimerAccepted] = useState(false);

  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<string>("");
  const [error, setError] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const replaceIndexRef = useRef<number | null>(null);

  // 计算实际图片数量（有预览 URL 的槽位）
  const imageCount = previewUrls.filter(u => u).length;
  const isBatch = imageCount > 1;

  // 从预填数据加载图片（支持多图和旧的单图字段）
  useEffect(() => {
    if (!open) return;

    // 兼容新旧字段
    const urls: string[] = prefilledData?.imageUrls?.length
      ? prefilledData.imageUrls.slice(0, MAX_IMAGES)
      : prefilledData?.imageUrl
        ? [prefilledData.imageUrl]
        : [];

    const promptList = prefilledData?.prompts?.length
      ? prefilledData.prompts
      : prefilledData?.prompt
        ? [prefilledData.prompt]
        : [];

    if (!urls.length) return;

    // 预填 prompt（取第一张）
    setPrompt(promptList[0] || "");
    setTitle(prefilledData?.title || "");

    // 初始化槽位
    setPreviewUrls(urls.map(() => ""));
    setFiles(urls.map(() => null));

    let cancelled = false;

    // 并行 fetch 所有图片转 File
    urls.forEach((imageUrl, idx) => {
      (async () => {
        try {
          const res = await fetch(imageUrl);
          if (!res.ok) throw new Error(`图片 ${idx + 1} 加载失败 (${res.status})`);
          const blob = await res.blob();
          if (!blob.type.startsWith("image/")) throw new Error(`图片 ${idx + 1} 格式不支持`);
          if (cancelled) return;
          const ext = (blob.type.split("/")[1] || "png").replace(/[^a-z0-9]/gi, "");
          const file = new File([blob], `creation-${Date.now()}-${idx}.${ext}`, { type: blob.type });
          setFiles(prev => { const next = [...prev]; next[idx] = file; return next; });
          setPreviewUrls(prev => { const next = [...prev]; next[idx] = imageUrl; return next; });
        } catch (err) {
          if (!cancelled) setError(err instanceof Error ? err.message : `图片 ${idx + 1} 加载失败`);
        }
      })();
    });

    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, prefilledData?.imageUrls?.join(","), prefilledData?.imageUrl]);

  const allFilesReady = files.every((f, i) => !previewUrls[i] || f !== null);
  const canSubmit = allFilesReady &&
    files.some(f => f !== null) &&
    isAiGenerated &&
    isOriginal &&
    isOpenSource &&
    allowCommercialUse &&
    disclaimerAccepted &&
    selectedTags.length > 0;

  function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(e.target.files || []);
    if (!selected.length) return;

    const idx = replaceIndexRef.current;

    if (idx !== null) {
      // 替换特定槽位
      const file = selected[0];
      if (!file.type.startsWith("image/")) { setError("请选择图片文件"); return; }
      if (file.size > 10 * 1024 * 1024) { setError("图片大小不能超过 10MB"); return; }
      setFiles(prev => { const next = [...prev]; next[idx] = file; return next; });
      setPreviewUrls(prev => { const next = [...prev]; next[idx] = URL.createObjectURL(file); return next; });
      replaceIndexRef.current = null;
    } else {
      // 手动选文件（无预填时），只取第一张
      const file = selected[0];
      if (!file.type.startsWith("image/")) { setError("请选择图片文件"); return; }
      if (file.size > 10 * 1024 * 1024) { setError("图片大小不能超过 10MB"); return; }
      setFiles([file]);
      setPreviewUrls([URL.createObjectURL(file)]);
    }
    setError("");
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function toggleTag(tagId: string) {
    setSelectedTags(prev =>
      prev.includes(tagId) ? prev.filter(t => t !== tagId) : [...prev, tagId]
    );
  }

  async function handleSubmit() {
    if (!canSubmit) return;
    setUploading(true);
    setError("");

    const validFiles = files.filter((f): f is File => f !== null);
    let successCount = 0;

    try {
      for (let i = 0; i < validFiles.length; i++) {
        setUploadProgress(validFiles.length > 1 ? `正在上传第 ${i + 1} / ${validFiles.length} 张...` : "");
        const formData = new FormData();
        formData.append("image", validFiles[i]);
        formData.append("title", title || `作品 ${i + 1}`);
        formData.append("description", description);
        formData.append("prompt", prompt);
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
          const data = await response.json();
          if (data.error?.includes("艺术家") || data.error?.includes("artist") || response.status === 403) {
            throw new Error("您暂无上传权限，需要先获得艺术家认证。请联系管理员申请。");
          }
          throw new Error(data.error || `第 ${i + 1} 张上传失败`);
        }
        successCount++;
      }
      onOpenChange(false);
    } catch (err) {
      setError(
        (successCount > 0 ? `已成功上传 ${successCount} 张，` : "") +
        (err instanceof Error ? err.message : "上传失败，请重试")
      );
    } finally {
      setUploading(false);
      setUploadProgress("");
    }
  }

  if (!open) return null;

  // 计算网格列数
  const gridCols = imageCount <= 1 ? 1 : imageCount <= 2 ? 2 : imageCount <= 4 ? 2 : 3;
  const cellHeight = imageCount <= 1 ? 300 : imageCount <= 4 ? 160 : 120;

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 9999, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,0.6)" }}>
      <div style={{ background: bg, borderRadius: "var(--radius-lg)", width: "90%", maxWidth: "600px", maxHeight: "90vh", overflow: "hidden", display: "flex", flexDirection: "column", border: `1px solid ${border}` }}>
        {/* Header */}
        <div style={{ padding: "var(--space-lg)", borderBottom: `1px solid ${border}`, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <h2 className="type-headline" style={{ color: text }}>
            发布到社区
            {isBatch && <span className="type-caption" style={{ color: subText, marginLeft: 8, fontWeight: 400 }}>共 {imageCount} 张</span>}
          </h2>
          <button onClick={() => onOpenChange(false)} style={{ background: "none", border: "none", cursor: "pointer", color: subText }}>
            <X size={20} />
          </button>
        </div>

        {/* Content */}
        <div style={{ flex: 1, overflowY: "auto", padding: "var(--space-lg)", display: "flex", flexDirection: "column", gap: "var(--space-lg)" }}>
          {/* File Upload 区域 */}
          <div>
            <label className="type-body-strong" style={{ color: text, display: "block", marginBottom: "var(--space-xs)" }}>
              上传图片{isBatch ? `（${imageCount} 张）` : ""}
            </label>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              onChange={handleFileSelect}
              style={{ display: "none" }}
            />

            {imageCount > 0 ? (
              <div style={{
                display: "grid",
                gridTemplateColumns: `repeat(${gridCols}, 1fr)`,
                gap: "4px",
                borderRadius: "var(--radius-md)",
                overflow: "hidden",
                border: `1px solid ${border}`,
              }}>
                {previewUrls.map((url, idx) => (
                  url ? (
                    <div key={idx} style={{ position: "relative", height: cellHeight, background: "#000" }}>
                      <img
                        src={url}
                        alt={`图片 ${idx + 1}`}
                        style={{ width: "100%", height: "100%", objectFit: "cover" }}
                      />
                      {/* 加载中遮罩 */}
                      {!files[idx] && (
                        <div style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                          <span style={{ color: "#fff", fontSize: 11 }}>加载中...</span>
                        </div>
                      )}
                      {/* 替换按钮 */}
                      <button
                        onClick={() => { replaceIndexRef.current = idx; fileInputRef.current?.click(); }}
                        className="type-caption"
                        style={{ position: "absolute", top: 4, right: 4, padding: "2px 6px", background: "rgba(0,0,0,0.65)", color: "#fff", border: "none", borderRadius: 4, cursor: "pointer", fontSize: 11 }}
                      >
                        更换
                      </button>
                      {/* 序号徽标 */}
                      {isBatch && (
                        <span style={{ position: "absolute", bottom: 4, left: 4, background: "rgba(0,0,0,0.6)", color: "#fff", fontSize: 10, padding: "1px 5px", borderRadius: 3 }}>
                          {idx + 1}
                        </span>
                      )}
                    </div>
                  ) : null
                ))}
              </div>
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
          </div>

          {/* Title */}
          <div>
            <label className="type-body-strong" style={{ color: text, display: "block", marginBottom: "var(--space-xs)" }}>标题(可选)</label>
            <input
              type="text"
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder="为你的作品起个标题"
              className="type-body"
              style={{ width: "100%", padding: "var(--space-sm)", background: inputBg, border: `1px solid ${border}`, borderRadius: "var(--radius-md)", color: text }}
            />
          </div>

          {/* Description */}
          <div>
            <label className="type-body-strong" style={{ color: text, display: "block", marginBottom: "var(--space-xs)" }}>描述(可选)</label>
            <textarea
              value={description}
              onChange={e => setDescription(e.target.value)}
              placeholder="介绍一下你的创作思路"
              className="type-body"
              style={{ width: "100%", padding: "var(--space-sm)", background: inputBg, border: `1px solid ${border}`, borderRadius: "var(--radius-md)", color: text, minHeight: "80px", resize: "vertical" }}
            />
          </div>

          {/* Prompt */}
          <div>
            <label className="type-body-strong" style={{ color: text, display: "block", marginBottom: "var(--space-xs)" }}>提示词(可选)</label>
            <textarea
              value={prompt}
              onChange={e => setPrompt(e.target.value)}
              placeholder="分享你的提示词,帮助他人学习"
              className="type-body"
              style={{ width: "100%", padding: "var(--space-sm)", background: inputBg, border: `1px solid ${border}`, borderRadius: "var(--radius-md)", color: text, minHeight: "60px", resize: "vertical" }}
            />
          </div>

          {/* Tags Selection */}
          <div>
            <label className="type-body-strong" style={{ color: text, display: "block", marginBottom: "var(--space-sm)" }}>
              设计标签
              <span className="ml-1 text-rose-400">*</span>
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
          </div>

          {/* 作品声明 */}
          <div style={{ padding: "var(--space-md)", background: isDark ? "#2a2a2a" : "#f9f9f9", borderRadius: "var(--radius-md)", display: "flex", flexDirection: "column", gap: "var(--space-sm)" }}>
            <p className="type-body-strong" style={{ color: text, marginBottom: "var(--space-xs)" }}>作品声明(必填)</p>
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
          <div style={{ padding: "var(--space-md)", background: isDark ? "#2a2a2a" : "#f9f9f9", borderRadius: "var(--space-md)", border: `1px solid ${border}` }}>
            <div style={{ display: "flex", gap: "var(--space-sm)", marginBottom: "var(--space-sm)" }}>
              <AlertCircle size={20} style={{ color: subText, flexShrink: 0, marginTop: "2px" }} />
              <div>
                <p className="type-body-strong" style={{ color: text, marginBottom: "var(--space-xs)" }}>免责声明</p>
                <p className="type-caption" style={{ color: subText, lineHeight: 1.6 }}>
                  我明确知晓并同意:图片分享和素材上传为用户个人行为,与平台无关。平台只承担素材展示和呈现的义务,一旦产生版权纠纷和责任,平台概不负责。上传即表示我拥有完整的知识产权或已获得必要的授权,并对内容的合法性承担全部责任。
                </p>
              </div>
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: "var(--space-sm)", cursor: "pointer" }}>
              <input type="checkbox" checked={disclaimerAccepted} onChange={e => setDisclaimerAccepted(e.target.checked)} style={{ width: "16px", height: "16px" }} />
              <span className="type-body-strong" style={{ color: text }}>我已阅读并同意以上免责声明</span>
            </label>
          </div>

          {/* Error Message */}
          {error && (
            <div style={{ padding: "var(--space-sm)", background: "rgba(239, 68, 68, 0.1)", borderRadius: "var(--radius-md)", display: "flex", alignItems: "center", gap: "var(--space-xs)" }}>
              <AlertCircle size={16} style={{ color: "#ef4444" }} />
              <span className="type-caption" style={{ color: "#ef4444" }}>{error}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div style={{ padding: "var(--space-lg)", borderTop: `1px solid ${border}`, display: "flex", gap: "var(--space-sm)", justifyContent: "flex-end", alignItems: "center" }}>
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
            disabled={!canSubmit || uploading}
            className="type-body-strong"
            style={{ padding: "var(--space-sm) var(--space-lg)", background: canSubmit && !uploading ? "#161616" : "#555", color: "#fff", border: "none", borderRadius: "var(--radius-md)", cursor: canSubmit && !uploading ? "pointer" : "not-allowed", display: "flex", alignItems: "center", gap: "var(--space-xs)" }}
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
  );
}
