/** 编号续写的运行时协议。结构合格不等于视觉理解已通过人工/真实成图验收。 */
export type AssistantVisualPlan = {
  category: string;
  sourceImageIndex: number;
  visualDescription: string;
  imagePrompt: string;
};

export type AssistantBatchRequirement = {
  totalVariants: number;
  slots: number[][];
};

export type AssistantBatchPlan = {
  variants: Array<{ variantId: number; designDescription: string; distinction: string }>;
};

const batchPlanningError = () => new Error("整批方案规划不完整或重复，本次未提交图片任务。");

function validateBatchRequirement(requirement: AssistantBatchRequirement): void {
  if (!requirement || !Number.isSafeInteger(requirement.totalVariants) || requirement.totalVariants < 1
    || !Array.isArray(requirement.slots) || requirement.slots.length === 0) throw batchPlanningError();
  const seen = new Set<number>();
  for (const slot of requirement.slots) {
    if (!Array.isArray(slot) || slot.length === 0) throw batchPlanningError();
    for (const id of slot) {
      if (!Number.isSafeInteger(id) || id < 1 || id > requirement.totalVariants || seen.has(id)) throw batchPlanningError();
      seen.add(id);
    }
  }
  if (seen.size !== requirement.totalVariants) throw batchPlanningError();
}

export function validateAssistantBatchPlan(value: unknown, requirement: AssistantBatchRequirement): AssistantBatchPlan {
  validateBatchRequirement(requirement);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw batchPlanningError();
  const { variants } = value as Record<string, unknown>;
  if (!Array.isArray(variants) || variants.length !== requirement.totalVariants) throw batchPlanningError();
  const ids = new Set<number>();
  const descriptions = new Set<string>();
  const distinctions = new Set<string>();
  const normalize = (input: string) => input.normalize("NFKC").toLowerCase().replace(new RegExp("[\\s\\p{P}]", "gu"), "");
  const result: AssistantBatchPlan["variants"] = [];
  for (const candidate of variants) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) throw batchPlanningError();
    const item = candidate as Record<string, unknown>;
    if (!Number.isSafeInteger(item.variantId) || (item.variantId as number) < 1
      || (item.variantId as number) > requirement.totalVariants || ids.has(item.variantId as number)
      || !text(item.designDescription) || !text(item.distinction)) throw batchPlanningError();
    const descriptionKey = normalize(item.designDescription);
    const distinctionKey = normalize(item.distinction);
    if (!descriptionKey || !distinctionKey || descriptions.has(descriptionKey) || distinctions.has(distinctionKey)) throw batchPlanningError();
    ids.add(item.variantId as number);
    descriptions.add(descriptionKey);
    distinctions.add(distinctionKey);
    result.push({ variantId: item.variantId as number, designDescription: item.designDescription.trim(), distinction: item.distinction.trim() });
  }
  return { variants: result.sort((a, b) => a.variantId - b.variantId) };
}

export function buildAssistantBatchPlanInstruction(requirement?: AssistantBatchRequirement): string {
  if (!requirement) return "";
  validateBatchRequirement(requirement);
  return [
    "【整批方案协同协议】仅当决定mode=image时，必须在当前同一次JSON响应中额外返回batchPlan，一次统筹整批而非逐图各自重复规划。",
    `整批共${requirement.totalVariants}个方案；执行分组slots=${JSON.stringify(requirement.slots)}，每个内层数组对应一张输出图及其内部方案ID。必须完整覆盖1到${requirement.totalVariants}，每个ID恰好一次，不缺项、不重复、不额外增加。`,
    'batchPlan格式：{"variants":[{"variantId":1,"designDescription":"该方案具体可执行的设计细化","distinction":"相对本批其他方案的具体差异及允许变化的维度"}]}。',
    "仅基于实际附件和用户原话规划。designDescription与distinction是用户要求的执行细化，而非第二份内容指令，不得覆盖或扩充用户限定的主体、文字、颜色、数量、排布。",
    "根据用户允许变化的维度，为每个方案安排具体区别；用户明确同构图、同场景或同风格时必须保持它们，只在其他被允许的维度变化，不能为了去重强制换主题、风格、场景或构图。",
    "每项描述和差异都须非空且具体，不得复制同一内容后仅更改编号或添加无关字符串冒充不同方案。结构校验只排除规范化后的完全重复，不代表语义差异已被验证。",
    "禁止擅加任何文案、标题、口号、装饰字或水印；【画面文字边界】仅绘制用户当前原话及关联用户历史中明确要求的文案、或明确要求保留的原图可见文字；历史冲突以较晚要求为准，当前要求优先。不得自拟或翻译文案，不得新增英文、口号、品牌、水印、说明字幕；背景道具、书脊、招牌、服饰同样适用。用户明确要求创作文案时才可在该授权范围内创作。方案序号和内部规划标签默认不画入图片，用户明确要求可见编号时除外。方案编号默认仅供内部执行分组。",
    "若无法基于实际附件和用户原话完整规划整批，返回mode=text说明缺失依据，不得返回部分batchPlan、猜测补齐或用用户原句冒充规划。",
  ].join("\n");
}

const planningError = () => new Error("未能完整对应原图中的编号方案，本次未提交图片任务。请重新引用清晰的编号原图后再试。");
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const categoryKey = (value: string) => /^\d{1,2}$/.test(value.trim()) ? String(Number(value.trim())) : "";

export function validateAssistantVisualPlans(value: unknown, categories: string[], referenceCount: number): AssistantVisualPlan[] {
  if (categories.length === 0) return [];
  const expected = categories.map(categoryKey);
  if (expected.some(key => !key) || new Set(expected).size !== expected.length || !Array.isArray(value) || value.length !== expected.length) throw planningError();
  const plans = new Map<string, AssistantVisualPlan>();
  const descriptions = new Set<string>();
  const prompts = new Set<string>();
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object") throw planningError();
    const item = candidate as Record<string, unknown>;
    const key = typeof item.category === "string" ? categoryKey(item.category) : "";
    if (!expected.includes(key) || plans.has(key) || !Number.isInteger(item.sourceImageIndex)
      || (item.sourceImageIndex as number) < 1 || (item.sourceImageIndex as number) > referenceCount
      || !text(item.visualDescription) || !text(item.imagePrompt)) throw planningError();
    // 完全相同的描述/提示词无法表达独立类别；不使用编号关键词或confidence冒充语义验收。
    const description = item.visualDescription.trim();
    const prompt = item.imagePrompt.trim();
    if (descriptions.has(description) || prompts.has(prompt)) throw planningError();
    descriptions.add(description);
    prompts.add(prompt);
    plans.set(key, { category: key, sourceImageIndex: item.sourceImageIndex as number, visualDescription: description, imagePrompt: prompt });
  }
  return expected.map((key, index) => ({ ...plans.get(key)!, category: categories[index] }));
}

export function buildAssistantVisualPlanInstruction(categories: string[]): string {
  if (!categories.length) return "";
  return [
    "【编号原图延伸协议】仅当决定mode=image时，必须额外返回imagePlans数组，不能只返回第一类或在reply中声称整批已规划。",
    `本次必须逐一对应的原图方案编号：${categories.join("、")}。每个编号恰好一项，不缺项、不重复、不增加其他编号。`,
    'imagePlans每项格式：{"category":"原图方案编号","sourceImageIndex":1,"visualDescription":"该编号在原图中实际可见的轮廓、字母组合、颜色等特征","imagePrompt":"仅该类别的完整生图描述，包含共同品牌主题、原图特征和用户要求的类内方案数量"}。',
    "sourceImageIndex是本次引用附件的序号（从1开始），category是图内部的方案编号，两者不可混淆。同一张编号总览可以供多个类别引用。",
    "先逐一观察真实原图，再填写visualDescription；不得按编号猜测风格，不得借用其他类别的描述。每项imagePrompt只能描述它自己的类别，不能复制第一类提示词到其他类别。",
    "证据优先级：visualDescription仅记录实际附图可见事实。旧生图提示词、助手回复、品牌类比与用户期待均不是像素证据；若与附图不符，以附图为准。用户文字中的品牌字母和新修改要求仍须保留到imagePrompt，但不得冒充原图已经具有的特征。",
    "先定位图内编号及其对应区域，再描述外轮廓、内部结构、颜色与区别；不得按常见品牌或类别名称补出未看到的形状。不能确认编号或局部细节时返回mode=text，不得以合理想象补全。",
    "顶层imagePrompt只保留所有类别共享的主体与设计约束；每个imagePlans.imagePrompt必须可独立执行，保留本次每类款数，批量张数由应用负责。",
    "若无法读取原图或无法确认任何一个编号对应的画面，返回mode=text说明缺少的视觉依据；不得猜测并用high confidence或用户原句冒充读图结果。",
  ].join("\n");
}
