import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, Sparkles, X } from "lucide-react";
import { SendActionButton } from "../ui/send-action-button";
import { DEFAULT_IMAGE_AI_MODEL_ID } from "../../lib/workspace-data";
import { useImageModelOptions } from "./ModelSelector";

export type FrameGenerationPromptBarProps = {
  isDark: boolean;
  /** 画布根层坐标：left 为面板中心，top 为画板下方的面板顶边，width 为面板宽度。 */
  anchor: { left: number; top: number; width: number };
  width: number;
  height: number;
  busy: boolean;
  onClose: () => void;
  onSubmit: (payload: { prompt: string; model: string }) => void;
};

const VIEWPORT_GAP = 16;

export function FrameGenerationPromptBar({
  isDark,
  anchor,
  width,
  height,
  busy,
  onClose,
  onSubmit,
}: FrameGenerationPromptBarProps) {
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState(DEFAULT_IMAGE_AI_MODEL_ID);
  const panelRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const submittingRef = useRef(false);
  const imageModels = useImageModelOptions().filter(option => option.id !== "auto");
  const selectedModel = imageModels.find(option => option.id === model && !option.disabled)
    ?? imageModels.find(option => option.id === DEFAULT_IMAGE_AI_MODEL_ID && !option.disabled)
    ?? imageModels.find(option => !option.disabled);
  const [metrics, setMetrics] = useState({
    panelWidth: 0,
    panelHeight: 0,
    originX: 0,
    originY: 0,
    viewportWidth: 0,
    viewportHeight: 0,
  });

  useLayoutEffect(() => {
    if (!busy) submittingRef.current = false;
  }, [busy, prompt]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const sync = () => {
      const parent = panel.offsetParent as HTMLElement | null;
      const rect = parent?.getBoundingClientRect();
      const next = {
        panelWidth: panel.offsetWidth,
        panelHeight: panel.offsetHeight,
        originX: (rect?.left ?? 0) + (parent?.clientLeft ?? 0) - (parent?.scrollLeft ?? 0),
        originY: (rect?.top ?? 0) + (parent?.clientTop ?? 0) - (parent?.scrollTop ?? 0),
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      };
      setMetrics(previous =>
        previous.panelWidth === next.panelWidth
        && previous.panelHeight === next.panelHeight
        && previous.originX === next.originX
        && previous.originY === next.originY
        && previous.viewportWidth === next.viewportWidth
        && previous.viewportHeight === next.viewportHeight
          ? previous
          : next
      );
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(panel);
    if (panel.offsetParent) observer.observe(panel.offsetParent);
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", sync, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", sync);
      window.removeEventListener("scroll", sync, true);
    };
  }, []);

  const panelWidth = metrics.viewportWidth
    ? Math.min(anchor.width, Math.max(1, metrics.viewportWidth - VIEWPORT_GAP * 2))
    : anchor.width;
  // 与节点提示条相同，先还原根层原点，再按面板实测尺寸夹取视口。
  const left = metrics.viewportWidth
    ? Math.max(VIEWPORT_GAP - metrics.originX, Math.min(
      anchor.left - panelWidth / 2,
      metrics.viewportWidth - VIEWPORT_GAP - panelWidth - metrics.originX
    ))
    : anchor.left - panelWidth / 2;
  const top = metrics.viewportHeight
    ? Math.max(VIEWPORT_GAP - metrics.originY, Math.min(
      anchor.top,
      metrics.viewportHeight - VIEWPORT_GAP - metrics.panelHeight - metrics.originY
    ))
    : anchor.top;
  const textColor = isDark ? "#F4F4F5" : "#18181B";
  const mutedColor = isDark ? "#A1A1AA" : "#9B9BA5";
  const border = isDark ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.08)";
  const controlBackground = isDark ? "#2B2B33" : "#F1F1F2";
  const framePreviewScale = 24 / Math.max(width, height, 1);
  const canSubmit = !busy && Boolean(prompt.trim()) && Boolean(selectedModel);

  const submit = () => {
    const trimmedPrompt = prompt.trim();
    if (busy || submittingRef.current || composingRef.current || !trimmedPrompt || !selectedModel) return;
    // 同一次事件循环内也不能重复提交；生成状态和最新画板尺寸仍由外层管理。
    submittingRef.current = true;
    setPrompt("");
    onSubmit({ prompt: trimmedPrompt, model: selectedModel.id });
  };

  return (
    <div
      ref={panelRef}
      className="panel nodrag nopan nowheel"
      data-artx-frame-generation-prompt-bar
      role="region"
      aria-label="画板生图提示词"
      aria-busy={busy}
      onPointerDown={event => event.stopPropagation()}
      onPointerUp={event => event.stopPropagation()}
      onMouseDown={event => event.stopPropagation()}
      onMouseUp={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
      onDoubleClick={event => event.stopPropagation()}
      onTouchStart={event => event.stopPropagation()}
      onTouchMove={event => event.stopPropagation()}
      onTouchEnd={event => event.stopPropagation()}
      onWheel={event => event.stopPropagation()}
      onKeyDown={event => event.stopPropagation()}
      onKeyUp={event => event.stopPropagation()}
      style={{
        position: "absolute",
        left,
        top,
        width: panelWidth,
        maxWidth: "calc(100vw - 32px)",
        maxHeight: metrics.viewportHeight
          ? Math.max(1, metrics.viewportHeight - VIEWPORT_GAP * 2)
          : "calc(100dvh - 32px)",
        zIndex: 106,
        boxSizing: "border-box",
        overflow: "auto",
        color: textColor,
        background: isDark ? "rgba(22,22,30,0.96)" : "rgba(255,255,255,0.96)",
        backdropFilter: "blur(16px)",
        border: `1px solid ${border}`,
        borderRadius: 24,
        boxShadow: isDark ? "0 8px 32px rgba(0,0,0,0.45)" : "0 4px 20px rgba(0,0,0,0.12)",
      }}
    >
      <div
        data-artx-frame-generation-header
        className="flex items-center gap-2 px-4 py-3"
        style={{ borderBottom: `1px solid ${border}` }}
      >
        <div
          data-artx-frame-size-token
          title="已绑定当前画板，仅约束生成尺寸，不作为参考图"
          className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-1.5"
          style={{ background: controlBackground, border: `1px solid ${border}` }}
        >
          <span aria-hidden="true" className="flex h-7 w-7 shrink-0 items-center justify-center">
            <span
              data-artx-frame-size-outline
              style={{
                width: Math.max(2, width * framePreviewScale),
                height: Math.max(2, height * framePreviewScale),
                border: `1.5px solid ${mutedColor}`,
                borderRadius: 2,
                background: isDark ? "#191920" : "#FFFFFF",
              }}
            />
          </span>
          <span className="min-w-0 text-xs leading-4">
            <span className="block font-medium">已绑定画板</span>
            <span className="block" style={{ color: mutedColor }}>尺寸约束</span>
          </span>
        </div>
        <div className="flex-1" />
        <button
          type="button"
          aria-label="关闭画板生图提示框"
          title="关闭"
          onClick={onClose}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full hover:opacity-70"
          style={{ color: mutedColor }}
        >
          <X size={18} />
        </button>
      </div>
      <div data-artx-frame-generation-input className="px-5 py-4">
        <textarea
          aria-label="画板生图提示词"
          placeholder="描述你希望在画板中生成的画面，例如：星空下的城市、柔和的光影…"
          value={prompt}
          disabled={busy}
          rows={3}
          onChange={event => setPrompt(event.target.value)}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={() => { composingRef.current = false; }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) return;
            if (event.key === "Escape") {
              event.stopPropagation();
              onClose();
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
          className="block w-full resize-none border-0 bg-transparent text-base leading-7 outline-none placeholder:text-[#A1A1AA] disabled:opacity-60"
          style={{ color: textColor, minHeight: 92, maxHeight: 200, overflowY: "auto" }}
        />
      </div>
      <div
        data-artx-frame-generation-footer
        className="px-4 pb-3 pt-3"
        style={{ borderTop: `1px solid ${border}` }}
      >
        <div className="flex items-center gap-2">
          <div
            className="relative flex h-10 min-w-0 flex-1 items-center rounded-full"
            style={{ maxWidth: 220, background: controlBackground }}
          >
            <Sparkles aria-hidden="true" size={16} className="pointer-events-none absolute left-3" style={{ color: mutedColor }} />
            <select
              aria-label="生图模型"
              value={selectedModel?.id ?? ""}
              disabled={busy || !selectedModel}
              onChange={event => setModel(event.target.value)}
              className="h-full w-full min-w-0 appearance-none truncate rounded-full border-0 bg-transparent pl-9 pr-8 text-xs outline-none disabled:opacity-60"
              style={{ color: textColor, colorScheme: isDark ? "dark" : "light" }}
            >
              {imageModels.map(option => (
                <option key={option.id} value={option.id} disabled={option.disabled}>
                  {option.label}{option.disabled ? `（${option.unavailableReason || "暂不可用"}）` : ""}
                </option>
              ))}
            </select>
            <ChevronDown aria-hidden="true" size={14} className="pointer-events-none absolute right-3" style={{ color: mutedColor }} />
          </div>
          <div
            data-artx-frame-generation-size
            aria-live="polite"
            title="按画板尺寸生成，完整保留画面；比例不匹配时补边，不裁切"
            className="flex min-w-0 shrink items-center justify-center rounded-full px-3 text-xs tabular-nums"
            style={{ minHeight: 40, background: controlBackground, color: mutedColor }}
          >
            <span className="break-words">{width} × {height} px</span>
          </div>
          <SendActionButton
            size={44}
            iconSize={20}
            loading={busy}
            aria-label={busy ? "正在生成" : "生成一张图片"}
            title={busy ? "正在生成，请稍候" : "生成一张图片（Enter）"}
            disabled={!canSubmit}
            onClick={submit}
            className="ml-auto"
          />
        </div>
        <div role="status" className="mt-2 text-[11px] leading-4" style={{ color: mutedColor }}>
          {busy ? "正在生成，请勿重复发送" : "单张 · Enter 发送 · Shift+Enter 换行"}
        </div>
      </div>
    </div>
  );
}
