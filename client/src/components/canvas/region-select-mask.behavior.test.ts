import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright";
import {
  appendLassoPoint,
  buildRegionEditPromptPrefix,
  createLassoRegion,
  isUsableRegionSelection,
  regionSelectionSvgPoints,
  REGION_SELECT_MAX_LASSO_POINTS,
  type RegionSelection,
  type RegionSelectPoint,
} from "./region-select-mask";

type MaskApi = typeof import("./region-select-mask");
declare global {
  interface Window {
    regionMask: MaskApi;
  }
}

const concavePoints = [
  { x: 0.1, y: 0.1 },
  { x: 0.9, y: 0.1 },
  { x: 0.9, y: 0.35 },
  { x: 0.35, y: 0.35 },
  { x: 0.35, y: 0.9 },
  { x: 0.1, y: 0.9 },
];
const concave = createLassoRegion(concavePoints)!;
const triangle = createLassoRegion([
  { x: 0.1, y: 0.1 },
  { x: 0.9, y: 0.1 },
  { x: 0.1, y: 0.9 },
])!;

// 独立射线算法，用于检查所有外部像素，而不是复用被测蒙版实现。
function inside(point: RegionSelectPoint, points: RegionSelectPoint[]) {
  let result = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i],
      b = points[j];
    if (
      a.y > point.y !== b.y > point.y &&
      point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x
    )
      result = !result;
  }
  return result;
}

describe("套索纯几何行为", () => {
  it("兼容无 kind 的矩形，输出整图百分比坐标", () => {
    expect(isUsableRegionSelection({ x: 0.1, y: 0.2, w: 0.4, h: 0.5 })).toBe(
      true
    );
    expect(regionSelectionSvgPoints(concave).split(" ")[0]).toBe("10,10");
    expect(regionSelectionSvgPoints({ x: 0, y: 0, w: 1, h: 1 })).toBe(
      "0,0 100,0 100,100 0,100"
    );
    expect(
      regionSelectionSvgPoints({
        kind: "lasso",
        x: 0,
        y: 0,
        w: 1,
        h: 1,
        points: concavePoints.slice(0, 2),
      })
    ).toBe("10,10 90,10");
    expect(
      regionSelectionSvgPoints({
        kind: "lasso",
        x: 0,
        y: 0,
        w: 1,
        h: 1,
        points: [{ x: NaN, y: 0 }],
      })
    ).toBe("");
  });

  it.each([0.25, 0.5, 1, 2, 4])(
    "zoom=%s 归一化之后仍得到同一凹多边形",
    zoom => {
      let points: RegionSelectPoint[] = [];
      const width = 800 * zoom,
        height = 500 * zoom;
      for (const p of concavePoints) {
        const clientX = 120 + p.x * width,
          clientY = 60 + p.y * height;
        points = appendLassoPoint(
          points,
          { x: (clientX - 120) / width, y: (clientY - 60) / height },
          width,
          height
        );
      }
      const region = createLassoRegion(points)!;
      expect(region.kind).toBe("lasso");
      expect(region.x).toBeCloseTo(0.1);
      expect(region.w).toBeCloseTo(0.8);
      expect(region.h).toBeCloseTo(0.8);
      expect(region.points).toEqual(concavePoints);
    }
  );

  it("忽略重复点和重复闭合点，并复制输入防止提交后被手势修改", () => {
    const input = [...concavePoints, concavePoints[0], concavePoints[0]].map(
      p => ({ ...p })
    );
    const region = createLassoRegion(input)!;
    expect(region.points).toHaveLength(concavePoints.length);
    input[0].x = 0.8;
    expect(region.points![0].x).toBe(0.1);
  });

  it("拒绝 NaN、越界、退化、多余点和不匹配包围盒，交叉轨迹按 evenodd 接受", () => {
    for (const points of [
      [],
      [{ x: 0, y: 0 }],
      [
        { x: 0, y: 0 },
        { x: 0.5, y: 0.5 },
        { x: 1, y: 1 },
      ],
      [{ x: NaN, y: 0 }, ...concavePoints],
      [{ x: -0.1, y: 0 }, ...concavePoints],
      [{ x: 0, y: Infinity }, ...concavePoints],
      Array.from(
        { length: REGION_SELECT_MAX_LASSO_POINTS + 1 },
        (_, i) => concavePoints[i % concavePoints.length]
      ),
    ])
      expect(createLassoRegion(points)).toBeNull();
    expect(
      createLassoRegion([
        { x: 0.1, y: 0.1 },
        { x: 0.9, y: 0.9 },
        { x: 0.1, y: 0.9 },
        { x: 0.9, y: 0.1 },
      ])
    ).not.toBeNull();
    for (const region of [
      null,
      { x: NaN, y: 0, w: 1, h: 1 },
      { x: -0.1, y: 0, w: 0.3, h: 0.3 },
      { x: 0.9, y: 0, w: 0.3, h: 0.3 },
      { ...concave, x: 0 },
      { ...concave, kind: "unknown" },
    ])
      expect(isUsableRegionSelection(region as RegionSelection)).toBe(false);
  });

  it("轨迹去抖、越界夹取、拒绝无效尺寸且数万次追加有界", () => {
    const initial = [{ x: 0.1, y: 0.1 }];
    expect(appendLassoPoint(initial, { x: 0.101, y: 0.1 }, 100, 100)).toBe(
      initial
    );
    expect(appendLassoPoint(initial, { x: NaN, y: 0 }, 100, 100)).toBe(initial);
    expect(appendLassoPoint(initial, { x: 0, y: 0 }, 0, 100)).toBe(initial);
    expect(appendLassoPoint(initial, { x: -2, y: 3 }, 100, 100).at(-1)).toEqual(
      { x: 0, y: 1 }
    );
    let points: RegionSelectPoint[] = [];
    for (let i = 0; i < 20_000; i++) {
      const angle = i * 0.05;
      points = appendLassoPoint(
        points,
        { x: 0.5 + 0.4 * Math.cos(angle), y: 0.5 + 0.4 * Math.sin(angle) },
        1000,
        1000
      );
      expect(points.length).toBeLessThanOrEqual(REGION_SELECT_MAX_LASSO_POINTS);
    }
    expect(points[0]).toEqual({ x: 0.9, y: 0.5 });
    expect(createLassoRegion(points)).not.toBeNull();
  });

  it("提示词区分套索实际轮廓和定位包围盒，非法选区不生成提示词", () => {
    const prompt = buildRegionEditPromptPrefix(concave);
    expect(prompt).toContain("闭合轮廓内部");
    expect(prompt).toContain("仅为定位包围盒，不是编辑区域");
    expect(prompt).toContain("10,10 90,10");
    expect(
      buildRegionEditPromptPrefix({ x: 0, y: 0, w: 0.5, h: 0.5 })
    ).toContain("框选的矩形区域");
    expect(() =>
      buildRegionEditPromptPrefix({ x: 0, y: 0, w: 0, h: 0 })
    ).toThrow();
  });
});

describe("真实 Chromium Canvas 像素行为", () => {
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    const bundle = await build({
      entryPoints: [
        new URL("./region-select-mask.ts", import.meta.url).pathname,
      ],
      bundle: true,
      write: false,
      platform: "browser",
      format: "iife",
      globalName: "regionMask",
    });
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
  }, 30_000);
  afterAll(async () => {
    await browser?.close();
  });

  async function render(
    region: RegionSelection,
    mode: "mask" | "thumbnail",
    size = 200,
    maxEdge = 96
  ) {
    return page.evaluate(
      async ({ region, mode, size, maxEdge }) => {
        const source = document.createElement("canvas");
        source.width = source.height = size;
        source.getContext("2d")!.fillStyle = "rgb(240,60,20)";
        source.getContext("2d")!.fillRect(0, 0, size, size);
        const src =
          mode === "mask"
            ? (
                await window.regionMask.createRegionSelectMask(
                  source.toDataURL(),
                  region
                )
              ).maskSrc
            : await window.regionMask.cropRegionThumbnail(
                source.toDataURL(),
                region,
                maxEdge
              );
        const image = new Image();
        image.src = src;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d")!;
        ctx.drawImage(image, 0, 0);
        return {
          width: image.width,
          height: image.height,
          data: Array.from(
            ctx.getImageData(0, 0, image.width, image.height).data
          ),
        };
      },
      { region, mode, size, maxEdge }
    );
  }

  it("凹轮廓外所有像素 alpha=255，中心透明，内部羽化有梯度", async () => {
    const result = await render(concave, "mask");
    const alpha = (x: number, y: number) =>
      result.data[(y * result.width + x) * 4 + 3];
    expect(alpha(40, 40)).toBe(0);
    expect(alpha(100, 100)).toBe(255);
    expect(alpha(20, 40)).toBeGreaterThan(alpha(23, 40));
    expect(alpha(23, 40)).toBeGreaterThan(alpha(27, 40));
    expect(alpha(20, 40)).toBeLessThan(255);
    for (let y = 0; y < result.height; y++) {
      for (let x = 0; x < result.width; x++) {
        if (
          !inside(
            { x: (x + 0.5) / result.width, y: (y + 0.5) / result.height },
            concavePoints
          )
        ) {
          expect(alpha(x, y), `外部像素 ${x},${y}`).toBe(255);
        }
      }
    }
  });

  it("斜线与自交轨迹不会把羽化泄漏到轮廓外或交叉空区", async () => {
    const bow = createLassoRegion([
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.9 },
      { x: 0.1, y: 0.9 },
      { x: 0.9, y: 0.1 },
    ])!;
    for (const region of [triangle, bow]) {
      const result = await render(region, "mask", 150);
      let transparent = 0,
        feathered = 0;
      for (let y = 0; y < result.height; y++) {
        for (let x = 0; x < result.width; x++) {
          const alpha = result.data[(y * result.width + x) * 4 + 3];
          if (
            !inside(
              { x: (x + 0.5) / result.width, y: (y + 0.5) / result.height },
              region.points!
            )
          )
            expect(alpha).toBe(255);
          if (alpha === 0) transparent++;
          if (alpha > 0 && alpha < 255) feathered++;
        }
      }
      expect(transparent).toBeGreaterThan(200);
      expect(feathered).toBeGreaterThan(100);
    }
  });

  it("闭合环内部空洞按 evenodd 保留，不以包围盒涂抹", async () => {
    const region = createLassoRegion([
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.1 },
      { x: 0.9, y: 0.9 },
      { x: 0.1, y: 0.9 },
      { x: 0.1, y: 0.1 },
      { x: 0.35, y: 0.35 },
      { x: 0.65, y: 0.35 },
      { x: 0.65, y: 0.65 },
      { x: 0.35, y: 0.65 },
      { x: 0.35, y: 0.35 },
      { x: 0.1, y: 0.1 },
    ])!;
    const result = await render(region, "mask");
    expect(result.data[(100 * 200 + 100) * 4 + 3]).toBe(255);
    expect(result.data[(40 * 200 + 100) * 4 + 3]).toBe(0);
  });

  it("小套索仍有全透明编辑核心", async () => {
    const region = createLassoRegion([
      { x: 0.1, y: 0.1 },
      { x: 0.13, y: 0.1 },
      { x: 0.13, y: 0.13 },
      { x: 0.1, y: 0.13 },
    ])!;
    const result = await render(region, "mask", 100);
    expect(result.data[(11 * 100 + 11) * 4 + 3]).toBe(0);
  });

  it("矩形兼容：尺寸不变、外部保留、中心编辑且边缘羽化", async () => {
    const result = await render({ x: 0.2, y: 0.2, w: 0.6, h: 0.6 }, "mask");
    expect(result.width).toBe(200);
    const alpha = (x: number, y: number) => result.data[(y * 200 + x) * 4 + 3];
    expect(alpha(100, 100)).toBe(0);
    expect(alpha(39, 100)).toBe(255);
    expect(alpha(40, 100)).toBeGreaterThan(0);
    expect(alpha(40, 100)).toBeLessThan(255);
  });

  it("缩略图裁剪多边形而不是包围盒，保留源图像素颜色", async () => {
    const result = await render(triangle, "thumbnail");
    expect(result.width).toBe(96);
    expect(result.height).toBe(96);
    expect(
      result.data.slice((10 * 96 + 10) * 4, (10 * 96 + 10) * 4 + 4)
    ).toEqual([240, 60, 20, 255]);
    expect(result.data[(85 * 96 + 85) * 4 + 3]).toBe(0);
    const crop = await render(concave, "thumbnail");
    expect(crop.data[(75 * 96 + 75) * 4 + 3]).toBe(0);
  });

  it("贴边小数选区分别 round 两端，所有 drawImage 源坐标位于图内", async () => {
    const result = await page.evaluate(async () => {
      const source = document.createElement("canvas");
      source.width = source.height = 101;
      const original = CanvasRenderingContext2D.prototype.drawImage;
      const calls: number[][] = [];
      CanvasRenderingContext2D.prototype.drawImage = function (
        ...args: unknown[]
      ) {
        if (args.length === 9) calls.push(args.slice(1, 5) as number[]);
        return Reflect.apply(original, this, args);
      } as typeof original;
      try {
        await window.regionMask.cropRegionThumbnail(source.toDataURL(), {
          x: 0.475,
          y: 0.475,
          w: 0.525,
          h: 0.525,
        });
        return calls;
      } finally {
        CanvasRenderingContext2D.prototype.drawImage = original;
      }
    });
    expect(result).toEqual([[48, 48, 53, 53]]);
  });

  it("非法选区、绘图与序列化异常都 reject，不挂起或静默退回整图", async () => {
    const result = await page.evaluate(async () => {
      const source = document.createElement("canvas");
      source.width = source.height = 100;
      const src = source.toDataURL();
      const region = { x: 0.1, y: 0.1, w: 0.5, h: 0.5 };
      async function rejects(action: () => Promise<unknown>) {
        return Promise.race([
          action().then(
            () => "resolved",
            () => "rejected"
          ),
          new Promise<string>(resolve =>
            setTimeout(() => resolve("hung"), 1000)
          ),
        ]);
      }
      const results = [];
      results.push(
        await rejects(() =>
          window.regionMask.createRegionSelectMask(src, { ...region, x: NaN })
        )
      );
      results.push(
        await rejects(() =>
          window.regionMask.cropRegionThumbnail(src, region, Infinity)
        )
      );
      results.push(
        await rejects(() =>
          window.regionMask.createRegionSelectMask(
            "data:image/png;base64,invalid",
            region
          )
        )
      );
      const tiny = document.createElement("canvas");
      tiny.width = tiny.height = 1;
      results.push(
        await rejects(() =>
          window.regionMask.createRegionSelectMask(tiny.toDataURL(), region)
        )
      );
      results.push(
        await rejects(() =>
          window.regionMask.createRegionSelectMask(
            tiny.toDataURL(),
            window.regionMask.createLassoRegion([
              { x: 0.1, y: 0.1 },
              { x: 0.9, y: 0.1 },
              { x: 0.1, y: 0.9 },
            ])!
          )
        )
      );
      const originalDataUrl = HTMLCanvasElement.prototype.toDataURL;
      HTMLCanvasElement.prototype.toDataURL = () => {
        throw new Error("序列化失败");
      };
      try {
        results.push(
          await rejects(() =>
            window.regionMask.createRegionSelectMask(src, region)
          )
        );
        results.push(
          await rejects(() =>
            window.regionMask.cropRegionThumbnail(src, region)
          )
        );
      } finally {
        HTMLCanvasElement.prototype.toDataURL = originalDataUrl;
      }
      const originalDraw = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = () => {
        throw new Error("绘图失败");
      };
      try {
        results.push(
          await rejects(() =>
            window.regionMask.cropRegionThumbnail(src, region)
          )
        );
      } finally {
        CanvasRenderingContext2D.prototype.drawImage = originalDraw;
      }
      return results;
    });
    expect(result).toEqual(Array(8).fill("rejected"));
  });
});
