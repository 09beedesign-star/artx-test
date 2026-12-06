import { createHash } from "node:crypto";
import { aiTaskIdentifier, sanitizeAiTaskError, withAiTaskTraceInboxTransaction } from "./ai-task-trace-store";
import type { AiTaskTrace } from "./ai-task-trace-store";

export type VodImageCompletion = {
  taskId: string;
  sessionContext: string;
  status: string;
  errCode?: number;
  errCodeExt?: string;
  message?: string;
};
export type VodCompletionSource = "push" | "pull" | "reconcile";
type Correlation = { v: 1; taskId: string; attemptId: string };
type Outcome = { outcome: "linked" | "quarantined"; duplicate: boolean };
type InboxEntry = {
  fingerprint: string;
  outcome: Outcome["outcome"];
  reason?: string;
  correlation?: Correlation;
  completion: Partial<Omit<VodImageCompletion, "sessionContext">>;
  sources: VodCompletionSource[];
  receivedAt: number;
};
type Inbox = { events: Record<string, InboxEntry> };
const PROVIDER = "tencent-vod";
const PHASE = "CreateAigcImageTask";
// 整文档存储不做静默淘汰；容量耗尽须先归档/扩容，再重试未 ACK 的事件。
const MAX_EVENTS = 10_000;
const MAX_BYTES = 8 * 1024 * 1024;

function identifier(value: unknown): value is string {
  try { return typeof value === "string" && aiTaskIdentifier(value) === value; } catch { return false; }
}

function parseCorrelation(raw: unknown): Correlation | undefined {
  if (typeof raw !== "string" || raw.length > 2048) return;
  try {
    const value = JSON.parse(raw);
    if (!value || Array.isArray(value) || typeof value !== "object" ||
      Object.keys(value).sort().join(",") !== "attemptId,taskId,v" || value.v !== 1 ||
      !identifier(value.taskId) || !identifier(value.attemptId)) return;
    // 此协议只有三个标量字段，拒绝 JSON.parse 会覆盖的重复键。
    if ((raw.match(/"(?:[^"\\]|\\.)*"\s*:/g) || []).length !== 3) return;
    return { v: 1, taskId: value.taskId, attemptId: value.attemptId };
  } catch { return; }
}

function stable(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

function sanitizedMessage(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  // 云错误可能回显整个请求；含提示词时不保留其后文本，URL/图片数据也不落盘。
  return sanitizeAiTaskError(value
    .replace(/\b(?:prompt|negativeprompt)\b[\s\S]*/gi, "[提示词已隐藏]")
    .replace(/(?:提示词|提示语)[\s\S]*/g, "[提示词已隐藏]")
    .replace(/https?:\/\/[^\s<>"']+/gi, "[URL已隐藏]"));
}

function isVod(trace: { provider?: string; phase?: string }) {
  return trace.provider === PROVIDER && trace.phase === PHASE;
}

function validateCompletion(value: VodImageCompletion): boolean {
  return identifier(value.taskId) && value.status === "FINISH" &&
    (value.errCode === undefined || Number.isSafeInteger(value.errCode)) &&
    (value.errCodeExt === undefined || typeof value.errCodeExt === "string" && value.errCodeExt.length <= 180 && /^[a-zA-Z0-9_.:-]*$/.test(value.errCodeExt)) &&
    (value.message === undefined || typeof value.message === "string");
}

function conflictReason(traces: Record<string, AiTaskTrace>, correlation: Correlation, completion: VodImageCompletion): string | undefined {
  const trace = Object.hasOwn(traces, correlation.taskId) ? traces[correlation.taskId] : undefined;
  if (!trace || trace.route === "client-event") return "trace-missing";
  const submissions = (trace.providerSubmissions || []).filter(item => item.attemptId === correlation.attemptId);
  if (submissions.length !== 1 || !isVod(submissions[0])) return "submission-mismatch";
  const submission = submissions[0];
  if (submission.state === "rejected") return "submission-rejected";
  if (submission.state !== "accepted" && submission.state !== "unknown") return "submission-state-invalid";
  if (submission.providerTaskId && submission.providerTaskId !== completion.taskId) return "task-id-conflict";
  for (const other of Object.values(traces)) {
    for (const candidate of other.providerSubmissions || []) {
      const sameAttempt = candidate.attemptId === correlation.attemptId;
      const sameTask = candidate.provider === PROVIDER && candidate.providerTaskId === completion.taskId;
      if ((sameAttempt || sameTask) && (other.taskId !== trace.taskId || candidate.attemptId !== submission.attemptId)) return "correlation-conflict";
    }
    if (other.taskId !== trace.taskId && (
      other.providerTraces.some(item => item.provider === PROVIDER && item.providerTaskId === completion.taskId) ||
      other.providerCompletions?.some(item => item.taskId === completion.taskId)
    )) return "task-id-conflict";
  }
  const previous = trace.providerCompletions?.find(item => item.attemptId === correlation.attemptId);
  if (previous && (previous.taskId !== completion.taskId || previous.errCode !== completion.errCode || previous.errCodeExt !== completion.errCodeExt)) return "completion-conflict";
}

/** 调用者须先从可信 VOD API 核实事件；存储错误必须向上传播，禁止提前 ACK。 */
export async function persistVodImageCompletion(
  completion: VodImageCompletion,
  source: VodCompletionSource,
): Promise<Outcome> {
  if (!["push", "pull", "reconcile"].includes(source)) throw new Error("VOD event source is invalid");
  const correlation = parseCorrelation(completion.sessionContext);
  const valid = validateCompletion(completion);
  // 固定字段、固定键序，忽略来源与 SessionContext 的序列化顺序；原文仅用于摘要，不保存请求/图片。
  const fingerprint = createHash("sha256").update(stable({
    valid, taskId: completion.taskId, sessionContext: correlation || completion.sessionContext,
    status: completion.status, errCode: completion.errCode, errCodeExt: completion.errCodeExt, message: completion.message,
  })).digest("hex");
  return withAiTaskTraceInboxTransaction<Inbox, Outcome>((traces, loaded) => {
    const inbox: Inbox = { events: loaded?.events || {} };
    const existing = Object.hasOwn(inbox.events, fingerprint) ? inbox.events[fingerprint] : undefined;
    if (existing) {
      if (existing.sources.includes(source)) return { result: { outcome: existing.outcome, duplicate: true }, traceChanged: false };
      existing.sources.push(source);
      let traceChanged = false;
      if (existing.outcome === "linked" && existing.correlation) {
        const trace = traces.tasks[existing.correlation.taskId];
        const previous = trace?.providerCompletions?.find(item => item.attemptId === existing.correlation!.attemptId && item.taskId === existing.completion.taskId);
        if (previous && !previous.sources.includes(source)) { previous.sources.push(source); traceChanged = true; }
      }
      return { result: { outcome: existing.outcome, duplicate: true }, traceChanged, inbox };
    }
    const reason = !correlation ? "invalid-session-context" : !valid ? "invalid-completion"
      : conflictReason(traces.tasks, correlation, completion);
    const now = Date.now();
    const event: InboxEntry = {
      fingerprint, outcome: reason ? "quarantined" : "linked", reason, correlation,
      completion: {
        taskId: identifier(completion.taskId) ? completion.taskId : undefined,
        status: completion.status === "FINISH" ? "FINISH" : undefined,
        errCode: Number.isSafeInteger(completion.errCode) ? completion.errCode : undefined,
        errCodeExt: typeof completion.errCodeExt === "string" && /^[a-zA-Z0-9_.:-]{0,180}$/.test(completion.errCodeExt) ? completion.errCodeExt : undefined,
        message: sanitizedMessage(completion.message),
      }, sources: [source], receivedAt: now,
    };
    inbox.events[fingerprint] = event;
    if (Object.keys(inbox.events).length > MAX_EVENTS || Buffer.byteLength(JSON.stringify(inbox)) > MAX_BYTES) {
      throw new Error("VOD event inbox capacity exhausted; archive evidence before retrying");
    }
    if (reason) return { result: { outcome: "quarantined", duplicate: false }, traceChanged: false, inbox };
    const trace = traces.tasks[correlation!.taskId];
    const submission = trace.providerSubmissions!.find(item => item.attemptId === correlation!.attemptId)!;
    submission.state = "accepted";
    submission.providerTaskId = completion.taskId;
    const observations = trace.providerCompletions ||= [];
    const previous = observations.find(item => item.attemptId === correlation!.attemptId);
    if (!previous) observations.push({
      attemptId: correlation!.attemptId, taskId: completion.taskId, status: "FINISH",
      errCode: event.completion.errCode, errCodeExt: event.completion.errCodeExt, message: event.completion.message,
      source, sources: [source], receivedAt: now,
    });
    else if (!previous.sources.includes(source)) previous.sources.push(source);
    if (!trace.providerTaskIds.includes(completion.taskId)) trace.providerTaskIds.push(completion.taskId);
    trace.providerTaskId = trace.providerTaskIds[0];
    if (!trace.providerTraces.some(item => isVod(item) && item.providerTaskId === completion.taskId)) {
      trace.providerTraces.push({ provider: PROVIDER, phase: PHASE, providerTaskId: completion.taskId });
    }
    trace.providerStarted = true;
    trace.providerResponseStatus = trace.providerSubmissions!.some(item => item.state === "unknown") ? "unknown" : "observed";
    if (trace.phase === "unknown" && trace.providerResponseStatus === "observed") {
      trace.phase = trace.status === "failed" ? "failure" : trace.status === "completed" ? "complete" : "provider";
    }
    trace.updatedAt = now;
    return { result: { outcome: "linked", duplicate: false }, traceChanged: true, inbox };
  });
}
