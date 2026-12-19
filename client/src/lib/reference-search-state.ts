import { parsePromptImageCount } from "../../../shared/prompt-count-intent";

type ReferenceSource = { src: string; originalSrc?: string; sourceUrl?: string };
export type ReferenceSearchState = {
  referenceSearchLimit?: number;
  referenceSearchOffset?: number;
  referenceSearchSeenSrcs?: string[];
};
type ReferenceSearchMessage = ReferenceSearchState & {
  referenceSearchQuery?: string;
  referenceOptions?: ReferenceSource[];
  content?: string;
};

export function getReferenceSearchLimit(prompt: string): number {
  // 搜图单独扩展中文十位数，不改变付费生图的数量解析规则。
  const digits: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const normalized = prompt.replace(/[一二两三四五六七八九]?十[一二三四五六七八九]?(?=\s*(?:张|幅))|[一二两三四五六七八九](?=\s*(?:张|幅))/g, raw => {
    if (!raw.includes("十")) return String(digits[raw]);
    const [tens, units] = raw.split("十");
    return String((tens ? digits[tens] : 1) * 10 + (units ? digits[units] : 0));
  }).replace(/(?:搜索|搜集|搜|寻找|找|收集|抓取|推荐|提供|发我)\s*(?:一下)?\s*(?=\d+\s*(?:张|幅))/g, "给我");
  const bounded = normalized.replace(/\d{3,}(?=\s*(?:张|幅))/g, "30");
  return parsePromptImageCount(bounded, 30)?.count ?? 10;
}

export function isReferenceSearchMessage(message: ReferenceSearchMessage): boolean {
  return typeof message.referenceSearchQuery === "string" || Array.isArray(message.referenceOptions);
}

function sourceUrls(images: ReferenceSource[]): string[] {
  return images.flatMap(image => [image.src, image.originalSrc, image.sourceUrl].filter((src): src is string => Boolean(src)));
}

export function buildReferenceSearchState(limit: number, images: ReferenceSource[], offset = 0, seenSrcs: string[] = [], nextOffset?: number): ReferenceSearchState {
  return {
    referenceSearchLimit: limit,
    referenceSearchOffset: typeof nextOffset === "number" && Number.isFinite(nextOffset) && Number.isInteger(nextOffset) && nextOffset >= offset ? nextOffset : offset + limit,
    referenceSearchSeenSrcs: Array.from(new Set([...seenSrcs, ...sourceUrls(images)])),
  };
}

export function getNextReferenceSearchRequest(message: ReferenceSearchMessage) {
  const storedLimit = message.referenceSearchLimit;
  const limit = typeof storedLimit === "number" && Number.isFinite(storedLimit) && storedLimit > 0
    ? Math.min(30, Math.max(1, Math.round(storedLimit)))
    : Math.min(30, message.referenceOptions?.length || 10);
  const storedOffset = message.referenceSearchOffset;
  return {
    query: message.referenceSearchQuery?.trim() || "",
    limit,
    offset: typeof storedOffset === "number" && Number.isFinite(storedOffset) && storedOffset >= 0 ? storedOffset : limit,
    excludeSrcs: Array.from(new Set([...(message.referenceSearchSeenSrcs || []), ...sourceUrls(message.referenceOptions || [])])),
  };
}
