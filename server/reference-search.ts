export type ReferenceImageResult = {
  id: string;
  title: string;
  src: string;
  originalSrc?: string;
  width: number;
  height: number;
  source: string;
  sourceUrl: string;
};

export type ReferenceSearchOptions = {
  offset?: number;
  excludeSrcs?: string[];
};

export type ReferenceSearchResult = {
  images: ReferenceImageResult[];
  requestedLimit: number;
  returnedCount: number;
  partial: boolean;
  nextOffset: number;
};

const DESIGN_DOMAINS = [
  "behance.net", "dribbble.com", "awwwards.com", "zcool.com.cn",
  "artstation.com", "designspiration.com", "dezeen.com",
  "designboom.com", "itsnicethat.com",
];
const MAX_REFERENCE_SEARCH_LIMIT = 30;
const MAX_PROVIDER_PAGES = 3;
const PAGE_SIZE = 40;

function clampLimit(limit: number) {
  return Number.isFinite(limit) ? Math.max(1, Math.min(Math.trunc(limit), MAX_REFERENCE_SEARCH_LIMIT)) : 10;
}

function normalizeOffset(offset = 0) {
  return Number.isFinite(offset) ? Math.max(0, Math.min(Math.trunc(offset), 10000)) : 0;
}

function getDesignSource(value?: string) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.pathname === "/") return null;
    const hostname = url.hostname.toLowerCase();
    const domain = DESIGN_DOMAINS.find(domain => hostname === domain || hostname.endsWith(`.${domain}`));
    if (!domain) return null;
    const workPaths: Record<string, RegExp> = {
      "behance.net": /^\/gallery\/[^/]+/i,
      "dribbble.com": /^\/shots\/[^/]+/i,
      "awwwards.com": /^\/sites\/[^/]+/i,
      "zcool.com.cn": /^\/work\/[^/]+/i,
      "artstation.com": /^\/artwork\/[^/]+/i,
    };
    if (workPaths[domain] && !workPaths[domain].test(url.pathname)) return null;
    if (/^\/(search|login|signin|signup|register|discover|explore|tags?|categories)(\/|$)/i.test(url.pathname)) return null;
    return { source: domain, sourceUrl: url.toString() };
  } catch {
    return null;
  }
}

function referenceImageKey(value: string) {
  try {
    let url = new URL(value, "https://artx.invalid");
    if (url.pathname === "/api/images/proxy") {
      const original = url.searchParams.get("url");
      if (original) url = new URL(original);
    }
    for (const key of Array.from(url.searchParams.keys())) {
      if (/^(width|height|w|h|size|format|quality)$/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    url.hash = "";
    return url.toString();
  } catch {
    return value.trim();
  }
}

type ReferenceImageCandidate = ReferenceImageResult & { thumbnail?: string };

function normalizeReferenceImageResult(input: {
  id: string;
  title?: string;
  src?: string;
  thumbnail?: string;
  width?: number;
  height?: number;
  sourceUrl?: string;
}): ReferenceImageCandidate | null {
  const src = input.src?.trim();
  const designSource = getDesignSource(input.sourceUrl);
  if (!src || !/^https?:\/\//i.test(src) || !designSource) return null;
  return {
    id: input.id,
    title: input.title?.trim() || "参考图",
    src: `/api/images/proxy?url=${encodeURIComponent(src)}`,
    originalSrc: src,
    thumbnail: input.thumbnail && /^https?:\/\//i.test(input.thumbnail.trim()) ? input.thumbnail.trim() : undefined,
    width: Number.isFinite(input.width) && input.width! > 0 ? input.width! : 1200,
    height: Number.isFinite(input.height) && input.height! > 0 ? input.height! : 1200,
    ...designSource,
  };
}

async function isLoadableReferenceImage(src: string, signal: AbortSignal) {
  try {
    const url = new URL(src);
    const response = await fetch(src, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 ArtXReferenceSearch/1.0",
        "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.6",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Referer": `${url.protocol}//${url.host}/`,
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    await response.body?.cancel().catch(() => undefined);
    return response.ok && /^image\//i.test(response.headers.get("content-type") || "");
  } catch {
    return false;
  }
}

async function loadReferenceImage(candidate: ReferenceImageCandidate, signal: AbortSignal): Promise<ReferenceImageResult | null> {
  const { thumbnail, ...image } = candidate;
  const sources = Array.from(new Set([image.originalSrc || image.src, thumbnail].filter((src): src is string => Boolean(src))));
  for (const src of sources) {
    if (signal.aborted) break;
    if (await isLoadableReferenceImage(src, signal)) {
      return { ...image, originalSrc: src, src: `/api/images/proxy?url=${encodeURIComponent(src)}` };
    }
  }
  return null;
}

type SearchPage = { images: Array<ReferenceImageCandidate | null>; offset: number };
type DuckDuckGoImageResult = { image?: string; thumbnail?: string; title?: string; width?: number; height?: number; url?: string };
type So360ImageResult = { img?: string; thumb?: string; title?: string; litetitle?: string; width?: string | number; height?: string | number; link?: string };

async function* search360Images(query: string, offset: number, signal: AbortSignal): AsyncGenerator<SearchPage> {
  for (let page = 0; page < MAX_PROVIDER_PAGES && !signal.aborted; page++) {
    const apiUrl = new URL("https://image.so.com/j");
    apiUrl.searchParams.set("q", query);
    apiUrl.searchParams.set("pn", String(PAGE_SIZE));
    apiUrl.searchParams.set("sn", String(offset));
    const response = await fetch(apiUrl.toString(), {
      headers: {
        "User-Agent": "Mozilla/5.0 ArtXReferenceSearch/1.0",
        "Accept": "application/json,text/plain,*/*",
        "Accept-Language": "zh-CN,zh;q=0.9",
        "Referer": "https://image.so.com/",
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    const text = await response.text();
    if (!response.ok || text.trim().startsWith("<")) throw new Error(`360 image search failed with ${response.status}`);
    const data = JSON.parse(text) as { list?: So360ImageResult[] };
    const list = Array.isArray(data.list) ? data.list.slice(0, PAGE_SIZE) : [];
    if (!list.length) return;
    yield {
      offset,
      images: list.map(item => {
        // 360 的 https 字段是裸域名，仅接受 img/thumb 中的完整 URL。
        const src = [item.img, item.thumb].find(value => typeof value === "string" && /^https?:\/\//i.test(value));
        return normalizeReferenceImageResult({
          id: `so360-${encodeURIComponent(src || item.link || "")}`,
          title: item.title || item.litetitle,
          src, thumbnail: item.thumb,
          width: Number(item.width), height: Number(item.height), sourceUrl: item.link,
        });
      }),
    };
    offset += list.length;
  }
}

async function* searchDuckDuckGoImages(query: string, offset: number, signal: AbortSignal): AsyncGenerator<SearchPage> {
  const homeUrl = new URL("https://duckduckgo.com/");
  homeUrl.searchParams.set("q", query);
  homeUrl.searchParams.set("iax", "images");
  homeUrl.searchParams.set("ia", "images");
  const headers = { "User-Agent": "Mozilla/5.0 ArtXReferenceSearch/1.0", "Accept": "application/json,text/html;q=0.9,*/*;q=0.8" };
  const homeResponse = await fetch(homeUrl.toString(), { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
  const homeText = await homeResponse.text();
  if (!homeResponse.ok) throw new Error(`DuckDuckGo image search page failed with ${homeResponse.status}`);
  const vqd = homeText.match(/vqd=["']?([^"'&\s<>;]+)["']?/i)?.[1];
  if (!vqd) throw new Error("DuckDuckGo image search token missing");
  let apiUrl = new URL("https://duckduckgo.com/i.js");
  apiUrl.searchParams.set("l", "wt-wt");
  apiUrl.searchParams.set("o", "json");
  apiUrl.searchParams.set("q", query);
  apiUrl.searchParams.set("vqd", vqd);
  apiUrl.searchParams.set("f", ",,,");
  apiUrl.searchParams.set("p", "1");
  apiUrl.searchParams.set("s", String(offset));
  const visited = new Set<string>();
  for (let page = 0; page < MAX_PROVIDER_PAGES && !signal.aborted; page++) {
    if (visited.has(apiUrl.toString())) return;
    visited.add(apiUrl.toString());
    const response = await fetch(apiUrl.toString(), {
      headers: { ...headers, "Referer": homeUrl.toString() },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    const text = await response.text();
    if (!response.ok || text.trim().startsWith("<")) throw new Error(`DuckDuckGo image search failed with ${response.status}`);
    const data = JSON.parse(text) as { results?: DuckDuckGoImageResult[]; next?: string };
    const results = Array.isArray(data.results) ? data.results.slice(0, 100) : [];
    if (!results.length) return;
    yield {
      offset,
      images: results.map(item => normalizeReferenceImageResult({
        id: `web-${encodeURIComponent(item.image || item.thumbnail || item.url || "")}`,
        title: item.title, src: item.image || item.thumbnail, thumbnail: item.thumbnail, width: item.width, height: item.height, sourceUrl: item.url,
      })),
    };
    offset += results.length;
    if (!data.next) return;
    const next = new URL(data.next, apiUrl);
    if (next.origin !== "https://duckduckgo.com" || next.pathname !== "/i.js") return;
    const nextOffset = Number(next.searchParams.get("s"));
    if (!next.searchParams.has("s") || !Number.isFinite(nextOffset) || nextOffset < offset) return;
    // 只消费可信检索地址的分页参数，查询限制不得被 next 覆盖。
    apiUrl = new URL(apiUrl);
    apiUrl.searchParams.set("s", String(nextOffset));
    offset = nextOffset;
  }
}

export async function searchReferenceImages(query: string, limit = 10, options: ReferenceSearchOptions = {}): Promise<ReferenceSearchResult> {
  const normalizedQuery = query.trim().replace(/\s+/g, " ");
  if (!normalizedQuery) throw new Error("Missing query");
  const requestedLimit = clampLimit(limit);
  const offset = normalizeOffset(options.offset);
  const restrictedQuery = `${normalizedQuery} (${DESIGN_DOMAINS.map(domain => `site:${domain}`).join(" OR ")})`;
  const seen = new Set((Array.isArray(options.excludeSrcs) ? options.excludeSrcs : [])
    .filter((src): src is string => typeof src === "string").map(referenceImageKey));
  const signal = AbortSignal.timeout(25000);
  const images: ReferenceImageResult[] = [];
  const failures: string[] = [];
  let nextOffset = offset;
  // 360 不支持多 site 的 OR 语法；逐站查询，不能只依赖搜索词中的域名。
  const siteProviders = DESIGN_DOMAINS.map(domain => ({
    name: `360/${domain}`, pages: (providerSignal: AbortSignal) => search360Images(`${normalizedQuery} site:${domain}`, offset, providerSignal),
  }));
  const providers = [
    ...siteProviders.slice(0, 1),
    { name: "DuckDuckGo", pages: (providerSignal: AbortSignal) => searchDuckDuckGoImages(restrictedQuery, offset, providerSignal) },
    ...siteProviders.slice(1),
  ];
  for (const provider of providers) {
    // 为后续检索服务保留总预算，单个站点的慢请求和验图不能占满25秒。
    const providerSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    try {
      for await (const page of provider.pages(providerSignal)) {
        for (let start = 0; start < page.images.length && !providerSignal.aborted; start += 6) {
          const chunk = page.images.slice(start, start + 6);
          const checks = await Promise.all(chunk.map(async image => {
            if (!image) return null;
            const keys = [image.originalSrc || image.src, image.thumbnail].filter((src): src is string => Boolean(src)).map(referenceImageKey);
            if (seen.has(referenceImageKey(image.sourceUrl)) || keys.some(key => seen.has(key))) return null;
            keys.forEach(key => seen.add(key));
            return loadReferenceImage(image, providerSignal);
          }));
          for (let index = 0; index < chunk.length; index++) {
            nextOffset = Math.max(nextOffset, page.offset + start + index + 1);
            const loadedImage = checks[index];
            if (loadedImage) images.push(loadedImage);
            if (images.length >= requestedLimit) return { images, requestedLimit, returnedCount: images.length, partial: false, nextOffset };
          }
        }
        if (providerSignal.aborted) break;
      }
    } catch (error) {
      failures.push(`${provider.name}: ${error instanceof Error ? error.message : "search failed"}`);
    }
    if (signal.aborted) break;
  }
  if (images.length) return { images, requestedLimit, returnedCount: images.length, partial: true, nextOffset };
  if (failures.length === providers.length || signal.aborted) {
    throw new Error(`联网搜索参考图失败，可能是网络无法访问图片搜索服务。你可以改用站内灵感库，或直接上传参考图。（${failures.join("; ")}）`);
  }
  throw new Error("暂未找到设计网站的可用新参考图，请换个关键词重试，或上传参考图片。");
}
