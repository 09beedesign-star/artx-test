import { callLLM, generateImages, type GeneratedImageResult } from "@/lib/ai";
import { DEFAULT_IMAGE_MODEL_ID } from "../../../shared/image-models";
import { DEFAULT_TEXT_MODEL } from "../../../shared/text-models";
import { AUTO_RATIO_VALUE, resolveImageRatio } from "../../../shared/image-ratios";
import { buildAssistantBatchPlanInstruction, buildAssistantVisualPlanInstruction, validateAssistantBatchPlan, validateAssistantVisualPlans, type AssistantBatchPlan, type AssistantBatchRequirement, type AssistantVisualPlan } from "./assistant-visual-plan";

export type CreativeIntentMode = "text" | "image" | "reference_search";

export type CreativeIntentDecision = {
  mode: CreativeIntentMode;
  reply?: string;
  imagePrompt?: string;
  imagePlans?: AssistantVisualPlan[];
  batchPlan?: AssistantBatchPlan;
  /** 仅表示原始模型正文通过结构校验，不证明视觉语义正确。 */
  modelImagePromptValidated?: boolean;
  searchQuery?: string;
  followUp?: string;
  reason?: string;
  confidence?: "high" | "medium" | "low";
  /**
   * 多图融合时，哪一张引用图应当作为「被改造的底图」，从 1 开始计数。
   *
   * 为什么必须由大模型来定：调用方原先写死取**最后一张**当画布
   * （`assistantImages[length - 1]`）。可用户的心智是按语义分的，不是按顺序分的——
   * 「让[脚]穿上[红鞋]」里脚是底图、鞋是素材，但脚恰好排在第一张，
   * 于是鞋被当成了画布，产出一双凭空捏造的鞋，脚反而被降级成参考素材。
   *
   * 只有真正看过画面、也读过文案的模型才分得清谁是主体、谁是要贴上去的东西，
   * 所以这里让它顺带把结论带回来。缺省/越界时调用方回退到原来的「最后一张」。
   */
  targetImageIndex?: number;
};

/**
 * 一条可带图的对话历史。
 *
 * `contextImages` 是这轮真正涉及的画面（生成结果 / 选中的参考图），
 * `contextImagePrompt` 是生图实际用的完整提示词（可能被大模型改写过，
 * 与用户原话不同）—— 后续轮次要在上一版基础上追改，必须知道上一版画了什么。
 */
export type AssistantHistoryMessage = {
  role: "user" | "assistant";
  content: string;
  contextImages?: Array<{ src: string; title?: string }>;
  contextImagePrompt?: string;
};

/**
 * 历史里最多回传几张图。
 *
 * 取 3 是个折中：既能支撑「这张再暗一点」「换回上一张的构图」这类追改，
 * 又不至于每轮都把八轮的图全塞进请求，拖慢响应并推高费用。
 * 超出的图不是丢掉，而是降级成文字描述（见 buildAssistantContext）。
 */
export const MAX_CONTEXT_IMAGES = 3;

/** 历史最多**逐字**回溯几条消息。更早的不丢弃，压缩成摘要（见下）。 */
export const MAX_CONTEXT_MESSAGES = 8;

/**
 * 摘要里最多容纳几条被压缩的旧消息。
 *
 * 压缩本身也要有上界，否则聊到第 200 轮时摘要自己会长成新的上下文炸弹 ——
 * 📌 **「压缩」如果没有上界，它只是把溢出推迟发生，不是解决溢出。**
 */
export const MAX_SUMMARIZED_MESSAGES = 40;

/** 单条消息进摘要时保留的字符数，超出截断。 */
const SUMMARY_LINE_CHARS = 60;

/** 摘要段的角色标签。 */
const SUMMARY_ROLE_LABEL: Record<"user" | "assistant", string> = {
  user: "我",
  assistant: "你",
};

/**
 * 把溢出窗口的旧消息压成一条摘要消息。
 *
 * 【为什么不能直接 slice 掉】
 * 用户要求「上下文限制如果超过，根据大模型自主流程进行压缩」。
 * 原实现是 `messages.slice(-8)`：第 9 轮之前的内容**凭空消失且毫无痕迹**，
 * 模型不知道自己忘了东西，用户也收不到任何提示 ——
 * 📌 **静默丢弃和压缩在日志里长得一模一样，区别只在模型还记不记得。**
 *
 * 摘要刻意保留三类信息，因为它们是后续追改唯一的锚点：
 *   1. 发言顺序与角色（谁提的要求）；
 *   2. 生图用的完整提示词（`contextImagePrompt`）—— 追改要在它基础上改；
 *   3. 每轮出了几张图 —— 用户说「回到第二版」时得对得上号。
 *
 * ⚠️ 图本身不进摘要：base64 塞进摘要文本会瞬间撑爆请求体，
 * 而且真正需要「看见」的图已由 MAX_CONTEXT_IMAGES 配额保障。
 */
export function summarizeOverflowMessages(
  overflow: AssistantHistoryMessage[]
): string {
  if (overflow.length === 0) return "";

  // 只摘要最近的一段：太老的内容对当前追改几乎没有指代价值。
  const droppedCount = Math.max(0, overflow.length - MAX_SUMMARIZED_MESSAGES);
  const kept = overflow.slice(-MAX_SUMMARIZED_MESSAGES);

  const lines = kept.map(message => {
    const label = SUMMARY_ROLE_LABEL[message.role] || message.role;
    const raw = (message.content || "").replace(/\s+/g, " ").trim();
    const text =
      raw.length > SUMMARY_LINE_CHARS
        ? `${raw.slice(0, SUMMARY_LINE_CHARS)}…`
        : raw;

    const extras: string[] = [];
    if (message.contextImagePrompt) {
      extras.push(`提示词：${message.contextImagePrompt}`);
    }
    const imageCount = message.contextImages?.length || 0;
    if (imageCount > 0) extras.push(`出图 ${imageCount} 张`);

    const suffix = extras.length > 0 ? `（${extras.join("；")}）` : "";
    return `- ${label}：${text}${suffix}`;
  });

  const header =
    droppedCount > 0
      ? `以下是本次对话更早的内容摘要（另有更早的 ${droppedCount} 条已略去）：`
      : "以下是本次对话更早的内容摘要：";

  return [header, ...lines].join("\n");
}

/**
 * 把画布助手的消息列表转换成「带图的对话上下文」。
 *
 * 【为什么需要它】
 * 用户反馈：「每个循环问答只有一问一答，我需要关联上下文」。
 * 根因有三处，缺一不可：
 *   1. 出图成功后只写回一句「已根据你的请求生成图片：xxx」，**图没进历史**；
 *   2. 联网搜到的参考图只存在 `referenceOptions` 字段里，**从不进上下文**；
 *   3. `LLMMessage.content` 原本只能是纯字符串，历史**根本装不下图**。
 *
 * 于是模型每轮只能看见几句干巴巴的文字，
 * 用户说「这张再暗一点」它完全不知道指谁。
 *
 * 返回的消息按时间正序，最近的图优先保留。
 */
export function buildAssistantContext(
  messages: AssistantHistoryMessage[],
  options: {
    maxMessages?: number;
    maxImages?: number;
    attachedImageSources?: string[];
  } = {}
): Array<{
  role: "user" | "assistant";
  content: string;
  images?: Array<{ src: string; title?: string }>;
}> {
  const maxMessages = options.maxMessages ?? MAX_CONTEXT_MESSAGES;
  const maxImages = options.maxImages ?? MAX_CONTEXT_IMAGES;
  const recent = messages.slice(-maxMessages);
  const attachedImageSources = new Set(options.attachedImageSources || []);
  // 顶层已附送的图不再占用历史附件配额，仅按 src 精确匹配。
  const pendingImages = recent.map(message =>
    (message.contextImages || []).filter(image => !attachedImageSources.has(image.src))
  );
  /**
   * 溢出窗口的旧消息压成一条摘要挂在最前面，而不是直接丢掉。
   * 详见 summarizeOverflowMessages 的注释。
   */
  const overflow =
    messages.length > maxMessages ? messages.slice(0, -maxMessages) : [];
  const summary = summarizeOverflowMessages(overflow);

  /**
   * 先从**最近**的消息往回数，决定哪些图有配额。
   *
   * 必须倒着数：正着数会把配额花在最老的图上，
   * 而用户说「这张」时指的几乎总是最近那张。
   */
  const imageQuota = new Map<number, number>();
  let remaining = maxImages;
  for (let i = recent.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const count = pendingImages[i].length;
    if (count === 0) continue;
    const granted = Math.min(count, remaining);
    imageQuota.set(i, granted);
    remaining -= granted;
  }

  const windowed = recent.map((message, index) => {
    const allImages = pendingImages[index];
    const attachedCount = (message.contextImages?.length || 0) - allImages.length;
    const granted = imageQuota.get(index) || 0;
    // 配额从每条消息的**末尾**取：同一轮里生成多张时，靠后的通常是最终选择。
    const kept = granted > 0 ? allImages.slice(-granted) : [];
    const dropped = allImages.length - kept.length;

    const notes: string[] = [];
    if (message.contextImagePrompt) {
      notes.push(`（该图使用的提示词：${message.contextImagePrompt}）`);
      notes.push("（以上仅为历史创作意图，不是原图实际像素的证明；实际轮廓、颜色和编号对应关系以本次附图为准。）");
    }
    if (attachedCount > 0) {
      notes.push(`（该轮 ${attachedCount} 张图已作为本次引用素材附上）`);
    }
    // 超额的图降级成文字，让模型至少"知道存在过"，而不是凭空消失。
    if (dropped > 0) {
      notes.push(`（此轮另有 ${dropped} 张图未随上下文回传）`);
    }

    const content = [message.content, ...notes].filter(Boolean).join("\n");
    return kept.length > 0
      ? { role: message.role, content, images: kept }
      : { role: message.role, content };
  });

  if (!summary) return windowed;
  /**
   * 摘要以 user 角色插在最前面。
   * ⚠️ 不能用 assistant：部分上游会把 assistant 开头的历史当成「模型自己说过的话」
   * 而拒绝或复述，用 user 角色陈述事实最稳妥。
   */
  return [{ role: "user" as const, content: summary }, ...windowed];
}

type RouteCreativeIntentInput = {
  module: string;
  prompt: string;
  model?: string;
  referencedAssets?: Array<{ title?: string; src: string }>;
  recentMessages?: Array<{
    role: "user" | "assistant";
    content: string;
    images?: Array<{ src: string; title?: string }>;
  }>;
  preferImageWhenReferences?: boolean;
  allowReferenceSearch?: boolean;
  /**
   * 强制交给大模型判断，跳过所有正则短路。
   *
   * 背景：图文混排提示词（引用图标签 + 文案按前后顺序穿插）光靠正则判不准。
   * 默认链路里 `preferImageWhenReferences` 会在「有引用图」时直接 early return
   * mode:"image"，**根本不调用 LLM** —— 这样图和文字之间的关系
   * （到底是「照着这张图画一张新的」还是「分析这张图里的问题」）完全没被理解过。
   *
   * 打开这个开关后，正则只用来做提示，最终由 claude-opus-5 读图 + 读文案后裁决，
   * 并顺带把整段图文混排改写成图片模型能吃的 imagePrompt。
   */
  forceModelDecision?: boolean;
  /** 仅右助手编号延伸传入；其他入口不改变协议。 */
  requiredImageCategories?: string[];
  batchRequirement?: AssistantBatchRequirement;
};

/**
 * 明确的「生图」表达。
 *
 * 【2026-09-11 重写】原来这条正则匹配的是**名词**（海报|图片|图像|视觉|logo|banner…），
 * 于是任何**谈论**视觉话题的句子都被判成要出图。实测 12 句普通提问有 10 句被误判：
 *   「这张图片是什么意思」→ 命中「图片」→ 出图（用户只是提问）
 *   「什么是 logo 设计的基本原则」→ 命中「logo」→ 出图
 *   「banner 一般用什么尺寸」→ 命中「banner」→ 出图
 *   「图片模型怎么收费」→ 命中「图片」→ 出图
 *
 * 现在只匹配**动词 + 宾语**的祈使结构，即「用户要求产出一个图形物料」。
 * 光出现名词不再触发，必须有明确的创作动词。
 */
const DIRECT_IMAGE_PATTERN = new RegExp(
  [
    // 创作动词 +（量词）+（修饰语）+ 视觉名词：画一张海报 / 生成产品图 / 做个 banner
    "(?:画|绘制|生成|制作|做|出|渲染|设计|来|帮我画|帮我生成|帮我做)" +
      "\\s*(?:一)?[张个幅份组套页]?\\s*[^，,。.!！?？]{0,12}?" +
      "(?:海报|图片|图像|封面|主图|插画|产品图|详情页|KV|banner|logo|主视觉|宣传图|广告图|样机|排版图|配图|头像|壁纸|图标|icon|贴纸|表情包|名片|传单|易拉宝|展架|长图)",
    // 视觉名词 + 生成动词后缀：海报生成 / 封面设计一下 / 主视觉画出来
    "(?:海报|封面|主图|插画|产品图|详情页|KV|banner|logo|主视觉|宣传图|广告图|样机|排版图|头像|壁纸|图标|贴纸|表情包)" +
      "\\s*[^，,。.!！?？]{0,6}?(?:生成|制作|设计一[下张个]|画出来|做出来)",
    // 图像操作类动词：这些词本身只用于操作图片，无歧义
    "扩图|抠图|去背景|换背景|重绘|局部重绘|图生图|文生图|放大重绘",
    // 改图祈使句：「把这张图的背景换成海边」「把图片调成暖色调」
    // 必须同时具备「把」+「图」+「换/改成」三要素，纯提问不会长成这样。
    "把(?:这|那)?[一张幅]{0,2}(?:图|图片|照片)[^，,。.!！?？]{0,10}?(?:换成|改成|替换成|变成|调成|换为|改为)",
    // 创作动词 + 量词且后面没有宾语：「帮我重新画一张」「再生成一张。」
    // 动词后直接收尾，不存在「在谈论」的可能，只可能是要图。
    "(?:重新|再|另|又)?(?:画|绘制|生成|制作|渲染)\\s*一[张个幅份组套页]\\s*(?:$|[，,。.!！?？])",
    // 「帮我画」「帮我绘制」本身就是无歧义的创作祈使
    "帮我(?:画|绘制)|画出来|画一下|绘制一下",
    // 「延展 / 出图 / 渲染」独立成词时仍视为生图诉求
    "(?:^|[^\\w])(?:延展|出图|渲染)(?:$|[^\\w])",
  ].join("|"),
  "i"
);

/**
 * 明确的「文字回复」表达。
 *
 * 【2026-09-11 扩充】原表只有「分析|解释|优化…」这类动词，
 * 而「是什么」「有几个」「多少钱」这种最典型的提问反倒不在列，
 * 只能靠 LLM 兜底 —— 可 LLM 又被前面的生图正则抢先了，于是必然误判。
 */
const DIRECT_TEXT_PATTERN = new RegExp(
  [
    // 原有的讨论型动词
    "分析|解释|优化|建议|拆解|怎么做|为什么|回答|文案|改写|总结|思路|策略|方案|提炼|翻译|校对|润色",
    // 疑问词：中文提问的最强信号
    "是什么|什么是|是啥|怎么样|如何|怎样|为何|哪些|哪个|哪一|多少|几个|几天|几种|几张|多大|多高|多长|多久|多重|好不好|对不对|行不行|能不能|可不可以|是否|有没有|要不要",
    // 讨论 / 咨询型名词
    "区别|差异|对比|比较|优缺点|利弊|原理|含义|意思|定义|概念|教程|步骤|流程|注意事项|怎么用|怎么办|怎么写|怎么算|收费|价格|多少钱|报价",
    // 句末问号：最直接的提问信号
    "[?？]\\s*$",
  ].join("|"),
  "i"
);

/**
 * 极简的「要一个具体物体的图」表达，如「画一只戴帽子的橘猫」。
 *
 * 【2026-09-11 收紧】原来是 `^…一(?:个|只|张|…).{1,24}$`，尾部完全不设限，
 * 于是「一个星期有几天」「一张 A4 纸有多大」「一个人如何提高审美」全被判成生图。
 *
 * 现在要求：必须带创作动词，且内容里不得出现谓语/疑问字
 * （有|是|能|会|要|该|吗|呢|？），因为「一X + 谓语」几乎必然是陈述句或疑问句，
 * 而不是画面描述。长度上限也从 24 收到 20。
 */
const SIMPLE_IMAGE_OBJECT_PATTERN =
  /^(?:请)?(?:帮我)?(?:输入|生成|画|做|来)\s*一(?:个|只|张|幅|位|件|款|辆|朵|棵|条|匹)[^有是能会要该吗呢？?]{1,20}$/i;

/**
 * 纯名词短语式的生图（无动词，如「一只戴礼帽的橘猫」）。
 *
 * 单独拆出来是因为它比带动词的情况危险得多 ——
 * 没有动词就没有「用户要我做事」的信号，全靠名词短语的形态来赌。
 * 所以这里卡得最死：不得含任何谓语动词、疑问字、标点。
 */
const NOUN_PHRASE_IMAGE_PATTERN =
  /^一(?:个|只|张|幅|位|件|款|辆|朵|棵|条|匹)[^，,。.!！?？有是能会要该吗呢几多少如何怎]{2,20}$/i;

// 「给我」不是动作：只有其后直接接数量宾语，才能确定是在索取图片。
// 其余主题/动作边界不清的表达交给模型，不能把「给我解释…图片」当索图。
const REFERENCE_REQUEST_ACTION_PATTERN =
  /^(?:帮我|为我)?(?:(?:给我|发我)(?:一些|几张|一组|(?:\d{1,3}|[一二两三四五六七八九十]{1,3})[张幅]|些|点)|(?:提供|推荐|找|搜索|搜|抓取|抓|收集)(?:一下|一些|几张|一组|一张|些|点)?)[^，,。.!！?？\n]{0,80}(?:图片|照片|参考图|参考图片|壁纸|配图|素材图|素材|灵感|案例|样例|范例)(?:供我参考|作为参考|参考一下|看看)?$/i;

const COMPLETE_IMAGE_ACTION_PATTERN = new RegExp(
  `^(?:帮我|为我|给我)?(?:${DIRECT_IMAGE_PATTERN.source})(?:一下)?$`,
  "i"
);
const REQUEST_WRAPPER_PATTERN =
  /^(?:请|麻烦)?\s*(?:(?:你|您)?(?:能不能|可不可以|是否可以|可以|能否|能)\s*)?(?:请|麻烦)?\s*/;
const NON_ACTION_PATTERN = /不要|别(?:给|画|生成|搜|找)|不需要|不用|而不是|[“”「」『』"']|^(?:帮我|给我|为我)?不/;

function isCompleteImageAction(action: string) {
  return COMPLETE_IMAGE_ACTION_PATTERN.test(action) || SIMPLE_IMAGE_OBJECT_PATTERN.test(action) ||
    /^(?:帮我)?把(?:这|那)?[一张幅]{0,2}(?:图|图片|照片)[^，,。.!！?？\n]{0,10}?(?:换成|改成|替换成|变成|调成|换为|改为)[^，,。.!！?？\n]+$/.test(action);
}

function hasRequestTextSignal(action: string) {
  // 「给我几张照片」的几张是宾语数量，不是「照片有几张」的咨询谓语。
  const semanticAction = REFERENCE_REQUEST_ACTION_PATTERN.test(action)
    ? action.replace(/^(?:帮我|为我)?(?:给我|发我|提供|推荐|找|搜索|搜|抓取|抓|收集)(?:一下)?几张/, "")
    : action;
  return DIRECT_TEXT_PATTERN.test(semanticAction) || /[吗呢]\s*$/.test(action) || NON_ACTION_PATTERN.test(action);
}

/** 只为完整的肯定动作去掉问句外壳；宾语之后的咨询谓语和否定不得消失。 */
function unwrapPoliteRequest(prompt: string) {
  const wrapper = prompt.match(REQUEST_WRAPPER_PATTERN)?.[0] || "";
  const body = prompt.slice(wrapper.length).trim();
  const candidate = body.replace(/(?:可以吗|好吗|行吗|吗|呢)?[？?！!。.]?\s*$/, "").trim();
  const completeAction = REFERENCE_REQUEST_ACTION_PATTERN.test(candidate) || isCompleteImageAction(candidate);
  if (wrapper && completeAction && !hasRequestTextSignal(candidate)) {
    return candidate;
  }
  // 非礼貌请求保留问号/吗：它们可能是在询问生成费用、能力或是否执行。
  return body;
}

function getRequestSignals(prompt: string) {
  const action = unwrapPoliteRequest(prompt);
  return {
    action,
    hasTextSignal: hasRequestTextSignal(action),
    hasImageSignal: DIRECT_IMAGE_PATTERN.test(action),
  };
}

/** 仅用于即时画布预览。不能据此触发付费请求：完整意图仍由 routeCreativeIntent 裁决。 */
export function looksLikeImagePreview(prompt: string, hasVisualHistory = false): boolean {
  const { action, hasImageSignal } = getRequestSignals(prompt.trim());
  if (!action || /[?？]|怎么|如何|什么|解释|分析|写一|提示词|(?:搜|找|推荐).*参考|(?:不要|不用|别|无需|不需要)(?:再)?(?:生成|画|做|出图)|\b(?:explain|describe|how|why|write)\b/i.test(action)) return false;
  if (hasVisualHistory && /^(?:再|继续|按(?:照)?(?:上|刚|前)|依旧|改成|换成|调成|把|调整|分成|拆成|就这样|保持)/.test(action)) return true;
  if (NOUN_PHRASE_IMAGE_PATTERN.test(action)) return true;
  const clauses = action.split(/[，,。.!！;；\n]+/).map(part => part.trim()).filter(Boolean);
  if (clauses.some(part => isCompleteImageAction(unwrapPoliteRequest(part)) && !hasRequestTextSignal(part))) return true;
  if (DIRECT_TEXT_PATTERN.test(action)) return false;
  if (hasImageSignal || /^(?:帮我|为我|给我)?(?:生成|画|绘制|设计|制作|渲染|做)\s*(?:\d+|[一二两三四五六七八九])?[张幅]|^(?:draw|render|paint)\b/i.test(action)) return true;
  return /水彩|插画|海报|摄影|写实|油画|线稿|像素画|镜头|构图|光影|景深|画风|壁纸|效果图|渲染图|主视觉|\b(?:poster|illustration|watercolou?r|cinematic|photorealistic|bokeh)\b/i.test(action)
    || (clauses.length > 1 && NOUN_PHRASE_IMAGE_PATTERN.test(clauses[0]));
}

function isExplicitReferenceRequest(prompt: string) {
  const clauses = unwrapPoliteRequest(prompt).split(/[，,。.!！\n]+/).map(clause => clause.trim()).filter(Boolean);
  // 仅忽略独立的否定生成指令；否定搜图、咨询和创作指令仍参与判定。
  const requests = clauses.filter(clause => !/^(?:请)?(?:不要|不用|不需要|别)(?:再)?(?:生成|新画|画)(?:任何)?(?:新(?:的)?)?(?:图片|图像|照片|图)?(?:了)?$/.test(clause));
  return requests.length > 0 && requests.every(clause => {
    const referenceRequest = clause
      .replace(/^(帮我|为我)去(?=找)/, "$1")
      .replace(/^我想(?=找)/, "")
      .replace(/吧$/, "")
      // 只去掉肯定索图动作紧随的数量歧义，保留咨询谓语与否定信号。
      .replace(/^((?:我)?(?:需要|想要)|(?:我)?(?:只)?(?:想|希望|需要|要)?(?:先)?(?:看看|看|浏览))几张/, "$1一些");
    const { action, hasTextSignal, hasImageSignal } = getRequestSignals(referenceRequest);
    if (hasTextSignal || hasImageSignal) return false;
    return REFERENCE_REQUEST_ACTION_PATTERN.test(action) ||
      /^(?:我)?(?:需要|想要)(?:一些|几张|一组|一张|些|点)?[^，,。.!！?？\n]{0,60}(?:参考图片|参考图|图片素材|照片素材|素材图|现成(?:的)?(?:照片|图片))$/.test(action) ||
      /^(?:我)?(?:正在|在)?(?:搜集|收集)[^，,。.!！?？\n]{0,60}(?:视觉参考|参考图片|参考图|图片素材|照片素材)$/.test(action) ||
      /^(?:我)?(?:只)?(?:想|希望|需要|要)?(?:先)?(?:看看|看|浏览)(?:一些|几张|一组|一张|些|点)?现成(?:的)?(?:照片|图片)(?:素材)?$/.test(action);
  });
}

export function getExplicitReferenceSearchDecision(prompt: string): CreativeIntentDecision | null {
  const trimmedPrompt = prompt.trim();
  if (!trimmedPrompt || !isExplicitReferenceRequest(trimmedPrompt)) return null;
  const searchQuery = buildReferenceSearchQuery(trimmedPrompt);
  return {
    mode: "reference_search",
    searchQuery,
    followUp: `我先帮你从网上抓取一组「${searchQuery}」参考图，你先选几张最接近你想法的方向，我再继续追问或直接帮你生成。`,
    reason: "命中明确参考图搜索表达",
    confidence: "high",
  };
}

/**
 * 结构化视觉规格（JSON / YAML）的字段白名单。
 *
 * 【2026-09-13 新增】用户把一整段描述画面的 JSON 贴进来时，
 * 旧逻辑必然判成文字。实测根因不是"判得保守"，而是**扫描范围错了**：
 * 正则扫的是整段输入，而 JSON 的 value 里天然塞满自然语言
 * （弹幕文案、按钮文字、占位符「说点什么...」、商品标题）。
 * 用户那段直播 UI 样机 JSON 里有一条弹幕「Neuralink进展如何？」，
 * 其中的「如何」命中 DIRECT_TEXT_PATTERN → :395 直接 return text，
 * **后面的生图正则和大模型判定一行都没执行**。
 *
 * 关键认知：JSON 的 value 是**要画进图里的素材**，不是**用户对系统说的话**。
 * 所以这里只看 **key**，不看 value —— 从根上避开 value 污染。
 */
const VISUAL_SPEC_KEYS = new Set([
  "type", "subject", "background", "ui_overlay", "layout", "composition",
  "scene", "style", "palette", "color", "colors", "lighting", "camera",
  "mood", "aspect_ratio", "ratio", "resolution", "foreground", "elements",
  "top_header", "bottom_bar", "header", "footer", "sidebar", "card",
  "title", "subtitle", "button", "buttons", "icons", "image", "images",
  "text", "typography", "font", "description", "position", "size",
  "product_card", "price", "tag", "badge", "avatar", "overlay", "frame",
]);

/**
 * 判断输入是否为「结构化视觉规格」。
 *
 * 判定条件（必须同时满足，避免把普通 JSON 数据误判成要出图）：
 *   1. 能被 JSON.parse 解析成对象（非数组、非 null）；
 *   2. 递归收集到的 key 里，命中视觉字段白名单的 **≥ 2 个**；
 *   3. 含至少一个"强视觉信号"key（type/subject/scene/layout/composition/
 *      ui_overlay/background/style），防止 `{"title":"x","description":"y"}`
 *      这种通用配置被误判。
 *
 * 只认 JSON 不认 YAML：YAML 没有可靠的轻量判别方式，误伤风险高于收益。
 * YAML 形态的规格仍会落到大模型分支，由下面新增的提示词规则兜住。
 */
export function detectVisualSpecInput(input: string): boolean {
  const trimmed = input.trim();
  // 必须是对象字面量形态，先做最廉价的排除。
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  if (trimmed.length < 20) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;

  const seenKeys = new Set<string>();
  // 深度设上限，防止畸形深嵌套输入把主线程卡住。
  const collect = (node: unknown, depth: number) => {
    if (depth > 6 || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(item => collect(item, depth + 1));
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      seenKeys.add(key.toLowerCase());
      collect(value, depth + 1);
    }
  };
  collect(parsed, 0);

  // 不用 [...seenKeys]：当前 tsconfig target 下展开 Set 会触发 TS2802。
  const matched = Array.from(seenKeys).filter(key => VISUAL_SPEC_KEYS.has(key));
  if (matched.length < 2) return false;
  const STRONG_KEYS = ["type", "subject", "scene", "layout", "composition", "ui_overlay", "background", "style"];
  return matched.some(key => STRONG_KEYS.includes(key));
}

/**
 * 把结构化视觉规格摊平成一段自然语言提示词。
 *
 * 直接把原始 JSON 丢给图片模型效果很差（括号、引号、字段名都会被当成画面内容），
 * 所以这里按 `父级 键: 值` 的层级把所有叶子值串起来，只保留人能读的部分。
 */
export function flattenVisualSpecToPrompt(input: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.trim());
  } catch {
    return input.trim();
  }
  const lines: string[] = [];
  const walk = (node: unknown, path: string[], depth: number) => {
    if (depth > 6) return;
    if (node === null || node === undefined) return;
    if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
      const label = path.join(" / ");
      lines.push(label ? `${label}: ${node}` : String(node));
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(item => walk(item, path, depth + 1));
      return;
    }
    if (typeof node === "object") {
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        walk(value, [...path, key], depth + 1);
      }
    }
  };
  walk(parsed, [], 0);
  if (!lines.length) return input.trim();
  return [
    "请严格按照以下结构化视觉规格生成一张完整的图片，所有文字内容需原样呈现且字形正确：",
    ...lines,
  ].join("\n");
}

const MODEL_SWITCH_REPLY_PATTERN =
  /切换.*模型|模型.*切换|选择.*模型|请选择.*模型|换.*模型|自主切换|手动.*切换|切到.*(生图|对话|图片)|改用.*模型/i;

function buildReferenceSearchQuery(prompt: string) {
  const cleaned = unwrapPoliteRequest(prompt)
    .replace(/吧$/, "")
    .replace(/^(?:帮我|为我|我想)?(?:去找|给我|提供|发我|推荐|搜索|找|搜|抓取|抓|收集)(?:一些|几张|一组|一张|一下)?/i, "")
    .replace(/^(?:参考图|参考图片|素材|灵感|案例|样例|范例)\s*(?:关于|有关|围绕|针对)?\s*/i, "")
    .replace(/^(?:关于|有关|围绕|针对|参考)\s*/i, "")
    .replace(/[，,。.!！?？]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return prompt.trim();
  return /(参考图|参考图片|素材|灵感|案例|样例|范例)/i.test(cleaned)
    ? cleaned
    : `${cleaned} 参考图`;
}

function extractJsonObject(raw: string) {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as Partial<CreativeIntentDecision>;
  } catch {
    return null;
  }
}

/**
 * 清洗大模型回传的 targetImageIndex。
 *
 * 模型可能回 "2"（字符串）、2.0、0、-1 甚至 null。这里只接受 >=1 的整数，
 * 其余一律丢弃返回 undefined，让调用方走自己的兜底逻辑。
 * 上界不在这里校验：本函数看不到到底有几张引用图，越界判定交给调用方。
 */
function normalizeTargetImageIndex(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) return undefined;
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

export function inferCreativeIntentDecision(raw: string, fallbackPrompt: string, options: { requireModelImagePrompt?: boolean; requiredImageCategories?: string[]; referenceCount?: number; batchRequirement?: AssistantBatchRequirement } = {}): CreativeIntentDecision {
  if (options.batchRequirement) {
    buildAssistantBatchPlanInstruction(options.batchRequirement);
    options = { ...options, requireModelImagePrompt: true };
  }
  const parsed = extractJsonObject(raw);
  if (options.requireModelImagePrompt && parsed?.mode !== "text" && parsed?.mode !== "reference_search" && parsed?.mode !== "image") {
    throw new Error("图片理解规划格式无效，本次未提交图片任务。");
  }
  const { action, hasImageSignal, hasTextSignal } = getRequestSignals(fallbackPrompt);
  const canFallbackToImage = !hasTextSignal && isCompleteImageAction(action) &&
    (hasImageSignal || SIMPLE_IMAGE_OBJECT_PATTERN.test(action));
  if (parsed?.mode === "reference_search") {
    return {
      mode: "reference_search",
      searchQuery: parsed.searchQuery?.trim() || fallbackPrompt,
      followUp: parsed.followUp?.trim(),
      reason: parsed.reason,
      confidence: parsed.confidence,
    };
  }
  if (parsed?.mode === "image") {
    const modelPrompt = typeof parsed.imagePrompt === "string" ? parsed.imagePrompt.trim() : "";
    if (options.requireModelImagePrompt && (!modelPrompt || modelPrompt === fallbackPrompt.trim())) {
      throw new Error("图片理解规划缺少有效画面描述，本次未提交图片任务。");
    }
    const plans = options.requiredImageCategories?.length
      ? validateAssistantVisualPlans(parsed.imagePlans, options.requiredImageCategories, options.referenceCount ?? 0)
      : undefined;
    const batchPlan = options.batchRequirement
      ? validateAssistantBatchPlan(parsed.batchPlan, options.batchRequirement)
      : undefined;
    return {
      mode: "image",
      imagePrompt: modelPrompt || fallbackPrompt,
      ...(batchPlan ? { batchPlan } : {}),
      ...(options.requireModelImagePrompt ? { modelImagePromptValidated: true } : {}),
      ...(plans ? { imagePlans: plans } : {}),
      reason: parsed.reason,
      confidence: parsed.confidence,
      targetImageIndex: normalizeTargetImageIndex(parsed.targetImageIndex),
    };
  }
  if (parsed?.mode === "text") {
    const reply = parsed.reply?.trim() || raw.trim();
    if (MODEL_SWITCH_REPLY_PATTERN.test(reply)) {
      return {
        mode: canFallbackToImage && !options.requireModelImagePrompt ? "image" : "text",
        reply: canFallbackToImage && !options.requireModelImagePrompt ? undefined : options.requireModelImagePrompt ? "未能完成图片理解，请确认原图清晰可读后再试。" : fallbackPrompt,
        imagePrompt: canFallbackToImage && !options.requireModelImagePrompt ? fallbackPrompt : undefined,
        reason: "拦截模型切换提示，继续自动路由",
        confidence: "medium",
      };
    }
    return {
      mode: "text",
      reply,
      reason: parsed.reason,
      confidence: parsed.confidence,
    };
  }
  if (MODEL_SWITCH_REPLY_PATTERN.test(raw)) {
    return {
      mode: canFallbackToImage && !options.requireModelImagePrompt ? "image" : "text",
      reply: canFallbackToImage && !options.requireModelImagePrompt ? undefined : options.requireModelImagePrompt ? "未能完成图片理解，请确认原图清晰可读后再试。" : fallbackPrompt,
      imagePrompt: canFallbackToImage && !options.requireModelImagePrompt ? fallbackPrompt : undefined,
      reason: "拦截模型切换提示，继续自动路由",
      confidence: "medium",
    };
  }
  return { mode: "text", reply: raw.trim() };
}

export async function routeCreativeIntent({
  module,
  prompt,
  model = DEFAULT_TEXT_MODEL,
  referencedAssets = [],
  recentMessages = [],
  preferImageWhenReferences = true,
  allowReferenceSearch = false,
  forceModelDecision = false,
  requiredImageCategories = [],
  batchRequirement,
}: RouteCreativeIntentInput): Promise<CreativeIntentDecision> {
  const trimmedPrompt = prompt.trim();
  const hasReferences = referencedAssets.length > 0;
  const referenceSearchDecision = allowReferenceSearch
    ? getExplicitReferenceSearchDecision(trimmedPrompt)
    : null;

  // 有引用图时，强制裁决必须连索图正则一起跳过，保留读图和底图判断。
  // 无引用图的明确索图仍沿用搜索短路；歧义表达始终交给模型。
  if (batchRequirement || (forceModelDecision && (hasReferences || !referenceSearchDecision))) {
    return routeCreativeIntentWithModel({
      module,
      model,
      trimmedPrompt,
      referencedAssets,
      recentMessages,
      allowReferenceSearch,
      requiredImageCategories,
      batchRequirement,
    });
  }

  if (referenceSearchDecision) {
    return referenceSearchDecision;
  }

  /**
   * 【2026-09-11 调整判定顺序】文本信号必须最先检查。
   *
   * 原顺序是「简单对象生图 → 明确生图 → 明确文本」，生图排在文本前面。
   * 于是「帮我分析一下这张海报有什么问题」同时命中两边时，
   * 先撞上生图分支直接 return，`!DIRECT_IMAGE_PATTERN` 那道保护根本执行不到。
   *
   * 现在改成文本优先：命中提问/讨论信号就直接走文字，
   * 除非句子里有**明确的创作祈使**（下面的 hasExplicitImageVerb）。
   * 这样「分析这张海报」走文字，「分析完帮我重新画一张海报」仍能出图。
   */
  /**
   * 【2026-09-13】结构化视觉规格短路 —— **必须排在文本正则之前**。
   *
   * 位置是这条修复的关键：只要先执行到 hasTextSignal 分支（:395 附近）就会
   * 直接 return text，后续代码一行都不会跑。所以放在任何正则之后都等于没改。
   *
   * 用户贴的 JSON 里弹幕文案「Neuralink进展如何？」的「如何」会命中文本正则，
   * 而它其实是要画进图里的素材，不是用户的提问。detectVisualSpecInput 只看
   * JSON 的 key 不看 value，正好绕开这类 value 污染。
   */
  if (trimmedPrompt && detectVisualSpecInput(trimmedPrompt)) {
    return {
      mode: "image",
      imagePrompt: flattenVisualSpecToPrompt(trimmedPrompt),
      reason: "命中结构化视觉规格（JSON）",
      confidence: "high",
    };
  }

  const { action, hasTextSignal, hasImageSignal } = getRequestSignals(trimmedPrompt);

  // 有咨询/否定，或创作词之后仍有未识别谓语时，都不能仅凭词命中触发付费。
  if (hasImageSignal && (hasTextSignal || !isCompleteImageAction(action))) {
    return routeCreativeIntentWithModel({
      module,
      model,
      trimmedPrompt,
      referencedAssets,
      recentMessages,
      allowReferenceSearch,
      requiredImageCategories,
      batchRequirement,
    });
  }

  // 「不要新画」只是否定生成，不是否定索图；此类现成素材诉求必须先交模型裁决。
  // 不能让否定词提前短路成聊天，否则只会声称找到了图却没有执行搜索。
  if (allowReferenceSearch && /(?:想|希望|需要|要|搜集|收集|看看)[^。！？\n]{0,60}(?:视觉参考|现成(?:的)?(?:照片|图片)|(?:图片|照片)素材)/i.test(trimmedPrompt)) {
    return routeCreativeIntentWithModel({
      module,
      model,
      trimmedPrompt,
      referencedAssets,
      recentMessages,
      allowReferenceSearch,
      requiredImageCategories,
      batchRequirement,
    });
  }

  // 只有文本信号 → 文字回复。
  if (hasTextSignal) {
    return {
      mode: "text",
      reply: trimmedPrompt,
      reason: "命中明确文本诉求",
      confidence: "high",
    };
  }

  // 只有生图信号 → 出图。
  if (hasImageSignal) {
    return {
      mode: "image",
      imagePrompt: trimmedPrompt,
      reason: "命中明确生图表达",
      confidence: "high",
    };
  }

  // 「画一只橘猫」这类带动词的极简生图。
  if (trimmedPrompt && SIMPLE_IMAGE_OBJECT_PATTERN.test(action)) {
    return {
      mode: "image",
      imagePrompt: trimmedPrompt,
      reason: "命中简单对象生图表达",
      confidence: "high",
    };
  }

  // 「一只戴礼帽的橘猫」这类纯名词短语。
  if (trimmedPrompt && NOUN_PHRASE_IMAGE_PATTERN.test(trimmedPrompt)) {
    return {
      mode: "image",
      imagePrompt: trimmedPrompt,
      reason: "命中名词短语生图表达",
      confidence: "medium",
    };
  }

  /**
   * 有引用图时的默认行为。
   *
   * 【2026-09-11 改为交给大模型】原来这里只要有引用图且没命中文本正则，
   * 就无条件 early return mode:"image"，**完全不调用 LLM**。
   * 结果是用户贴张图问「这是什么风格」也直接给他重画一张。
   *
   * 现在改成交给大模型读图 + 读文案后裁决 ——
   * 它既能分清「照着这张画一张新的」和「分析这张图」，
   * 也能在多图时顺带指认底图。正则在这个场景下本来就不够用。
   */
  if (hasReferences && preferImageWhenReferences) {
    return routeCreativeIntentWithModel({
      module,
      model,
      trimmedPrompt,
      referencedAssets,
      recentMessages,
      allowReferenceSearch,
      requiredImageCategories,
      batchRequirement,
    });
  }

  return routeCreativeIntentWithModel({
    module,
    model,
    trimmedPrompt,
    referencedAssets,
    recentMessages,
    allowReferenceSearch,
    requiredImageCategories,
    batchRequirement,
  });
}

/**
 * 意图路由的大模型判断分支。
 *
 * 从 routeCreativeIntent 里抽出来，是为了让 forceModelDecision
 * 能跳过前面所有正则短路直接复用这段，而不是把同一段提示词抄两遍。
 */
async function routeCreativeIntentWithModel({
  module,
  model,
  trimmedPrompt,
  referencedAssets,
  recentMessages,
  allowReferenceSearch,
  requiredImageCategories,
  batchRequirement,
}: {
  module: string;
  model: string;
  trimmedPrompt: string;
  referencedAssets: Array<{ title?: string; src: string }>;
  recentMessages: Array<{
    role: "user" | "assistant";
    content: string;
    images?: Array<{ src: string; title?: string }>;
  }>;
  allowReferenceSearch: boolean;
  requiredImageCategories: string[];
  batchRequirement?: AssistantBatchRequirement;
}): Promise<CreativeIntentDecision> {
  const batchInstruction = buildAssistantBatchPlanInstruction(batchRequirement);
  const refLines = referencedAssets.map((asset, index) => `${index + 1}. ${asset.title || "未命名素材"}`);
  // 编号延伸的上下文已由 buildAssistantContext 预算；保留其8条窗口及1条摘要，
  // 不能再截成6条而静默丢失最早的品牌约束或摘要。其他入口保持原预算。
  const numberedReferencePlanning = module === "right-ai-assistant" && requiredImageCategories.length > 0;
  const evidenceBasedPlanning = numberedReferencePlanning || Boolean(batchRequirement);
  const historyWindow = recentMessages.slice(-(evidenceBasedPlanning ? MAX_CONTEXT_MESSAGES + 1 : 6));
  const historyLines = historyWindow.map((item) => {
    const speaker = item.role === "user" ? "用户" : "助手";
    // 标注哪几轮**带图**，模型才知道「这张」有指代对象可循。
    const imageNote = item.images?.length ? `［附 ${item.images.length} 张图］` : "";
    return `${speaker}${imageNote}: ${item.content}`;
  });
  /**
   * 历史里的图也要送给模型。
   *
   * 【2026-09-11 修复】原先只把历史压成纯文本行，图全丢了，
   * 于是「把上一张再暗一点」这种指代必然失败 ——
   * 模型看得见「助手: 已根据你的请求生成图片：xxx」这句话，
   * 却看不见那张图长什么样。
   *
   * 当前引用的素材排在前面（用户正在操作的主体），历史图跟在后面。
   */
  const historyImages = historyWindow.flatMap((item) => item.images || []);
  const hasReferences = referencedAssets.length > 0;
  const modes = allowReferenceSearch ? "text|image|reference_search" : "text|image";
  const result = await callLLM({
    module,
    model,
    images: [
      ...referencedAssets.map((asset) => ({ src: asset.src, title: asset.title })),
      ...historyImages,
    ],
    prompt: [
      "你是 artx 的统一意图路由器。",
      "根据用户当前真实动作和上下文，选择文字问答、生成/修改新图片，或搜索现成参考图片；不是介绍可用网站后就结束任务。",
      "只返回 JSON，不要 Markdown，不要额外解释。",
      `JSON 格式：{"mode":"${modes}","reply":"文字回复内容","imagePrompt":"适合图片模型的提示词","searchQuery":"搜图关键词","followUp":"选图引导",${referencedAssets.length >= 2 ? '"targetImageIndex":1,' : ""}"reason":"一句话原因","confidence":"high|medium|low"}`,
      `禁止让用户切换模型或宣称无法提供图片。Auto 应自行调用对应能力，mode 只能为 ${modes}。`,
      allowReferenceSearch
        ? "索要现成图片、找图、参考素材、灵感或案例返回 reference_search，包括『你能给我一些天空的图片吗？』；searchQuery 只写主题关键词。reference_search 会联网找公开图片，不使用站内灵感库。明确画/生成/改图则返回 image，不能以搜图替代创作。"
        : "",
      allowReferenceSearch
        ? "reference_search JSON 格式补充：{\"mode\":\"reference_search\",\"searchQuery\":\"用于抓参考图的关键词\",\"followUp\":\"让用户先选参考图再继续描述的引导语\"}"
        : "",
      // ↓↓↓ 2026-09-11 强化：此前 auto 模式下随便问一句都会出图，
      //     根因之一是这里的判定标准偏向 image，且没有「不确定时怎么办」的兜底规则。
      "【最重要的判定原则】只有当用户明确要求你『产出一张图』时才返回 image。",
      "判断依据是**用户的动作诉求**，不是句子里出现了什么名词。",
      "句子里出现『图片』『海报』『logo』『banner』『封面』等词，不代表用户要生成图片——",
      "他很可能只是在**谈论**这些东西。例如：",
      "  『这张图片是什么意思』→ text（在提问，不是要图）",
      "  『什么是 logo 设计的基本原则』→ text（在请教知识）",
      "  『banner 一般用什么尺寸』→ text（在咨询规格）",
      "  『图片模型怎么收费』→ text（在问价格）",
      "  『帮我分析这张海报的问题』→ text（要的是分析意见，不是新图）",
      "  『帮我画一张夏日促销海报』→ image（明确要求产出图片）",
      "  『把这张图的背景换成海边』→ image（明确要求改图）",
      "礼貌疑问句不等于知识问答：『能不能帮我生成天空图片？』→ image；不能仅凭问号、吗、能不能判成 text。咨询怎么生成、收费、解释、分析、翻译或否定出图才返回 text。",
      "咨询句中，生成图片可能只是主语：询问是否付费、是否花积分、是否支持某种能力，或请求不生成，均返回 text；不要把咨询能力当成现在执行的授权。",
      "『给我』只是受益者标记，真正动作要看后面的谓语：解释、分析、总结、对比图片都返回 text，而不是 reference_search。无法区分主题与动作时保守返回 text。",
      "引用或讨论一段出图/搜图指令不代表执行它。混合任务按最终交付目标判断，并遵守不要生成/不要搜图等限制。",
      // ↓↓↓ 2026-09-13 补充：结构化视觉规格是"施工图"不是"阅读材料"。
      //     前面的 detectVisualSpecInput 只短路标准 JSON，YAML / 半结构化 /
      //     带前后缀说明的形态仍会落到这里，必须由提示词兜住。
      "【结构化视觉规格例外】如果用户输入是一段描述画面的结构化数据",
      "（JSON、YAML，或带 type/subject/background/layout/composition/scene/style/",
      "ui_overlay 等字段的清单），哪怕它没有任何祈使动词，也一律返回 image。",
      "这类输入本身就是一份画面施工规格，用户要的是成品图，不是对规格的解读。",
      "特别注意：这类规格的字段值里常常包含对话、提问、按钮文案、占位符文字",
      "（例如弹幕『这个怎么用？』、输入框占位符『说点什么...』）——",
      "这些是**要画进图里的画面内容**，不是用户在向你提问，绝不能因此判成 text。",
      "此时 imagePrompt 要把规格里所有字段摊平成一段连贯的画面描述，",
      "保留全部文案、数字、颜色与位置关系，并要求图中文字字形正确。",
      "【不确定时的默认行为】如果你无法确信用户想要图片，请返回 text。",
      "确实缺少必要信息时用 text 简短澄清；用户已经明确索图或创作时直接执行，不再追问要不要图片。",
      "不要将搜索失败伪装为生图成功，也不要对纯咨询触发生图费用。",
      // 多轮追改的关键：让模型知道历史里的图是可以被指代的。
      historyImages.length > 0
        ? evidenceBasedPlanning
          ? `对话历史里有 ${historyImages.length} 张图，排在当前引用素材之后。历史文字用于恢复品牌与用户要求；原图编号及其视觉特征必须重新观察实际附图，不得从上一版提示词推断。`
          : `对话历史里有 ${historyImages.length} 张此前生成或选用过的图，已一并附在本次请求中（排在当前引用素材之后）。当用户说「这张」「上一张」「刚才那个」「再暗一点」「换个角度」时，指的就是历史里的图。此时请在**上一版提示词的基础上做增量修改**，而不是重新凭空写一段，否则会丢掉用户此前已经认可的所有细节。`
        : "",
      "当用户想要解释、分析、建议、优化、拆解、问答、闲聊时，返回 text。",
      "如果有参考图片，且用户明确在继续创作、延展、做变体、改图，才返回 image；",
      "若用户只是针对这些图提问、要评价或要分析，仍然返回 text。",
      // 图文混排的顺序信息只有在这里讲清楚，模型才会用上。
      // 用户输入里的「引用图 N：标题」是按它在输入框中的真实位置插入的，
      // 图片也按同样顺序附在这次请求里，两者一一对应。
      hasReferences
        ? [
            "重要：用户输入是图文混排的，「引用图 N：标题」出现的位置，就是这张图在输入框里的真实位置。",
            "随本次请求附上的图片与这些编号一一对应，顺序一致。",
            "请结合每张图的画面内容，以及它前后紧邻的文字，理解用户真正想要什么：",
            "文字可能在描述这张图要怎么改、要保留什么、要和下一张图产生什么关系。",
            "选择 image 时，imagePrompt 必须把图文关系整合成一段完整、自洽、可直接交给图片生成模型执行的英文或中文描述，",
            "不要在 imagePrompt 里保留「引用图 1」这类占位编号，要把它替换成对该图画面内容的具体描述。",
          ].join("\n")
        : "",
      // 多图融合时必须指认底图。
      //
      // 下游会把某一张图当成「画布」原样保留，其余图只当素材。选错的代价极大：
      // 用户要「让脚穿上这双鞋」，若把鞋当画布，产出的就是一双鞋而不是穿着鞋的脚。
      // 顺序不能作为依据——用户既可能先放主体也可能先放素材。
      referencedAssets.length >= 2
        ? [
            "另外必须返回 targetImageIndex（从 1 开始的整数）：这些引用图里，哪一张是「要被改造、并且要原样保留其主体与场景」的底图。",
            "判断依据是语义而不是顺序：被添加、被穿戴、被替换、被贴上去的那个东西所在的图是素材；承载它、需要保持不变的那张才是底图。",
            "例如用户想让 A 图里的人穿上 B 图里的鞋，底图是 A（人），B 只是鞋子的外观素材，此时 targetImageIndex 就是 A 的编号。",
          ].join("\n")
        : "",
      buildAssistantVisualPlanInstruction(requiredImageCategories),
      batchInstruction,
      refLines.length ? `引用素材：\n${refLines.join("\n")}` : "",
      historyLines.length ? `最近对话：\n${historyLines.join("\n")}` : "",
      `当前用户输入：${trimmedPrompt || "请基于当前上下文继续处理。"}`,
    ].filter(Boolean).join("\n"),
  });

  const decision = inferCreativeIntentDecision(result.text, trimmedPrompt || "请基于当前上下文继续创作。", {
    requireModelImagePrompt: Boolean(batchRequirement) || (["right-ai-assistant", "home-prompt-canvas-router", "bottom-global-prompt-router", "image-quick-edit-prompt", "quick-edit-reference-router", "right-skill-reference-router", "bottom-skill-reference-router"].includes(module) && referencedAssets.length + historyImages.length > 0),
    requiredImageCategories,
    batchRequirement,
    referenceCount: referencedAssets.length,
  });
  if (decision.mode === "reference_search" && !allowReferenceSearch) {
    return { mode: "text", reply: "当前入口不支持联网搜图，请在 Auto 助手中查找参考图，或上传参考图片。", reason: "当前入口未启用搜索能力" };
  }
  return decision;
}

export async function generateIntentImages({
  prompt,
  model = DEFAULT_IMAGE_MODEL_ID,
  ratio = AUTO_RATIO_VALUE,
  count = 1,
  style = "智能路由",
  referencesEnabled = false,
}: {
  prompt: string;
  model?: string;
  ratio?: string;
  count?: number;
  style?: string;
  referencesEnabled?: boolean;
}): Promise<GeneratedImageResult[]> {
  const result = await generateImages({
    prompt,
    model,
    ratio: resolveImageRatio(ratio),
    count,
    style,
    referencesEnabled,
  });
  return result.images;
}
