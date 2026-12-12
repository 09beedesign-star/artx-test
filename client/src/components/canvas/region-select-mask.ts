/** 局部编辑的选区几何、缩略图与蒙版共用同一份归一化坐标。 */
export const REGION_SELECT_COMMIT_EVENT = "asset-region-select-commit";
export const REGION_SELECT_MODE_EVENT = "asset-region-select-mode";
export const REGION_SELECT_MIN_RATIO = 0.02;
export const REGION_SELECT_FEATHER_RATIO = 0.04;
export const REGION_SELECT_FEATHER_MIN_PX = 8;
export const REGION_SELECT_FEATHER_MAX_PX = 96;
export const REGION_SELECT_MAX_LASSO_POINTS = 512;

export type RegionSelectRect = {
  x: number;
  y: number;
  w: number;
  h: number;
};
export type RegionSelectPoint = { x: number; y: number };
export type RegionSelectTool = "rect" | "lasso";
export type RegionSelection = RegionSelectRect &
  (
    | { kind?: "rect"; points?: never }
    | { kind: "lasso"; points: RegionSelectPoint[] }
  );

const validPoint = (point: RegionSelectPoint) =>
  !!point &&
  Number.isFinite(point.x) &&
  Number.isFinite(point.y) &&
  point.x >= 0 &&
  point.x <= 1 &&
  point.y >= 0 &&
  point.y <= 1;

/** 屏幕像素去抖；到达上限后均匀抽稀旧轨迹，不丢失后续轨迹或改变首点。 */
export function appendLassoPoint(
  points: RegionSelectPoint[],
  point: RegionSelectPoint,
  width: number,
  height: number
): RegionSelectPoint[] {
  if (
    !point ||
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return points;
  }
  const next = {
    x: Math.max(0, Math.min(1, point.x)),
    y: Math.max(0, Math.min(1, point.y)),
  };
  const last = points[points.length - 1];
  if (
    last &&
    Math.hypot((next.x - last.x) * width, (next.y - last.y) * height) < 2
  ) {
    return points;
  }
  if (points.length >= REGION_SELECT_MAX_LASSO_POINTS) {
    const stride = Math.ceil(
      points.length / (REGION_SELECT_MAX_LASSO_POINTS / 2)
    );
    const sampled: RegionSelectPoint[] = [];
    for (let index = 0; index < points.length; index += stride)
      sampled.push(points[index]);
    return [...sampled, next];
  }
  return [...points, next];
}

function polygonBounds(points: RegionSelectPoint[]): RegionSelectRect {
  let x = 1,
    y = 1,
    right = 0,
    bottom = 0;
  for (const point of points) {
    x = Math.min(x, point.x);
    y = Math.min(y, point.y);
    right = Math.max(right, point.x);
    bottom = Math.max(bottom, point.y);
  }
  return { x, y, w: right - x, h: bottom - y };
}

/** 按奇偶规则测量面积，也支持有交叉、代数面积相互抵消的轨迹。 */
function polygonHasArea(points: RegionSelectPoint[], bounds: RegionSelectRect) {
  let area = 0;
  const rows = 128;
  const step = bounds.h / rows;
  for (let row = 0; row < rows; row++) {
    const y = bounds.y + (row + 0.5) * step;
    const crossings: number[] = [];
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const a = points[j],
        b = points[i];
      if (a.y > y !== b.y > y) {
        crossings.push(a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y));
      }
    }
    crossings.sort((a, b) => a - b);
    for (let i = 0; i + 1 < crossings.length; i += 2) {
      area += (crossings[i + 1] - crossings[i]) * step;
    }
  }
  return area >= REGION_SELECT_MIN_RATIO ** 2 / 2;
}

export function createLassoRegion(
  points: RegionSelectPoint[]
): RegionSelection | null {
  if (
    !Array.isArray(points) ||
    points.length < 3 ||
    points.length > REGION_SELECT_MAX_LASSO_POINTS ||
    !points.every(validPoint)
  )
    return null;
  const cleaned = points
    .filter(
      (point, index) =>
        index === 0 ||
        point.x !== points[index - 1].x ||
        point.y !== points[index - 1].y
    )
    .map(point => ({ ...point }));
  if (
    cleaned.length > 1 &&
    cleaned[0].x === cleaned[cleaned.length - 1].x &&
    cleaned[0].y === cleaned[cleaned.length - 1].y
  )
    cleaned.pop();
  if (cleaned.length < 3) return null;
  const bounds = polygonBounds(cleaned);
  if (!isUsableRegionSelectRect(bounds) || !polygonHasArea(cleaned, bounds))
    return null;
  return { ...bounds, kind: "lasso", points: cleaned };
}

export function isUsableRegionSelectRect(
  region: RegionSelectRect | null | undefined
) {
  if (!region) return false;
  return (
    [region.x, region.y, region.w, region.h].every(Number.isFinite) &&
    region.x >= 0 &&
    region.y >= 0 &&
    region.w >= REGION_SELECT_MIN_RATIO &&
    region.h >= REGION_SELECT_MIN_RATIO &&
    region.x + region.w <= 1 + 1e-10 &&
    region.y + region.h <= 1 + 1e-10
  );
}

export function isUsableRegionSelection(
  region: RegionSelection | null | undefined
): boolean {
  if (!isUsableRegionSelectRect(region) || !region) return false;
  if (region.kind === undefined || region.kind === "rect")
    return region.points === undefined;
  if (region.kind !== "lasso") return false;
  const canonical = createLassoRegion(region.points);
  return (
    !!canonical &&
    ["x", "y", "w", "h"].every(
      key =>
        Math.abs(
          region[key as keyof RegionSelectRect] -
            canonical[key as keyof RegionSelectRect]
        ) < 1e-8
    )
  );
}

/** SVG viewBox="0 0 100 100" 使用的整图百分比坐标，不是包围盒坐标。 */
export function regionSelectionSvgPoints(region: RegionSelection): string {
  // 实时轨迹尚未闭合、没有有效包围盒时仍要可见；提交入口另做完整校验。
  if (
    !region ||
    (region.kind === "lasso"
      ? !Array.isArray(region.points) ||
        region.points.length > REGION_SELECT_MAX_LASSO_POINTS ||
        !region.points.every(validPoint)
      : !isUsableRegionSelection(region))
  )
    return "";
  const points =
    region.kind === "lasso"
      ? region.points
      : [
          { x: region.x, y: region.y },
          { x: region.x + region.w, y: region.y },
          { x: region.x + region.w, y: region.y + region.h },
          { x: region.x, y: region.y + region.h },
        ];
  return points
    .map(
      point =>
        `${Math.max(0, Math.min(100, point.x * 100))},${Math.max(0, Math.min(100, point.y * 100))}`
    )
    .join(" ");
}

export function resolveRegionFeatherPx(
  imageWidth: number,
  imageHeight: number,
  region: RegionSelectRect
) {
  const shortEdge = Math.max(1, Math.min(imageWidth, imageHeight));
  const base = shortEdge * REGION_SELECT_FEATHER_RATIO;
  const regionShortEdge = Math.max(
    1,
    Math.min(region.w * imageWidth, region.h * imageHeight)
  );
  return Math.round(
    Math.max(
      REGION_SELECT_FEATHER_MIN_PX,
      Math.min(REGION_SELECT_FEATHER_MAX_PX, base, regionShortEdge / 3)
    )
  );
}

function selectionPath(
  ctx: CanvasRenderingContext2D,
  region: RegionSelection,
  width: number,
  height: number
) {
  ctx.beginPath();
  if (region.kind === "lasso") {
    region.points.forEach((point, index) => {
      if (index === 0) ctx.moveTo(point.x * width, point.y * height);
      else ctx.lineTo(point.x * width, point.y * height);
    });
    ctx.closePath();
  } else
    ctx.rect(
      region.x * width,
      region.y * height,
      region.w * width,
      region.h * height
    );
}

function readImage(imageSrc: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("无法读取待框选的图片"));
    image.src = imageSrc;
  });
}

function imageDimensions(image: HTMLImageElement) {
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width * height > 32_000_000
  )
    throw new Error("图片尺寸无效或过大，无法创建局部选区");
  return { width, height };
}

/**
 * 蒙版 alpha=255 保留、alpha=0 编辑。套索以 evenodd 栅格化后计算内部距离，
 * 羽化只消费轮廓内部像素；凹口、空洞与外部像素始终完全不透明。
 */
export async function createRegionSelectMask(
  imageSrc: string,
  region: RegionSelection
): Promise<{ maskSrc: string; width: number; height: number }> {
  if (!isUsableRegionSelection(region))
    throw new Error("局部选区无效，请重新选择");
  const image = await readImage(imageSrc);
  const { width, height } = imageDimensions(image);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建局部框选蒙版");
  const feather = resolveRegionFeatherPx(width, height, region);
  if (region.kind !== "lasso") {
    ctx.fillStyle = "rgba(0,0,0,1)";
    ctx.fillRect(0, 0, width, height);
    const rectX = region.x * width,
      rectY = region.y * height;
    const rectW = region.w * width,
      rectH = region.h * height;
    const inset = feather / 2;
    ctx.save();
    // 仅允许完整落在矩形内的像素被编辑，避免模糊扩散到矩形外。
    ctx.beginPath();
    ctx.rect(
      Math.ceil(rectX),
      Math.ceil(rectY),
      Math.max(0, Math.floor(rectX + rectW) - Math.ceil(rectX)),
      Math.max(0, Math.floor(rectY + rectH) - Math.ceil(rectY))
    );
    ctx.clip();
    ctx.globalCompositeOperation = "destination-out";
    ctx.filter = `blur(${feather / 2}px)`;
    ctx.fillStyle = "rgba(0,0,0,1)";
    ctx.fillRect(
      rectX + inset,
      rectY + inset,
      Math.max(1, rectW - inset * 2),
      Math.max(1, rectH - inset * 2)
    );
    ctx.restore();
  } else {
    selectionPath(ctx, region, width, height);
    ctx.fillStyle = "black";
    ctx.fill("evenodd");
    const pixels = ctx.getImageData(0, 0, width, height);
    const left = Math.max(0, Math.floor(region.x * width) - 1);
    const top = Math.max(0, Math.floor(region.y * height) - 1);
    const right = Math.min(width, Math.ceil((region.x + region.w) * width) + 1);
    const bottom = Math.min(
      height,
      Math.ceil((region.y + region.h) * height) + 1
    );
    const stride = right - left + 2,
      rows = bottom - top + 2;
    const distance = new Float32Array(stride * rows);
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) {
        if (pixels.data[(y * width + x) * 4 + 3] === 255) {
          distance[(y - top + 1) * stride + x - left + 1] = Infinity;
        }
      }
    }
    // 双向八邻域距离变换；有界 O(像素数)，不随顶点数乘法增长。
    const diagonal = Math.SQRT2;
    for (let y = 1; y < rows - 1; y++) {
      for (let x = 1; x < stride - 1; x++) {
        const i = y * stride + x;
        if (distance[i])
          distance[i] = Math.min(
            distance[i],
            distance[i - 1] + 1,
            distance[i - stride] + 1,
            distance[i - stride - 1] + diagonal,
            distance[i - stride + 1] + diagonal
          );
      }
    }
    let maxDistance = 0;
    for (let y = rows - 2; y >= 1; y--) {
      for (let x = stride - 2; x >= 1; x--) {
        const i = y * stride + x;
        if (distance[i])
          distance[i] = Math.min(
            distance[i],
            distance[i + 1] + 1,
            distance[i + stride] + 1,
            distance[i + stride - 1] + diagonal,
            distance[i + stride + 1] + diagonal
          );
        maxDistance = Math.max(maxDistance, distance[i]);
      }
    }
    if (!maxDistance) throw new Error("套索选区没有可编辑像素，请扩大选区");
    const innerFeather = Math.min(feather, (maxDistance - 0.5) * 0.75);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const d =
          x >= left && x < right && y >= top && y < bottom
            ? distance[(y - top + 1) * stride + x - left + 1]
            : 0;
        const t = Math.min(1, Math.max(0, d - 0.5) / innerFeather);
        pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = 0;
        pixels.data[i + 3] = Math.round(255 * (1 - t * t * (3 - 2 * t)));
      }
    }
    ctx.putImageData(pixels, 0, 0);
  }
  const output = ctx.getImageData(0, 0, width, height).data;
  let hasEditablePixel = false;
  for (let i = 3; i < output.length; i += 4) {
    if (output[i] < 250) {
      hasEditablePixel = true;
      break;
    }
  }
  if (!hasEditablePixel) throw new Error("选区没有可编辑像素，请扩大选区");
  return { maskSrc: canvas.toDataURL("image/png"), width, height };
}

/** 先分别 round 两端再求尺寸，确保源图裁剪绝不越界。 */
export async function cropRegionThumbnail(
  imageSrc: string,
  region: RegionSelection,
  maxEdge = 96
): Promise<string> {
  if (!isUsableRegionSelection(region))
    throw new Error("局部选区无效，请重新选择");
  if (!Number.isFinite(maxEdge) || maxEdge <= 0 || maxEdge > 4096)
    throw new Error("缩略图尺寸无效");
  const image = await readImage(imageSrc);
  const { width, height } = imageDimensions(image);
  const sx = Math.max(0, Math.min(width - 1, Math.round(region.x * width)));
  const sy = Math.max(0, Math.min(height - 1, Math.round(region.y * height)));
  const ex = Math.max(
    sx + 1,
    Math.min(width, Math.round((region.x + region.w) * width))
  );
  const ey = Math.max(
    sy + 1,
    Math.min(height, Math.round((region.y + region.h) * height))
  );
  const sw = ex - sx,
    sh = ey - sy;
  const scale = Math.min(1, maxEdge / Math.max(sw, sh));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(sw * scale));
  canvas.height = Math.max(1, Math.round(sh * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法裁剪局部缩略图");
  if (region.kind === "lasso") {
    ctx.save();
    ctx.scale(canvas.width / sw, canvas.height / sh);
    ctx.translate(-sx, -sy);
    selectionPath(ctx, region, width, height);
    ctx.restore();
    ctx.clip("evenodd");
  }
  ctx.drawImage(image, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png");
}

export function buildRegionEditPromptPrefix(region: RegionSelection) {
  if (!isUsableRegionSelection(region))
    throw new Error("局部选区无效，请重新选择");
  const centerX = (region.x + region.w / 2) * 100;
  const centerY = (region.y + region.h / 2) * 100;
  const lasso = region.kind === "lasso";
  return [
    "你正在执行图片的局部编辑，不是重新生成一张新图。",
    lasso
      ? "必须把原图作为唯一基础画布，只在用户套索的闭合轮廓内部做修改，按照奇偶规则处理交叉与空洞。"
      : "必须把原图作为唯一基础画布，只在用户框选的矩形区域内做修改。",
    `框选区域：左上角 x=${(region.x * 100).toFixed(1)}%、y=${(region.y * 100).toFixed(1)}%，` +
      `宽 ${(region.w * 100).toFixed(1)}%、高 ${(region.h * 100).toFixed(1)}%，` +
      `中心点 x=${centerX.toFixed(1)}%、y=${centerY.toFixed(1)}%。`,
    ...(lasso
      ? [
          `上述矩形仅为定位包围盒，不是编辑区域。套索闭合轮廓顶点（整图百分比 x,y）：${regionSelectionSvgPoints(region)}。包围盒内但轮廓外的内容同样禁止修改。`,
        ]
      : []),
    "框选区域之外的所有内容——人物、文字、构图、背景、镜头、比例、光影、颜色、风格——必须逐像素保持不变。",
    "修改区域的边缘必须与周围原图自然衔接：光照方向、色温、噪点颗粒、材质纹理、透视关系都要延续周围像素，",
    "不允许出现可见的矩形边框、拼接缝、色块边界、明暗突变或任何割裂感，让人看不出这里被单独修改过。",
    "输出完整的新图，但视觉上应像原图只在这一小块发生了自然的变化。",
  ].join("\n");
}
