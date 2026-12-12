import { describe, expect, it } from "vitest";
import { build } from "esbuild";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import {
  createRegionSelectTransform,
  type RegionSelectTransformOptions,
} from "./region-select-transform";

const defaults: RegionSelectTransformOptions = {
  frame: { left: 100, top: 50, width: 400, height: 200 },
  naturalWidth: 800,
  naturalHeight: 400,
};
const make = (overrides: Partial<RegionSelectTransformOptions> = {}) => {
  const result = createRegionSelectTransform({ ...defaults, ...overrides });
  expect(result).not.toBeNull();
  return result!;
};
const pointClose = (actual: { x: number; y: number } | null, x: number, y: number) => {
  expect(actual).not.toBeNull();
  expect(actual!.x).toBeCloseTo(x, 9);
  expect(actual!.y).toBeCloseTo(y, 9);
};

describe("选区屏幕与源图变换", () => {
  it("普通非方图保留归一化与屏幕像素双向关系", () => {
    const transform = make();
    pointClose(transform.screenToSource({ x: 200, y: 100 }), 0.25, 0.25);
    pointClose(transform.sourceToScreen({ x: 0.25, y: 0.25 }), 200, 100);
    expect(transform.screenToSource({ x: 99, y: 100 })).toBeNull();
    expect(transform.sourceToScreen({ x: 1.01, y: 0.5 })).toBeNull();
  });

  it("水平镜像不把左侧映射回源图左侧", () => {
    const transform = make({ flipX: true });
    pointClose(transform.screenToSource({ x: 200, y: 100 }), 0.75, 0.25);
    pointClose(transform.sourceToScreen({ x: 0.75, y: 0.25 }), 200, 100);
  });

  it("90 度旋转的非方图正确映射并拒绝旋转后空白", () => {
    const transform = make({ rotation: 90 });
    pointClose(transform.screenToSource({ x: 350, y: 100 }), 0.375, 0.25);
    pointClose(transform.sourceToScreen({ x: 0.375, y: 0.25 }), 350, 100);
    expect(transform.screenToSource({ x: 110, y: 150 })).toBeNull();
    expect(transform.sourceToScreen({ x: 0, y: 0 })).toBeNull();
  });

  it("45 度矩形必须投影为菱形，而不是源图包围盒矩形", () => {
    const transform = make({ frame: { left: 0, top: 0, width: 200, height: 200 }, naturalWidth: 200, naturalHeight: 200, rotation: 45 });
    const result = transform.screenRectToSource({ x: 80, y: 80, w: 40, h: 40 });
    expect(result?.kind).toBe("lasso");
    if (result?.kind !== "lasso") throw new Error("必须保留四角多边形");
    const delta = Math.SQRT2 / 10;
    const expected = [[0.5 - delta, 0.5], [0.5, 0.5 - delta], [0.5 + delta, 0.5], [0.5, 0.5 + delta]];
    result.points.forEach((point, index) => pointClose(point, expected[index][0], expected[index][1]));
    const preview = transform.sourceSelectionToScreen(result)!;
    [[80, 80], [120, 80], [120, 120], [80, 120]].forEach(([x, y], index) => pointClose(preview[index], x, y));
    expect(result.w * result.h).toBeCloseTo(0.08);
  });

  it("CSS scaleX rotate 的组合顺序是先旋转后翻转", () => {
    const transform = make({ rotation: 90, flipX: true });
    pointClose(transform.sourceToScreen({ x: 0.375, y: 0.25 }), 250, 100);
    pointClose(transform.screenToSource({ x: 250, y: 100 }), 0.375, 0.25);
  });

  it("crop 按 img 百分比布局计算，而不是无条件按源图比例裁剪", () => {
    const transform = make({
      frame: { left: 100, top: 50, width: 200, height: 100 },
      crop: { x: 25, y: 25, w: 50, h: 50 },
    });
    pointClose(transform.screenToSource({ x: 100, y: 50 }), 0.25, 0.25);
    pointClose(transform.screenToSource({ x: 300, y: 150 }), 0.75, 0.75);
    expect(transform.sourceToScreen({ x: 0.1, y: 0.5 })).toBeNull();
    const letterboxCrop = make({
      frame: { left: 0, top: 0, width: 200, height: 200 },
      crop: { x: 25, y: 0, w: 50, h: 100 },
    });
    pointClose(letterboxCrop.screenToSource({ x: 0, y: 0 }), 0.25, 0);
    pointClose(letterboxCrop.screenToSource({ x: 200, y: 200 }), 0.75, 1);
  });

  it("crop 的旋转中心是放大后的 img 盒中心，不是 host 中心", () => {
    const transform = make({
      frame: { left: 0, top: 0, width: 200, height: 200 },
      naturalWidth: 200, naturalHeight: 200,
      crop: { x: 0, y: 0, w: 50, h: 50 }, rotation: 90,
    });
    pointClose(transform.screenToSource({ x: 100, y: 100 }), 0.25, 0.75);
    pointClose(transform.sourceToScreen({ x: 0.25, y: 0.75 }), 100, 100);
  });

  it("contain 拒绝 letterbox，不能将空白钳制成源图边缘", () => {
    const transform = make({ frame: { left: 0, top: 0, width: 200, height: 200 } });
    expect(transform.screenToSource({ x: 100, y: 25 })).toBeNull();
    pointClose(transform.screenToSource({ x: 100, y: 50 }), 0.5, 0);
    pointClose(transform.screenToSource({ x: 100, y: 150 }), 0.5, 1);
    expect(transform.screenRectToSource({ x: 50, y: 25, w: 100, h: 100 })).toBeNull();
  });

  it.each([0.25, 0.75, 1, 2, 3.5])("画布 zoom %s 不改变源图顶点", zoom => {
    const transform = make({
      frame: { left: 30, top: 70, width: 400 * zoom, height: 200 * zoom },
      frameSize: { width: 400, height: 200 }, flipX: true,
    });
    pointClose(transform.screenToSource({ x: 30 + 100 * zoom, y: 70 + 50 * zoom }), 0.75, 0.25);
    pointClose(transform.sourceToScreen({ x: 0.75, y: 0.25 }), 30 + 100 * zoom, 70 + 50 * zoom);
  });

  it("cover/fill/none/scale-down 和 object-position 语义与 CSS 一致", () => {
    const frame = { left: 0, top: 0, width: 200, height: 200 };
    pointClose(make({ frame, objectFit: "cover" }).screenToSource({ x: 0, y: 0 }), 0.25, 0);
    pointClose(make({ frame, objectFit: "fill" }).screenToSource({ x: 0, y: 0 }), 0, 0);
    pointClose(make({ frame, objectFit: "none" }).screenToSource({ x: 0, y: 0 }), 0.375, 0.25);
    const small = make({ frame, naturalWidth: 100, naturalHeight: 50, objectFit: "scale-down" });
    expect(small.screenToSource({ x: 10, y: 10 })).toBeNull();
    pointClose(small.screenToSource({ x: 50, y: 75 }), 0, 0);
    pointClose(make({ frame, objectPosition: { x: 0, y: 0 } }).screenToSource({ x: 100, y: 0 }), 0.5, 0);
  });

  it("套索逐顶点投影、保留顺序与凹形，不改成包围盒", () => {
    const transform = make({ flipX: true });
    const points = [{ x: 140, y: 70 }, { x: 460, y: 70 }, { x: 300, y: 110 }, { x: 460, y: 230 }, { x: 140, y: 230 }];
    const selection = transform.screenPolygonToSource(points);
    expect(selection?.kind).toBe("lasso");
    if (selection?.kind !== "lasso") throw new Error("套索投影失败");
    selection.points.forEach((point, index) => pointClose(point, 1 - (points[index].x - 100) / 400, (points[index].y - 50) / 200));
    const preview = transform.sourceSelectionToScreen(selection)!;
    points.forEach((point, index) => pointClose(preview[index], point.x, point.y));
    expect(transform.screenPolygonToSource([...points, { x: 999, y: 999 }])).toBeNull();
    expect(transform.screenPolygonToSource(points.slice(0, 2))).toBeNull();
  });

  it("computed matrix、DOMMatrix 形状与 matrix3d 的二维子集等价", () => {
    const options = { rotation: 90, flipX: true };
    const expected = make(options).screenToSource({ x: 250, y: 100 });
    for (const cssTransform of [
      "matrix(0, 1, 1, 0, 0, 0)",
      "matrix3d(0,1,0,0,1,0,0,0,0,0,1,0,0,0,0,1)",
      { a: 0, b: 1, c: 1, d: 0, e: 0, f: 0, is2D: true },
    ]) pointClose(make({ cssTransform }).screenToSource({ x: 250, y: 100 }), expected!.x, expected!.y);
    pointClose(make({ cssTransform: "none", rotation: 90 }).screenToSource({ x: 200, y: 100 }), 0.25, 0.25);
  });

  it("矩阵平移、缩放、非中心 transform-origin 可逆", () => {
    const transform = make({
      cssTransform: "matrix(0.8, 0.2, -0.1, 0.7, 20, 5)",
      transformOrigin: { x: 20, y: 10 },
    });
    const screen = transform.sourceToScreen({ x: 0.5, y: 0.5 });
    pointClose(screen, 275, 164);
    pointClose(transform.screenToSource(screen!), 0.5, 0.5);
  });

  it("无效尺寸、crop、奇异矩阵、3D 与非有限输入安全拒绝", () => {
    const overrides: Partial<RegionSelectTransformOptions>[] = [
      { naturalWidth: 0 }, { naturalHeight: NaN }, { rotation: Infinity },
      { frameSize: { width: 0, height: 200 } },
      { crop: { x: 90, y: 0, w: 50, h: 100 } },
      { crop: { x: 0, y: 0, w: 0, h: 100 } },
      { cssTransform: "matrix(1,0,0,0,0,0)" },
      { cssTransform: "rotate(45deg)" },
      { cssTransform: "matrix3d(1,0,0,0,0,1,0,0,0,0,1,-0.001,0,0,0,1)" },
      { cssTransform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0, is2D: false } },
    ];
    overrides.forEach(override => expect(createRegionSelectTransform({ ...defaults, ...override })).toBeNull());
    expect(make().screenToSource({ x: NaN, y: 100 })).toBeNull();
    expect(make().screenRectToSource({ x: 100, y: 100, w: -10, h: 20 })).toBeNull();
    expect(make().screenRectToSource({ x: 100, y: 100, w: 0.001, h: 0.001 })).toBeNull();
  });

  it("真实 Chromium computed transform、DOMMatrix inverse、crop 与 zoom 和纯几何一致", async () => {
    const bundle = await build({
      entryPoints: [fileURLToPath(new URL("./region-select-transform.ts", import.meta.url))],
      bundle: true, write: false, format: "iife", globalName: "RegionTransform", platform: "browser",
    });
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<style>body{margin:0}#zoom{transform:translate(90px,60px) scale(1.75);transform-origin:0 0}#host{width:240px;height:180px;position:relative;overflow:hidden}img{position:absolute;object-fit:contain;object-position:50% 50%;left:-60px;top:-45px;width:360px;height:270px;transform-origin:30% 60%}</style><div id="zoom"><div id="host"><img id="image"></div></div>');
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      const results = await page.evaluate(async () => {
        const image = document.querySelector<HTMLImageElement>("#image")!;
        image.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"></svg>';
        await image.decode();
        const host = document.querySelector<HTMLElement>("#host")!;
        const api = (window as any).RegionTransform;
        const cases = ["none", "scaleX(-1)", "rotate(90deg)", "rotate(45deg)", "scaleX(-1) rotate(45deg)", "matrix(0.9,0.1,-0.2,0.8,8,-4)"];
        return ["content-box", "border-box"].flatMap(boxSizing => cases.map(css => {
          host.style.boxSizing = boxSizing;
          host.style.border = "1px solid transparent";
          image.style.transform = css;
          const style = getComputedStyle(image);
          const matrix = new DOMMatrix(style.transform === "none" ? undefined : style.transform);
          const transform = api.createRegionSelectTransformFromImage(host, image);
          if (!transform) throw new Error(`DOM 适配失败 ${css}`);
          const nativeMatrixTransform = api.createRegionSelectTransform({
            frame: { left: 0, top: 0, width: 1000, height: 1000 },
            naturalWidth: 1000, naturalHeight: 1000, cssTransform: matrix,
          });
          if (!nativeMatrixTransform?.screenToSource({ x: 500, y: 500 })) throw new Error("原生 DOMMatrix 必须可直接传入");
          const origin = { x: 108, y: 162 };
          const hostBounds = host.getBoundingClientRect();
          const errors: number[] = [];
          let checked = 0;
          for (const source of [{ x: 0.3, y: 0.3 }, { x: 0.5, y: 0.5 }, { x: 0.6, y: 0.7 }]) {
            // 独立 CSS 正向计算：800×400 contain 到 360×270，顶部留白 45px。
            const local = { x: source.x * 360, y: 45 + source.y * 180 };
            const mapped = new DOMPoint(local.x - origin.x, local.y - origin.y).matrixTransform(matrix);
            const frame = { x: -60 + origin.x + mapped.x, y: -45 + origin.y + mapped.y };
            if (frame.x < 0 || frame.y < 0 || frame.x > host.clientWidth || frame.y > host.clientHeight) continue;
            checked++;
            const screen = { x: hostBounds.left + (1 + frame.x) * 1.75, y: hostBounds.top + (1 + frame.y) * 1.75 };
            const actual = transform.screenToSource(screen);
            const forward = transform.sourceToScreen(source);
            if (!actual || !forward) throw new Error(`有效点被拒绝 ${css}`);
            const inverse = new DOMPoint(frame.x + 60 - origin.x, frame.y + 45 - origin.y).matrixTransform(matrix.inverse());
            errors.push(Math.abs(actual.x - source.x), Math.abs(actual.y - source.y), Math.abs(forward.x - screen.x), Math.abs(forward.y - screen.y), Math.abs(inverse.x + origin.x - local.x), Math.abs(inverse.y + origin.y - local.y));
          }
          return { css: `${boxSizing} ${css}`, checked, maxError: Math.max(...errors) };
        }));
      });
      for (const result of results) {
        expect(result.checked, result.css).toBeGreaterThan(0);
        // 浏览器 computed matrix 对三角系数采用有限小数，bounding box 仍采用内部精度。
        expect(result.maxError, result.css).toBeLessThan(0.001);
      }
      const rejected = await page.evaluate(() => {
        const api = (window as any).RegionTransform;
        const host = document.querySelector<HTMLElement>("#host")!;
        const image = document.querySelector<HTMLImageElement>("#image")!;
        image.style.clipPath = "inset(10px)";
        const clip = api.createRegionSelectTransformFromImage(host, image);
        image.style.clipPath = "none";
        host.style.transform = "rotate(10deg)";
        const rotatedHost = api.createRegionSelectTransformFromImage(host, image);
        host.style.transform = "none";
        image.style.objectPosition = "10px 20px";
        const pixelPosition = api.createRegionSelectTransformFromImage(host, image);
        return [clip, rotatedHost, pixelPosition];
      });
      expect(rejected).toEqual([null, null, null]);
    } finally {
      await browser.close();
    }
  }, 30_000);
});
