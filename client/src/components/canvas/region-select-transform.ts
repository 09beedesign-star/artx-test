import {
  createLassoRegion,
  type RegionSelection,
  type RegionSelectPoint,
  type RegionSelectRect,
} from "./region-select-mask";

export type RegionSelectMatrix = {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
  is2D?: boolean;
};
export type RegionSelectFrame = {
  left: number;
  top: number;
  width: number;
  height: number;
};
export type RegionSelectTransformOptions = {
  /** host 内容盒的屏幕像素边界；仅支持祖先的正向、轴对齐缩放和平移。 */
  frame: RegionSelectFrame;
  /** host 未经画布 zoom 缩放的内容尺寸；省略时视为 1:1。 */
  frameSize?: { width: number; height: number };
  naturalWidth: number;
  naturalHeight: number;
  /** 与 InfiniteCanvas 的 imgCropStyle 一致，单位为百分比，不是归一化源图裁剪。 */
  crop?: { x: number; y: number; w: number; h: number };
  flipX?: boolean;
  rotation?: number;
  /** 优先使用当前 computed transform，可传 DOMMatrix；覆盖 flipX/rotation。 */
  cssTransform?: RegionSelectMatrix | string;
  /** 精确的 img 内容盒布局，坐标相对 host 内容盒；传入时覆盖 crop 布局。 */
  imageBox?: RegionSelectRect;
  /** img 内容盒中的像素；默认中心，与当前 CSS 默认值一致。 */
  transformOrigin?: RegionSelectPoint;
  objectFit?: "contain" | "cover" | "fill" | "none" | "scale-down";
  /** object-position 的比例，默认 50% 50%；支持盒内留白为负的 cover。 */
  objectPosition?: RegionSelectPoint;
};
export type RegionSelectTransform = {
  screenToSource(point: RegionSelectPoint): RegionSelectPoint | null;
  sourceToScreen(point: RegionSelectPoint): RegionSelectPoint | null;
  /** 屏幕像素多边形；任一顶点落在图外则整体拒绝，不静默丢点或钳制。 */
  screenPolygonToSource(points: readonly RegionSelectPoint[]): RegionSelection | null;
  /** 屏幕轴对齐矩形投影四角，始终返回 kind:lasso，避免旋转时误用源图包围盒。 */
  screenRectToSource(rect: RegionSelectRect): RegionSelection | null;
  /** 已提交的源图选区反投影为屏幕像素顶点；不可见顶点导致整体拒绝。 */
  sourceSelectionToScreen(selection: RegionSelection): RegionSelectPoint[] | null;
};

const EPSILON = 1e-9;
const identity: RegionSelectMatrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
const finitePoint = (point: RegionSelectPoint) =>
  Number.isFinite(point.x) && Number.isFinite(point.y);
const positive = (value: number) => Number.isFinite(value) && value > 0;
const inside = (point: RegionSelectPoint, width: number, height: number) =>
  point.x >= -EPSILON && point.y >= -EPSILON &&
  point.x <= width + EPSILON && point.y <= height + EPSILON;
const apply = (matrix: RegionSelectMatrix, point: RegionSelectPoint) => ({
  x: matrix.a * point.x + matrix.c * point.y + matrix.e,
  y: matrix.b * point.x + matrix.d * point.y + matrix.f,
});

function readMatrix(value: RegionSelectMatrix | string): RegionSelectMatrix | null {
  if (typeof value !== "string") {
    return value.is2D !== false &&
      [value.a, value.b, value.c, value.d, value.e, value.f].every(Number.isFinite)
      ? { a: value.a, b: value.b, c: value.c, d: value.d, e: value.e, f: value.f } : null;
  }
  if (value === "none") return { ...identity };
  const match = /^(matrix|matrix3d)\(([^)]+)\)$/.exec(value.trim());
  if (!match) return null;
  const values = match[2].split(",").map(part => Number(part.trim()));
  if (!values.every(Number.isFinite)) return null;
  if (match[1] === "matrix" && values.length === 6) {
    const [a, b, c, d, e, f] = values;
    return { a, b, c, d, e, f };
  }
  if (match[1] === "matrix3d" && values.length === 16 &&
    [2, 3, 6, 7, 8, 9, 11, 14].every(index => values[index] === 0) &&
    values[10] === 1 && values[15] === 1) {
    return { a: values[0], b: values[1], c: values[4], d: values[5], e: values[12], f: values[13] };
  }
  return null;
}

function invert(matrix: RegionSelectMatrix): RegionSelectMatrix | null {
  const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) return null;
  return {
    a: matrix.d / determinant, b: -matrix.b / determinant,
    c: -matrix.c / determinant, d: matrix.a / determinant,
    e: (matrix.c * matrix.f - matrix.d * matrix.e) / determinant,
    f: (matrix.b * matrix.e - matrix.a * matrix.f) / determinant,
  };
}

function rectPoints(rect: RegionSelectRect): RegionSelectPoint[] {
  return [
    { x: rect.x, y: rect.y },
    { x: rect.x + rect.w, y: rect.y },
    { x: rect.x + rect.w, y: rect.y + rect.h },
    { x: rect.x, y: rect.y + rect.h },
  ];
}

/** 纯几何实现；逆矩阵的语义与二维 DOMMatrix.inverse() 一致，无浏览器依赖。 */
export function createRegionSelectTransform(
  options: RegionSelectTransformOptions
): RegionSelectTransform | null {
  const { frame, naturalWidth, naturalHeight } = options;
  const size = options.frameSize ?? frame;
  if (![frame.width, frame.height, size.width, size.height, naturalWidth, naturalHeight].every(positive) ||
    ![frame.left, frame.top].every(Number.isFinite)) return null;
  const crop = options.crop ?? { x: 0, y: 0, w: 100, h: 100 };
  if (![crop.x, crop.y, crop.w, crop.h].every(Number.isFinite) ||
    crop.x < 0 || crop.y < 0 || crop.w <= 0 || crop.h <= 0 ||
    crop.x + crop.w > 100 + EPSILON || crop.y + crop.h > 100 + EPSILON) return null;
  const box = options.imageBox ?? {
    x: -size.width * crop.x / crop.w,
    y: -size.height * crop.y / crop.h,
    w: size.width * 100 / crop.w,
    h: size.height * 100 / crop.h,
  };
  if (![box.x, box.y].every(Number.isFinite) || ![box.w, box.h].every(positive)) return null;
  const angle = (options.rotation ?? 0) * Math.PI / 180;
  const flip = options.flipX ? -1 : 1;
  // CSS scaleX(flip) rotate(angle) = S × R：先旋转，再在屏幕水平方向翻转。
  const matrix = options.cssTransform === undefined
    ? { a: flip * Math.cos(angle), b: Math.sin(angle), c: -flip * Math.sin(angle), d: Math.cos(angle), e: 0, f: 0 }
    : readMatrix(options.cssTransform);
  if (!matrix || !Object.values(matrix).every(value => typeof value !== "number" || Number.isFinite(value))) return null;
  const inverse = invert(matrix);
  if (!inverse) return null;
  const origin = options.transformOrigin ?? { x: box.w / 2, y: box.h / 2 };
  const position = options.objectPosition ?? { x: 0.5, y: 0.5 };
  if (!finitePoint(origin) || !finitePoint(position)) return null;
  const fit = options.objectFit ?? "contain";
  const contain = Math.min(box.w / naturalWidth, box.h / naturalHeight);
  const scale = fit === "cover" ? Math.max(box.w / naturalWidth, box.h / naturalHeight)
    : fit === "none" ? 1 : fit === "scale-down" ? Math.min(1, contain) : contain;
  const contentW = fit === "fill" ? box.w : naturalWidth * scale;
  const contentH = fit === "fill" ? box.h : naturalHeight * scale;
  const contentX = (box.w - contentW) * position.x;
  const contentY = (box.h - contentH) * position.y;
  const zoomX = frame.width / size.width;
  const zoomY = frame.height / size.height;

  const toFrame = (local: RegionSelectPoint) => {
    const transformed = apply(matrix, { x: local.x - origin.x, y: local.y - origin.y });
    return { x: transformed.x + origin.x + box.x, y: transformed.y + origin.y + box.y };
  };
  const screenToSource = (point: RegionSelectPoint): RegionSelectPoint | null => {
    if (!finitePoint(point)) return null;
    const framePoint = { x: (point.x - frame.left) / zoomX, y: (point.y - frame.top) / zoomY };
    if (!inside(framePoint, size.width, size.height)) return null;
    const transformed = apply(inverse, { x: framePoint.x - box.x - origin.x, y: framePoint.y - box.y - origin.y });
    const local = { x: transformed.x + origin.x, y: transformed.y + origin.y };
    if (!inside(local, box.w, box.h)) return null;
    const source = { x: (local.x - contentX) / contentW, y: (local.y - contentY) / contentH };
    if (!inside(source, 1, 1)) return null;
    // 仅消除边界浮点误差；真实图外点已在上面拒绝。
    return { x: Math.max(0, Math.min(1, source.x)), y: Math.max(0, Math.min(1, source.y)) };
  };
  const sourceToScreen = (point: RegionSelectPoint): RegionSelectPoint | null => {
    if (!finitePoint(point) || !inside(point, 1, 1)) return null;
    const local = { x: contentX + point.x * contentW, y: contentY + point.y * contentH };
    if (!inside(local, box.w, box.h)) return null;
    const displayed = toFrame(local);
    if (!inside(displayed, size.width, size.height)) return null;
    return { x: frame.left + displayed.x * zoomX, y: frame.top + displayed.y * zoomY };
  };
  const screenPolygonToSource = (points: readonly RegionSelectPoint[]): RegionSelection | null => {
    const projected: RegionSelectPoint[] = [];
    for (const point of points) {
      const source = screenToSource(point);
      if (!source) return null;
      projected.push(source);
    }
    return createLassoRegion(projected);
  };
  return {
    screenToSource,
    sourceToScreen,
    screenPolygonToSource,
    screenRectToSource(rect) {
      if (![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite) || rect.w <= 0 || rect.h <= 0) return null;
      return screenPolygonToSource(rectPoints(rect));
    },
    sourceSelectionToScreen(selection) {
      const points = selection.kind === "lasso" ? selection.points : rectPoints(selection);
      const result: RegionSelectPoint[] = [];
      for (const point of points) {
        const screen = sourceToScreen(point);
        if (!screen) return null;
        result.push(screen);
      }
      return result;
    },
  };
}

/**
 * 当前 DOM 的适配器：捕获 CSS 动画中的 computed matrix、实际布局、object-fit 和 zoom。
 * host 是 img 的直接父容器，使用其 padding-box（排除边框）。
 * 不支持 3D/祖先旋转/clip-path/非零 img 边框内边距；装饰性圆角不参与几何。
 * 拒绝不支持的情况，不回退到屏幕比例。拖动开始时可捕获一次，期间冻结节点变换。
 */
export function createRegionSelectTransformFromImage(
  host: HTMLElement,
  image: HTMLImageElement
): RegionSelectTransform | null {
  if (image.parentElement !== host) return null;
  const view = image.ownerDocument.defaultView;
  if (!view) return null;
  const style = view.getComputedStyle(image);
  const hostStyle = view.getComputedStyle(host);
  if (style.clipPath !== "none" || hostStyle.clipPath !== "none") return null;
  if ([style.borderLeftWidth, style.borderRightWidth, style.borderTopWidth, style.borderBottomWidth,
    style.paddingLeft, style.paddingRight, style.paddingTop, style.paddingBottom].some(value => parseFloat(value) !== 0)) return null;
  for (let ancestor: HTMLElement | null = image.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const ancestorStyle = view.getComputedStyle(ancestor);
    const matrix = readMatrix(ancestorStyle.transform);
    if (!matrix || matrix.a <= 0 || matrix.d <= 0 || Math.abs(matrix.b) > EPSILON || Math.abs(matrix.c) > EPSILON ||
      (ancestorStyle.perspective && ancestorStyle.perspective !== "none") ||
      (ancestorStyle.rotate && ancestorStyle.rotate !== "none") ||
      (ancestorStyle.scale && ancestorStyle.scale !== "none")) return null;
  }
  if ((style.rotate && style.rotate !== "none") || (style.scale && style.scale !== "none") ||
    (style.translate && style.translate !== "none")) return null;
  const width = parseFloat(style.width), height = parseFloat(style.height);
  const borderLeft = parseFloat(hostStyle.borderLeftWidth), borderRight = parseFloat(hostStyle.borderRightWidth);
  const borderTop = parseFloat(hostStyle.borderTopWidth), borderBottom = parseFloat(hostStyle.borderBottomWidth);
  const horizontalPadding = parseFloat(hostStyle.paddingLeft) + parseFloat(hostStyle.paddingRight);
  const verticalPadding = parseFloat(hostStyle.paddingTop) + parseFloat(hostStyle.paddingBottom);
  // computed width 在 border-box/content-box 下意义不同，保留小数，不能使用取整的 clientWidth。
  const borderBoxWidth = parseFloat(hostStyle.width) + (hostStyle.boxSizing === "border-box" ? 0 : horizontalPadding + borderLeft + borderRight);
  const borderBoxHeight = parseFloat(hostStyle.height) + (hostStyle.boxSizing === "border-box" ? 0 : verticalPadding + borderTop + borderBottom);
  const hostWidth = borderBoxWidth - borderLeft - borderRight;
  const hostHeight = borderBoxHeight - borderTop - borderBottom;
  if (![width, height, hostWidth, hostHeight].every(positive)) return null;
  const hostBounds = host.getBoundingClientRect();
  const zoomX = hostBounds.width / borderBoxWidth, zoomY = hostBounds.height / borderBoxHeight;
  const bounds = {
    left: hostBounds.left + borderLeft * zoomX, top: hostBounds.top + borderTop * zoomY,
    width: hostWidth * zoomX, height: hostHeight * zoomY,
  };
  const imageBounds = image.getBoundingClientRect();
  const matrix = readMatrix(style.transform);
  if (!matrix) return null;
  const originParts = style.transformOrigin.split(/\s+/);
  if (originParts.length > 2 && parseFloat(originParts[2]) !== 0) return null;
  const origin = { x: parseFloat(originParts[0]), y: parseFloat(originParts[1]) };
  const positions = style.objectPosition.trim().split(/\s+/);
  if (positions.length !== 2 || !positions.every(value => /^-?\d+(?:\.\d+)?%$/.test(value))) return null;
  const fits = ["contain", "cover", "fill", "none", "scale-down"] as const;
  if (!fits.some(value => value === style.objectFit)) return null;
  const corners = rectPoints({ x: 0, y: 0, w: width, h: height }).map(point => {
    const transformed = apply(matrix, { x: point.x - origin.x, y: point.y - origin.y });
    return { x: transformed.x + origin.x, y: transformed.y + origin.y };
  });
  const box = {
    x: (imageBounds.left - bounds.left) / zoomX - Math.min(...corners.map(point => point.x)),
    y: (imageBounds.top - bounds.top) / zoomY - Math.min(...corners.map(point => point.y)),
    w: width, h: height,
  };
  return createRegionSelectTransform({
    frame: { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height },
    frameSize: { width: hostWidth, height: hostHeight },
    naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight,
    imageBox: box, cssTransform: matrix, transformOrigin: origin,
    objectFit: style.objectFit as typeof fits[number],
    objectPosition: { x: parseFloat(positions[0]) / 100, y: parseFloat(positions[1]) / 100 },
  });
}
