import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, Eye, EyeOff, GripVertical, Lock, Plus, RotateCcw, Trash2, Unlock, X } from "lucide-react";
import { writePsd, type Layer, type Psd } from "ag-psd/dist-es";

export type LocalImageLayer = {
  id: string;
  name: string;
  src: string;
  visible: boolean;
  locked: boolean;
  x: number;
  y: number;
  brightness: number;
  contrast: number;
  saturation: number;
  hue: number;
  tint: string;
  tintOpacity: number;
  opacity?: number;
  clip?: { x: number; y: number; width: number; height: number };
};

export type LocalImageWorkbenchState = {
  version: 1;
  originalSrc: string;
  layers: LocalImageLayer[];
};

export type LocalImageWorkbenchSave = {
  src: string;
  originalSrc: string;
  workbench: LocalImageWorkbenchState;
};

export function clampLocalImageValue(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
}

export function normalizeLocalImageSelection(
  start: { x: number; y: number },
  end: { x: number; y: number },
) {
  const x = clampLocalImageValue(Math.min(start.x, end.x), 0, 1);
  const y = clampLocalImageValue(Math.min(start.y, end.y), 0, 1);
  const right = clampLocalImageValue(Math.max(start.x, end.x), 0, 1);
  const bottom = clampLocalImageValue(Math.max(start.y, end.y), 0, 1);
  return {
    x,
    y,
    width: Number((right - x).toFixed(6)),
    height: Number((bottom - y).toFixed(6)),
  };
}

export function createLocalImageLayer(
  id: string,
  name: string,
  src: string,
  overrides: Partial<LocalImageLayer> = {},
): LocalImageLayer {
  return {
    id,
    name,
    src,
    visible: true,
    locked: false,
    x: 0,
    y: 0,
    brightness: 100,
    contrast: 100,
    saturation: 100,
    hue: 0,
    tint: "#ffffff",
    tintOpacity: 0,
    opacity: 1,
    ...overrides,
  };
}

export function createLocalImageWorkbenchState(
  originalSrc: string,
  saved?: Partial<LocalImageWorkbenchState>,
): LocalImageWorkbenchState {
  const savedLayers = Array.isArray(saved?.layers) ? saved.layers : [];
  return {
    version: 1,
    originalSrc: saved?.originalSrc || originalSrc,
    layers: savedLayers.length
      ? savedLayers.map(layer => ({
          ...layer,
          visible: layer.visible !== false,
          locked: Boolean(layer.locked),
          x: Number(layer.x) || 0,
          y: Number(layer.y) || 0,
          brightness: typeof layer.brightness === "number" && Number.isFinite(layer.brightness) ? layer.brightness : 100,
          contrast: typeof layer.contrast === "number" && Number.isFinite(layer.contrast) ? layer.contrast : 100,
          saturation: typeof layer.saturation === "number" && Number.isFinite(layer.saturation) ? layer.saturation : 100,
          hue: typeof layer.hue === "number" && Number.isFinite(layer.hue) ? layer.hue : 0,
          tint: typeof layer.tint === "string" ? layer.tint : "#ffffff",
          tintOpacity: typeof layer.tintOpacity === "number" && Number.isFinite(layer.tintOpacity) ? layer.tintOpacity : 0,
          opacity: typeof layer.opacity === "number" && Number.isFinite(layer.opacity) ? clampLocalImageValue(layer.opacity, 0, 1) : 1,
        }))
      : [createLocalImageLayer("original", "原图（保留）", originalSrc)],
  };
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function downloadDataUrl(dataUrl: string, filename: string) {
  const [header, body] = dataUrl.split(",", 2);
  if (!body) return;
  const mime = header.match(/data:([^;]+)/)?.[1] || "image/png";
  const bytes = Uint8Array.from(atob(body), char => char.charCodeAt(0));
  downloadBlob(new Blob([bytes], { type: mime }), filename);
}

function loadImage(src: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("图片读取失败"));
    image.src = src;
  });
}

async function renderLayerCanvas(layer: LocalImageLayer, width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法创建图层画布");
  const image = await loadImage(layer.src);
  context.save();
  context.globalAlpha = clampLocalImageValue(layer.opacity ?? 1, 0, 1);
  context.filter = `brightness(${layer.brightness}%) contrast(${layer.contrast}%) saturate(${layer.saturation}%) hue-rotate(${layer.hue}deg)`;
  if (layer.clip) {
    context.beginPath();
    context.rect(layer.clip.x * canvas.width, layer.clip.y * canvas.height, layer.clip.width * canvas.width, layer.clip.height * canvas.height);
    context.clip();
  }
  context.drawImage(image, layer.x, layer.y, canvas.width, canvas.height);
  if (layer.tintOpacity > 0) {
    context.globalAlpha = clampLocalImageValue(layer.tintOpacity, 0, 1);
    context.globalCompositeOperation = "source-atop";
    context.fillStyle = layer.tint;
    context.fillRect(layer.x, layer.y, canvas.width, canvas.height);
  }
  context.restore();
  return canvas;
}

export async function buildLayeredPsdBlob(
  state: LocalImageWorkbenchState,
  width: number,
  height: number,
) {
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  const children: Layer[] = [];
  for (const layer of state.layers) {
    const canvas = await renderLayerCanvas(layer, safeWidth, safeHeight);
    children.unshift({
      name: layer.name,
      canvas,
      opacity: Math.round(clampLocalImageValue(layer.opacity ?? 1, 0, 1) * 255),
      blendMode: "normal",
      hidden: !layer.visible,
      left: 0,
      top: 0,
      right: safeWidth,
      bottom: safeHeight,
    });
  }
  const psd: Psd = {
    width: safeWidth,
    height: safeHeight,
    children,
    imageResources: { captionDigest: "ArtX editable local image layers" },
  };
  const buffer = writePsd(psd, { generateThumbnail: true });
  return new Blob([buffer], { type: "image/vnd.adobe.photoshop" });
}

export function buildEmbeddedBitmapLayersSvg(
  width: number,
  height: number,
  layers: Array<{ src: string; x?: number; y?: number; visible?: boolean }>,
) {
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  const images = layers
    .filter(layer => layer.visible !== false && layer.src)
    .map(layer =>
      `<image href="${layer.src.replace(/"/g, "&quot;")}" x="${layer.x || 0}" y="${layer.y || 0}" width="${safeWidth}" height="${safeHeight}" preserveAspectRatio="none"/>`,
    )
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${safeWidth}" height="${safeHeight}" viewBox="0 0 ${safeWidth} ${safeHeight}"><title>ArtX 本地位图分层导出</title>${images}</svg>`;
}

async function renderWorkbenchPng(state: LocalImageWorkbenchState, width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法创建本地画布");
  for (const layer of state.layers) {
    if (!layer.visible) continue;
    const image = await loadImage(layer.src);
    context.save();
    context.globalAlpha = clampLocalImageValue(layer.opacity ?? 1, 0, 1);
    context.filter = `brightness(${layer.brightness}%) contrast(${layer.contrast}%) saturate(${layer.saturation}%) hue-rotate(${layer.hue}deg)`;
    if (layer.clip) {
      context.beginPath();
      context.rect(layer.clip.x * canvas.width, layer.clip.y * canvas.height, layer.clip.width * canvas.width, layer.clip.height * canvas.height);
      context.clip();
    }
    context.drawImage(image, layer.x, layer.y, canvas.width, canvas.height);
    context.filter = "none";
    if (layer.tintOpacity > 0) {
      context.globalAlpha = clampLocalImageValue(layer.tintOpacity, 0, 1);
      context.globalCompositeOperation = "source-atop";
      context.fillStyle = layer.tint;
      context.fillRect(layer.x, layer.y, canvas.width, canvas.height);
    }
    context.restore();
  }
  return canvas.toDataURL("image/png");
}

export function LocalImageWorkbench({
  title,
  src,
  saved,
  isDark,
  onClose,
  onSave,
}: {
  title: string;
  src: string;
  saved?: Partial<LocalImageWorkbenchState>;
  isDark: boolean;
  onClose: () => void;
  onSave: (result: LocalImageWorkbenchSave) => void;
}) {
  const initial = useMemo(() => createLocalImageWorkbenchState(src, saved), [saved, src]);
  const [state, setState] = useState(initial);
  const [selectedId, setSelectedId] = useState(initial.layers[initial.layers.length - 1]?.id || "original");
  const [selection, setSelection] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [imageSize, setImageSize] = useState({ width: 1200, height: 800 });
  const previewRef = useRef<HTMLDivElement>(null);
  const selected = state.layers.find(layer => layer.id === selectedId) || state.layers[state.layers.length - 1];
  const background = isDark ? "#18181b" : "#ffffff";
  const panel = isDark ? "#242428" : "#f7f7f8";
  const border = isDark ? "rgba(255,255,255,.13)" : "rgba(0,0,0,.12)";
  const text = isDark ? "#f4f4f5" : "#18181b";
  const muted = isDark ? "#a1a1aa" : "#71717a";
  const canEditSelected = Boolean(selected && !selected.locked);
  const patchSelected = (patch: Partial<LocalImageLayer>) => {
    setState(current => ({
      ...current,
      layers: current.layers.map(layer =>
        layer.id === selectedId && !layer.locked ? { ...layer, ...patch } : layer,
      ),
    }));
  };
  const getRelativePoint = (event: React.PointerEvent) => {
    const rect = previewRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: clampLocalImageValue((event.clientX - rect.left) / rect.width, 0, 1), y: clampLocalImageValue((event.clientY - rect.top) / rect.height, 0, 1) };
  };
  const handleSave = async () => {
    const png = await renderWorkbenchPng(state, imageSize.width, imageSize.height);
    onSave({ src: png, originalSrc: state.originalSrc, workbench: state });
  };
  const handleSplit = () => {
    if (!selection || selection.width < 0.01 || selection.height < 0.01) return;
    const source = selected?.src || state.originalSrc;
    const foreground: LocalImageLayer = {
      id: `foreground-${Date.now()}`,
      name: "前景（选区）",
      src: source,
      visible: true,
      locked: false,
      x: 0,
      y: 0,
      brightness: 100,
      contrast: 100,
      saturation: 100,
      hue: 0,
      tint: "#ffffff",
      tintOpacity: 0,
      clip: selection,
    };
    setState(current => ({ ...current, layers: [...current.layers, foreground] }));
    setSelectedId(foreground.id);
  };
  const handleAddBackground = () => {
    const backgroundLayer: LocalImageLayer = {
      id: `background-${Date.now()}`,
      name: "背景副本",
      src: state.originalSrc,
      visible: true,
      locked: false,
      x: 0,
      y: 0,
      brightness: 100,
      contrast: 100,
      saturation: 100,
      hue: 0,
      tint: "#ffffff",
      tintOpacity: 0,
    };
    setState(current => ({ ...current, layers: [backgroundLayer, ...current.layers] }));
    setSelectedId(backgroundLayer.id);
  };
  const reorderLayer = (direction: -1 | 1) => {
    setState(current => {
      const selectedLayer = current.layers.find(layer => layer.id === selectedId);
      if (!selectedLayer || selectedLayer.locked) return current;
      const index = current.layers.findIndex(layer => layer.id === selectedId);
      const nextIndex = index + direction;
      if (index < 0 || nextIndex < 0 || nextIndex >= current.layers.length) return current;
      const layers = [...current.layers];
      [layers[index], layers[nextIndex]] = [layers[nextIndex], layers[index]];
      return { ...current, layers };
    });
  };
  const handleDeleteSelected = () => {
    if (!selected || selected.locked || selected.id === "original") return;
    setState(current => ({ ...current, layers: current.layers.filter(layer => layer.id !== selectedId) }));
    setSelectedId(state.layers.find(layer => layer.id !== selectedId)?.id || "original");
  };
  const handleExportSvg = () => {
    const svg = buildEmbeddedBitmapLayersSvg(imageSize.width, imageSize.height, state.layers);
    downloadBlob(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }), `${title || "artx-image"}-位图分层.svg`);
  };
  const handleExportPsd = async () => {
    const blob = await buildLayeredPsdBlob(state, imageSize.width, imageSize.height);
    downloadBlob(blob, `${title || "artx-image"}-可编辑分层.psd`);
  };

  useEffect(() => {
    const image = new Image();
    image.onload = () => setImageSize({ width: image.naturalWidth || 1200, height: image.naturalHeight || 800 });
    image.src = state.originalSrc;
  }, [state.originalSrc]);

  return createPortal(
    <div className="fixed inset-0 z-[10000] flex items-center justify-center p-4" style={{ background: "rgba(0,0,0,.62)" }}>
      <section className="flex h-[min(820px,calc(100vh-32px))] w-[min(1180px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl shadow-2xl" style={{ background, color: text, border: `1px solid ${border}` }} data-artx-local-image-workbench="true">
        <header className="flex items-center justify-between border-b px-5 py-3" style={{ borderColor: border }}>
          <div><h2 className="text-sm font-semibold">本地图片工作台 · {title || "图片"}</h2><p className="mt-0.5 text-[11px]" style={{ color: muted }}>仅在当前浏览器本地处理，不调用 AI 或额外付费上游；原图始终保留</p></div>
          <button type="button" aria-label="关闭本地图片工作台" onClick={onClose}><X size={18} /></button>
        </header>
        <div className="flex min-h-0 flex-1">
          <main className="flex min-w-0 flex-1 flex-col p-4">
            <div className="mb-3 flex flex-wrap gap-2">
              <button type="button" className="rounded-md border px-3 py-1.5 text-xs" style={{ borderColor: border }} onClick={handleSplit}>按选区抠出前景</button>
              <button type="button" className="rounded-md border px-3 py-1.5 text-xs" style={{ borderColor: border }} onClick={handleAddBackground}><Plus size={13} className="mr-1 inline" />添加背景副本</button>
              <button type="button" className="rounded-md border px-3 py-1.5 text-xs" style={{ borderColor: border }} onClick={() => setSelection(null)}>清除选区</button>
              <span className="self-center text-[11px]" style={{ color: muted }}>在预览图上拖拽选区；这是基于像素选区的本地分离，不是 AI 识别</span>
            </div>
            <div ref={previewRef} className="relative min-h-0 flex-1 overflow-hidden rounded-lg" style={{ background: "repeating-conic-gradient(#2d2d32 0% 25%, #242428 0% 50%) 50% / 24px 24px" }} onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); setDragStart(getRelativePoint(event)); }} onPointerMove={event => { if (dragStart) setSelection(normalizeLocalImageSelection(dragStart, getRelativePoint(event))); }} onPointerUp={event => { if (dragStart) setSelection(normalizeLocalImageSelection(dragStart, getRelativePoint(event))); setDragStart(null); }}>
              {state.layers.map(layer => layer.visible && <img key={layer.id} src={layer.src} alt={layer.name} draggable={false} className="pointer-events-none absolute inset-0 h-full w-full object-fill" style={{ transform: `translate(${layer.x}px, ${layer.y}px)`, filter: `brightness(${layer.brightness}%) contrast(${layer.contrast}%) saturate(${layer.saturation}%) hue-rotate(${layer.hue}deg)`, clipPath: layer.clip ? `inset(${layer.clip.y * 100}% ${(1 - layer.clip.x - layer.clip.width) * 100}% ${(1 - layer.clip.y - layer.clip.height) * 100}% ${layer.clip.x * 100}%)` : undefined, opacity: layer.opacity ?? 1 }} />)}
              {selection && <div className="pointer-events-none absolute border-2 border-dashed border-blue-400" style={{ left: `${selection.x * 100}%`, top: `${selection.y * 100}%`, width: `${selection.width * 100}%`, height: `${selection.height * 100}%` }} />}
            </div>
          </main>
          <aside className="w-[330px] shrink-0 overflow-y-auto border-l p-4" style={{ borderColor: border, background: panel }}>
            <div className="mb-3 flex items-center justify-between"><h3 className="text-xs font-semibold">独立图层</h3><span className="text-[10px]" style={{ color: muted }}>{state.layers.length} 层</span></div>
            <div className="space-y-1.5">
              {[...state.layers].reverse().map(layer => <button type="button" key={layer.id} className="flex w-full items-center gap-2 rounded-md border px-2 py-2 text-left" style={{ borderColor: layer.id === selectedId ? "#3b82f6" : border, background: layer.id === selectedId ? (isDark ? "#172554" : "#eff6ff") : "transparent" }} onClick={() => setSelectedId(layer.id)}><GripVertical size={13} style={{ color: muted }} /><span className="min-w-0 flex-1 truncate text-xs" onDoubleClick={event => { event.stopPropagation(); setRenameId(layer.id); setRenameValue(layer.name); }}>{layer.name}</span><span onClick={event => { event.stopPropagation(); setState(current => ({ ...current, layers: current.layers.map(item => item.id === layer.id ? { ...item, visible: !item.visible } : item) })); }}>{layer.visible ? <Eye size={13} /> : <EyeOff size={13} />}</span><span onClick={event => { event.stopPropagation(); setState(current => ({ ...current, layers: current.layers.map(item => item.id === layer.id ? { ...item, locked: !item.locked } : item) })); }}>{layer.locked ? <Lock size={13} /> : <Unlock size={13} />}</span></button>)}
            </div>
            {renameId && <form className="mt-3 flex gap-2" onSubmit={event => { event.preventDefault(); const name = renameValue.trim(); if (!name) return; setState(current => ({ ...current, layers: current.layers.map(item => item.id === renameId ? { ...item, name } : item) })); setRenameId(null); }}><input autoFocus className="min-w-0 flex-1 rounded border bg-transparent px-2 py-1 text-xs" value={renameValue} onChange={event => setRenameValue(event.target.value)} onKeyDown={event => { if (event.key === "Escape") setRenameId(null); }} /><button type="submit" className="rounded border px-2 py-1 text-xs" style={{ borderColor: border }}>确定</button></form>}
            {selected && <div className="mt-5 space-y-3"><div className="flex items-center justify-between"><h3 className="text-xs font-semibold">图层调色与位置</h3><button type="button" title="重置当前图层调色" onClick={() => { if (canEditSelected) patchSelected({ brightness: 100, contrast: 100, saturation: 100, hue: 0, tintOpacity: 0 }); }} disabled={!canEditSelected}><RotateCcw size={14} /></button></div>{([['brightness', '亮度', 0, 200], ['contrast', '对比度', 0, 200], ['saturation', '饱和度', 0, 200], ['hue', '色相', -180, 180]] as const).map(([key, label, min, max]) => <label key={key} className="block text-[11px]">{label} <span style={{ color: muted }}>{selected[key]}{key === 'hue' ? '°' : '%'}</span><input className="mt-1 w-full" type="range" min={min} max={max} value={selected[key]} disabled={selected.locked} onChange={event => patchSelected({ [key]: Number(event.target.value) })} /></label>)}<div className="grid grid-cols-2 gap-2"><label className="text-[11px]">横向偏移<input className="mt-1 w-full rounded border bg-transparent px-2 py-1" type="number" value={selected.x} disabled={selected.locked} onChange={event => patchSelected({ x: Number(event.target.value) || 0 })} /></label><label className="text-[11px]">纵向偏移<input className="mt-1 w-full rounded border bg-transparent px-2 py-1" type="number" value={selected.y} disabled={selected.locked} onChange={event => patchSelected({ y: Number(event.target.value) || 0 })} /></label></div><label className="block text-[11px]">叠加色<input className="ml-2 h-6 w-8 align-middle" type="color" value={selected.tint} disabled={selected.locked} onChange={event => patchSelected({ tint: event.target.value })} /><input className="mt-1 w-full" type="range" min="0" max="1" step=".01" value={selected.tintOpacity} disabled={selected.locked} onChange={event => patchSelected({ tintOpacity: Number(event.target.value) })} /></label><div className="flex gap-2"><button type="button" className="flex-1 rounded border px-2 py-1.5 text-[11px]" style={{ borderColor: border }} onClick={() => reorderLayer(1)} disabled={!canEditSelected}>上移</button><button type="button" className="flex-1 rounded border px-2 py-1.5 text-[11px]" style={{ borderColor: border }} onClick={() => reorderLayer(-1)} disabled={!canEditSelected}>下移</button><button type="button" className="rounded border px-2" style={{ borderColor: border }} onClick={() => { if (selected.id === 'original') return; setState(current => ({ ...current, layers: current.layers.filter(layer => layer.id !== selected.id) })); setSelectedId('original'); }}><Trash2 size={14} /></button></div></div>}
          </aside>
        </div>
        <footer className="flex items-center justify-between border-t px-5 py-3" style={{ borderColor: border }}><span className="text-[11px]" style={{ color: muted }}>导出 SVG 为内嵌位图分层，不是矢量或原生模型分层</span><div className="flex gap-2"><button type="button" className="rounded-md border px-3 py-2 text-xs" style={{ borderColor: border }} onClick={() => void renderWorkbenchPng(state, imageSize.width, imageSize.height).then(png => downloadDataUrl(png, `${title || "artx-image"}.png`))}><Download size={13} className="mr-1 inline" />导出 PNG</button><button type="button" className="rounded-md border px-3 py-2 text-xs" style={{ borderColor: border }} onClick={handleExportSvg}><Download size={13} className="mr-1 inline" />导出位图分层 SVG</button><button type="button" className="rounded-md border px-3 py-2 text-xs" style={{ borderColor: border }} onClick={() => void handleExportPsd()}><Download size={13} className="mr-1 inline" />导出可编辑 PSD</button><button type="button" className="rounded-md bg-blue-600 px-4 py-2 text-xs font-medium text-white" onClick={() => void handleSave()}>保存并回写画布</button></div></footer>
      </section>
    </div>,
    document.body,
  );
}
