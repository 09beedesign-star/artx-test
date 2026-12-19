import { afterEach, describe, expect, it, vi } from "vitest";
import { searchReferenceImages } from "./reference-search";

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}
function htmlResponse(body: string, status = 200) {
  return new Response(body, { status, headers: { "content-type": "text/html" } });
}
function imageResponse() {
  return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
}
function soImage(index: number, link = `https://www.behance.net/gallery/${index}/Design`) {
  return {
    img: `https://cdn.example.test/Design-${index}.jpg`,
    title: `设计 ${index}`, width: "2048", height: "1536", link,
    site: "不可信的来源标签",
  };
}
function mockSearch(so: (url: URL) => unknown, ddg: (url: URL) => unknown = () => ({ results: [] })) {
  const mock = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.hostname === "image.so.com") return jsonResponse(so(url));
    if (url.hostname === "duckduckgo.com" && url.pathname === "/") return htmlResponse('<script>var vqd="token";</script>');
    if (url.hostname === "duckduckgo.com" && url.pathname === "/i.js") return jsonResponse(ddg(url));
    if (url.hostname === "cdn.example.test") return imageResponse();
    throw new Error(`禁止意外请求：${url}`);
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("设计网站参考图检索", () => {
  it.each([[1, 1], [3, 3], [17, 17], [30, 30], [90, 30], [3.9, 3], [0, 1], [-5, 1], [NaN, 10], [Infinity, 10]])(
    "请求 %s 张时规范化为 %s 张，不受生成图数量限制", async (requested, expected) => {
      mockSearch(() => ({ list: Array.from({ length: 60 }, (_, i) => soImage(i)) }));
      const result = await searchReferenceImages(" 平面   设计 ", requested);
      expect(result.images).toHaveLength(expected);
      expect(result.requestedLimit).toBe(expected);
      expect(result.returnedCount).toBe(expected);
      expect(result.partial).toBe(false);
    },
  );
  it.each(Array.from({ length: 30 }, (_, index) => index + 1))("完整覆盖 1-30：请求 %s 张不多返也不少返", async limit => {
    mockSearch(() => ({ list: Array.from({ length: 40 }, (_, index) => soImage(index)) }));
    expect((await searchReferenceImages("设计参考", limit)).images).toHaveLength(limit);
  });
  it("排除历史超过两千张也不能悄悄忽略最后的已看图片", async () => {
    mockSearch(() => ({ list: [soImage(1), soImage(2)] }));
    const excludeSrcs = [...Array.from({ length: 2000 }, (_, i) => `https://cdn.example.test/old-${i}.jpg`), soImage(1).img];
    const result = await searchReferenceImages("设计", 1, { excludeSrcs });
    expect(result.images[0].originalSrc).toBe(soImage(2).img);
  });
  it("默认十张，够数才停止且保留可追溯作品页与真实站点", async () => {
    const fetchMock = mockSearch(() => ({ list: Array.from({ length: 12 }, (_, i) => soImage(i)) }));
    const result = await searchReferenceImages("品牌设计");
    expect(result.images).toHaveLength(10);
    expect(result.images[0]).toMatchObject({
      title: "设计 0", width: 2048, height: 1536, source: "behance.net",
      originalSrc: "https://cdn.example.test/Design-0.jpg", sourceUrl: "https://www.behance.net/gallery/0/Design",
      src: `/api/images/proxy?url=${encodeURIComponent("https://cdn.example.test/Design-0.jpg")}`,
    });
    expect(fetchMock.mock.calls.some(([url]) => new URL(String(url)).hostname === "duckduckgo.com")).toBe(false);
  });
  it("查询包含设计域名限制，非设计站点、伪域、来源文字冒充和无作品页全部过滤", async () => {
    const links = ["https://behance.net.attacker.test/gallery/1", "https://evilbehance.net/gallery/1", "https://example.test/?site=behance.net", "javascript:alert(1)", "", "https://www.behance.net/", "https://portfolio.dribbble.com/shots/8", "https://www.zcool.com.cn/work/9.html", "https://behance.net/search/projects", "https://dribbble.com/session/new", "https://www.awwwards.com/websites/", "https://www.zcool.com.cn/discover", "https://behance.net@attacker.test/gallery/123"];
    const fetchMock = mockSearch(() => ({ list: links.map((link, i) => soImage(i, link)) }));
    const result = await searchReferenceImages("海报", 3);
    expect(result.images.map(image => image.originalSrc)).toEqual([soImage(6).img, soImage(7).img]);
    expect(result.partial).toBe(true);
    expect(result.returnedCount).toBe(2);
    for (const [input] of fetchMock.mock.calls) {
      const url = new URL(String(input));
      if (url.hostname === "image.so.com" || url.pathname === "/i.js") {
        expect(url.searchParams.get("q")).toMatch(/site:(behance\.net|dribbble\.com|zcool\.com\.cn|awwwards\.com|artstation\.com|designspiration\.com|dezeen\.com|designboom\.com|itsnicethat\.com)/);
        if (url.hostname === "image.so.com") expect(url.searchParams.get("q")).not.toContain(" OR ");
        if (url.pathname === "/i.js") {
          expect(url.searchParams.get("q")).toMatch(/site:behance\.net/);
          expect(url.searchParams.get("q")).toMatch(/site:dribbble\.com/);
          expect(url.searchParams.get("q")).toMatch(/site:zcool\.com\.cn/);
        }
      }
    }
    expect(fetchMock.mock.calls.some(([url]) => String(url) === soImage(0).img)).toBe(false);
  });
  it("首个源不足时聚合下一源，跨源去重并返回不足的真实数量", async () => {
    mockSearch(() => ({ list: [soImage(1)] }), () => ({ results: [
      { image: soImage(1).img, url: soImage(1).link },
      { image: soImage(2).img, url: "https://dribbble.com/shots/2" },
    ] }));
    const result = await searchReferenceImages("包装", 3);
    expect(result.images.map(image => image.originalSrc)).toEqual([soImage(1).img, soImage(2).img]);
    expect(result).toMatchObject({ requestedLimit: 3, returnedCount: 2, partial: true });
  });
  it("消费 offset，并在排除已看图片后继续消费下一页补齐", async () => {
    const fetchMock = mockSearch(url => ({ list: Number(url.searchParams.get("sn")) === 7 ? [soImage(1), soImage(2)] : [soImage(3), soImage(4)] }));
    const excludeSrcs = [soImage(1).img, `/api/images/proxy?url=${encodeURIComponent(soImage(2).img)}`];
    const result = await searchReferenceImages("字体", 2, { offset: 7.8, excludeSrcs });
    expect(result.images.map(image => image.originalSrc)).toEqual([soImage(3).img, soImage(4).img]);
    const offsets = fetchMock.mock.calls.map(([input]) => new URL(String(input))).filter(url => url.hostname === "image.so.com").map(url => Number(url.searchParams.get("sn")));
    expect(offsets).toEqual([7, 9]);
    expect(result.nextOffset).toBe(11);
  });
  it("排除代理绝对地址和尺寸变体，保留大小写不同的真实图片", async () => {
    mockSearch(() => ({ list: [
      { ...soImage(1), img: `${soImage(1).img}?w=400&quality=80` },
      { ...soImage(2), img: "https://cdn.example.test/design-1.jpg" },
      soImage(3),
    ] }));
    const result = await searchReferenceImages("摄影", 2, { excludeSrcs: [`https://api.example.test/api/images/proxy?url=${encodeURIComponent(`${soImage(1).img}?width=800`)}`] });
    expect(result.images.map(image => image.originalSrc)).toEqual(["https://cdn.example.test/design-1.jpg", soImage(3).img]);
  });
  it("DuckDuckGo 消费初始偏移及服务端下一页，不跟随非检索域分页链接", async () => {
    const fetchMock = mockSearch(() => { throw new Error("360 不可用"); }, url => Number(url.searchParams.get("s")) === 5
      ? { results: [{ image: soImage(1).img, url: soImage(1).link }], next: "/i.js?s=6" }
      : { results: [{ image: soImage(2).img, url: "https://www.awwwards.com/sites/design" }], next: "https://attacker.test/i.js?s=7" });
    const result = await searchReferenceImages("网页设计", 2, { offset: 5, excludeSrcs: [soImage(1).img] });
    expect(result.images.map(image => image.originalSrc)).toEqual([soImage(2).img]);
    expect(fetchMock.mock.calls.map(([input]) => new URL(String(input))).filter(url => url.pathname === "/i.js").map(url => url.searchParams.get("s"))).toEqual(["5", "6"]);
  });
  it("不把不可加载的图片、裸域 https 字段或 HTML 当作图片", async () => {
    const mock = mockSearch(() => ({ list: [
      { ...soImage(1), https: "cdn.example.test", img: "", thumb: soImage(1).img }, soImage(2),
    ] }));
    const original = mock.getMockImplementation()!;
    mock.mockImplementation(async input => String(input) === soImage(1).img ? htmlResponse("blocked", 403) : original(input));
    const result = await searchReferenceImages("鞋子", 1);
    expect(result.images[0].originalSrc).toBe(soImage(2).img);
  });
  it.each(["360", "DuckDuckGo"])("%s 原图403后验证公开缩略图，加载地址与原始地址一致且保留作品来源", async provider => {
    const primary = soImage(1).img;
    const thumbnail = "https://cdn.example.test/thumbnail-1.jpg";
    const mock = mockSearch(() => ({ list: provider === "360" ? [{ ...soImage(1), thumb: thumbnail }] : [] }), () => ({ results: provider === "DuckDuckGo" ? [{ image: primary, thumbnail, url: soImage(1).link }] : [] }));
    const original = mock.getMockImplementation()!;
    mock.mockImplementation(async input => String(input) === primary ? htmlResponse("blocked", 403) : original(input));
    const result = await searchReferenceImages("dashboard UI design", 1);
    expect(result.images[0]).toMatchObject({
      originalSrc: thumbnail, src: `/api/images/proxy?url=${encodeURIComponent(thumbnail)}`,
      source: "behance.net", sourceUrl: soImage(1).link,
    });
    expect(result.images[0]).not.toHaveProperty("thumbnail");
    const calls = mock.mock.calls.map(([input]) => String(input));
    expect(calls.indexOf(primary)).toBeLessThan(calls.indexOf(thumbnail));
    mock.mockClear();
    await expect(searchReferenceImages("dashboard UI design", 1, { excludeSrcs: [thumbnail] })).rejects.toThrow(/新参考图/);
    expect(mock.mock.calls.some(([input]) => String(input) === primary || String(input) === thumbnail)).toBe(false);
  });
  it("原图可用时不读取缩略图，原图和缩略图都拒绝时不返回伪成功", async () => {
    const thumbnail = "https://cdn.example.test/thumbnail-1.jpg";
    const mock = mockSearch(() => ({ list: [{ ...soImage(1), thumb: thumbnail }] }));
    const result = await searchReferenceImages("设计", 1);
    expect(result.images[0].originalSrc).toBe(soImage(1).img);
    expect(mock.mock.calls.some(([input]) => String(input) === thumbnail)).toBe(false);
    const original = mock.getMockImplementation()!;
    mock.mockImplementation(async input => new URL(String(input)).hostname === "cdn.example.test" ? htmlResponse("blocked", 403) : original(input));
    await expect(searchReferenceImages("设计", 1)).rejects.toThrow(/新参考图/);
  });
  it("360首站耗时不能用完整个25秒预算，仍运行DuckDuckGo", async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    try {
      const mock = mockSearch(() => ({ list: [] }), () => ({ results: [{ image: soImage(2).img, url: soImage(2).link }] }));
      const original = mock.getMockImplementation()!;
      mock.mockImplementation(async (input, init?: RequestInit) => {
        if (new URL(String(input)).hostname !== "image.so.com") return original(input);
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      });
      const pending = searchReferenceImages("设计", 1);
      await vi.advanceTimersByTimeAsync(8500);
      await expect(pending).resolves.toMatchObject({ returnedCount: 1, partial: false });
      expect(mock.mock.calls.some(([input]) => new URL(String(input)).hostname === "duckduckgo.com")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it("所有检索服务失败时给可理解的错误，不降级到非设计图库", async () => {
    const fetchMock = vi.fn(async () => { throw new Error("fetch failed"); });
    vi.stubGlobal("fetch", fetchMock);
    await expect(searchReferenceImages("鞋子", 10)).rejects.toThrow(/联网搜索参考图失败.*站内灵感库|联网搜索参考图失败.*上传参考图/);
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes("wikimedia"))).toBe(false);
  });
  it("换批排除已看作品页，即使原图相同但缩略图地址变化也不能再返回", async () => {
    const work = soImage(1).link;
    const firstThumbnail = "https://cdn.example.test/first-thumbnail.jpg";
    const nextThumbnail = "https://cdn.example.test/changed-thumbnail.jpg";
    const oldWork = { ...soImage(1), thumb: firstThumbnail };
    const mock = mockSearch(() => ({ list: [oldWork, soImage(2)] }));
    const fetch = mock.getMockImplementation()!;
    mock.mockImplementation(async input => String(input) === soImage(1).img
      ? new Response("forbidden", { status: 403 }) : fetch(input));
    const first = await searchReferenceImages("设计", 1);
    expect(first.images[0].originalSrc).toBe(firstThumbnail);
    const excludeSrcs = first.images.flatMap(image => [image.src, image.originalSrc!, image.sourceUrl]);
    oldWork.thumb = nextThumbnail;
    mock.mockClear();
    const second = await searchReferenceImages("设计", 1, { excludeSrcs });
    expect(second.images[0].sourceUrl).toBe(soImage(2).link);
    expect(mock.mock.calls.some(([input]) => [soImage(1).img, firstThumbnail, nextThumbnail].includes(String(input)))).toBe(false);
  });
  it("设计站点无新图片时明确报无可用新图，空查询不发网络请求", async () => {
    const fetchMock = mockSearch(() => ({ list: [soImage(1)] }));
    await expect(searchReferenceImages("设计", 2, { excludeSrcs: [soImage(1).img] })).rejects.toThrow(/新参考图/);
    fetchMock.mockClear();
    await expect(searchReferenceImages("   ")).rejects.toThrow(/Missing query/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
