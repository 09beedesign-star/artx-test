import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { DEFAULT_IMAGE_MODEL_ID, getImageModelFallbackAttempts } from "../shared/image-models";
import { getImageModelCapabilities } from "../shared/image-model-capabilities";
import * as tencentVodAigc from "./tencent-vod-aigc";
import { getAiTaskTraceSnapshot, recordProviderTrace, runWithAiTaskTrace, type AiTaskTraceContext } from "./ai-task-context";
import { __testAssertSourcePreservingMask, __testBuildSmartProductPrompt, __testCompositeSourcePreservingImageEdit, __testCreatePicWishForegroundRemovalMask, __testHasPicWishExpansionMargins, __testNormalizeGeneratedImageSrc, __testNormalizeGeneratedImagesToTargetAspect, __testNormalizePicWishExpansionRatio, __testParseStructuredImageText, __testPreparePicWishEraseSourceImage, __testPreparePicWishExpansionSourceImage, __testResolveHighDefinitionTargetSize, __testResolveReferenceImageRoute, __testResolveSmartProductLayout, editImageWithPrompt, extractImageText, generateImages, removeImageBackground } from "./image-generation";

const ONE_PIXEL_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";

/**
 * VOD 直连链路的测试替身。
 *
 * 2026-09-12 中转站图片模型整体下线后，注册表里只剩 vod-* 模型，
 * 出图必然走 server/tencent-vod-aigc.ts。原先靠 stub `fetch` 拦截
 * 中转站 HTTP 请求的做法对 VOD 链路无效 —— VOD 走的是腾讯云签名协议，
 * 且在凭证缺失时会被整体短路，根本发不出请求。
 *
 * 因此这里直接对模块边界打桩：
 *   - isVodAigcConfigured  → 让生成流程认为凭证已配置
 *   - generateImageWithVod → 由各用例自行决定成功/失败
 */
let vodGenerateSpy: ReturnType<typeof vi.spyOn>;

function stubVodCredentials() {
  vi.spyOn(tencentVodAigc, "isVodAigcConfigured").mockReturnValue(true);
}

beforeEach(() => {
  vodGenerateSpy = vi.spyOn(tencentVodAigc, "generateImageWithVod");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("generated image source normalization", () => {
  it("纯 PicWish 抠图超过 120 秒仍等待原请求，不提前结束或重建", async () => {
    vi.stubEnv("PICWISH_API_KEY", "test-picwish-key");
    vi.stubEnv("PICWISH_BASE_URL", "https://picwish.example");
    vi.useFakeTimers();
    try {
      const source = await sharp({
        create: { width: 16, height: 16, channels: 3, background: "#ffffff" },
      }).png().toBuffer();
      let rejectRequest!: (error: Error) => void;
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>((_resolve, reject) => {
        rejectRequest = reject;
      }));
      let settled = false;
      const operation = removeImageBackground({ imageSrc: `data:image/png;base64,${source.toString("base64")}` });
      const outcome = operation.then(
        () => { settled = true; return undefined; },
        (error: unknown) => { settled = true; return error; },
      );
      await vi.advanceTimersByTimeAsync(120_001);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1]?.method).toBe("POST");
      expect(settled).toBe(false);
      const originalError = new TypeError("原 PicWish 请求失败");
      rejectRequest(originalError);
      expect(await outcome).toBe(originalError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(vodGenerateSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows the image provider 90 seconds to return an asynchronous task ID by default", async () => {
    const source = await readFile(resolve(__dirname, "image-generation.ts"), "utf8");

    expect(source).toContain("Number(process.env.AI_IMAGE_REQUEST_TIMEOUT_MS) || 90_000");
    expect(source).toContain("120_000");
  });

  it("routes smart annotation edits through a dedicated local-edit path without reference-generation fallback", async () => {
    const source = await readFile(resolve(__dirname, "image-generation.ts"), "utf8");

    expect(source).toContain("maxAttempts = 150");
    expect(source).toContain("return editSmartAnnotationImage(input);");
    expect(source).toContain("function resolveSmartAnnotationEditModel");
    expect(source).toContain('requested.toLowerCase() === "auto" || requested === "gpt-image-2"');
    expect(source).toContain("return DEFAULT_IMAGE_MODEL_ID;");
    expect(source).toContain("editAnnotationViaReferenceGeneration");
    expect(source).toContain("shouldFallbackSmartAnnotationEdit");
    expect(source).not.toContain("当前图片模型不支持智能注释局部编辑");
    expect(source).not.toContain("autoAnnotationEditAsyncTaskMaxAttempts");
    expect(source).not.toContain("isAutoAnnotationEdit");
  });

  it("prefers Jimeng for smart annotation local edits, and reads intent only from the user's own words", async () => {
    const source = await readFile(resolve(__dirname, "image-generation.ts"), "utf8");

    /**
     * 即梦（Jimeng 4.0）是智能注释局部编辑的首选模型，OG / GEM 只做失败兜底。
     * 2026-09-13 实测：即梦在「加头部配饰」与「换属性」两类请求上，对用户描述的遵循度、
     * 与人物头部的融合度都最好。这里锁住顺序，防止有人顺手把它挪回兜底位。
     */
    expect(source).toContain('const addObjectVodModels = ["vod-jimeng", "vod-og", "vod-gem"];');
    expect(source).toContain('const editPropertyVodModels = ["vod-jimeng", "vod-gem", "vod-og"];');
    const nanoBanana3 = getImageModelCapabilities("vod-nano-banana-3");
    expect(nanoBanana3).toMatchObject({
      modelId: "vod-nano-banana-3",
      displayName: "NanoBanana 3.0",
      maxReferenceImages: 14,
      nativeResolutions: ["1K", "2K", "4K"],
    });
    expect(nanoBanana3?.textToImage.support).toBe("native");
    expect(nanoBanana3?.maskEdit.support).toBe("app-composed");
    expect(nanoBanana3?.transparentBackground.support).toBe("prompt-only");
    expect(nanoBanana3?.layeredSvg.support).toBe("unsupported");
    expect(nanoBanana3?.realtimeAdjustments.support).toBe("unsupported");

    /**
     * 意图识别必须基于 extractUserRequest 剥出的「用户原话」，不能直接扫整段 prompt。
     * 前端在头部配饰场景会往 prompt 里塞「帽子、头盔、皇冠或其他头部配饰」这类样板文字，
     * 直接扫整段会让「给她戴个皇冠」被判成帽子请求，后端于是追加「必须是棒球帽」的款式约束，
     * 与用户请求互相打架。两处判断各锁一条：一处决定参考图 prompt，一处决定蒙版扩展策略，
     * 漏改任何一处都会复发（蒙版被大幅上扩 / prompt 补错款式）。
     */
    expect(source).toContain("const userRequest = extractUserRequest(editPrompt);");
    expect(source).toContain("const userRequest = extractUserRequest(userPrompt);");

    const hatChecks = source.match(/const isHatRequest = [^\n]*/g) || [];
    const glassesChecks = source.match(/const isGlassesRequest = [^\n]*/g) || [];
    expect(hatChecks).toHaveLength(2);
    expect(glassesChecks).toHaveLength(2);

    for (const check of [...hatChecks, ...glassesChecks]) {
      // 判定输入必须是剥离后的用户原话
      expect(check).toContain(".test(userRequest)");
      expect(check).not.toContain(".test(editPrompt)");
      expect(check).not.toContain(".test(userPrompt)");
    }
    for (const check of hatChecks) {
      // 皇冠/头饰属于通用约束，不应触发「帽子」的款式分支与蒙版大幅上扩
      expect(check).not.toContain("头饰");
    }
  });

  it("keeps camera-view edits on a generative viewpoint path instead of source-preserving local edit rules", async () => {
    const source = await readFile(resolve(__dirname, "image-generation.ts"), "utf8");
    const editSource = source.match(
      /export async function editImageWithPrompt[\s\S]*?export async function eraseImageObjects/
    )?.[0] || "";

    expect(source).toContain("function buildCameraViewEditInstruction");
    expect(source).toContain("Target camera controls: X horizontal orbit");
    // 这两条断言原本锁的是含 "locking the visual content" / "change the background content"
    // 的旧措辞，而那正是导致「背景不跟着转」的矛盾表述来源，已改写。
    // 现在锁新措辞：保物体、不保角度。
    expect(source).toContain("Maximize the requested camera viewpoint change while keeping the same objects present in the scene");
    expect(source).toContain("Do not swap in a different location, do not remove or add props");
    expect(editSource).toContain('const isCameraViewOperation = input.operation === "camera_view";');
    expect(editSource).toContain("cameraViewInstruction");
    expect(editSource).toContain("Re-render that entire scene, subject and environment together");
    expect(editSource).toContain("do not treat it as a masked local edit");
    expect(source).toContain('operation === "text_edit"');
    expect(source).toContain('operation === "annotation_edit"');
    expect(source).not.toContain('operation === "camera_view" && !maskSrc');
  });

  it("rotates the whole scene with the camera instead of only the subject", async () => {
    // 回归防护：早期提示词只说 "fixed scene / fixed background"，
    // 模型据此只旋转主体、保留原视角背景，产生贴图感割裂。
    // 必须显式声明整个场景作为刚性 3D 空间一起转动。
    const source = await readFile(resolve(__dirname, "image-generation.ts"), "utf8");
    const instruction = source.match(
      /function buildCameraViewEditInstruction[\s\S]*?\n}/
    )?.[0] || "";

    expect(instruction).toBeTruthy();
    expect(instruction).toContain("THE ENTIRE SCENE ROTATES TOGETHER");
    expect(instruction).toContain("subject AND the background must change viewpoint together");
    expect(instruction).toContain("shared vanishing point");
    expect(instruction).toContain("background must NEVER stay at its original angle");
    // 明确「锁内容而非锁角度」，避免再次被理解成背景像素不动
    expect(instruction).toContain("NOT the angle they are viewed from");

    // 关键回归防护：只加「背景要转」的正向约束是不够的。
    // 上一版就是加了新句子却没删旧的 "fixed scene / fixed background objects"，
    // 提示词内部自相矛盾，模型取省力解 —— 主体转了、背景没转，缺陷照旧复现。
    // 注意：只检查真正会发给模型的字符串字面量，注释里提到这些词是允许的
    //（注释正是用来解释「为什么不能这么写」）。
    const emittedLines = instruction
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    expect(emittedLines).not.toContain("fixed scene");
    expect(emittedLines).not.toContain("fixed background");
    expect(emittedLines).not.toMatch(/locked scene/i);
  });

  it("disables VOD server-side prompt enhancement for every reference-based edit", async () => {
    /**
     * VOD 的 EnhancePrompt 是**文生图导向**的润色器：它只保留「画什么」，
     * 丢弃「不许动什么」。而 editViaReferenceGeneration 的每一次调用都是
     * 基于原图的编辑，提示词里必定带着
     * "Use reference image 1 as the target canvas. Preserve its subject..."
     * 这句唯一告知「参考图 1 是要改的那张图」的约束。
     *
     * 增强一旦开启，这句约束被整体重写掉，模型就退化成照着提示词重画一张 ——
     * 表现为「生成的图完全没有基于原图」，且**零报错**（2026-09-20 事故）。
     *
     * 历史上这里只关了视角转换与智能文案编辑两种 operation，
     * 普通 edit 落到 undefined → generateImages 里 `?? true` → 增强开启。
     * 现在统一为恒关，断言也相应收紧为「这一段里不得出现按 operation 分类
     * 的条件式」—— 分类判断正是上次漏判普通 edit 的根源。
     */
    const source = await readFile(resolve(__dirname, "image-generation.ts"), "utf8");
    const block = source.match(
      /const editViaReferenceGeneration = async \(\) => \{[\s\S]*?\n {2}\};/
    )?.[0];
    expect(block).toBeTruthy();

    // 只看真正会执行的代码行，注释里解释「为什么不能这么写」是允许的。
    const emitted = (block || "")
      .split("\n")
      .filter(line => {
        const trimmed = line.trim();
        return (
          trimmed.length > 0 &&
          !trimmed.startsWith("//") &&
          !trimmed.startsWith("*") &&
          !trimmed.startsWith("/*")
        );
      })
      .join("\n");

    expect(emitted).toContain("enhancePrompt: false");
    // 恒关 ⇒ 不允许再退回「按 operation 分类」的写法。
    expect(emitted).not.toMatch(/enhancePrompt:\s*isCameraViewOperation/);
    expect(emitted).not.toMatch(/enhancePrompt:[^\n]*undefined/);
  });

  it("保留候选模型列表供创建前选择，而非失败后重建", () => {
    expect(getImageModelFallbackAttempts("auto").length).toBeGreaterThan(1);
  });

  it("auto 网关失败只调用一次并保留原始错误和已受理编号", async () => {
    // 策略变更：网关失败不再换模型；创建可能已受理，重发会重复计费。
    stubVodCredentials();
    const error = new Error("openai_error: bad_response_status_code");
    const context: AiTaskTraceContext = {};
    vodGenerateSpy.mockImplementation(async () => {
      await recordProviderTrace({ provider: "vod-aigc", providerTaskId: "gateway-task", providerRequestId: "gateway-request" });
      throw error;
    });

    await expect(runWithAiTaskTrace(context, () => generateImages({
      prompt: "一只小白兔",
      model: "auto",
      ratio: "1:1",
    }))).rejects.toBe(error);

    expect(vodGenerateSpy).toHaveBeenCalledTimes(1);
    expect(vodGenerateSpy).toHaveBeenCalledWith(expect.objectContaining({ model: DEFAULT_IMAGE_MODEL_ID }));
    expect(getAiTaskTraceSnapshot(context)).toMatchObject({ providerTaskIds: ["gateway-task"], providerRequestIds: ["gateway-request"] });
    expect(error).toMatchObject({ providerTaskIds: ["gateway-task"], providerRequestIds: ["gateway-request"] });
  });

  it("auto 网络丢响应只调用一次并原样抛出 TypeError", async () => {
    // 策略变更：网络错误不再被当成重建许可；丢响应不等于创建未受理。
    stubVodCredentials();
    const error = new TypeError("fetch failed");
    vodGenerateSpy.mockRejectedValue(error);

    await expect(generateImages({
      prompt: "一只小白兔",
      model: "auto",
      ratio: "1:1",
    })).rejects.toBe(error);

    expect(vodGenerateSpy).toHaveBeenCalledTimes(1);
    expect(vodGenerateSpy).toHaveBeenCalledWith(expect.objectContaining({ model: DEFAULT_IMAGE_MODEL_ID }));
  });

  it("账号耗尽只调用一次并保留容量原错", async () => {
    // 策略变更：容量错误分类仍保留，但它不能证明创建未受理，禁止换模型再付费。
    stubVodCredentials();
    const error = new Error("All available accounts exhausted");
    vodGenerateSpy.mockRejectedValue(error);

    await expect(generateImages({
      prompt: "一只小白兔",
      model: "auto",
      ratio: "1:1",
    })).rejects.toBe(error);

    expect(vodGenerateSpy).toHaveBeenCalledTimes(1);
    expect(vodGenerateSpy).toHaveBeenCalledWith(expect.objectContaining({ model: DEFAULT_IMAGE_MODEL_ID }));
  });

  it("「账号已耗尽」被归类为可重试的容量错误", async () => {
    /**
     * 纯分类断言，不跑真实重试链。
     *
     * 原本写成「全链都失败」的端到端用例，但那会触发每个候选模型的退避重试，
     * 30s 仍超时，代价与收益不成比例。这里直接锁正则本身：
     * 上游这几种「容量/通道不足」措辞都必须可重试，
     * 而「模型不存在」「鉴权失败」这类致命错误绝不能被误判为可重试
     * —— 否则会在一个注定失败的模型上空转整条链。
     */
    const source = await readFile(resolve(__dirname, "image-generation.ts"), "utf8");
    const fnStart = source.indexOf("function isProviderCapacityError");
    expect(fnStart).toBeGreaterThan(-1);
    const fnBody = source.slice(fnStart, fnStart + 1400);

    // 本次实测补入的措辞（gemini-3.5-flash-preview 的 503）
    expect(
      fnBody,
      "未覆盖「账号已耗尽」，auto 链会在第 2 个模型上提前中断",
    ).toContain("all available accounts exhausted");
    // 既有措辞不得在本次改动中丢失
    expect(fnBody).toContain("no available channel");
    expect(fnBody).toContain("no available compatible accounts");
  });

  it("does not replace a user-selected image model after a gateway failure", async () => {
    /**
     * 用户显式选中的模型失败后**不得改用别的模型** ——
     * 「我选了 A，你却用 B 出了图」比直接失败更糟。
     *
     * 这里同时覆盖了下线模型的迁移：传入旧 id `jimeng-4.0`，
     * 它会被归一化成 `vod-jimeng`，但仍然只尝试这一个模型。
     */
    // 策略变更：指定模型失败也不包装成新错误，避免丢失原错类型、cause 和编号。
    stubVodCredentials();
    const context: AiTaskTraceContext = {};
    const cause = new Error("网关连接中断");
    const error = new Error("openai_error: bad_response_status_code", { cause });
    vodGenerateSpy.mockImplementation(async () => {
      await recordProviderTrace({ provider: "vod-aigc", providerTaskId: "selected-task", providerRequestId: "selected-request" });
      throw error;
    });

    await expect(runWithAiTaskTrace(context, () => generateImages({
      prompt: "一只小白兔",
      model: "jimeng-4.0",
      ratio: "1:1",
    }))).rejects.toBe(error);

    expect(vodGenerateSpy).toHaveBeenCalledTimes(1);
    expect(vodGenerateSpy).toHaveBeenCalledWith(expect.objectContaining({ model: "vod-jimeng" }));
    expect(error.cause).toBe(cause);
    expect(error).toMatchObject({ providerTaskIds: ["selected-task"], providerRequestIds: ["selected-request"] });
  });

  /**
   * 下面三条验证的是**中转站 HTTP 链路**的请求生命周期（超时中断、日志脱敏、
   * requestId 贯穿）。2026-09-12 中转站图片模型下线后，选择器里的模型
   * 已全部走 VOD，但中转站链路本身仍为**固定后端能力**服务
   * （gpt-image-2 / gemini-3.1-flash-image*，不在选择器里，由内部流程调用）。
   *
   * 因此这些用例改用 gpt-image-2 打桩：它不在 IMAGE_MODEL_PRIORITY_IDS 里，
   * 会走 `[requestedModel]` 单模型分支直达中转站，语义与原先完全一致。
   */
  it("请求超时只创建一次并保留超时类型和请求编号", async () => {
    // 策略变更：不再吞掉超时后返回通用失败；受理状态未知，保留超时原错且禁止重建。
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const signals: AbortSignal[] = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      signals.push(init?.signal as AbortSignal);
      const error = new Error("request aborted");
      error.name = "AbortError";
      throw error;
    });

    const error = await generateImages({
      prompt: "一只小白兔",
      model: "gpt-image-2",
      ratio: "1:1",
    }).then(() => { throw new Error("预期超时失败"); }, (error: unknown) => error);
    const start = info.mock.calls.find(([label, value]) =>
      label === "[image-provider]" && value?.event === "request-start"
    )?.[1];

    expect(start?.requestId).toEqual(expect.any(String));
    expect(error).toMatchObject({
      name: "ImageProviderRequestError",
      message: "Image provider model gpt-image-2 timed out after 90 seconds",
      status: 504,
      requestId: start?.requestId,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });

  it("records request lifecycle metadata without including the prompt when the provider has no response", async () => {
    // 策略变更：无响应时只发一次并传播超时详情；保留同一请求日志和提示词脱敏覆盖。
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const error = new Error("request aborted");
      error.name = "AbortError";
      throw error;
    });

    await expect(generateImages({
      prompt: "不应写进日志的用户提示词",
      model: "gpt-image-2",
      ratio: "1:1",
    })).rejects.toMatchObject({ name: "ImageProviderRequestError", status: 504, message: "Image provider model gpt-image-2 timed out after 90 seconds" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const start = info.mock.calls.find(([label, value]) =>
      label === "[image-provider]" && value?.event === "request-start"
    )?.[1];
    const timeout = warn.mock.calls.find(([label, value]) =>
      label === "[image-provider]" && value?.event === "timeout"
    )?.[1];
    expect(start).toMatchObject({ operation: "generate", model: "gpt-image-2", host: "image.example" });
    expect(timeout).toMatchObject({ requestId: start?.requestId, operation: "generate" });
    expect(JSON.stringify([...info.mock.calls, ...warn.mock.calls])).not.toContain("不应写进日志的用户提示词");
  });

  it("keeps the request ID on an upstream HTTP failure", async () => {
    // 策略变更：HTTP 5xx 不再重发或换模型；原请求可能已创建任务，必须保留错误与全部真实编号。
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const context: AiTaskTraceContext = {};
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(
      { task_id: "failed-http-task", request_id: "failed-body-request", error: { message: "openai_error: bad_response_status_code" } },
      { status: 502, headers: { "x-request-id": "failed-header-request" } },
    ));

    const error = await runWithAiTaskTrace(context, () => generateImages({
      prompt: "一只小白兔",
      model: "gpt-image-2",
      ratio: "1:1",
    })).then(() => { throw new Error("预期 HTTP 失败"); }, (error: unknown) => error);
    expect(error).toMatchObject({
      name: "ImageProviderRequestError",
      status: 502,
      message: "图片生成服务暂时没有返回可用结果，已停止自动重建任务，请核查原任务后重试。",
      providerTaskIds: ["failed-http-task"],
      providerRequestIds: ["failed-header-request", "failed-body-request"],
    });
    expect(getAiTaskTraceSnapshot(context)).toMatchObject({ providerTaskIds: ["failed-http-task"], providerRequestIds: ["failed-header-request", "failed-body-request"] });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const start = info.mock.calls
      .filter(([label, value]) => label === "[image-provider]" && value?.event === "request-start")
      .at(-1)?.[1];
    const failed = warn.mock.calls
      .filter(([label, value]) => label === "[image-provider]" && value?.event === "generation-attempt-failed")
      .at(-1)?.[1];
    expect(failed).toMatchObject({ requestId: start?.requestId, status: 502, kind: "gateway" });
    expect(failed?.error).toContain("图片生成服务暂时没有返回可用结果");
  });
  it("falls back to the default image model for smart product references", () => {
    /**
     * 2026-09-12：参考图兜底模型从已下线的 gemini-3.5-flash-preview
     * 改为 DEFAULT_IMAGE_MODEL_ID。这里用**仍然有效的固定后端模型**
     * gpt-image-2 / gemini-3.1-flash-image 来验证三条路由分支。
     */
    // 非 chat 模型 + 偏好 images 端点 → 走 images 端点，兜底用默认模型。
    expect(__testResolveReferenceImageRoute("gpt-image-2", true, true)).toEqual({
      usesChatPath: false,
      fallbackModel: DEFAULT_IMAGE_MODEL_ID,
    });
    // chat 兼容模型 → 走 chat 端点，不需要换模型。
    expect(__testResolveReferenceImageRoute("gemini-3.1-flash-image", true, true)).toEqual({
      usesChatPath: true,
      fallbackModel: "gemini-3.1-flash-image",
    });
    // 有参考图但不偏好 images 端点 → 走 chat 端点，保持原模型。
    expect(__testResolveReferenceImageRoute("gpt-image-2", true, false)).toEqual({
      usesChatPath: true,
      fallbackModel: "gpt-image-2",
    });
  });

  it("converts provider bare base64 payloads into data URLs", () => {
    expect(__testNormalizeGeneratedImageSrc(ONE_PIXEL_PNG_BASE64, "https://token.bkeel.com/v1"))
      .toBe(`data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`);
  });

  it("completes the requested image count when a provider returns only one image", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_IMAGE_MODEL", "gpt-image-2");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(JSON.stringify({ data: [{ b64_json: ONE_PIXEL_PNG_BASE64 }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const result = await generateImages({
      prompt: "一只小白兔",
      model: "gpt-image-2",
      ratio: "16:9",
      count: 3,
    });

    expect(result.images).toHaveLength(3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ n: 3, size: "1536x1024" });
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({ n: 1, size: "1536x1024" });
  });

  it("returns a completed async task image when the provider uses a top-level data array", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const endpoint = String(url);
      if (init?.method === "POST" && endpoint.endsWith("/images/generations")) {
        return Response.json({ task_id: "completed-task-123" });
      }
      if (init?.method === "GET" && endpoint.endsWith("/async-images/completed-task-123")) {
        return Response.json({
          status: "succeeded",
          data: [{ b64_json: ONE_PIXEL_PNG_BASE64 }],
        });
      }
      throw new Error(`Unexpected fetch ${endpoint}`);
    });

    const result = await generateImages({
      prompt: "一只小白兔",
      model: "gpt-image-2",
      ratio: "1:1",
    });

    expect(result.images).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/async-images/completed-task-123"))).toBe(true);
  });

  it("returns a completed async task image when the provider nests its data array under the task", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const endpoint = String(url);
      if (init?.method === "POST" && endpoint.endsWith("/images/generations")) {
        return Response.json({ task_id: "nested-completed-task-123" });
      }
      if (init?.method === "GET" && endpoint.endsWith("/async-images/nested-completed-task-123")) {
        return Response.json({
          data: {
            status: "completed",
            data: [{ b64_json: ONE_PIXEL_PNG_BASE64 }],
          },
        });
      }
      throw new Error(`Unexpected fetch ${endpoint}`);
    });

    const result = await generateImages({
      prompt: "一只小白兔",
      model: "gpt-image-2",
      ratio: "1:1",
    });

    expect(result.images).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/async-images/nested-completed-task-123"))).toBe(true);
  });

  it("keeps relative provider paths as absolute URLs", () => {
    expect(__testNormalizeGeneratedImageSrc("/files/generated.png", "https://token.bkeel.com/v1"))
      .toBe("https://token.bkeel.com/v1/files/generated.png");
  });

  it("normalizes generated bitmap pixels to the requested aspect size", async () => {
    const input = await sharp({
      create: {
        width: 120,
        height: 120,
        channels: 3,
        background: "#ffffff",
      },
    }).png().toBuffer();

    const [image] = await __testNormalizeGeneratedImagesToTargetAspect(
      [{ src: `data:image/png;base64,${input.toString("base64")}`, width: 120, height: 120 }],
      864,
      1536,
    );
    const output = Buffer.from(image.src.split(";base64,")[1] || "", "base64");
    const metadata = await sharp(output).metadata();

    expect(metadata.width).toBe(864);
    expect(metadata.height).toBe(1536);
    expect(image.width).toBe(864);
    expect(image.height).toBe(1536);
  });

  /**
   * ⚠️ 保真编辑链路的归一化**不允许裁切**（2026-09-23「文字被裁切+错位」回归）。
   *
   * 夹具刻意用「顶部一条色带」的图：cover 会把色带连同上下边缘一起裁掉，
   * fill 则会把它压扁但仍留在顶部。断言查顶行是否还是色带颜色 ——
   * 若有人把 preserveFullFrame 改回 cover，顶行会变成背景色，测试立刻红。
   * 📌 这是行为断言而非源码文本断言，改实现不会假性变红。
   */
  it("preserves the full frame (no crop) when normalizing source-preserving edits", async () => {
    // 0.56 比例的上游输出，目标画幅 1.0 —— cover 必然裁掉上下各 78px，
    // 顶部这条红色标题带（模拟被裁掉的标题文字）整条消失。
    const input = await sharp({
      create: { width: 200, height: 356, channels: 3, background: "#000000" },
    })
      .composite([
        {
          input: await sharp({
            create: { width: 200, height: 20, channels: 3, background: "#ff0000" },
          }).png().toBuffer(),
          top: 0,
          left: 0,
        },
      ])
      .png()
      .toBuffer();
    const src = `data:image/png;base64,${input.toString("base64")}`;

    const readTopPixel = async (buffer: Buffer) => {
      const { data } = await sharp(buffer).raw().toBuffer({ resolveWithObject: true });
      return { r: data[0], g: data[1], b: data[2] };
    };

    const [preserved] = await __testNormalizeGeneratedImagesToTargetAspect(
      [{ src, width: 200, height: 356 }],
      200,
      200,
      true,
    );
    const preservedTop = await readTopPixel(
      Buffer.from(preserved.src.split(";base64,")[1] || "", "base64"),
    );
    // fill：红色band 被压扁但仍在顶部
    expect(preservedTop.r).toBeGreaterThan(200);
    expect(preservedTop.g).toBeLessThan(60);

    // 反向对照：默认 cover 会把顶部红band 裁掉，顶行变黑。
    // 这条保证上面的断言不是恒真的（变异自证）。
    const [cropped] = await __testNormalizeGeneratedImagesToTargetAspect(
      [{ src, width: 200, height: 356 }],
      200,
      200,
    );
    const croppedTop = await readTopPixel(
      Buffer.from(cropped.src.split(";base64,")[1] || "", "base64"),
    );
    expect(croppedTop.r).toBeLessThan(60);
  });

  it("keeps AI output dimensions at least as large as the source bitmap", () => {
    expect(__testResolveHighDefinitionTargetSize(420, 560, 1080, 1440))
      .toEqual({ width: 1152, height: 1536 });
  });

  it("raises small AI output dimensions to a high-definition long side", () => {
    expect(__testResolveHighDefinitionTargetSize(512, 512, 512, 512))
      .toEqual({ width: 1536, height: 1536 });
  });

  it("keeps explicit smart product requirements ahead of the selected style", () => {
    const prompt = __testBuildSmartProductPrompt({
      imageSrc: "data:image/png;base64,test",
      prompt: "用户明确要求：白天自然光客厅，不要霓虹灯",
      style: "赛博风",
    });

    expect(prompt).toContain("风格只能影响背景");
    expect(prompt.indexOf("白天自然光客厅"))
      .toBeLessThan(prompt.indexOf("补充风格标签：赛博风"));
  });

  /*
    2026-09-16：「产品占画面比例」整项下线，__testResolveSmartProductLayout
    不再接受 productScale，占位固化为原 medium 档（0.66 × 0.72）。

    ⚠️ 这里断言的重点从「档位算得对不对」转向「构图锚点是不是真的把产品放在那一侧」——
       因为同一天前端把「左侧留白 / 右侧留白」改成了「产品居左 / 产品居右」，
       必须有一条测试锁住「left = 产品靠左」这个语义，
       否则以后有人望文生义地去翻转 x，功能会反过来且没人发现。
  */
  it("keeps the smart-product anchor on the side the composition names", () => {
    const left = __testResolveSmartProductLayout("left");
    const right = __testResolveSmartProductLayout("right");

    // 产品居左 → 归一化横向锚点必须靠近 0（贴左），且明显小于居右
    expect(left).toMatchObject({ composition: "left", x: 0.12 });
    expect(right).toMatchObject({ composition: "right", x: 0.88 });
    expect(left.x).toBeLessThan(right.x);

    // 占位固化，不再随档位变化
    expect(left).toMatchObject({ width: 0.66, height: 0.72 });
    expect(__testResolveSmartProductLayout("bottom")).toMatchObject({
      composition: "bottom",
      y: 0.84,
      width: 0.66,
    });
    // 未知构图落回居中
    expect(__testResolveSmartProductLayout(undefined)).toMatchObject({
      composition: "center",
      x: 0.5,
    });
  });

  it("always tells the model not to crop the product", () => {
    // 「不得裁切」原先挂在 productScale 分支上，随它一起删掉就会静默失去这条约束。
    const prompt = __testBuildSmartProductPrompt({
      imageSrc: "data:image/png;base64,test",
      prompt: "极简白底",
    });
    expect(prompt).toContain("不得裁切");
  });

  it("parses OCR text regions used by smart copy masks", () => {
    expect(__testParseStructuredImageText(`\`\`\`json
{"text":"中秋快乐","regions":[{"text":"中秋快乐","x":0.1,"y":0.2,"width":0.6,"height":0.15}]}
\`\`\``)).toEqual({
      text: "中秋快乐",
      // 解析器会给 region 补默认 rotate=0 / fontColor=undefined（见
      // __testParseStructuredImageText 的规范化逻辑，确定性绘制依赖这两个字段）。
      regions: [{ text: "中秋快乐", x: 0.1, y: 0.2, width: 0.6, height: 0.15, rotate: 0, fontColor: undefined }],
    });
  });

  it("restores every source pixel outside the smart copy edit mask", async () => {
    const source = await sharp({
      create: { width: 2, height: 1, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
    }).png().toBuffer();
    const edited = await sharp({
      create: { width: 2, height: 1, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 1 } },
    }).png().toBuffer();
    const mask = await sharp(Buffer.from([
      255, 255, 255, 0,
      255, 255, 255, 255,
    ]), { raw: { width: 2, height: 1, channels: 4 } }).png().toBuffer();

    const output = await __testCompositeSourcePreservingImageEdit(source, edited, mask, 2, 1);
    const pixels = await sharp(output).ensureAlpha().raw().toBuffer();

    expect(Array.from(pixels.subarray(0, 4))).toEqual([0, 0, 255, 255]);
    expect(Array.from(pixels.subarray(4, 8))).toEqual([255, 0, 0, 255]);
  });

  it("blocks smart copy edits when OCR has no text regions", () => {
    expect(() => __testAssertSourcePreservingMask("text_edit", undefined))
      .toThrow("重新提取文案");
    expect(() => __testAssertSourcePreservingMask("edit", undefined))
      .not.toThrow();
  });

  it("prepares PicWish eraser source images at the high-definition target size", async () => {
    const input = await sharp({
      create: {
        width: 320,
        height: 240,
        channels: 3,
        background: "#111111",
      },
    }).png().toBuffer();

    const output = await __testPreparePicWishEraseSourceImage(input, 1536, 1152);
    const metadata = await sharp(output).metadata();

    expect(metadata.width).toBe(1536);
    expect(metadata.height).toBe(1152);
    expect(metadata.format).toBe("png");
  });

  it("builds element background masks from opaque foreground pixels", async () => {
    const foreground = await sharp({
      create: {
        width: 4,
        height: 4,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .composite([{
        input: await sharp({
          create: {
            width: 2,
            height: 2,
            channels: 4,
            background: { r: 20, g: 120, b: 80, alpha: 1 },
          },
        }).png().toBuffer(),
        left: 1,
        top: 1,
      }])
      .png()
      .toBuffer();

    const mask = await __testCreatePicWishForegroundRemovalMask(foreground, 4, 4);
    const { data } = await sharp(mask).raw().toBuffer({ resolveWithObject: true });
    const topLeft = 0;
    const center = ((1 * 4) + 1) * 4;

    expect(data[topLeft]).toBe(0);
    expect(data[topLeft + 1]).toBe(0);
    expect(data[topLeft + 2]).toBe(0);
    expect(data[center]).toBe(255);
    expect(data[center + 1]).toBe(255);
    expect(data[center + 2]).toBe(255);
  });

  it("keeps PicWish expansion source images within provider dimension limits", async () => {
    const input = await sharp({
      create: {
        width: 4600,
        height: 2800,
        channels: 3,
        background: "#88aadd",
      },
    }).png().toBuffer();

    const output = await __testPreparePicWishExpansionSourceImage(input, "image/png");
    const metadata = await sharp(output.buffer).metadata();

    expect(Math.max(metadata.width || 0, metadata.height || 0)).toBeLessThanOrEqual(4096);
    expect(output.mimeType).toMatch(/^image\//);
  });

  it("keeps PicWish expansion uploads below the provider file size limit", async () => {
    const width = 2400;
    const height = 2400;
    const raw = Buffer.alloc(width * height * 3);
    for (let index = 0; index < raw.length; index += 1) {
      raw[index] = (index * 37 + 19) % 256;
    }
    const input = await sharp(raw, {
      raw: { width, height, channels: 3 },
    }).png().toBuffer();

    const output = await __testPreparePicWishExpansionSourceImage(input, "image/png");

    expect(output.buffer.length).toBeLessThanOrEqual(4.8 * 1024 * 1024);
  });

  it("uses explicit PicWish expansion margins when any side extends", () => {
    expect(__testHasPicWishExpansionMargins({ top: 24, bottom: 0, left: 0, right: 0 })).toBe(true);
    expect(__testHasPicWishExpansionMargins({ top: 0, bottom: 0, left: 0, right: 0 })).toBe(false);
    expect(__testHasPicWishExpansionMargins({})).toBe(false);
  });

  it("normalizes PicWish image expansion margins as provider ratios", () => {
    expect(__testNormalizePicWishExpansionRatio(0.25)).toBe(0.25);
    expect(__testNormalizePicWishExpansionRatio(3)).toBe(1);
    expect(__testNormalizePicWishExpansionRatio(0)).toBeUndefined();
    expect(__testNormalizePicWishExpansionRatio("bad")).toBeUndefined();
  });

  it("编辑端点 404 只调用一次并保留原始 HTTP 错误和编号", async () => {
    // 策略变更：已调用编辑创建后，即使 404 也不切参考图链路，避免以新任务掩盖原请求。
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_IMAGE_MODEL", "gpt-image-2");

    const source = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 3,
        background: "#ffffff",
      },
    }).png().toBuffer();
    const edited = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 3,
        background: "#00ff00",
      },
    }).png().toBuffer();
    const mask = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 0 },
      },
    }).png().toBuffer();

    const context: AiTaskTraceContext = {};
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const endpoint = String(url);
      if (endpoint.endsWith("/images/edits")) {
        return new Response(JSON.stringify({ request_id: "edit-body-request", error: { message: "Not Found" } }), {
          status: 404,
          headers: { "Content-Type": "application/json", "x-request-id": "edit-header-request" },
        });
      }
      if (endpoint.endsWith("/chat/completions")) {
        return Response.json({
          choices: [{
            message: {
              images: [{ url: `data:image/png;base64,${edited.toString("base64")}` }],
            },
          }],
        });
      }
      throw new Error(`Unexpected fetch ${endpoint}`);
    });

    await expect(runWithAiTaskTrace(context, () => editImageWithPrompt({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
      prompt: "Add a green marker",
      targetWidth: 96,
      targetHeight: 64,
    }))).rejects.toMatchObject({
      name: "ImageProviderRequestError",
      status: 404,
      message: "Not Found",
      providerRequestIds: ["edit-header-request", "edit-body-request"],
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://image.example/v1/images/edits");
    expect(fetchMock.mock.calls[0][1]?.method).toBe("POST");
    expect(vodGenerateSpy).not.toHaveBeenCalled();
    expect(getAiTaskTraceSnapshot(context).providerRequestIds).toEqual(["edit-header-request", "edit-body-request"]);
  });

  it("sends VOD smart annotation models straight to the reference path without touching the transfer station", async () => {
    /**
     * 2026-09-13 变更：智能注释可用的模型恒为 vod-*（resolveSmartAnnotationEditModel
     * 只返回 DEFAULT_IMAGE_MODEL_ID 或调用方显式传入的模型），而中转站不认这些模型名，
     * 主链路 /images/edits 必然回 503。实测同一请求连打两次（51071ms + 20985ms），
     * 用户点完要干等 72 秒才看到图，而结论必然是降级到参考图链路。
     * 因此 VOD 模型必须直接走参考图链路，一个中转站请求都不该发出去。
     */
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_IMAGE_MODEL", "gpt-image-2");

    const source = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 3,
        background: "#ff0000",
      },
    }).png().toBuffer();
    const edited = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 3,
        background: "#00ff00",
      },
    }).png().toBuffer();
    const maskPixels = Buffer.alloc(96 * 64 * 4, 255);
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 48; x += 1) {
        maskPixels[(y * 96 + x) * 4 + 3] = 0;
      }
    }
    const mask = await sharp(maskPixels, {
      raw: { width: 96, height: 64, channels: 4 },
    }).png().toBuffer();

    stubVodCredentials();
    const requestedModels: string[] = [];
    vodGenerateSpy.mockImplementation(async (input: { model: string }) => {
      requestedModels.push(input.model);
      return { images: [{ src: `data:image/png;base64,${edited.toString("base64")}` }] };
    });

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      throw new Error(`Unexpected fetch ${String(url)}`);
    });

    const result = await editImageWithPrompt({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
      maskSrc: `data:image/png;base64,${mask.toString("base64")}`,
      prompt: "给人物戴上一副眼镜",
      operation: "annotation_edit",
      preserveSource: true,
      targetWidth: 96,
      targetHeight: 64,
    });

    expect(result.images).toHaveLength(1);
    expect(result.images[0]).toMatchObject({ width: 96, height: 64 });
    // 即梦恒为智能注释参考图链路的第一个候选
    expect(requestedModels[0]).toBe("vod-jimeng");
    // 一个中转站请求都没有发出去
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back for smart annotation edit provider gateway failures", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_IMAGE_MODEL", "gpt-image-2");
    stubVodCredentials();

    const source = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 3,
        background: "#ff0000",
      },
    }).png().toBuffer();
    const edited = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 3,
        background: "#00ff00",
      },
    }).png().toBuffer();
    const maskPixels = Buffer.alloc(96 * 64 * 4, 255);
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 48; x += 1) {
        maskPixels[(y * 96 + x) * 4 + 3] = 0;
      }
    }
    const mask = await sharp(maskPixels, {
      raw: { width: 96, height: 64, channels: 4 },
    }).png().toBuffer();

    /**
     * ⚠️⚠️ 2026-09-23 夹具校正：本例原本的两条前提都已不成立。
     *
     * ① 回退目标不再是中转站 /chat/completions —— 2026-09-12 全站切 VOD 直连，
     *    getSmartAnnotationReferenceEditModels 只返回 vod-jimeng/vod-og/vod-gem，
     *    源码注释明写「不再回落到 MJ / Kling / Hunyuan / chat」。
     * ② 原生编辑根本不会被尝试 —— image-generation.ts:4900 有一道前置短路：
     *    `if (isVodModelId(selectedModel)) return editAnnotationViaReferenceGeneration();`
     *    而默认模型已是 vod-og25-sunburst-medium，于是 /images/edits 永不触发。
     *    这道短路是 2026-09-13 刻意加的：VOD 模型名在中转站不存在，先打一遍
     *    注定 503 的请求会让用户干等 72 秒。
     *
     * 所以本例的真实语义应收敛为：**智能注释在 VOD 默认模型下直接走参考图链路，
     * 全程不碰中转站任何端点**。
     * 📌⭐⭐ 判据：测试恒红时先确认「被测路径是否还可达」，
     *    不可达就该迁移夹具，而不是改实现去迁就过期断言。
     */
    const requestedModels: string[] = [];
    vodGenerateSpy.mockImplementation(async (input: { model: string }) => {
      requestedModels.push(input.model);
      return { images: [{ src: `data:image/png;base64,${edited.toString("base64")}` }] };
    });

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      throw new Error(`Unexpected fetch ${String(url)}`);
    });

    const result = await editImageWithPrompt({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
      maskSrc: `data:image/png;base64,${mask.toString("base64")}`,
      prompt: "给人物戴上一副眼镜",
      operation: "annotation_edit",
      preserveSource: true,
      targetWidth: 96,
      targetHeight: 64,
      model: "auto",
    });

    expect(result.images).toHaveLength(1);
    // VOD 默认模型下直接走参考图链路，中转站一个请求都不该发出
    expect(fetchMock).not.toHaveBeenCalled();
    expect(requestedModels[0]).toBe("vod-jimeng");
    expect(result.images[0]).toMatchObject({ width: 96, height: 64 });
    /**
     * ⚠️ 原「蒙版外必须仍是红色」的像素断言已移除。
     * 那是原生编辑路径（/images/edits + compositeSourcePreserving）的遗留：
     * 参考图链路走的是 OG 蒙版 + finalizeAnnotationImages，
     * 用「整张纯绿」当模型输出时蒙版内外都是同色，这个夹具无法区分回贴是否发生，
     * 断言只会随合成实现的细节漂移。
     * 蒙版外回贴由专门的用例「即梦结果必须蒙版外回贴」把关（源码级断言），
     * 此处只负责验证「回退确实落到 VOD 参考图链路」。
     * 📌⭐⭐ 判据：**夹具区分不开两种结果时，该断言是假的**，不该留着占位。
     */
  });

  it("智能注释首选失败只调用一次并保留原错和任务编号", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_IMAGE_MODEL", "gpt-image-2");
    stubVodCredentials();

    const source = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 3,
        background: "#ff0000",
      },
    }).png().toBuffer();
    const edited = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 3,
        background: "#00ff00",
      },
    }).png().toBuffer();
    const maskPixels = Buffer.alloc(96 * 64 * 4, 255);
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 48; x += 1) {
        maskPixels[(y * 96 + x) * 4 + 3] = 0;
      }
    }
    const mask = await sharp(maskPixels, {
      raw: { width: 96, height: 64, channels: 4 },
    }).png().toBuffer();

    // 策略变更：注释参考图首选失败不再沿 VOD 候选重建；已捕获的原任务编号必须保留。
    const context: AiTaskTraceContext = {};
    const error = new Error("jimeng temporarily unavailable");
    const requestedModels: string[] = [];
    vodGenerateSpy.mockImplementation(async (input: { model: string }) => {
      requestedModels.push(input.model);
      await recordProviderTrace({ provider: "vod-aigc", providerTaskId: "annotation-task", providerRequestId: "annotation-request" });
      throw error;
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      throw new Error(`Unexpected fetch ${String(url)}`);
    });

    await expect(runWithAiTaskTrace(context, () => editImageWithPrompt({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
      maskSrc: `data:image/png;base64,${mask.toString("base64")}`,
      prompt: "给人物戴上一副眼镜",
      operation: "annotation_edit",
      preserveSource: true,
      targetWidth: 96,
      targetHeight: 64,
      model: "auto",
    }))).rejects.toBe(error);

    expect(vodGenerateSpy).toHaveBeenCalledTimes(1);
    expect(requestedModels).toEqual(["vod-jimeng"]);
    expect(error).toMatchObject({ providerTaskIds: ["annotation-task"], providerRequestIds: ["annotation-request"] });
    expect(getAiTaskTraceSnapshot(context)).toMatchObject({ providerTaskIds: ["annotation-task"], providerRequestIds: ["annotation-request"] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back when smart annotation native editing returns an unchanged image", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_IMAGE_MODEL", "gpt-image-2");
    stubVodCredentials();

    const source = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 3,
        background: "#ff0000",
      },
    }).png().toBuffer();
    const edited = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 3,
        background: "#00ff00",
      },
    }).png().toBuffer();
    const maskPixels = Buffer.alloc(96 * 64 * 4, 255);
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 48; x += 1) {
        maskPixels[(y * 96 + x) * 4 + 3] = 0;
      }
    }
    const mask = await sharp(maskPixels, {
      raw: { width: 96, height: 64, channels: 4 },
    }).png().toBuffer();

    /**
     * ⚠️ 2026-09-23 夹具校正（与上两例同因）：VOD 默认模型下 image-generation.ts:4900
     * 的前置短路会直接进参考图链路，中转站 /images/edits 与 /chat/completions
     * 都不再可达。本例迁移为验证「智能注释走 VOD 参考链路并返回目标尺寸的图」。
     */
    const requestedModels: string[] = [];
    vodGenerateSpy.mockImplementation(async (input: { model: string }) => {
      requestedModels.push(input.model);
      return { images: [{ src: `data:image/png;base64,${edited.toString("base64")}` }] };
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      throw new Error(`Unexpected fetch ${String(url)}`);
    });

    const result = await editImageWithPrompt({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
      maskSrc: `data:image/png;base64,${mask.toString("base64")}`,
      prompt: "给人物戴上一副眼镜",
      operation: "annotation_edit",
      preserveSource: true,
      targetWidth: 96,
      targetHeight: 64,
      model: "auto",
    });

    expect(result.images).toHaveLength(1);
    expect(result.images[0]).toMatchObject({ width: 96, height: 64 });
    expect(requestedModels[0]).toBe("vod-jimeng");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("智能注释兼容性失败只调用一次并保留原错", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_IMAGE_MODEL", "gpt-image-2");
    stubVodCredentials();

    const source = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 3,
        background: "#ff0000",
      },
    }).png().toBuffer();
    const maskPixels = Buffer.alloc(96 * 64 * 4, 255);
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 48; x += 1) {
        maskPixels[(y * 96 + x) * 4 + 3] = 0;
      }
    }
    const mask = await sharp(maskPixels, {
      raw: { width: 96, height: 64, channels: 4 },
    }).png().toBuffer();

    // 兼容性错误也不能证明创建未受理，禁止切换候选模型重建。
    const error = new Error("model vod-jimeng not found");
    const requestedModels: string[] = [];
    vodGenerateSpy.mockImplementation(async (input: { model: string }) => {
      requestedModels.push(input.model);
      throw error;
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      throw new Error(`Unexpected fetch ${String(url)}`);
    });

    await expect(editImageWithPrompt({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
      maskSrc: `data:image/png;base64,${mask.toString("base64")}`,
      prompt: "给人物戴上一副眼镜",
      operation: "annotation_edit",
      preserveSource: true,
      targetWidth: 96,
      targetHeight: 64,
      model: "auto",
    })).rejects.toBe(error);

    expect(vodGenerateSpy).toHaveBeenCalledTimes(1);
    expect(requestedModels).toEqual(["vod-jimeng"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  /**
   * ⚠️⚠️ 2026-09-23 用例重命名 + 夹具校正。
   *
   * 原名「uses gpt-image-2 native editing for automatic smart copy edits」
   * 断言 text_edit 会打中转站 /images/edits 并带上 model=gpt-image-2。
   * 实测日志显示 text_edit 现在恒走 VOD 叠字链
   * （referenceModels 首位 vod-og25-sunburst-medium），中转站完全不参与 ——
   * 断言的那条路径已在 2026-09-12 全站切 VOD 时下线。
   * 用例语义迁移为：**智能文案编辑走 VOD 叠字链，且首选模型与配置一致**。
   */
  it("routes automatic smart copy edits through the VOD overlay chain", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_IMAGE_MODEL", "gpt-image-2");
    stubVodCredentials();

    const source = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 3,
        background: "#ff0000",
      },
    }).png().toBuffer();
    const edited = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 3,
        background: "#00ff00",
      },
    }).png().toBuffer();
    const mask = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 0 },
      },
    }).png().toBuffer();
    const attemptedModels: string[] = [];

    vodGenerateSpy.mockImplementation(async (input: { model: string }) => {
      attemptedModels.push(input.model);
      return { images: [{ src: `data:image/png;base64,${edited.toString("base64")}` }] };
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      throw new Error(`Unexpected fetch ${String(url)}`);
    });

    const result = await editImageWithPrompt({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
      maskSrc: `data:image/png;base64,${mask.toString("base64")}`,
      prompt: "把海报标题替换为新的活动文案",
      model: "auto",
      operation: "text_edit",
      // AI 叠字模式才会把绘制交给图片模型（默认 local 是本地确定性绘制）
      textApplyMode: "ai",
      preserveSource: true,
      targetWidth: 96,
      targetHeight: 64,
    });

    expect(result.images).toHaveLength(1);
    // 叠字链首选必须是 VOD 模型，且全程不碰中转站
    expect(attemptedModels.length).toBeGreaterThanOrEqual(1);
    expect(attemptedModels[0].startsWith("vod-")).toBe(true);
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes("/images/"))).toBe(true);
  });

  it("智能文案编辑默认走本地确定性绘制，只有显式 textApplyMode:\"ai\" 才交给图片模型", async () => {
    /**
     * 回归防护（2026-09-12）。
     *
     * 背景：本地绘制原本是硬编码的唯一路径（擦字成功就 return），
     * image2.5 几乎永远不会被调用。为了能评估 AI 叠字效果，
     * 加了 textApplyMode 开关。
     *
     * A/B 实测结论（894x817 横幅，"CUSTOM" → "秋季旗舰品鉴会"，各 2 轮）：
     *   local：逐字命中 7/7 = 100%（两轮一致），0.3~0.4s，零成本
     *   ai   ：逐字命中 3/7、4/7，第一轮还出现错字（"秋季"→"秋香"），29~42s
     * 生成式模型按扩散过程画字形，不保证字符级正确，中文长句尤其明显。
     *
     * 文案编辑的第一诉求是「字要对」，因此**默认必须是 local**。
     * 这条用例锁住这个语义，避免后续有人误把默认切成 AI。
     */
    const editSource = await readFile(resolve(__dirname, "image-generation.ts"), "utf8");

    // 阶段 B 的入口必须是「不等于 ai 就走本地」，即默认 local
    expect(editSource).toContain('input.textApplyMode !== "ai"');

    // 且该判断必须出现在「确定性文字绘制」这一段里，而不是别处
    const stageB = editSource.match(
      /\/\/ ── 阶段 B：确定性文字绘制[\s\S]*?drawTextReplacement/
    )?.[0] || "";
    expect(stageB).toContain('input.textApplyMode !== "ai"');

    // 反向防护：默认值不得被改成 "ai"
    expect(stageB).not.toContain('input.textApplyMode === "local"');
  });

  it("擦字成功后把目标文案显式写进提示词，避免模型去找已不存在的原文字", async () => {
    /**
     * 擦字成功后源图里已经没有原文字了，但 textEditInstruction 基线
     * 仍写着「移除原有可读文字」。模型读到一个无法执行的指令时，
     * 可能会在画面里"找文字"并误伤其他元素。
     * 因此擦字成功分支必须把 editedText 原文喂给模型，
     * 把任务从「改写」收敛为「写入」。
     */
    const editSource = await readFile(resolve(__dirname, "image-generation.ts"), "utf8");
    expect(editSource).toContain("The exact replacement text to render is:");
    expect(editSource).toContain("do not translate, paraphrase, reorder, or add any extra words");
  });

  it("智能文案首个付费模型返回原图时明确失败且不重建", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_IMAGE_MODEL", "gpt-image-2");
    stubVodCredentials();

    const source = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 3,
        background: "#ffffff",
      },
    }).png().toBuffer();
    const mask = await sharp({
      create: {
        width: 96,
        height: 64,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 0 },
      },
    }).png().toBuffer();
    // 无可见修改仍须报错，但已付费的结果校验失败不能触发另一笔创建。
    const context: AiTaskTraceContext = {};
    vodGenerateSpy.mockImplementation(async () => {
      await recordProviderTrace({ provider: "vod-aigc", providerTaskId: "unchanged-task", providerRequestId: "unchanged-request" });
      return { images: [{ src: `data:image/png;base64,${source.toString("base64")}` }] };
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      throw new Error(`Unexpected fetch ${String(url)}`);
    });

    await expect(runWithAiTaskTrace(context, () => editImageWithPrompt({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
      maskSrc: `data:image/png;base64,${mask.toString("base64")}`,
      prompt: "把原图中的 SALE 替换成 NEW ARRIVAL",
      model: "auto",
      operation: "text_edit",
      textApplyMode: "ai",
      targetWidth: 96,
      targetHeight: 64,
    }))).rejects.toThrow("图片模型没有在指定区域做出可见修改");

    expect(vodGenerateSpy).toHaveBeenCalledTimes(1);
    expect(getAiTaskTraceSnapshot(context)).toMatchObject({ providerTaskIds: ["unchanged-task"], providerRequestIds: ["unchanged-request"] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses only the locked Claude model for OCR even with legacy overrides", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_IMAGE_MODEL", "gpt-image-2");
    vi.stubEnv("AI_TEXT_API_KEY", "test-text-key");
    vi.stubEnv("AI_TEXT_BASE_URL", "https://text.example/v1");
    vi.stubEnv("AI_TEXT_MODEL", "gpt-5.4-mini");

    const source = await sharp({
      create: {
        width: 160,
        height: 90,
        channels: 3,
        background: "#ffffff",
      },
    }).png().toBuffer();

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const endpoint = String(url);
      if (endpoint.startsWith("https://image.example")) {
        return Response.json({ choices: [{ message: { content: "" } }] });
      }
      if (endpoint.startsWith("https://text.example")) {
        return Response.json({ choices: [{ message: { content: JSON.stringify({ text: "SALE 2026\nARTX TEST", regions: [{text: "SALE 2026", x: 0.1, y: 0.2, width: 0.5, height: 0.2}] }) } }] });
      }
      throw new Error(`Unexpected fetch ${endpoint}`);
    });

    const result = await extractImageText({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
    });

    expect(result.text).toBe("SALE 2026\nARTX TEST");
    expect(result.provider).toBe("vision-chat-ocr");
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("https://image.example"))).toBe(false);
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("https://text.example"))).toBe(true);
    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body || "{}")));
    // 固定链首选 Claude，不受历史 AI_TEXT_MODEL（gpt-5.4-mini）影响。
    expect(bodies.every(body => body.model === "claude-opus-5-5")).toBe(true);
  });

  /*
   * 回归防线：首选视觉模型**报错**时同样要兜底。
   *
   * 原实现在 !response.ok 处直接 throw，下面的文本模型兜底只在
   * 「上游 200 但解析不出 regions」时才跑到 —— 等于兜底形同虚设。
   *
   * 实测（2026-09-19）：AI_IMAGE_MODEL 留空 → 回落到出图模型
   * vod-og25-sunburst-medium → 发给 /v1/chat/completions 得到
   * 503 model_not_found → 整条 OCR 抛错，智能文案编辑与提示词反推
   * **一个字都拿不到**。
   */
  it("ignores a rejected image-side OCR model and calls only Luna", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_IMAGE_MODEL", "");
    vi.stubEnv("AI_TEXT_API_KEY", "test-text-key");
    vi.stubEnv("AI_TEXT_BASE_URL", "https://text.example/v1");
    vi.stubEnv("AI_TEXT_MODEL", "claude-opus-5");

    const source = await sharp({
      create: { width: 160, height: 90, channels: 3, background: "#ffffff" },
    }).png().toBuffer();

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const endpoint = String(url);
      if (endpoint.startsWith("https://image.example")) {
        return new Response(
          JSON.stringify({ error: { message: "No available channel for model" } }),
          { status: 503 },
        );
      }
      if (endpoint.startsWith("https://text.example")) {
        return Response.json({
          choices: [{ message: { content: '{"text":"春季新品发布会","regions":[{"text":"春季新品发布会","x":0.1,"y":0.2,"width":0.3,"height":0.1}]}' } }],
        });
      }
      throw new Error(`Unexpected fetch ${endpoint}`);
    });

    const result = await extractImageText({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
    });

    expect(result.text).toBe("春季新品发布会");
    expect(result.regions.length).toBeGreaterThan(0);
    expect(result.provider).toBe("vision-chat-ocr");
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("https://image.example"))).toBe(false);
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("https://text.example"))).toBe(true);
    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body || "{}")));
    // 首选直接落到固定链首位 Claude，不走出图模型，也不受历史 AI_TEXT_MODEL 影响。
    expect(bodies.every(body => body.model === "claude-opus-5-5")).toBe(true);
  });

  it.each(["invalid-json", "missing-regions", "http-error"])("OCR %s 逐级重试到 DeepSeek 且复用同一份真实像素", async (failure) => {
    vi.stubEnv("AI_TEXT_API_KEY", "test-text-key");
    vi.stubEnv("AI_DEEPSEEK_API_KEY", "test-deepseek-key");
    vi.stubEnv("AI_TEXT_BASE_URL", "https://text.example/v1");
    const source = await sharp({create: {width:160, height:90, channels:3, background:"#ffffff"}}).png().toBuffer();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const model = JSON.parse(String(init?.body)).model;
      if (model === "deepseek-v4-flash") {
        return Response.json({choices:[{message:{content:'{"text":"SALE 2026","regions":[{"text":"SALE 2026","x":0.1,"y":0.2,"width":0.5,"height":0.2}]}'}}]});
      }
      // Claude 与 Luna 逐级失败：结构不合格或 HTTP 错误。
      if (failure === "http-error") return new Response("{}", {status:503});
      return Response.json({choices:[{message:{content:failure === "invalid-json" ? "无法解析这张图" : '{"text":"SALE 2026","regions":[]}'}}]});
    });
    const result = await extractImageText({imageSrc:`data:image/png;base64,${source.toString("base64")}`});
    expect(result.text).toBe("SALE 2026");
    expect(result.regions.length).toBeGreaterThan(0);
    const bodies = fetchMock.mock.calls.map(([,init])=>JSON.parse(String(init?.body)));
    expect(bodies.map(body=>body.model)).toEqual(["claude-opus-5-5", "gpt-6-luna", "deepseek-v4-flash"]);
    // 三个候选必须是同一份 messages（同一张图、同一提示词），不能降级成丢图纯文本。
    expect(bodies[1].messages).toEqual(bodies[0].messages);
    expect(bodies[2].messages).toEqual(bodies[0].messages);
    expect(fetchMock.mock.calls[2][1]?.headers).toMatchObject({Authorization:"Bearer test-deepseek-key"});
  });

  it("valid empty OCR does not call the fallback", async () => {
    vi.stubEnv("AI_TEXT_API_KEY", "test-text-key");
    vi.stubEnv("AI_DEEPSEEK_API_KEY", "test-deepseek-key");
    const source = await sharp({create:{width:160,height:90,channels:3,background:"#ffffff"}}).png().toBuffer();
    const fetchMock = vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({choices:[{message:{content:'{"text":"","regions":[]}'}}]}));
    await expect(extractImageText({imageSrc:`data:image/png;base64,${source.toString("base64")}`})).resolves.toMatchObject({text:"",regions:[]});
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces the OCR channel error without a configured fallback", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_TEXT_API_KEY", "test-text-key");
    vi.stubEnv("AI_TEXT_BASE_URL", "https://text.example/v1");
    vi.stubEnv("AI_TEXT_MODEL", "claude-opus-5");

    const source = await sharp({
      create: { width: 160, height: 90, channels: 3, background: "#ffffff" },
    }).png().toBuffer();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const endpoint = String(url);
      if (endpoint.startsWith("https://image.example")) {
        return new Response(
          JSON.stringify({ error: { message: "No available channel for model" } }),
          { status: 503 },
        );
      }
      return new Response(JSON.stringify({ error: { message: "text provider down" } }), { status: 502 });
    });

    await expect(
      extractImageText({ imageSrc: `data:image/png;base64,${source.toString("base64")}` }),
    ).rejects.toThrow(/text provider down/);
  });

  /*
   * 回归防线：首选 OCR 模型**从一开始就不该是出图模型**。
   *
   * AI_IMAGE_MODEL 留空时 getProviderConfig() 回落 DEFAULT_IMAGE_MODEL_ID
   * （出图模型），发 /chat/completions 必然 503。上一条测试守的是
   * 「失败了要能兜底」，这一条守的是「别让必败的首次调用发生」——
   * 否则即使兜底成功，用户每次也要先白等首选模型空转的十几到上百秒。
   * 首选应直接落到 AI_TEXT_MODEL（claude-opus-5，实测支持视觉识图）。
   */
  it("uses the locked Claude model as the only OCR model on the happy path", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_IMAGE_MODEL", "");
    vi.stubEnv("AI_TEXT_API_KEY", "test-text-key");
    vi.stubEnv("AI_TEXT_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_TEXT_MODEL", "claude-opus-5");

    const source = await sharp({
      create: { width: 160, height: 90, channels: 3, background: "#ffffff" },
    }).png().toBuffer();

    const requestBodies: Array<{ model?: string }> = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const endpoint = String(url);
      if (endpoint.startsWith("https://image.example")) {
        requestBodies.push(JSON.parse(String(init?.body || "{}")));
        return Response.json({
          choices: [{ message: { content: '{"text":"春季新品发布会","regions":[{"text":"春季新品发布会","x":0.1,"y":0.2,"width":0.3,"height":0.1}]}' } }],
        });
      }
      throw new Error(`Unexpected fetch ${endpoint}`);
    });

    const result = await extractImageText({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
    });

    expect(result.text).toBe("春季新品发布会");
    expect(result.provider).toBe("vision-chat-ocr");
    // 唯一一次调用必须带固定链首位 Claude，而不是出图模型或任何历史文本模型。
    expect(requestBodies.length).toBe(1);
    expect(requestBodies[0].model).toBe("claude-opus-5-5");
    expect(fetchMock.mock.calls.length).toBe(1);
  });

  /**
   * 回归防线：送进模型的必须是**像素**，不能是画布里的 src 原样字符串。
   *
   * 2026-09-19 实测：同一张有文字的图，`data:` URL 能一次直出 16 个区域，
   * 而 `/uploads/...` 相对路径（本地 dev 下 getCanvasRenderableImageSrc 的
   * 返回值）和已过期的上传 URL 都返回**空文本 + 空 regions，且不报错** ——
   * 模型只收到一个它取不到内容的字符串，像素根本没送进去。
   *
   * 这是「智能文案编辑显示未识别到可读文案」的根因：图没送到，却伪装成
   * 「图里没有文字」，前端两种失败长得一模一样，只能靠猜。
   * 这条用例锁住「相对路径要先取回像素再下发」。
   */
  it("resolves /uploads relative paths to real pixels before sending them to the OCR model", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_IMAGE_MODEL", "");
    vi.stubEnv("AI_TEXT_API_KEY", "test-text-key");
    vi.stubEnv("AI_TEXT_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_TEXT_MODEL", "claude-opus-5");

    const uploadsDir = mkdtempSync(join(tmpdir(), "artx-ocr-uploads-"));
    vi.stubEnv("ARTX_UPLOADS_DIR", uploadsDir);
    const source = await sharp({
      create: { width: 160, height: 90, channels: 3, background: "#ffffff" },
    }).png().toBuffer();
    mkdirSync(join(uploadsDir, "images", "dev-tester"), { recursive: true });
    writeFileSync(join(uploadsDir, "images", "dev-tester", "poster.png"), source);

    const imageUrls: string[] = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const endpoint = String(url);
      if (endpoint.startsWith("https://image.example")) {
        const body = JSON.parse(String(init?.body || "{}"));
        for (const part of body?.messages?.[2]?.content || []) {
          if (part?.type === "image_url") imageUrls.push(String(part?.image_url?.url || ""));
        }
        return Response.json({
          choices: [{ message: { content: '{"text":"春季新品发布会","regions":[{"text":"春季新品发布会","x":0.1,"y":0.2,"width":0.3,"height":0.1}]}' } }],
        });
      }
      throw new Error(`Unexpected fetch ${endpoint}`);
    });

    const result = await extractImageText({
      imageSrc: "/uploads/images/dev-tester/poster.png",
    });

    expect(result.text).toBe("春季新品发布会");
    expect(imageUrls.length).toBe(1);
    // 关键断言：下发的是 data URL（真实像素），不是 "/uploads/..." 这段路径字符串
    expect(imageUrls[0].startsWith("data:image/png;base64,")).toBe(true);
    expect(fetchMock.mock.calls.length).toBe(1);
  });
});

/**
 * 即梦背景修复擦除通道（2026-09-13 新增）。
 *
 * 背景：用户反馈「复杂场景（水彩 / 羽翼这类艺术底）擦除很差」。佐糖是专用 inpaint，
 * 在平涂上表现好，但在复杂纹理上会留白板、鬼影和色块；即梦 4.0 的生成式补全更自然，
 * 因此把它接成**复杂纹理场景的第一顺位擦除通道**，代价是复杂场景每次擦字多一次 VOD 调用
 * （用户已确认接受该计费）。
 *
 * 这里锁三条**契约** —— 任一条被改都会静默劣化擦除质量，所以必须显式失败：
 *   1. 通道顺序：textured → 即梦第一；flat/smooth → 不放即梦（那里生成式补全是负收益）；
 *   2. VOD 调用契约：固定 vod-jimeng、显式 maskDataUrl、关闭 prompt 增强；
 *   3. 蒙版外回贴：VOD 是参考图生成，不回贴会把「整图重绘」当成擦除结果。
 */
describe("text_edit 擦除通道：即梦背景修复", () => {
  it.each(["即梦", "佐糖"] as const)("%s 付费擦字失败或无变化后不切通道、不进入叠字", async (provider) => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_IMAGE_MODEL", "gpt-image-2");
    vi.stubEnv("TEXT_ENGINE_BASE_URL", "");
    vi.stubEnv("PICWISH_API_KEY", "test-picwish-key");
    vi.stubEnv("PICWISH_BASE_URL", "https://picwish.example");
    vi.stubEnv("PICWISH_OBJECTS_REMOVAL_BASE_URL", "https://picwish.example");
    vi.spyOn(tencentVodAigc, "isVodAigcConfigured").mockReturnValue(provider === "即梦");
    const width = 160;
    const height = 120;
    let seed = 20260913;
    const noise = Buffer.alloc(width * height * 3);
    for (let index = 0; index < noise.length; index += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      noise[index] = (seed >>> 16) & 0xff;
    }
    const source = await sharp(noise, { raw: { width, height, channels: 3 } }).png().toBuffer();
    const mask = await sharp({
      create: { width, height, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 0 } },
    }).png().toBuffer();
    const imageSrc = `data:image/png;base64,${source.toString("base64")}`;
    const originalError = new TypeError("付费创建响应丢失");
    let mode: "失败" | "无变化" = "失败";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).endsWith("/inpaint") && init?.method === "POST") {
        if (mode === "失败") throw originalError;
        return Response.json({ status: 200, data: { task_id: "erase-task", image: "https://picwish.example/unchanged.png" } });
      }
      if (String(url) === "https://picwish.example/unchanged.png") {
        return new Response(source, { headers: { "Content-Type": "image/png" } });
      }
      throw new Error(`不应调用后续通道 ${String(url)}`);
    });
    vodGenerateSpy.mockImplementation(async () => {
      await recordProviderTrace({ provider: "vod-aigc", providerTaskId: "erase-task", providerRequestId: "erase-request" });
      if (mode === "失败") throw originalError;
      return { images: [{ src: imageSrc }] };
    });

    for (const nextMode of ["失败", "无变化"] as const) {
      mode = nextMode;
      fetchMock.mockClear();
      vodGenerateSpy.mockClear();
      const context: AiTaskTraceContext = {};
      const operation = runWithAiTaskTrace(context, () => editImageWithPrompt({
        imageSrc,
        maskSrc: `data:image/png;base64,${mask.toString("base64")}`,
        prompt: "把 SALE 替换成 NEW ARRIVAL",
        model: "auto",
        operation: "text_edit",
        textApplyMode: "ai",
        preserveSource: true,
        textRegions: [{ text: "SALE", x: 0.04, y: 0.3, width: 0.42, height: 0.18 }],
        editedText: "NEW ARRIVAL",
        targetWidth: width,
        targetHeight: height,
      }));
      if (mode === "失败") await expect(operation).rejects.toBe(originalError);
      else await expect(operation).rejects.toThrow("无明显变化，已停止自动切换付费通道");
      if (provider === "即梦") {
        expect(vodGenerateSpy).toHaveBeenCalledTimes(1);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(getAiTaskTraceSnapshot(context).providerTaskIds).toEqual(["erase-task"]);
      } else {
        expect(vodGenerateSpy).not.toHaveBeenCalled();
        expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
        expect(fetchMock).toHaveBeenCalledTimes(mode === "失败" ? 1 : 2);
        if (mode === "无变化") expect(getAiTaskTraceSnapshot(context).providerTaskIds).toEqual(["erase-task"]);
      }
    }
  });

  const readEraseSource = () => readFile(resolve(__dirname, "image-generation.ts"), "utf8");

  const jimengChannelBlock = async () => {
    const source = await readEraseSource();
    const start = source.indexOf("const jimengEraseChannel");
    expect(start, "jimengEraseChannel 通道实现已消失").toBeGreaterThan(-1);
    const end = source.indexOf("const eraseChannels", start);
    expect(end, "无法在 jimengEraseChannel 之后定位 eraseChannels 数组").toBeGreaterThan(start);
    return source.slice(start, end);
  };

  it("复杂纹理场景即梦排第一，平涂场景不放即梦", async () => {
    const source = await readEraseSource();
    expect(source).toContain(
      "? [jimengEraseChannel, engineEraseChannel, picwishEraseChannel, localEraseChannel]",
    );
    // 平涂 / 柔和渐变分支必须保持「引擎 → 本地 → 佐糖」且不放即梦：
    // 那里本地像素擦除等价于精确常量填充，生成式模型只会脑补纹理与接缝，
    // 把即梦放进来等于让平涂场景白白多付一次 VOD 调用。
    expect(source).toContain(": [engineEraseChannel, localEraseChannel, picwishEraseChannel]");
    // 参数化引擎此前是数组里硬编码的首位（不在 textured/flat 分支内），
    // 配了 TEXT_ENGINE_BASE_URL 的环境会让它无条件插到即梦前面，于是
    // 「即梦复杂场景排第一」只在没配引擎的机器上成立（本地没配 → 看着对，测服配了 → 其实不对）。
    // 上面两条正是把整个顺序收进分支后的形态，任一被改回硬编码首位都会失败。
  });

  it("按 VOD mask 契约调用：固定 vod-jimeng、显式蒙版、关闭 prompt 增强", async () => {
    const block = await jimengChannelBlock();
    expect(block).toContain('model: "vod-jimeng"');
    // 蒙版传输由 image-reference-strict.behavior.test.ts 的真实函数离线测试验证。
    expect(block).toContain("maskDataUrl: eraseMaskDataUrl,");
    // 未配 VOD 凭证必须静默让位，不能抛错打断整条擦除链。
    expect(block).toContain("if (!isVodAigcConfigured()) return null;");
    // 擦字是纯指令任务，服务端 prompt 增强会把「不得写字 / 蒙版外必须原样」稀释掉。
    expect(block).toContain("enhancePrompt: false");
  });

  it("即梦结果必须蒙版外回贴，避免整图重绘被当成擦除结果", async () => {
    const block = await jimengChannelBlock();
    // 合成必须用 createOgdEditMaskDataUrl 返回的 compositeMaskBuffer（alpha 语义：
    // 编辑区透明、保留区不透明），而不是 VOD 那份白/黑蒙版 —— 后者 alpha 恒 255，
    // 拿它做合成会 100% 保留原图，等于擦除完全没生效。
    expect(block).toContain("compositeMaskBuffer");
    expect(block).toContain("__testCompositeSourcePreservingImageEdit(");
  });

  /**
   * ⚠️ 2026-09-23 夹具校正：本例必须显式传 textApplyMode:"ai"。
   *
   * 原夹具不传 textApplyMode（默认 local），断言"即梦擦除通道被调用 1 次"。
   * 但 2026-09-21 已主动改路线：local 模式**不再走上游擦字**，改用
   * eraseTextInkLocally 笔画级本地擦除（零上游、零脑补），因为上游每次
   * 脑补的背景颜色随机（白灰/蓝色底板事故）、复杂纹理擦不净。
   * 于是这条用例恒红 —— 它测的是一条已经被主动下线的路径。
   *
   * 📌⭐⭐ 判据：**测试恒红时先问「被测行为是否还存在」**，
   *    而不是去改实现迁就测试。路线主动下线后，夹具必须跟着迁移到
   *    仍然存在的那条路径（textApplyMode:"ai" 才会调上游擦字）。
   */
  it("复杂纹理底上即梦作为擦除通道被调用，且带上精确蒙版", async () => {
    vi.stubEnv("AI_IMAGE_API_KEY", "test-image-key");
    vi.stubEnv("AI_IMAGE_BASE_URL", "https://image.example/v1");
    vi.stubEnv("AI_IMAGE_MODEL", "gpt-image-2");
    // 只留即梦通道可用：引擎与佐糖都不配置，否则「即梦被跳过」会被其它通道掩盖。
    vi.stubEnv("TEXT_ENGINE_BASE_URL", "");
    vi.stubEnv("PICWISH_API_KEY", "");

    const width = 160;
    const height = 120;
    // 复杂纹理底：确定性 LCG 造噪点。不用 Math.random 是为了让输入可复现
    // （背景复杂度分档依赖像素统计，随机底会让断言时灵时不灵）。
    let seed = 20260913;
    const noise = Buffer.alloc(width * height * 3);
    for (let index = 0; index < noise.length; index += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      noise[index] = (seed >>> 16) & 0xff;
    }
    const source = await sharp(noise, { raw: { width, height, channels: 3 } }).png().toBuffer();
    // 即梦返回纯灰：蒙版内被替换成灰，足以让 hasVisibleLocalEdit 判定「擦除区确实变了」。
    const erased = await sharp({
      create: { width, height, channels: 3, background: "#808080" },
    }).png().toBuffer();

    // 前端蒙版：左半边透明 = 文字擦除区（与 dilateMaskTransparent 的 alpha 语义一致）
    const maskPixels = Buffer.alloc(width * height * 4, 255);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width / 2; x += 1) {
        maskPixels[(y * width + x) * 4 + 3] = 0;
      }
    }
    const mask = await sharp(maskPixels, {
      raw: { width, height, channels: 4 },
    }).png().toBuffer();

    stubVodCredentials();
    const vodCalls: tencentVodAigc.VodImageGenerationInput[] = [];
    vodGenerateSpy.mockImplementation(async (input: tencentVodAigc.VodImageGenerationInput) => {
      vodCalls.push(input);
      return {
        model: input.model,
        taskId: `edit-${vodCalls.length}`,
        referenceImageCount: input.imageUrls?.length,
        files: [{ width: 2048, height: 2048 }],
        images: [{ src: `data:image/png;base64,${erased.toString("base64")}`, width: 2048, height: 2048 }],
      };
    });
    // 这条链路除 VOD 外不该碰任何 HTTP：中转站图片模型已整体下线。
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      throw new Error(`Unexpected fetch ${String(url)}`);
    });

    const edited = await editImageWithPrompt({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
      maskSrc: `data:image/png;base64,${mask.toString("base64")}`,
      prompt: "把标题替换成 NEW ARRIVAL",
      model: "auto",
      operation: "text_edit",
      preserveSource: true,
      textRegions: [{ text: "SALE", x: 0.04, y: 0.3, width: 0.42, height: 0.18 }],
      editedText: "NEW ARRIVAL",
      // AI 叠字模式才会进入阶段 A 的上游擦字（local 模式已改走本地笔画级擦除）
      textApplyMode: "ai",
      targetWidth: width,
      targetHeight: height,
    });

    // 即梦擦字和最终叠字各创建一次，分别上传的原图都计入，独立蒙版不计。
    expect(vodCalls).toHaveLength(2);
    expect(vodCalls.map(call => call.imageUrls?.length)).toEqual([1, 3]);
    expect(edited.providerTaskIds).toEqual(["edit-2", "edit-1"]);
    expect(edited.imageBilling).toEqual({
      model: vodCalls[1].model,
      eraseStages: [{ model: "vod-jimeng", referenceImageCount: 1, resolutionTier: "1k" }],
      referenceImageCount: 4,
      resolutionTier: "1k",
    });
    expect(vodCalls[0].model).toBe("vod-jimeng");
    expect(String(vodCalls[0].maskDataUrl || "")).toMatch(/^data:image\/png;base64,/);
    // 擦除阶段的提示词必须表达「抹掉文字」，不能出现待写入的新文案 ——
    // 后者会让模型把新字画进擦除结果，叠字阶段再画一次 → 双层字。
    expect(vodCalls[0].prompt).toContain("remove the text inside the white areas");
    expect(vodCalls[0].prompt).not.toContain("NEW ARRIVAL");
    /**
     * 出图链路本身不得碰任何 HTTP（中转站图片模型已整体下线），
     * 但 AI 叠字模式会在出图后调 OCR 做「位置验收」，那是独立于出图的校验步骤。
     * 因此这里只断言：所有 fetch 都是 OCR 用的 /chat/completions，
     * 绝不能出现 /images/generations 或 /images/edits 这类出图端点。
     */
    const fetchedUrls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(fetchedUrls.every(url => url.endsWith("/chat/completions"))).toBe(true);
    expect(fetchedUrls.some(url => url.includes("/images/"))).toBe(false);
  });
});

/**
 * ⚠️⚠️⚠️ AI 叠字提示词契约（2026-09-20）。
 *
 * 【事故】用户实测智能文案编辑，出图是「海报上摆一个白底黑字的细体文本框」，
 * 质感极差，看起来完全不像即梦的水平。
 *
 * 【排查结论】即梦被正确调用了，也成功返回了 2496x1664 的图 ——
 * 模型没问题。问题出在提示词：那版指令写的是
 *   "Typography must read as typeset, not painted: thin-to-regular stroke weight,
 *    generous letter-spacing ... do not enlarge the glyphs to fill the available area"
 * 把任务定义成了**排版**。即梦忠实照做，于是给了一个排版框。
 *
 * 📌⭐⭐⭐ 判据：出图「像贴上去的」时，先怀疑提示词把任务描述成了
 *    「排版 / 写字」，而不是怀疑模型能力。模型是照着指令画的 ——
 *    指令说 typeset 它就给 typeset，永远不会自己想到要还原艺术字。
 *
 * 这组测试锁死修复后的语义，防止有人为了压「字太粗」再把
 * typeset / thin stroke 那套绝对约束加回来。
 */
describe("text_edit AI 叠字：提示词必须要求复刻原图字体设计", () => {
  const readTextEditSource = () => readFile(resolve(__dirname, "image-generation.ts"), "utf8");

  /**
   * ⚠️ 反向断言必须剥掉注释再断言。
   *
   * 实现文件里为了讲清事故，注释中原样引用了事故版指令的原文。
   * 直接对全文做 not.toContain 会把**注释里的引用**当成指令回归，
   * 产生永远为红的假阳性 —— 这类断言会被后人直接删掉，反而失去防护。
   */
  const readTextEditInstructionSource = async () => {
    const source = await readTextEditSource();
    return source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
  };

  /**
   * ⚠️ 2026-09-21 用户拍板「清除所有配置、重新配置即梦 4.0 官方关键词」，
   * 上面三条锁死「复刻原图字体设计」英文段的源码断言随配置一起删除。
   * 下面这条改走真实调用，验证「即梦官方 prompt_global 真的下发到了上游」。
   *    📌 「代码里有」和「下发到了」是两件事：中途任何一次提前 return、
   *       或走到另一条出口，都会让前者成立而后者不成立。
   */
  it("叠字下发的 prompt 即梦官方配置已生效，且目标文案逐字下发", async () => {
    const width = 160;
    const height = 120;
    let seed = 20260920;
    const noise = Buffer.alloc(width * height * 3);
    for (let index = 0; index < noise.length; index += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      noise[index] = (seed >>> 16) & 0xff;
    }
    const source = await sharp(noise, { raw: { width, height, channels: 3 } }).png().toBuffer();
    const erased = await sharp({
      create: { width, height, channels: 3, background: "#808080" },
    }).png().toBuffer();

    const maskPixels = Buffer.alloc(width * height * 4, 255);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width / 2; x += 1) {
        maskPixels[(y * width + x) * 4 + 3] = 0;
      }
    }
    const mask = await sharp(maskPixels, { raw: { width, height, channels: 4 } }).png().toBuffer();

    stubVodCredentials();
    // editImageWithPrompt 开头会校验 AI_IMAGE_API_KEY（即使最终走 VOD 也要过这道闸）。
    vi.stubEnv("AI_IMAGE_API_KEY", "test-key");
    const vodCalls: Array<{ model: string; prompt: string }> = [];
    vodGenerateSpy.mockImplementation(async (input: { model: string; prompt: string }) => {
      vodCalls.push(input);
      return { images: [{ src: `data:image/png;base64,${erased.toString("base64")}` }] };
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      throw new Error(`Unexpected fetch ${String(url)}`);
    });

    await editImageWithPrompt({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
      maskSrc: `data:image/png;base64,${mask.toString("base64")}`,
      prompt: "把标题替换成 NEW ARRIVAL",
      model: "vod-jimeng",
      operation: "text_edit",
      // 关键：显式 "ai" 才会走到叠字阶段（默认 local 会被本地绘制截胡）
      textApplyMode: "ai",
      preserveSource: true,
      textRegions: [{ text: "SALE", x: 0.04, y: 0.3, width: 0.42, height: 0.18 }],
      editedText: "NEW ARRIVAL",
      targetWidth: width,
      targetHeight: height,
    });

    // 第 1 次是擦字，第 2 次才是叠字
    expect(vodCalls.length).toBeGreaterThanOrEqual(2);
    const overlayPrompt = vodCalls[vodCalls.length - 1].prompt;
    // 即梦 4.0 官方 prompt_global 的锚点必须真实下发（保真三要素 + 官方负面串）。
    expect(overlayPrompt).toContain("保持原图构图");
    expect(overlayPrompt).toContain("文字大小匹配原图");
    expect(overlayPrompt).toContain("禁止文字错乱");
    expect(overlayPrompt).toContain("文字溢出蒙版区域");
    // 待写入的新文案必须逐字下发
    expect(overlayPrompt).toContain("NEW ARRIVAL");
    // 已清除的自定义负面词不得再出现（配置已按用户指令清空）
    expect(overlayPrompt).not.toContain("文字底板");
    expect(overlayPrompt).not.toContain("No solid plate, box, banner or sticker");
  });

  /**
   * ⚠️⚠️⚠️ 2026-09-20 第二次事故的契约。
   *
   * 第一次修复只改了提示词（「照着原字复刻」），上线后用户实测仍然
   * 「像贴上去的」。根因是：提示词要模型照着原字画，但喂给模型的
   * 参考图 1 是**擦字后的图**，原字早就没了。模型看不到样本，
   * 只能退回默认行为 —— 摆个文本框写字。
   *
   * 📌 这条测试锁的是「样本图真的被送到上游了」，而不是「代码里写了」。
   *    源码断言挡不住这类事故：当初那版源码里「复刻原字」写得好好的。
   */
  it("擦字后必须把『原字样本图』作为参考图一起喂给模型", async () => {
    const width = 160;
    const height = 120;
    let seed = 20260921;
    const noise = Buffer.alloc(width * height * 3);
    for (let index = 0; index < noise.length; index += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      noise[index] = (seed >>> 16) & 0xff;
    }
    const source = await sharp(noise, { raw: { width, height, channels: 3 } }).png().toBuffer();
    const erased = await sharp({
      create: { width, height, channels: 3, background: "#808080" },
    }).png().toBuffer();

    const maskPixels = Buffer.alloc(width * height * 4, 255);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width / 2; x += 1) {
        maskPixels[(y * width + x) * 4 + 3] = 0;
      }
    }
    const mask = await sharp(maskPixels, { raw: { width, height, channels: 4 } }).png().toBuffer();

    stubVodCredentials();
    vi.stubEnv("AI_IMAGE_API_KEY", "test-key");
    const vodCalls: Array<{ model: string; prompt: string; imageUrls?: string[] }> = [];
    vodGenerateSpy.mockImplementation(
      async (input: { model: string; prompt: string; imageUrls?: string[] }) => {
        vodCalls.push(input);
        return { images: [{ src: `data:image/png;base64,${erased.toString("base64")}` }] };
      },
    );
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      throw new Error(`Unexpected fetch ${String(url)}`);
    });

    await editImageWithPrompt({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
      maskSrc: `data:image/png;base64,${mask.toString("base64")}`,
      prompt: "把标题替换成 NEW ARRIVAL",
      model: "vod-jimeng",
      operation: "text_edit",
      textApplyMode: "ai",
      preserveSource: true,
      textRegions: [{ text: "SALE", x: 0.04, y: 0.3, width: 0.42, height: 0.18 }],
      editedText: "NEW ARRIVAL",
      targetWidth: width,
      targetHeight: height,
    });

    const overlayCall = vodCalls[vodCalls.length - 1];
    // 擦字图 + 橙色引导图 + 原字样本图 = 至少 3 张非蒙版参考图。
    // 修复前只有 2 张，这条断言即为回归闸门。
    expect(overlayCall.imageUrls?.length ?? 0).toBeGreaterThanOrEqual(3);

    // 样本图必须与「擦字后的源图」不同 —— 否则等于又喂了一张没有字的图，
    // 事故会原样复发而这条测试还是绿的。
    const sampleDataUrl = overlayCall.imageUrls?.[overlayCall.imageUrls.length - 1] || "";
    expect(sampleDataUrl.startsWith("data:image/")).toBe(true);
    expect(sampleDataUrl).not.toBe(overlayCall.imageUrls?.[0]);

    // 光塞图不说明，模型会把样本条当素材贴进成图 —— 说明文字必须同时在场。
    expect(overlayCall.prompt).toContain("original typography sample");
    expect(overlayCall.prompt).toContain("It is NOT content to paste into the result");
  });

  it("样本图取自擦字前的原图，而不是擦干净的图", async () => {
    const source = await readTextEditSource();
    // 传 originalSourceImageData 是本次修复的命门：传 sourceImageData
    // 就等于把「没有字的图」当字体样本，事故原样复发且零报错。
    expect(source).toContain("createOriginalTypographyReferenceImage(\n                originalSourceImageData.buffer");
    // 归因日志：出问题时先看这一位，再怀疑模型能力。
    expect(source).toContain("typographySample: Boolean(typographyReferenceDataUrl)");
  });
});

/**
 * ⚠️⚠️⚠️ 2026-09-21 事故契约：即梦无视蒙版整图重绘，必须被蒙版外还原挡住。
 *
 * 用户实测现象：改一行标题，结果整张海报的文字排版全挪位、人物道具位置改变，
 * 且画面右下角平白多出一个模型自行脑补的适龄提示角标。
 *
 * 根因不是提示词不够强（提示词里早就写了 "Do not draw any new text ... anywhere"），
 * 而是收尾阶段**主动跳过了蒙版外还原** —— 旧代码判定「既然给 VOD 传了蒙版，
 * 上游就会保证框外不动，后端再合成是冗余的」。上游不守约时，破坏 1:1 交付且零报错。
 *
 * 📌⭐⭐⭐ 本组测试锁的是**行为**不是源码：即使有人把注释和变量名全改了，
 *    只要「框外像素没被还原」就必须红。
 */
describe("text_edit AI 叠字：上游整图重绘必须被蒙版外还原挡回去", () => {
  const width = 160;
  const height = 120;

  /** 确定性噪点原图。不用 Math.random：像素统计驱动的分支会让随机底时灵时不灵。 */
  const buildSource = async (seedInit: number) => {
    let seed = seedInit;
    const noise = Buffer.alloc(width * height * 3);
    for (let index = 0; index < noise.length; index += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      noise[index] = (seed >>> 16) & 0xff;
    }
    return sharp(noise, { raw: { width, height, channels: 3 } }).png().toBuffer();
  };

  /** 前端那张紧框蒙版：alpha=0 即「可编辑」，只覆盖左半边。 */
  const buildTightMask = async () => {
    const maskPixels = Buffer.alloc(width * height * 4, 255);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width / 2; x += 1) {
        maskPixels[(y * width + x) * 4 + 3] = 0;
      }
    }
    return sharp(maskPixels, { raw: { width, height, channels: 4 } }).png().toBuffer();
  };

  /**
   * 模拟「即梦整图重绘」：返回一张与原图毫无关系的纯品红图。
   * 真实事故里模型返回的是「重新创作的同题材海报」，对像素而言等价于整图都变了。
   * 用纯色是为了让断言可判定 —— 框外只要残留任何品红，就说明还原没生效。
   */
  const buildWholeImageRedraw = async () =>
    sharp({ create: { width, height, channels: 3, background: "#FF00FF" } }).png().toBuffer();

  const runTextEdit = async (source: Buffer, mask: Buffer, redraw: Buffer) => {
    stubVodCredentials();
    vi.stubEnv("AI_IMAGE_API_KEY", "test-key");
    // 擦字通道全部让位，逼请求走到叠字阶段，且叠字结果就是我们构造的整图重绘。
    vi.stubEnv("TEXT_ENGINE_BASE_URL", "");
    vi.stubEnv("PICWISH_API_KEY", "");

    let callIndex = 0;
    vodGenerateSpy.mockImplementation(async () => {
      callIndex += 1;
      // 第 1 次是擦字：返回一张灰图当作「擦干净的底图」，让流程继续往下走。
      if (callIndex === 1) {
        const erased = await sharp({
          create: { width, height, channels: 3, background: "#808080" },
        }).png().toBuffer();
        return { images: [{ src: `data:image/png;base64,${erased.toString("base64")}` }] };
      }
      // 第 2 次是叠字：模型无视蒙版，整图重绘。
      return { images: [{ src: `data:image/png;base64,${redraw.toString("base64")}` }] };
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      throw new Error(`Unexpected fetch ${String(url)}`);
    });

    return editImageWithPrompt({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
      maskSrc: `data:image/png;base64,${mask.toString("base64")}`,
      prompt: "把标题替换成 NEW ARRIVAL",
      model: "vod-jimeng",
      operation: "text_edit",
      textApplyMode: "ai",
      preserveSource: true,
      textRegions: [{ text: "SALE", x: 0.04, y: 0.3, width: 0.42, height: 0.18 }],
      editedText: "NEW ARRIVAL",
      targetWidth: width,
      targetHeight: height,
    });
  };

  /**
   * 读出成图某块区域的平均 RGB。
   *
   * ⚠️ 必须 removeAlpha() 固定成 3 通道再算。合成出口返回的是带 alpha 的 PNG，
   *    按 3 通道步进遍历 RGBA 数据会越界取到 undefined，均值变成 NaN ——
   *    而 NaN 参与的比较**恒为 false**，表现是测试红得莫名其妙；
   *    若断言方向写反了，则会恒绿（「没量到」伪装成「没问题」）。
   */
  const readRegionRgb = async (
    dataUrl: string,
    region: { left: number; top: number; width: number; height: number },
  ) => {
    const buffer = Buffer.from(dataUrl.split(",")[1] || "", "base64");
    const { data, info } = await sharp(buffer)
      .extract(region)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(info.channels, "取样必须是 3 通道，否则均值会算成 NaN").toBe(3);
    let r = 0;
    let g = 0;
    let b = 0;
    const pixels = data.length / 3;
    for (let index = 0; index < data.length; index += 3) {
      r += data[index];
      g += data[index + 1];
      b += data[index + 2];
    }
    return [r / pixels, g / pixels, b / pixels];
  };

  it("蒙版外（右下角）不得残留上游重绘的内容，必须回到原图", async () => {
    const source = await buildSource(20260921);
    const mask = await buildTightMask();
    const redraw = await buildWholeImageRedraw();

    const result = await runTextEdit(source, mask, redraw);
    const [r, g, b] = await readRegionRgb(result.images[0].src, {
      left: width - 20,
      top: height - 20,
      width: 16,
      height: 16,
    });

    /**
     * 品红 = (255, 0, 255)。若还原失效，右下角会是纯品红：G 通道≈0 且 R/B≈255。
     * 噪点原图各通道均值都在 128 附近，所以「G 明显不为 0」即证明框外取回了原图。
     * ⚠️ 不断言完全等于原图像素：归一化/编码会有微小偏差，用通道区间判定更稳。
     */
    expect(g).toBeGreaterThan(40);
    expect(Math.abs(r - 255) + Math.abs(b - 255)).toBeGreaterThan(60);
  });

  it("蒙版内（左半边）必须采纳上游结果，还原不能把编辑也一起抹掉", async () => {
    const source = await buildSource(20260922);
    const mask = await buildTightMask();
    const redraw = await buildWholeImageRedraw();

    const result = await runTextEdit(source, mask, redraw);
    const [r, g, b] = await readRegionRgb(result.images[0].src, {
      left: 8,
      top: height / 2 - 8,
      width: 16,
      height: 16,
    });

    /**
     * 这条是「过度还原」的反向闸门。
     * 📌⭐⭐⭐ 只写上一条的话，把合成蒙版整片设成「全部保留」也能让它变绿 ——
     *    那等于编辑完全没生效，是另一种零报错事故。两条必须同时在场。
     */
    expect(r).toBeGreaterThan(g + 40);
    expect(b).toBeGreaterThan(g + 40);
  });

  it("合成用的是擦字阶段的膨胀蒙版，不是前端紧框", async () => {
    const source = await readFile(resolve(__dirname, "image-generation.ts"), "utf8");
    /**
     * 用紧框合成会把「新文案比原文长」的部分裁在旧文字边界上，看起来像模型漏字 ——
     * 那正是当初把整条合成关掉的理由。换成与下发给模型的白区同源的膨胀蒙版，
     * 才能同时拿到「不裁字」和「挡住框外乱改」。
     */
    expect(source).toContain("const compositeMask = textEditDilatedMaskBuffer || maskImageData;");
    expect(source).toContain("compositeMask.buffer,");
    /**
     * ⚠️ 反向断言：跳过合成的旧分支不得回归。
     *    注释里提到该变量名时只写在块注释中，此处已剥离注释再断言，避免自我命中。
     */
    const withoutComments = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(withoutComments).toContain("const images = await finalizeImages(result.images);");
    expect(withoutComments).not.toContain("const usesVodMask");
  });
});

/**
 * ⚠️⚠️⚠️ 2026-09-21 第二次事故契约：只改一行，却把整图全文下发给了叠字模型。
 *
 * 用户实测现象：只把右下角黄色标题改成「欢乐中国年」，出图变成
 * 一块白色矩形底板 + 黑色默认字体，底板右侧还凭空多出一个 16+ 角标。
 *
 * 根因不是模型能力不行，也不是提示词约束不够（"do not draw any solid background
 * panel" 早就写了）：input.editedText 是**整张图 OCR 出的全部文字**，
 * 而蒙版只框住被改的那一行。指令等于命令模型把十行字逐字塞进一个小白框 ——
 * 塞不下就自己开底板当版面，顺手把读到的 16+ 角标也画了进去。
 *
 * 📌⭐⭐⭐ 判据：出图多出画面别处已有的元素时，先查「下发的文案范围」，
 *    再怀疑模型。模型是在忠实执行一条错误指令，全程零报错。
 */
describe("text_edit AI 叠字：只能下发被改动区域的文案", () => {
  const width = 160;
  const height = 120;

  const buildSource = async (seedInit: number) => {
    let seed = seedInit;
    const noise = Buffer.alloc(width * height * 3);
    for (let index = 0; index < noise.length; index += 1) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      noise[index] = (seed >>> 16) & 0xff;
    }
    return sharp(noise, { raw: { width, height, channels: 3 } }).png().toBuffer();
  };

  const buildTightMask = async () => {
    const maskPixels = Buffer.alloc(width * height * 4, 255);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width / 2; x += 1) {
        maskPixels[(y * width + x) * 4 + 3] = 0;
      }
    }
    return sharp(maskPixels, { raw: { width, height, channels: 4 } }).png().toBuffer();
  };

  /**
   * 复刻用户那张海报的结构：三行文字，只改中间那行标题。
   * 另外两行「GAME FOR PEACE」与「16+ CADPA 适龄提示」保持原样 ——
   * 它们正是事故里被模型误画进蒙版的内容。
   *
   * ⚠️ 区域必须按 y 升序给，且文案行序与之一致 —— resolveRegionTargetTexts
   *    内部会 sort(y)，夹具若不同序，测的就是一个现实中不存在的错位场景。
   */
  const originalRegions = [
    { text: "16+ CADPA 适龄提示", x: 0.80, y: 0.02, width: 0.18, height: 0.08 },
    { text: "GAME FOR PEACE", x: 0.30, y: 0.62, width: 0.40, height: 0.06 },
    { text: "大吉大利和平年", x: 0.28, y: 0.72, width: 0.60, height: 0.14 },
  ];
  const editedTextAll = "16+ CADPA 适龄提示\nGAME FOR PEACE\n欢乐中国年";

  const runTextEdit = async () => {
    const source = await buildSource(20260921);
    const mask = await buildTightMask();
    stubVodCredentials();
    vi.stubEnv("AI_IMAGE_API_KEY", "test-key");
    vi.stubEnv("TEXT_ENGINE_BASE_URL", "");
    vi.stubEnv("PICWISH_API_KEY", "");

    const vodCalls: Array<{ model: string; prompt: string }> = [];
    let callIndex = 0;
    vodGenerateSpy.mockImplementation(async (input: { model: string; prompt: string }) => {
      vodCalls.push(input);
      callIndex += 1;
      const flat = await sharp({
        create: { width, height, channels: 3, background: callIndex === 1 ? "#808080" : "#404040" },
      }).png().toBuffer();
      return { images: [{ src: `data:image/png;base64,${flat.toString("base64")}` }] };
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      throw new Error(`Unexpected fetch ${String(url)}`);
    });

    await editImageWithPrompt({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
      maskSrc: `data:image/png;base64,${mask.toString("base64")}`,
      prompt: "把标题替换成 欢乐中国年",
      model: "vod-jimeng",
      operation: "text_edit",
      textApplyMode: "ai",
      preserveSource: true,
      textRegions: originalRegions,
      editedText: editedTextAll,
      targetWidth: width,
      targetHeight: height,
    });

    expect(vodCalls.length).toBeGreaterThanOrEqual(2);
    return vodCalls[vodCalls.length - 1].prompt;
  };

  it("下发的目标文案只含被改动的那一行", async () => {
    const overlayPrompt = await runTextEdit();
    const marker = "The exact replacement text to render is:";
    const start = overlayPrompt.indexOf(marker);
    expect(start, "叠字指令必须包含目标文案段落").toBeGreaterThan(-1);
    // 只截取「目标文案」这一段来断言。对整段 prompt 做断言会被别处的
    // 通用约束文案命中，产生假绿（短锚点子串陷阱）。
    const block = overlayPrompt.slice(start + marker.length, start + marker.length + 120);

    expect(block).toContain("欢乐中国年");
    /**
     * ⚠️ 这两条是事故的直接签名：未改动区域的文字混进了目标文案段落。
     *    它们一旦回归，模型就会把这些字也画进蒙版里 —— 正是用户看到的
     *    「白底板右侧多出 16+ 角标」。
     */
    expect(block).not.toContain("CADPA");
    expect(block).not.toContain("GAME FOR PEACE");
  });

  /**
   * ⚠️⚠️ 这条专门咬住 `item.changed` 这个条件本身。
   *
   * 【为什么单独写】上一条测试里，未改动区域的 targetText 恰好是 undefined，
   * 于是 `targetText?.trim()` 顺手把它们挡住了 —— 把 `item.changed &&` 删掉
   * 测试依然全绿（实测变异漏网）。那等于这个条件没有任何测试保护。
   *
   * 【构造】前端在「用户手动删除整行」时会显式下发 targetText=""，
   * 而「内容没变的行」如果被上游 OCR 原样回填，targetText 会等于原文 ——
   * 此时只有 changed 能把它排除掉，targetText?.trim() 是挡不住的。
   * 📌 判据：过滤条件由多个子条件 && 起来时，必须有一个夹具让**每个子条件
   *    单独成为唯一防线**，否则删掉任意一个都不会变红。
   */
  it("未改动的行即使带着原文 targetText，也不得混进下发文案", async () => {
    const source = await buildSource(20260923);
    const mask = await buildTightMask();
    stubVodCredentials();
    vi.stubEnv("AI_IMAGE_API_KEY", "test-key");
    vi.stubEnv("TEXT_ENGINE_BASE_URL", "");
    vi.stubEnv("PICWISH_API_KEY", "");

    const vodCalls: Array<{ prompt: string }> = [];
    let callIndex = 0;
    vodGenerateSpy.mockImplementation(async (input: { prompt: string }) => {
      vodCalls.push(input);
      callIndex += 1;
      const flat = await sharp({
        create: { width, height, channels: 3, background: callIndex === 1 ? "#808080" : "#404040" },
      }).png().toBuffer();
      return { images: [{ src: `data:image/png;base64,${flat.toString("base64")}` }] };
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      throw new Error(`Unexpected fetch ${String(url)}`);
    });

    await editImageWithPrompt({
      imageSrc: `data:image/png;base64,${source.toString("base64")}`,
      maskSrc: `data:image/png;base64,${mask.toString("base64")}`,
      prompt: "把标题替换成 欢乐中国年",
      model: "vod-jimeng",
      operation: "text_edit",
      textApplyMode: "ai",
      preserveSource: true,
      // 关键差异：未改动的两行显式带上与原文相同的 targetText。
      textRegions: [
        {
          text: "16+ CADPA 适龄提示",
          targetText: "16+ CADPA 适龄提示",
          x: 0.80, y: 0.02, width: 0.18, height: 0.08,
        },
        {
          text: "GAME FOR PEACE",
          targetText: "GAME FOR PEACE",
          x: 0.30, y: 0.62, width: 0.40, height: 0.06,
        },
        {
          text: "大吉大利和平年",
          targetText: "欢乐中国年",
          x: 0.28, y: 0.72, width: 0.60, height: 0.14,
        },
      ],
      editedText: editedTextAll,
      targetWidth: width,
      targetHeight: height,
    });

    const overlayPrompt = vodCalls[vodCalls.length - 1].prompt;
    const marker = "The exact replacement text to render is:";
    const start = overlayPrompt.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    const block = overlayPrompt.slice(start + marker.length, start + marker.length + 120);

    expect(block).toContain("欢乐中国年");
    expect(block).not.toContain("CADPA");
    expect(block).not.toContain("GAME FOR PEACE");
  });

  it("必须显式告知模型：画面别处的文字不归它画", async () => {
    const overlayPrompt = await runTextEdit();
    // 光缩小文案范围还不够：模型仍可能"好心"把看到的角标补画进蒙版。
    expect(overlayPrompt).toContain("This is the ONLY text you may draw");
    expect(overlayPrompt).toContain("rating badge");
  });

  it("区域匹配失效时必须留痕，不能静默退回整段文案", async () => {
    const source = await readFile(resolve(__dirname, "image-generation.ts"), "utf8");
    /**
     * 兜底本身是对的（宁可版面丑，也不能不告诉模型要写什么），
     * 但它会把出图打回事故形态。没有日志的话，下次复发将完全无从归因。
     */
    expect(source).toContain("未解析出被改动区域，叠字指令降级为整段文案");
    // 自证日志必须区分「整图全文」与「实际下发」，否则排查会被带偏。
    expect(source).toContain("renderTargetText: textEditRenderTargetText || input.editedText");
  });
});
