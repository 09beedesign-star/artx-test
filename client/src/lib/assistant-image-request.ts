import { resolveImageCountFromPromptAndSelector } from "@shared/prompt-count-intent";
import type { AssistantHistoryMessage, CreativeIntentDecision } from "./ai-intent";
import { validateAssistantVisualPlans, validateAssistantBatchPlan, type AssistantBatchPlan, type AssistantBatchRequirement } from "./assistant-visual-plan";

export type AssistantImageReference = {
  id: string;
  src: string;
  title?: string;
  width?: number;
  height?: number;
};

type ImageHistoryMessage = AssistantHistoryMessage & { contextImageCategory?: string; contextImageBatchId?: string };

const CONTEXT_DEPENDENCY = /(?:上一|上面那|之前那|刚才那|前面那)(?:张|幅)(?:图|照片)?|(?:上个|上面|之前|刚才|前面)(?:的|那)?(?:图|照片|方案|风格|设计|结果)|(?:这|那)(?:张|幅)(?:图|照片)?|(?:这|那)(?:个|种|些)(?:图|风格|方案|设计|结果)|(?:每个|各个|各)(?:风格|方案)(?:分别|各自|都)?/;
const CONTINUATION = /继续(?:设计|生成|画|做|延伸|扩展|优化|改|出)?/;
const NEW_SUBJECT = /(?:换个话题|换一个话题|换个主题|新的主题|新主题|重新开始)|(?:生成|设计|绘制|画|做|制作|创作)[^，。.!！?？]{0,20}(?:全新|新的)/;

export function requestedImageCategories(prompt: string): string[] {
  const matches = prompt.matchAll(/(?:(?:围绕|针对|基于|参考|沿用|按照|选中|选择|按)\s*(?:图中\s*)?(?:(?:编号|方案|风格|第)\s*)?|(?:编号|方案|风格)\s*)(\d{1,2}(?!\d)(?:\s*(?:、|,|，|以及|和|及|与|and)\s*\d{1,2}(?!\d))*)/gi);
  return Array.from(matches).flatMap(match => match[1].match(/\d{1,2}/g) ?? []);
}

const IMPLICIT_EXTENSION = /^\s*(?:(?:请|帮我|再|分别)\s*)*(?:延伸|扩展|变体|做(?:些|几个)?变体|按原风格)/;
const IMPLICIT_VISUAL_FOLLOWUP = /^\s*(?:(?:请|帮我)\s*)?(?:再(?:暗|亮|大|小|简洁|清晰|饱和|柔和|冷|暖)(?:一点|一些|些)|(?:把)?(?:背景|配色|颜色|构图|字重|线条)(?:再|改|换|调)|(?:分析|评价|点评)(?:一下)?(?:配色|构图|用色|光影))/;
const VARIATION_REQUEST = /延伸|扩展|变体|衍生|风格[^，。.!！?？]{0,12}方案|方案[^，。.!！?？]{0,12}风格|variations?|variants?|extensions?/i;
const HISTORICAL_VERSION = /回到|换回|最初|最早|原先|第一(?:版|张)|第[二三四五六七八九十\d]+版|前一版|之前的版本|original\s+version|first\s+version/i;
const EXPLICIT_HISTORY_DEPENDENCY = /(?:上一|上个|上面|之前|刚才|前面|先前)(?:的|那)?(?:版|张|幅|图|照片|方案|风格|设计|结果|品牌|要求|约束)|(?:历史|原有|原来|原先)(?:的)?(?:品牌|要求|约束)|(?:保留|沿用|遵守)[^，。.!！?？]{0,12}(?:之前|先前|历史)(?:的)?(?:要求|约束)/;

const REQUIREMENT_FOLLOWUP = /^\s*(?:(?:请|帮我|再|另外|还有|补充(?:一下)?|以及)\s*[，,:：]?\s*)*(?:按(?:照)?(?:刚才|之前|上面|前面|原来)(?:的)?(?:要求|需求|约束)|(?:分|拆)(?:成|为)?\s*[\d一两二三四五六七八九十零负-]+\s*张|(?:把|将)?(?:背景|配色|颜色|构图|字重|线条|文字|文案|标题|字体|围巾|尺寸|分辨率|比例)(?:再|改|换|调|用|为|是|要|保留|不变|不改|保持|增加|加上|[：:])|(?:改成|改为|换成|换为|保留|保持|加上|加个|添加|去掉|不要|仍然|还是|就按|照这个|沿用)|每(?:一)?张|总共|一共)/;
const VISUAL_REQUIREMENT = /海报|插画|插图|壁纸|头像|封面|标志|画面|构图|配色|出图|生图|围巾|文案|品牌|白兔|兔子|机器人|吉祥物|包装|保留.*文字|logo|(?:绘制|画)[^，。.!！?？]{1,30}/i;

function dependsOnPreviousUser(prompt: string): boolean {
  if (/换个话题|换一个话题|换个主题|新的主题|新主题|重新开始|(?:不要|不用|停止|结束|别再)[^，。.!！?？]{0,8}(?:画图|出图|生图|生成图片)|(?:帮我|请|改为|改成).{0,10}(?:写|调试|实现).{0,10}(?:代码|函数|脚本|程序)/.test(prompt)) return false;
  if (NEW_SUBJECT.test(prompt) && !CONTEXT_DEPENDENCY.test(prompt) && !EXPLICIT_HISTORY_DEPENDENCY.test(prompt)) return false;
  return CONTEXT_DEPENDENCY.test(prompt) || EXPLICIT_HISTORY_DEPENDENCY.test(prompt)
    || CONTINUATION.test(prompt) || IMPLICIT_EXTENSION.test(prompt) || IMPLICIT_VISUAL_FOLLOWUP.test(prompt)
    || REQUIREMENT_FOLLOWUP.test(prompt) || OUTPUT_REQUIREMENT_FOLLOWUP.test(prompt);
}

const OUTPUT_REQUIREMENT_FOLLOWUP = /^\s*(?:(?:请|帮我)\s*)?(?:(?:生成|输出|设计|制作)\s*[\d一两二三四五六七八九十]+\s*(?:个|种|款)方案|(?:分辨率|尺寸|比例)?\s*\d{2,5}\s*[*×xX:]\s*\d{2,5}|(?:[12468]\s*[kK]|高清|超清|超高清|高分辨率))(?=\s*(?:$|[，。,.!！;；]))/;

function relatedUserChain(messages: ImageHistoryMessage[], end: number): number[] {
  const chain: number[] = [];
  for (let index = end; index >= 0; index -= 1) {
    if (messages[index].role !== "user") continue;
    chain.unshift(index);
    const content = messages[index].content;
    if (!dependsOnPreviousUser(content) || !(EXPLICIT_HISTORY_DEPENDENCY.test(content) || CONTINUATION.test(content)
      || IMPLICIT_EXTENSION.test(content) || IMPLICIT_VISUAL_FOLLOWUP.test(content) || REQUIREMENT_FOLLOWUP.test(content)
      || OUTPUT_REQUIREMENT_FOLLOWUP.test(content))) break;
  }
  return chain;
}

function associatedUserIndex(messages: ImageHistoryMessage[], imageIndex: number): number {
  for (let i = imageIndex; i >= 0; i -= 1) if (messages[i].role === "user") return i;
  return -1;
}

function userText(message: ImageHistoryMessage): ImageHistoryMessage {
  return { role: "user", content: message.content };
}

export function resolveAssistantImageContext(input: {
  prompt: string;
  messages: ImageHistoryMessage[];
  referencedAssets: AssistantImageReference[];
}): {
  needsHistory: boolean;
  references: AssistantImageReference[];
  historyMessages: ImageHistoryMessage[];
  missingContext: boolean;
} {
  const categories = Array.from(new Set(requestedImageCategories(input.prompt).map(category => String(Number(category)))));
  const requiresHistoricalSource = HISTORICAL_VERSION.test(input.prompt) || EXPLICIT_HISTORY_DEPENDENCY.test(input.prompt);
  const needsHistory = categories.length > 0 || requiresHistoricalSource || dependsOnPreviousUser(input.prompt);
  const missing = { needsHistory, references: [], historyMessages: [], missingContext: true };
  if (!needsHistory) {
    return { needsHistory, references: input.referencedAssets, historyMessages: [], missingContext: false };
  }
  if (input.referencedAssets.length > 0) {
    const owners = new Set<number>();
    for (const reference of input.referencedAssets) {
      const matches = new Set<number>();
      for (let index = 0; index < input.messages.length; index += 1) {
        const message = input.messages[index];
        if (!message.contextImages?.some(image => image.src === reference.src)) continue;
        const owner = associatedUserIndex(input.messages, index);
        if (owner >= 0) matches.add(owner);
      }
      // 同一 URL 绑定多轮不同要求时，不能按最近一次猜测它属于哪个版本。
      if (matches.size > 1) return missing;
      for (const owner of Array.from(matches)) owners.add(owner);
    }
    const includedUsers = new Set<number>();
    for (const owner of Array.from(owners)) {
      for (const index of relatedUserChain(input.messages, owner)) includedUsers.add(index);
      for (let index = owner + 1; !HISTORICAL_VERSION.test(input.prompt) && index < input.messages.length; index += 1) {
        if (input.messages[index].role !== "user") continue;
        const chain = relatedUserChain(input.messages, index);
        if (!chain.includes(owner)) break;
        includedUsers.add(index);
      }
    }
    // 先讨论视觉要求、当前才提供图源时，只关联尚未绑定其他图片的当前用户链。
    if (!includedUsers.size && !HISTORICAL_VERSION.test(input.prompt)) {
      const lastUser = associatedUserIndex(input.messages, input.messages.length - 1);
      const chain = relatedUserChain(input.messages, lastUser);
      const root = chain[0];
      const textOnlyVisual = root !== undefined && VISUAL_REQUIREMENT.test(input.messages[root].content)
        && !input.messages.slice(root).some(message => message.contextImages?.some(image => image.src.trim()));
      const textRequirementReference = /(?:刚才|之前|上面|前面)(?:的)?(?:要求|需求|约束)/.test(input.prompt);
      const currentSubject = input.prompt.replace(/(?:生成|输出|设计|制作|绘制|画|创作)\s*(?:[\d一两二三四五六七八九十]+\s*(?:张|幅)(?:图片|图像|图)?|[\d一两二三四五六七八九十]+\s*(?:个|种|款)方案)/g, "");
      const startsNewDesign = /(?:生成|设计|制作|绘制|画|创作)[^，。.!！?？]{1,30}/.test(currentSubject) || NEW_SUBJECT.test(input.prompt);
      if (textOnlyVisual && !startsNewDesign && (!requiresHistoricalSource || textRequirementReference)) {
        for (const index of chain) includedUsers.add(index);
      }
    }
    const historyMessages = Array.from(includedUsers).sort((a, b) => a - b).map(index => userText(input.messages[index]));
    // 当前上传图不必有旧要求；明确指向旧版时则不能用新图冒充历史来源。
    if (requiresHistoricalSource && !historyMessages.some(message => message.content.trim())) return missing;
    return {
      needsHistory,
      references: input.referencedAssets,
      historyMessages,
      missingContext: false,
    };
  }
  // 没有稳定版本标识，旧版指代不能降级成“取最新图”。
  if (HISTORICAL_VERSION.test(input.prompt)) return missing;
  const selected: number[] = [];
  let latestVisualIndex = input.messages.length - 1;
  while (latestVisualIndex >= 0 && !input.messages[latestVisualIndex].contextImages?.some(image => image.src.trim())) latestVisualIndex -= 1;
  const latestVisual = input.messages[latestVisualIndex];
  let batchStart = latestVisualIndex;
  while (batchStart > 0 && input.messages[batchStart - 1].role !== "user") batchStart -= 1;
  if (categories.length > 0 && latestVisual?.contextImageCategory !== undefined) {
    for (const category of categories) {
      const matches: number[] = [];
      for (let i = latestVisualIndex; i >= batchStart; i -= 1) {
        const message = input.messages[i];
        if (latestVisual.contextImageBatchId && message.contextImageBatchId !== latestVisual.contextImageBatchId) continue;
        if (message.contextImageCategory?.trim() && String(Number(message.contextImageCategory)) === category
          && message.contextImages?.some(image => image.src.trim())) matches.push(i);
      }
      if (matches.length !== 1) return missing;
      selected.push(matches[0]);
    }
    // 编号选择必须完整覆盖；不能截掉某类图片后仍声称上下文齐全。
    if (selected.reduce((total, index) => total + (input.messages[index].contextImages?.filter(image => image.src.trim()).length ?? 0), 0) > 3) return missing;
  } else {
    for (let i = input.messages.length - 1; i >= 0; i -= 1) {
      const images = input.messages[i].contextImages?.filter(image => image.src.trim()) ?? [];
      if (images.length === 0) continue;
      if (images.length > 3 || (images.length > 1 && !/这些|这几张|全部|所有|两张|三张|多张|各图/.test(input.prompt))) return missing;
      // 同一用户轮有多条未编号结果，无法证明“这张”唯一对应哪一条。
      const owner = associatedUserIndex(input.messages, i);
      if (input.messages.slice(owner + 1, i).some(message => message.contextImages?.some(image => image.src.trim()))) return missing;
      selected.push(i);
      break;
    }
  }
  if (selected.length === 0) return missing;

  const userIndices = new Set<number>();
  for (const index of selected) {
    const owner = associatedUserIndex(input.messages, index);
    for (const user of relatedUserChain(input.messages, owner)) userIndices.add(user);
    for (let user = index + 1; user < input.messages.length; user += 1) {
      const message = input.messages[user];
      if (message.role !== "user") continue;
      if (dependsOnPreviousUser(message.content)) {
        for (const related of relatedUserChain(input.messages, user)) userIndices.add(related);
      } else if (!/^\s*(?:好(?:的)?|可以|谢谢|收到|明白|我稍后会选择方案|我稍后再选|稍后再选)[。.!！\s]*$/.test(message.content)) {
        // 未建立依赖的后续话题不能让“刚才”跳回旧图；仅忽略无新要求的确认。
        return missing;
      }
    }
  }
  const inheritedSources = Array.from(userIndices).flatMap(index => {
    const message = input.messages[index];
    return /参考|根据(?:这|附件)|基于(?:这|附件)|附件/.test(message.content)
      ? (message.contextImages ?? []).filter(image => image.src.trim()) : [];
  });
  const historyMessages: ImageHistoryMessage[] = Array.from(userIndices).sort((a, b) => a - b).map(index => userText(input.messages[index]));
  const references: AssistantImageReference[] = [];
  for (const i of selected) {
    const message = input.messages[i];
    const images = message.contextImages!.filter(image => image.src.trim());
    if (message.role === "user") {
      const user = historyMessages[Array.from(userIndices).sort((a, b) => a - b).indexOf(i)];
      if (user) user.contextImages = images;
    } else {
      historyMessages.push({ ...message, contextImages: images });
    }
    for (const image of images) {
      if (!references.some(reference => reference.src === image.src)) references.push({ ...image, id: `history-reference-${references.length}` });
    }
  }
  for (const image of inheritedSources) {
    if (!references.some(reference => reference.src === image.src)) references.push({ ...image, id: `history-reference-${references.length}` });
  }
  for (const image of references) {
    const owners = new Set(input.messages.flatMap((message, index) => message.contextImages?.some(candidate => candidate.src === image.src)
      ? [associatedUserIndex(input.messages, index)] : []));
    if (owners.size > 1) return missing;
  }
  if (references.length > 3) return missing;
  if (requiresHistoricalSource && !historyMessages.some(message => message.role === "user" && message.content.trim())) return missing;
  return { needsHistory, references, historyMessages, missingContext: false };
}

export function buildAssistantImagePrompt(input: { userPrompt: string; imagePrompt: string; historyMessages?: ImageHistoryMessage[] }): string {
  const userHistory = input.historyMessages?.filter(message => message.role === "user").map(message => message.content).filter(Boolean).join("\n\n");
  // 自由模型改写不属于可信生成内容，即使声明“原文优先”也不能把冲突主题传给图片模型。
  if (!userHistory) return `${input.userPrompt}\n\n${buildAssistantTextBoundary()}`;
  return [
    "用户当前原始需求（最高约束，必须完整遵守）：",
    input.userPrompt,
    "关联原图的历史用户原话（按时间先后排列；历史之间冲突时以较晚用户要求为准，与当前原话冲突时以当前原话为准；历史出图数量仅供本次执行分组继承，不重复执行旧任务）：",
    userHistory,
    "以实际参考附件和用户原话为唯一内容依据，不使用自由模型改写替换主体、文字、编号或构图要求。",
    buildAssistantTextBoundary(),
  ].join("\n\n");
}

export type AssistantImageSlot = { category?: string; variantIds?: number[] };

export function planAssistantImageOutputs(input: { prompt: string; selectorCount: number }): {
  count: number;
  slots: AssistantImageSlot[] | null;
  totalVariants?: number;
  variantsPerImage?: number;
} {
  // 明确分图张数优先，再找输出动词及独立张数名词，避免输入图或类内款数抢占。
  const number = "(\\d+|[一壹两俩二贰三叁四肆五六七八九十]+)";
  const isInputQuantity = (index: number) => {
    const clausePrefix = input.prompt.slice(0, index).split(/[，。,.!！?？;；\n]/).at(-1) ?? "";
    return /参考|上传|现有|已有|我有/.test(clausePrefix)
      && !/(?:生成|产出|输出|绘制|制作|设计|创作|渲染|画|做|给我|我要)/.test(clausePrefix);
  };
  // 显式非法数量不能被后续正则跳过、取绝对值或回落到选择器。
  const quantityRequests = input.prompt.matchAll(new RegExp(`(?:生成|产出|输出|绘制|制作|设计|创作|渲染|画|做|来|给我|要|出|分(?:成|为)?|拆(?:成|为)?|共|总计|每(?:一)?(?:张|幅)\\s*(?:图片|图像|图)?\\s*(?:呈现|展示|包含|放|设计|生成)?)\\s*([\\-−负]?\\s*(?:\\d+|[零〇一壹两俩二贰三叁四肆五六七八九十百千万亿]+))\\s*(?:张|幅|(?:个|种|款)?方案)`, "g"));
  for (const match of Array.from(quantityRequests)) {
    if (isInputQuantity(match.index!)) continue;
    const raw = match[1].replace(/\s/g, "");
    if (/^[-−负]/.test(raw) || /^(?:0+|[零〇]+)$/.test(raw) || /[百千万亿]/.test(raw)) {
      throw new Error("图片或方案数量无效或超出支持范围，本次未提交图片任务。请使用正整数并确认图片张数不超过9张。");
    }
  }
  const outputCount = new RegExp(`(?:生成|产出|输出|绘制|制作|设计|创作|渲染|画|做|来|给我|要|出)\\s*(?:个|出)?\\s*${number}\\s*(?:张|幅)`).exec(input.prompt);
  const nounCounts = Array.from(input.prompt.matchAll(new RegExp(`(?<![\\d一壹两俩二贰三叁四肆五六七八九十百千万零])${number}\\s*(?:张|幅)\\s*(?:不同的?|风格各异的?|[^\\s，。,.!！?？]{0,6}?的)?\\s*(?:图|照片|海报|插画|插图|效果图|主图|封面|壁纸|头像|方案|设计|变体|版本|候选|样图|配图|渲染图|作品)`, "g")));
  const outputNounCounts = nounCounts.filter(match => {
    const prefix = input.prompt.slice(0, match.index).trimEnd();
    return !isInputQuantity(match.index!) && !/(?:这|那|把|将|用|参考|上传|基于|根据|融合|合并|结合|拼接|对比|以上|上面|下面|前|后|的|有)\s*$/.test(prefix);
  });
  const nounCount = outputNounCounts[0];
  const totalCount = Array.from(input.prompt.matchAll(new RegExp(`(?:共|一共|总共)\\s*${number}\\s*(?:张|幅)`, "g")))
    .find(match => !isInputQuantity(match.index!));
  const groupedCounts = Array.from(input.prompt.matchAll(new RegExp(`(?:分(?:成|为)?|拆(?:成|为)?)\\s*${number}\\s*(?:张|幅)(?:\\s*(?:图片|图像|图))?`, "g")));
  const rawCount = (groupedCounts[0] ?? outputCount ?? totalCount ?? nounCount)?.[1];
  const digits: Record<string, number> = { 一: 1, 壹: 1, 两: 2, 俩: 2, 二: 2, 贰: 2, 三: 3, 叁: 3, 四: 4, 肆: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const readNumber = (raw: string): number => {
    if (/^\d+$/.test(raw)) return Number(raw);
    if (raw.includes("十")) {
      const [tens, ones] = raw.split("十");
      return (tens ? digits[tens] : 1) * 10 + (ones ? digits[ones] : 0);
    }
    return digits[raw];
  };
  const explicitCount = rawCount ? readNumber(rawCount) : undefined;
  const resolved = resolveImageCountFromPromptAndSelector({
    // 已检查过的张数不再交给只识别单个中文字的共享解析器，防止十一被读成一。
    prompt: explicitCount !== undefined ? `生成${Math.min(explicitCount, 99)}张图` : input.prompt.replace(new RegExp(`${number}\\s*(?:张|幅)`, "g"), ""),
    selectorCount: input.selectorCount,
    max: 99,
  });
  const requested = explicitCount ?? resolved.requested ?? (Number.isFinite(input.selectorCount) ? Math.round(input.selectorCount) : resolved.count);
  if (requested > 9) {
    throw new Error(`本次请求 ${requested} 张图片，最多支持 9 张；尚未生成任何图片，请减少张数后重试。`);
  }
  const count = resolved.count;
  // 去掉局部否定短语后再识别正向要求；不因“不分开”命中“分开”。
  const separationIntent = input.prompt.replace(/(?:不要|不用|无需|不必|不能|不需要|不)\s*(?:分开|单独|独立)(?:呈现|生成|输出)?|(?:do\s+not|don't|no\s+need\s+to)\s+(?:separate|individually)/gi, "");
  const separate = /分开|单独|独立|不要混|不混|separat(?:e|ely)|individual/i.test(separationIntent);
  const categories = requestedImageCategories(input.prompt);
  if (categories.length === 0) {
    const perImageMatches = Array.from(input.prompt.matchAll(new RegExp(`每(?:一)?(?:张|幅)\\s*(?:图片|图像|图)?\\s*(?:呈现|展示|包含|放|设计|生成)?\\s*${number}\\s*(?:个|种|款)?方案`, "g")));
    const totalVariantMatches = Array.from(input.prompt.matchAll(new RegExp(`(?:生成|设计|制作|创作|输出|共|一共|总共|总计)\\s*${number}\\s*(?:个|种|款)方案`, "g")))
      .filter(match => !perImageMatches.some(perImage => match.index! >= perImage.index! && match.index! < perImage.index! + perImage[0].length));
    // 只有明确图片张数和总量/每图数量同时出现才分组，不改变普通批量或原图编号类别。
    if (explicitCount !== undefined && (perImageMatches.length > 0 || totalVariantMatches.length > 0)) {
      const totals = totalVariantMatches.map(match => readNumber(match[1]));
      const perImageCounts = perImageMatches.map(match => readNumber(match[1]));
      const imageCounts = [...groupedCounts, ...outputNounCounts, ...(outputCount ? [outputCount] : []), ...(totalCount ? [totalCount] : [])].map(match => readNumber(match[1]));
      const totalVariants = totals[0] ?? count * perImageCounts[0];
      const variantsPerImage = perImageCounts[0] ?? totalVariants / count;
      if (imageCounts.some(value => value !== count) || totals.some(value => value !== totalVariants)
        || perImageCounts.some(value => value !== variantsPerImage) || !Number.isInteger(variantsPerImage)
        || variantsPerImage < 1 || totalVariants !== count * variantsPerImage) {
        throw new Error("方案总数、图片张数与每图方案数不一致，本次未提交图片任务。请确认分组数量后重试。");
      }
      return {
        count,
        totalVariants,
        variantsPerImage,
        slots: Array.from({ length: count }, (_, index) => ({
          variantIds: Array.from({ length: variantsPerImage }, (_, offset) => index * variantsPerImage + offset + 1),
        })),
      };
    }
  }
  if (categories.length > 0) {
    if (new Set(categories.map(category => String(Number(category)))).size !== categories.length) {
      throw new Error("编号方案重复，本次未提交图片任务。请每个类别只指定一次。");
    }
    if (categories.length === 1) {
      return { count, slots: Array.from({ length: count }, () => ({ category: categories[0] })) };
    }
    // 多编号不等于要求逐类拆图；融合或未指定分开时保留原批量语义。
    // 下发仍必须消费全部已验证类别，不能退回仅含第一类的顶层提示词。
    if (!separate) {
      return { count, slots: count > 4 ? Array.from({ length: count }, () => ({})) : null };
    }
    if (categories.length !== count) {
      throw new Error("编号类别数与图片张数不一致，本次未提交图片任务。请明确每个类别的独立出图张数。");
    }
    return { count, slots: categories.map(category => ({ category })) };
  }
  return { count, slots: count > 4 || separate ? Array.from({ length: count }, () => ({})) : null };
}

/** 只信任已精确关联的用户原话，不把任何类别的旧模型提示词当作内容约束。 */
export function assistantCategorySourcePrompt(messages: ImageHistoryMessage[]): string {
  return messages.filter(message => message.role === "user").map(message => message.content).filter(Boolean).join("\n");
}

/** 在创建任何张位前验证整批，避免先收第一类费用后才发现后续缺类。 */
export function prepareAssistantCategoryPrompts(input: {
  categories: string[];
  decision: CreativeIntentDecision | null;
  referenceCount: number;
  userPrompt: string;
  sourcePrompt: string;
  sourceMessages?: ImageHistoryMessage[];
  /** 实际发给图片模型的附件顺序，元素是读图阶段1-based序号。 */
  referenceOrder?: number[];
}): Map<string, string> {
  if (!input.categories.length) return new Map();
  if (input.decision?.mode !== "image" || !input.decision.modelImagePromptValidated) {
    throw new Error("编号延伸缺少有效读图规划，本次未提交图片任务。");
  }
  const uniqueCategories = Array.from(new Set(input.categories));
  const plans = validateAssistantVisualPlans(input.decision.imagePlans, uniqueCategories, input.referenceCount);
  const order = input.referenceOrder ?? Array.from({ length: input.referenceCount }, (_, i) => i + 1);
  if (order.length !== input.referenceCount || new Set(order).size !== input.referenceCount
    || order.some(index => !Number.isInteger(index) || index < 1 || index > input.referenceCount)) {
    throw new Error("附件顺序映射无效，本次未提交图片任务。");
  }
  return new Map(plans.map(plan => {
    const sourcePrompt = input.sourceMessages ? assistantCategorySourcePrompt(input.sourceMessages) : "";
    return [plan.category, [
      "用户当前原始需求（最高约束，必须完整遵守）：",
      input.userPrompt,
      sourcePrompt ? `【关联原图的历史用户要求，仅供追改，不重复执行历史张数】\n${sourcePrompt}` : "",
      "【结构化编号规划，仅用于定位附件中的类别和提供构图指导】\n以下规划只通过结构校验，不证明视觉语义正确；不得覆盖用户指定的主体、文字、颜色、数量或排布。若描述与实际附件或用户原话冲突，以附件和用户原话为准。",
      `【当前编号 ${plan.category} 的视觉定位，来自原图附件 ${order.indexOf(plan.sourceImageIndex) + 1}】\n${plan.visualDescription}`,
      `【仅本类的构图指导，不是替换用户内容的指令】\n${plan.imagePrompt}`,
      buildAssistantTextBoundary(),
    ].filter(Boolean).join("\n\n")];
  }));
}

/** 不要求逐类拆图时保留全部类别依据，具体融合/排布仍由用户原话决定。 */
export function buildAssistantCombinedCategoryPrompt(prompts: Map<string, string>): string {
  return Array.from(prompts, ([category, prompt]) => `【编号 ${category} 的已校验依据】\n${prompt}`).join("\n\n");
}

export function assistantBatchRequirement(plan: { totalVariants?: number; slots: AssistantImageSlot[] | null }): AssistantBatchRequirement | undefined {
  if (!plan.totalVariants || !plan.slots?.some(slot => slot.variantIds?.length)) return undefined;
  return { totalVariants: plan.totalVariants, slots: plan.slots.map(slot => slot.variantIds ?? []) };
}

/** 先校验整批，再构造任何一张提示词；缺最后一项也不能先提交第一张。 */
export function prepareAssistantBatchPlan(plan: Parameters<typeof assistantBatchRequirement>[0], decision: { batchPlan?: unknown } | null | undefined): AssistantBatchPlan | undefined {
  const requirement = assistantBatchRequirement(plan);
  return requirement ? validateAssistantBatchPlan(decision?.batchPlan, requirement) : undefined;
}

export function buildAssistantTextBoundary(): string {
  return "【画面文字边界】仅绘制用户当前原话及关联用户历史中明确要求的文案、或明确要求保留的原图可见文字；历史冲突以较晚要求为准，当前要求优先。不得自拟或翻译文案，不得新增英文、口号、品牌、水印、说明字幕；背景道具、书脊、招牌、服饰同样适用。用户明确要求创作文案时才可在该授权范围内创作。方案序号和内部规划标签默认不画入图片，用户明确要求可见编号时除外。";
}

export function buildAssistantImageSlotPrompt(input: { prompt: string; index: number; total: number; category?: string; variantIds?: number[]; totalVariants?: number; variantsPerImage?: number; batchPlan?: AssistantBatchPlan }): string {
  const textBoundary = buildAssistantTextBoundary();
  const assigned = input.batchPlan && input.variantIds?.length ? input.variantIds.map(id => {
    const variant = input.batchPlan!.variants.find(item => item.variantId === id);
    if (!variant) throw new Error("整批方案分配缺项，本次未提交图片任务。");
    return `内部方案 ${id}：${variant.designDescription}\n与整批其他方案的区别（仅允许用户授权变化的维度）：${variant.distinction}`;
  }).join("\n\n") : "";
  const batchScope = assigned ? `\n\n【已校验整批规划中仅分配给本张的执行细化】\n${assigned}\n这些细化仅在符合用户原话与实际附件时执行，不能覆盖主体、文案、指定构图或风格；不自行回退到通用场景。内部序号不作为额外画面文字。` : "";
  if (input.variantIds?.length) {
    const ids = input.variantIds;
    return `${input.prompt}\n\n【本次实际执行范围，以本段分组为准】\n当前仅执行第 ${input.index + 1}/${input.total} 张独立图片。本张仅呈现 ${input.variantsPerImage ?? ids.length} 个新方案：方案 ${ids[0]}–${ids[ids.length - 1]}（${ids.join("、")}）。\n共 ${input.totalVariants} 个方案是整批总量，不是每张数量；不要在当前图片中绘制整批方案或其他张位的方案。编号为本次新生成方案的序号，不是参考图中的既有类别。\n本张内完整并列呈现所分配的方案，全部依据同一参考附件；只输出当前这一张图片。${batchScope}\n\n${textBoundary}`;
  }
  const scope = input.category
    ? `本张只呈现参考图中编号 ${input.category} 对应的一个方案大类。只做该大类的延伸，不得混入其他编号或其他大类。原需求中每类的方案数量必须保留；若每类要求五个方案，就在本张内完整呈现该类的五个方案。`
    : "本次只生成一张独立图片，不要把整批图片拼成一张，不要制作整批结果的拼图或总览。";
  return `${input.prompt}\n\n当前仅执行第 ${input.index + 1}/${input.total} 张独立图片。${scope}\n本次只输出当前这一张，不要在本张中混排其他输出张位的内容。\n\n${textBoundary}`;
}

export function shouldEditAssistantReferences(input: {
  prompt: string;
  referenceCount: number;
  count: number;
  isSameStyle: boolean;
}): boolean {
  if (input.referenceCount < 2 || input.count !== 1 || input.isSameStyle || VARIATION_REQUEST.test(input.prompt)) return false;
  // 并列排布与海报重构属于参考创作，不能附加编辑路径的“不许左右并排”约束。
  if (/左右|并排|并列|拼贴|拼图|对比|排版|重构|重新(?:设计|创作)|海报|side.by.side|collage|poster/i.test(input.prompt)) return false;
  const action = input.prompt.replace(/(?:不要|不用|无需|不必|不能|不需要|不)\s*(?:局部(?:重绘|修改|编辑)|替换|更换|换|修改|编辑|改动)/g, "");
  return /局部(?:重绘|修改|编辑)|(?:以|用|作为|保留)[^，。.!！?？]{0,16}底图|(?:替换|更换|换|修改|改变|改为|改成|移除|去掉)[^，。.!！?？]{0,12}(?:背景|颜色|服装|衣服|鞋|文字|标志)|(?:背景|颜色|服装|衣服|鞋|文字|标志)[^，。.!！?？]{0,8}(?:替换|更换|改为|改成)|穿上|戴上|贴到|添加到|放到[^，。.!！?？]{0,12}(?:图|照片)/.test(action);
}
