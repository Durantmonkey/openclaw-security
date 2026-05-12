/**
 * Audit Logger - 全流程审计日志模块
 *
 * 记录一次对话的完整生命周期：
 * - 用户输入
 * - 模型推理过程（thinking）
 * - 工具调用情况
 * - 校验结果
 * - 最终结果
 *
 * 启用方式：OPENCLAW_AUDIT_LOG_ENABLED=1
 * 输出路径：
 *   - ~/.openclaw/logs/{sessionKey}/audit.jsonl      # run_summary 记录
 *   - ~/.openclaw/logs/{sessionKey}/validation.jsonl  # 校验事件记录
 */

import path from "node:path";
import fs from "node:fs";
import readline from "node:readline";
import { onAgentEvent, type AgentEventPayload } from "./agent-events.js";
import { getQueuedFileWriter, type QueuedFileWriter } from "../agents/queued-file-writer.js";
import { resolveStateDir } from "../config/paths.js";
import { safeJsonStringify } from "../utils/safe-json.js";

// ============================================================================
// Types
// ============================================================================

export type AuditEventType =
  | "run_start"
  | "run_end"
  | "run_error"
  | "user_prompt"
  | "thinking_block"
  | "tool_call_start"
  | "tool_call_update"
  | "tool_call_result"
  | "assistant_message_delta"
  // Validation events
  | "plan_validation_start"
  | "plan_validation_pass"
  | "plan_validation_fail"
  | "tool_validation_start"
  | "tool_validation_pass"
  | "tool_validation_fail"
  | "re_planning_triggered";

export interface AuditRecord {
  id: string;
  runId: string;
  seq: number;
  type: AuditEventType;
  ts: number;
  data: Record<string, unknown>;
}

export interface AuditToolCall {
  toolName: string;
  toolCallId: string;
  args: Record<string, unknown>;
  result?: unknown;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  isError: boolean;
}

/**
 * 单条 thinking block（带时间戳，按执行顺序）
 */
export interface AuditThinkingBlock {
  ts: number;
  content: string;
}

/**
 * 单条 tool call（带时间戳，按执行顺序）
 */
export interface AuditToolCallRecord {
  ts: number;
  toolCallId?: string;
  toolName: string;
  args: Record<string, unknown>;
  result?: unknown;
  isError: boolean;
  durationMs?: number;
}

/**
 * 单条 validation 记录（带时间戳，按执行顺序）
 */
export interface AuditValidationRecord {
  ts: number;
  type: "plan" | "tool_call";
  toolName?: string;
  valid: boolean;
  reason?: string;
  guidance?: string;
}

export interface AuditRunSummary {
  runId: string;
  sessionKey?: string;
  startedAt: number;
  endedAt?: number;
  success: boolean;
  error?: string;
  userPrompt?: string;
  thinkingBlocks: AuditThinkingBlock[];
  toolCalls: AuditToolCallRecord[];
  /** Tool call summaries indexed by toolCallId */
  toolCallSummaries: Array<{ toolCallId: string; summary: string }>;
  validations: AuditValidationRecord[];
  assistantTexts: string[];
}

export interface AuditLogger {
  enabled: boolean;
  shutdown: () => void;
}

// ============================================================================
// Module State
// ============================================================================

type RunState = {
  records: AuditRecord[];
  startedAt: number;
  endedAt?: number;
  toolCalls: Map<string, AuditToolCall>;
  /** Tool call summaries indexed by toolCallId (set after validation) */
  toolCallSummaries: Map<string, string>;
  thinkingBuffer: string;
  thinkingBufferTs: number;  // timestamp when current thinking buffer started
  thinkingHistory: AuditThinkingBlock[];
  assistantTextBuffer: string;
  userPrompt?: string;
  sessionKey?: string;
  success: boolean;
  error?: string;
  validations: AuditValidationRecord[];
};

const writers = new Map<string, QueuedFileWriter>();
const runs = new Map<string, RunState>();
let unsubscribeAll: (() => void) | null = null;
let isActive = false;
let auditConfig: { enabled: boolean } | null = null;

// ============================================================================
// Utilities
// ============================================================================

function generateId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function getOrCreateWriter(filePath: string): QueuedFileWriter {
  const existing = writers.get(filePath);
  if (existing) {
    return existing;
  }
  const writer = getQueuedFileWriter(writers, filePath);
  return writer;
}

function resolveAuditConfig(env: NodeJS.ProcessEnv = process.env): { enabled: boolean } {
  const enabled = env.OPENCLAW_AUDIT_LOG_ENABLED === "1";
  return { enabled };
}

/**
 * Sanitize a string to be used as a filename component.
 */
function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

/**
 * Compute audit file paths for a given sessionKey.
 */
function computeAuditFilePaths(sessionKey: string | undefined, env: NodeJS.ProcessEnv = process.env): { auditPath: string; validationPath: string } {
  const logsDir = resolveStateDir(env);
  const safeSessionKey = sessionKey ? sanitizeFilename(sessionKey) : "default";
  const sessionDir = path.join(logsDir, "logs", safeSessionKey);
  const auditPath = path.join(sessionDir, "audit.jsonl");
  const validationPath = path.join(sessionDir, "validation.jsonl");
  return { auditPath, validationPath };
}

function mapStreamToAuditType(evt: AgentEventPayload): AuditEventType {
  const { stream, data } = evt;
  if (stream === "lifecycle") {
    const phase = data.phase as string;
    if (phase === "start") {return "run_start";}
    if (phase === "error") {return "run_error";}
    return "run_end";
  }
  if (stream === "tool") {
    const phase = data.phase as string;
    if (phase === "start") {return "tool_call_start";}
    if (phase === "update") {return "tool_call_update";}
    return "tool_call_result";
  }
  if (stream === "thinking") {
    return "thinking_block";
  }
  if (stream === "assistant") {
    return "assistant_message_delta";
  }
  if (stream === "validation") {
    // Validation events have their type in data.type
    return data.type as AuditEventType;
  }
  return "run_end";
}

// ============================================================================
// Run State Management
// ============================================================================

function getOrCreateRunState(runId: string): RunState {
  let state = runs.get(runId);
  if (!state) {
    state = {
      records: [],
      startedAt: Date.now(),
      toolCalls: new Map(),
      toolCallSummaries: new Map(),
      thinkingBuffer: "",
      thinkingBufferTs: 0,
      thinkingHistory: [],
      assistantTextBuffer: "",
      success: true,
      validations: [],
    };
    runs.set(runId, state);
  }
  return state;
}

function processEvent(evt: AgentEventPayload): void {
  const state = getOrCreateRunState(evt.runId);

  const record: AuditRecord = {
    id: generateId(),
    runId: evt.runId,
    seq: evt.seq,
    type: mapStreamToAuditType(evt),
    ts: evt.ts,
    data: evt.data,
  };
  state.records.push(record);

  // Update session context if available
  if (evt.sessionKey) {
    state.sessionKey = evt.sessionKey;
  }

  // Process stream-specific data
  switch (evt.stream) {
    case "lifecycle": {
      const phase = evt.data.phase as string;
      if (phase === "start") {
        state.startedAt = evt.ts;
        if (evt.data.prompt) {
          state.userPrompt = evt.data.prompt as string;
        }
      } else if (phase === "error") {
        state.success = false;
        state.error = String(evt.data.error ?? "unknown error");
      }
      break;
    }
    case "tool": {
      const phase = evt.data.phase as string;
      if (phase === "start") {
        const toolCallId = evt.data.toolCallId as string;
        const toolName = evt.data.name as string;
        state.toolCalls.set(toolCallId, {
          toolName,
          toolCallId,
          args: (evt.data.args as Record<string, unknown>) ?? {},
          startedAt: evt.ts,
          isError: false,
        });
      } else if (phase === "result") {
        const toolCallId = evt.data.toolCallId as string;
        const tc = state.toolCalls.get(toolCallId);
        if (tc) {
          tc.result = evt.data.result;
          tc.endedAt = evt.ts;
          tc.isError = (evt.data.isError as boolean) ?? false;
        }
      }
      break;
    }
    case "thinking": {
      const type = evt.data.type as string | undefined;
      if (type === "thinking_end") {
        // A thinking round ended - save current buffer to history as AuditThinkingBlock
        if (state.thinkingBuffer.trim()) {
          state.thinkingHistory.push({
            ts: state.thinkingBufferTs || state.startedAt,
            content: state.thinkingBuffer.trim(),
          });
        }
        state.thinkingBuffer = "";
        state.thinkingBufferTs = 0;
      } else {
        // Normal thinking content update - record ts when first content arrives
        const text = evt.data.text as string | undefined;
        if (text) {
          if (!state.thinkingBufferTs) {
            state.thinkingBufferTs = evt.ts;
          }
          state.thinkingBuffer = text;
        }
      }
      break;
    }
    case "assistant": {
      // Always use delta for assistant text - text is the full accumulated value
      const delta = evt.data.delta as string | undefined;
      if (delta) {
        state.assistantTextBuffer += delta;
      }
      break;
    }
    case "error": {
      state.success = false;
      state.error = String(evt.data.error ?? evt.data.message ?? "unknown error");
      break;
    }
    case "validation": {
      // Track validation result in state for run_summary
      const validationType = evt.data.type as string;
      if (validationType === "plan_validation_pass" || validationType === "plan_validation_fail") {
        state.validations.push({
          ts: evt.ts,
          type: "plan",
          valid: validationType === "plan_validation_pass",
          reason: evt.data.reason as string | undefined,
          guidance: evt.data.guidance as string | undefined,
        });
      } else if (validationType === "tool_validation_pass" || validationType === "tool_validation_fail") {
        state.validations.push({
          ts: evt.ts,
          type: "tool_call",
          toolName: evt.data.toolName as string | undefined,
          valid: validationType === "tool_validation_pass",
          reason: evt.data.reason as string | undefined,
          guidance: evt.data.guidance as string | undefined,
        });
      }
      // Flush validation events immediately to ensure they're persisted
      // before run finalization (validation may complete after run ends)
      if (auditConfig?.enabled) {
        const { validationPath } = computeAuditFilePaths(state.sessionKey);
        flushRecordToFile(evt.runId, evt, validationPath);
      }
      break;
    }
  }
}

function finalizeRun(runId: string): AuditRunSummary | undefined {
  const state = runs.get(runId);
  if (!state) {
    console.error(`[audit] finalizeRun: no state for runId=${runId}`);
    return undefined;
  }
  console.error(`[audit] finalizeRun: flushing runId=${runId}`);

  const endedAt = Date.now();
  state.endedAt = endedAt;

  // Convert toolCalls Map to AuditToolCallRecord[] with ts instead of startedAt
  const toolCalls: AuditToolCallRecord[] = Array.from(state.toolCalls.values()).map((tc) => ({
    ts: tc.startedAt,
    toolCallId: tc.toolCallId,
    toolName: tc.toolName,
    args: tc.args,
    result: tc.result,
    isError: tc.isError,
    durationMs: tc.endedAt ? tc.endedAt - tc.startedAt : endedAt - tc.startedAt,
    summary: tc.toolCallId ? state.toolCallSummaries.get(tc.toolCallId) : undefined,
  }));

  // Build thinkingBlocks - include pending buffer if any
  const thinkingBlocks: AuditThinkingBlock[] = [
    ...state.thinkingHistory,
    ...(state.thinkingBuffer.trim()
      ? [{ ts: state.thinkingBufferTs || state.startedAt, content: state.thinkingBuffer.trim() }]
      : []),
  ];

  const summary: AuditRunSummary = {
    runId,
    sessionKey: state.sessionKey,
    startedAt: state.startedAt,
    endedAt,
    success: state.success,
    error: state.error,
    userPrompt: state.userPrompt,
    thinkingBlocks,
    toolCalls,
    toolCallSummaries: Array.from(state.toolCallSummaries.entries()).map(([toolCallId, summary]) => ({
      toolCallId,
      summary,
    })),
    validations: state.validations,
    assistantTexts: state.assistantTextBuffer ? [state.assistantTextBuffer] : [],
  };

  // Write to session-specific audit file
  const { auditPath } = computeAuditFilePaths(state.sessionKey);
  const line = safeJsonStringify({ type: "run_summary", ...summary });
  if (line) {
    const writer = getOrCreateWriter(auditPath);
    writer.write(`${line}\n`);
  }

  runs.delete(runId);
  return summary;
}

/**
 * Flush a single validation record to file immediately.
 */
function flushRecordToFile(runId: string, evt: AgentEventPayload, filePath: string): void {
  const record: AuditRecord = {
    id: generateId(),
    runId,
    seq: evt.seq,
    type: evt.data.type as AuditEventType,
    ts: evt.ts,
    data: evt.data,
  };

  const line = safeJsonStringify(record);
  if (line) {
    const writer = getOrCreateWriter(filePath);
    writer.write(`${line}\n`);
    console.error(`[audit] flushed validation record: ${record.type} for runId=${runId}`);
  }
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Create and start the audit logger.
 * Returns null if disabled (default) or the AuditLogger instance if enabled.
 *
 * Enabled via environment variables:
 * - OPENCLAW_AUDIT_LOG_ENABLED=1 - enable audit logging
 * - OPENCLAW_AUDIT_LOG_FILE=/path/to/file.jsonl - custom output path (optional)
 */
export function startAuditLogger(env: NodeJS.ProcessEnv = process.env): AuditLogger | null {
  console.error("[audit] startAuditLogger called, isActive=", isActive, "env.OPENCLAW_AUDIT_LOG_ENABLED=", env.OPENCLAW_AUDIT_LOG_ENABLED);
  if (isActive) {
    return { enabled: true, shutdown };
  }

  const cfg = resolveAuditConfig(env);
  if (!cfg.enabled) {
    console.error("[audit] audit disabled, returning null");
    return null;
  }

  console.error("[audit] audit enabled, setting up listener");
  isActive = true;
  auditConfig = cfg;

  unsubscribeAll = onAgentEvent((evt) => {
    processEvent(evt);

    // Auto-flush on run end or error
    if (evt.stream === "lifecycle") {
      const phase = evt.data.phase as string;
      if (phase === "end" || phase === "error") {
        finalizeRun(evt.runId);
      }
    }
    // Also flush on error stream
    if (evt.stream === "error") {
      finalizeRun(evt.runId);
    }
  });

  return { enabled: true, shutdown };
}

export function shutdown(): void {
  if (unsubscribeAll) {
    unsubscribeAll();
    unsubscribeAll = null;
  }
  runs.clear();
  isActive = false;
}

/**
 * Record a tool call summary after validation.
 * This should be called after tool call validation completes to store the summary
 * for later association with the tool call record in finalizeRun.
 */
export function recordToolCallSummary(runId: string, toolCallId: string, summary: string): void {
  const state = runs.get(runId);
  if (!state) {
    console.error(`[audit] recordToolCallSummary: no state for runId=${runId}`);
    return;
  }
  state.toolCallSummaries.set(toolCallId, summary);
  console.error(`[audit] recorded summary for toolCallId=${toolCallId} in runId=${runId}`);
}

/**
 * @deprecated Use startAuditLogger() instead. This function starts the logger
 * at module import time which may cause issues. Instead, call startAuditLogger()
 * explicitly at application startup.
 */
export function createAuditLogger(env?: NodeJS.ProcessEnv): AuditLogger | null {
  return startAuditLogger(env);
}

// ============================================================================
// Historical Context Query
// ============================================================================

/**
 * Read JSONL records from a file.
 */
async function* readJsonlRecords(filePath: string): AsyncGenerator<Record<string, unknown>> {
  const fileStream = fs.createReadStream(filePath, { encoding: "utf-8" });
  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) {continue;}
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (!parsed || typeof parsed !== "object") {continue;}
        yield parsed as Record<string, unknown>;
      } catch {
        // Ignore malformed lines
      }
    }
  } finally {
    rl.close();
    fileStream.destroy();
  }
}

/**
 * Check if a file exists.
 */
async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 按 sessionKey 查询近 N 次运行的 run_summary
 *
 * 读取日志文件，按 startedAt 倒序取最近 limit 个
 */
export async function queryRecentRunsBySession(
  sessionKey: string,
  limit: number = 5,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AuditRunSummary[]> {
  const { auditPath } = computeAuditFilePaths(sessionKey, env);

  // Check if file exists
  if (!(await fileExists(auditPath))) {
    return [];
  }

  const runSummaries: AuditRunSummary[] = [];

  try {
    for await (const record of readJsonlRecords(auditPath)) {
      // Only process run_summary records
      if (record.type !== "run_summary") {continue;}

      // Build AuditRunSummary from record (skipping the 'type' field)
      const { type: _ignored, ...summary } = record as Record<string, unknown> & { type: string };

      // Validate required fields
      if (!summary.runId || typeof summary.startedAt !== "number") {
        continue;
      }

      runSummaries.push(summary as unknown as AuditRunSummary);
    }
  } catch (error) {
    console.error(`[audit] queryRecentRunsBySession: failed to read ${auditPath}: ${error}`);
    return [];
  }

  // Sort by startedAt descending and take the most recent limit runs
  runSummaries.sort((a, b) => b.startedAt - a.startedAt);
  return runSummaries.slice(0, limit);
}
