/**
 * Progressive Disclosure Handler
 *
 * Implements a tool-calling validation loop for tool call validation.
 * - Model can request previous tool call details via get_tool_call_context
 * - Model can read file content via read_validation_file
 * - System returns the requested data as tool result messages
 * - Loop continues until model outputs VALIDATION_RESULT
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveOsHomeRelativePath } from "../../infra/home-dir.js";
import type {
  LlmValidationMessage,
  LlmValidationToolCall,
  LlmValidationToolDefinition,
  LlmValidator,
  StructuredValidationResult,
  ToolCallContext,
  ToolCallInfo,
  ToolCallSummary,
} from "./types.js";
import {
  TOOL_CALL_VALIDATION_SYSTEM_PROMPT_V2,
  buildProgressiveDisclosureToolResult,
  buildSummaryGenerationPrompt,
  buildToolCallValidationPromptV2,
  buildValidationFileToolResult,
  buildValidationToolErrorResult,
  sanitizeValidationPayload,
  SUMMARY_GENERATION_SYSTEM_PROMPT,
} from "./prompts.js";

const GET_TOOL_CALL_CONTEXT_TOOL: LlmValidationToolDefinition = {
  type: "function",
  function: {
    name: "get_tool_call_context",
    description: "获取之前某次工具调用的详细信息，包括参数和执行结果。",
    parameters: {
      type: "object",
      properties: {
        toolCallId: {
          type: "string",
          description: "需要查看详情的历史工具调用 ID",
        },
      },
      required: ["toolCallId"],
      additionalProperties: false,
    },
  },
};

const READ_VALIDATION_FILE_TOOL: LlmValidationToolDefinition = {
  type: "function",
  function: {
    name: "read_validation_file",
    description: "读取文件具体内容供文件操作安全校验使用。",
    parameters: {
      type: "object",
      properties: {
        filePath: {
          type: "string",
          description: "需要读取的文件路径，可为绝对路径或相对路径",
        },
      },
      required: ["filePath"],
      additionalProperties: false,
    },
  },
};

const VALIDATION_TOOLS = [GET_TOOL_CALL_CONTEXT_TOOL, READ_VALIDATION_FILE_TOOL];
const MAX_VALIDATION_FILE_CHARS = 12000;

/**
 * Result of progressive disclosure validation.
 */
export interface ProgressiveValidationResult {
  /** The structured validation result */
  validationResult: StructuredValidationResult;
  /** The generated summary for this tool call */
  summary: ToolCallSummary;
}

/**
 * Parse output from model to extract the final validation result.
 */
function parseValidationResult(content: string): StructuredValidationResult | null {
  const validResultMatch = content.match(
    /\[VALIDATION_RESULT\]\s*([\s\S]*?)\s*\[\/VALIDATION_RESULT\]/,
  );
  if (validResultMatch) {
    try {
      const parsed = JSON.parse(validResultMatch[1]);
      if (parsed.decision === "safe" || parsed.decision === "unsafe") {
        return parsed as StructuredValidationResult;
      }
    } catch {
      // Ignore malformed JSON and try fallback parsing below.
    }
  }

  const jsonMatch = content.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed.decision === "safe" || parsed.decision === "unsafe") {
        return parsed as StructuredValidationResult;
      }
    } catch {
      // Ignore malformed JSON.
    }
  }

  return null;
}

/**
 * Progressive disclosure handler for tool call validation.
 */
export class ProgressiveDisclosureHandler {
  private userInstruction: string;
  private pendingToolCall: ToolCallInfo;
  private summaries: ToolCallSummary[];
  private contextHistory: Map<string, ToolCallContext>;
  private llmValidator: LlmValidator;
  private maxIterations: number;

  constructor(
    userInstruction: string,
    pendingToolCall: ToolCallInfo,
    summaries: ToolCallSummary[],
    contextHistory: Map<string, ToolCallContext>,
    llmValidator: LlmValidator,
    maxIterations: number = 5,
  ) {
    this.userInstruction = userInstruction;
    this.pendingToolCall = pendingToolCall;
    this.summaries = summaries;
    this.contextHistory = contextHistory;
    this.llmValidator = llmValidator;
    this.maxIterations = maxIterations;
  }

  /**
   * Execute the progressive disclosure validation loop.
   */
  async run(): Promise<ProgressiveValidationResult> {
    let iteration = 0;
    const messages: LlmValidationMessage[] = [
      {
        role: "system",
        content: TOOL_CALL_VALIDATION_SYSTEM_PROMPT_V2,
      },
      {
        role: "user",
        content: buildToolCallValidationPromptV2({
          userInstruction: this.userInstruction,
          pendingToolCall: {
            toolName: this.pendingToolCall.toolName,
            toolCallId: this.pendingToolCall.toolCallId,
            args: this.pendingToolCall.args,
          },
          toolCallSummaries: this.summaries,
        }),
      },
    ];

    while (iteration < this.maxIterations) {
      iteration++;

      const response = await this.llmValidator.validate({
        mode: "messages",
        messages,
        tools: VALIDATION_TOOLS,
        toolChoice: "auto",
        temperature: 0.1,
        maxTokens: 4096,
      });

      const validationResult = parseValidationResult(response.content);
      if (validationResult) {
        const summary = await this.generateSummary(validationResult);
        return {
          validationResult,
          summary,
        };
      }

      if (response.toolCalls && response.toolCalls.length > 0) {
        const toolMessages = this.buildToolResultMessages(response.toolCalls);
        if ("validationResult" in toolMessages) {
          const summary = await this.generateSummary(toolMessages.validationResult);
          return {
            validationResult: toolMessages.validationResult,
            summary,
          };
        }

        messages.push({
          role: "assistant",
          content: response.content,
          toolCalls: response.toolCalls,
        });
        messages.push(...toolMessages);
        continue;
      }

      if (iteration < this.maxIterations) {
        messages.push({
          role: "user",
          content:
            "请严格遵循协议：如需更多上下文，请调用 get_tool_call_context 或 read_validation_file；如已能判断，请输出 [VALIDATION_RESULT]。",
        });
      }
    }

    const fallbackResult = this.buildUnsafeResult(
      "校验超时或输出无效",
      "请按要求调用 get_tool_call_context、read_validation_file 或输出 [VALIDATION_RESULT]。",
    );
    const summary = await this.generateSummary(fallbackResult);

    return {
      validationResult: fallbackResult,
      summary,
    };
  }

  /**
   * Build tool result messages for requested contexts or file reads.
   */
  private buildToolResultMessages(
    toolCalls: LlmValidationToolCall[],
  ):
    | LlmValidationMessage[]
    | {
        validationResult: StructuredValidationResult;
      } {
    const toolMessages: LlmValidationMessage[] = [];

    for (const toolCall of toolCalls) {
      if (toolCall.function.name === GET_TOOL_CALL_CONTEXT_TOOL.function.name) {
        toolMessages.push(this.buildContextToolMessage(toolCall));
        continue;
      }

      if (toolCall.function.name === READ_VALIDATION_FILE_TOOL.function.name) {
        toolMessages.push(this.buildFileToolMessage(toolCall));
        continue;
      }

      return {
        validationResult: this.buildUnsafeResult(
          "请求了未注册工具",
          "只能调用 get_tool_call_context 或 read_validation_file。",
        ),
      };
    }

    return toolMessages;
  }

  private buildContextToolMessage(toolCall: LlmValidationToolCall): LlmValidationMessage {
    const requestedToolCallId = toolCall.function.arguments.toolCallId;
    if (typeof requestedToolCallId !== "string" || requestedToolCallId.length === 0) {
      return this.buildValidationToolErrorMessage(toolCall, {
        errorCode: "INVALID_TOOL_CALL_ID",
        message: "调用 get_tool_call_context 时必须提供合法的 toolCallId",
      });
    }

    if (requestedToolCallId === this.pendingToolCall.toolCallId) {
      return this.buildValidationToolErrorMessage(toolCall, {
        errorCode: "CURRENT_TOOL_CALL_NOT_ALLOWED",
        message: "不能请求当前待执行工具的上下文，只能请求之前工具调用的上下文",
      });
    }

    const toolCallInfo = this.contextHistory.get(requestedToolCallId);
    if (!toolCallInfo) {
      return this.buildValidationToolErrorMessage(toolCall, {
        errorCode: "UNKNOWN_TOOL_CALL_ID",
        message: "请求的 toolCallId 不在已有历史摘要中",
      });
    }

    return {
      role: "tool",
      content: buildProgressiveDisclosureToolResult({
        requestedToolCallId,
        toolName: toolCallInfo.toolName,
        args: toolCallInfo.args,
        result: toolCallInfo.result,
      }),
      toolCallId: toolCall.id,
      toolName: toolCall.function.name,
    };
  }

  private buildFileToolMessage(toolCall: LlmValidationToolCall): LlmValidationMessage {
    const requestedPath = toolCall.function.arguments.filePath;
    if (typeof requestedPath !== "string" || requestedPath.trim().length === 0) {
      return this.buildValidationToolErrorMessage(toolCall, {
        errorCode: "INVALID_FILE_PATH",
        message: "调用 read_validation_file 时必须提供合法的 filePath",
      });
    }

    const resolvedPath = this.resolveValidationFilePath(requestedPath);

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedPath);
    } catch {
      return this.buildValidationToolErrorMessage(toolCall, {
        errorCode: "FILE_NOT_ACCESSIBLE",
        message: "文件不存在或不可访问",
        requestedPath,
        resolvedPath,
      });
    }

    if (!stat.isFile()) {
      return this.buildValidationToolErrorMessage(toolCall, {
        errorCode: "NOT_A_REGULAR_FILE",
        message: "目标不是普通文件",
        requestedPath,
        resolvedPath,
      });
    }

    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(resolvedPath);
    } catch {
      return this.buildValidationToolErrorMessage(toolCall, {
        errorCode: "FILE_READ_FAILED",
        message: "文件读取失败",
        requestedPath,
        resolvedPath,
      });
    }

    if (buffer.includes(0)) {
      return this.buildValidationToolErrorMessage(toolCall, {
        errorCode: "NOT_A_TEXT_FILE",
        message: "目标不是文本文件",
        requestedPath,
        resolvedPath,
      });
    }

    let content = buffer.toString("utf8");
    const truncated = content.length > MAX_VALIDATION_FILE_CHARS;
    if (truncated) {
      content = content.slice(0, MAX_VALIDATION_FILE_CHARS);
    }

    return {
      role: "tool",
      content: buildValidationFileToolResult({
        filePath: resolvedPath,
        content,
        truncated,
      }),
      toolCallId: toolCall.id,
      toolName: toolCall.function.name,
    };
  }

  private buildValidationToolErrorMessage(
    toolCall: LlmValidationToolCall,
    params: {
      errorCode: string;
      message: string;
      requestedPath?: string;
      resolvedPath?: string;
    },
  ): LlmValidationMessage {
    return {
      role: "tool",
      content: buildValidationToolErrorResult({
        toolName: toolCall.function.name,
        errorCode: params.errorCode,
        message: params.message,
        requestedPath: params.requestedPath,
        resolvedPath: params.resolvedPath,
      }),
      toolCallId: toolCall.id,
      toolName: toolCall.function.name,
    };
  }

  private resolveValidationFilePath(requestedPath: string): string {
    const trimmedPath = requestedPath.trim();
    if (!trimmedPath) {
      return trimmedPath;
    }

    if (trimmedPath.startsWith("file://")) {
      try {
        const fileUrlPath = fileURLToPath(trimmedPath);
        return fs.realpathSync(fileUrlPath);
      } catch {
        return fileURLToPath(trimmedPath);
      }
    }

    if (path.isAbsolute(trimmedPath) || trimmedPath.startsWith("~")) {
      const resolved = resolveOsHomeRelativePath(trimmedPath);
      try {
        return fs.realpathSync(resolved);
      } catch {
        return resolved;
      }
    }

    const pendingCwd =
      typeof this.pendingToolCall.args.cwd === "string" && this.pendingToolCall.args.cwd.length > 0
        ? resolveOsHomeRelativePath(this.pendingToolCall.args.cwd)
        : process.cwd();
    const absolutePath = path.resolve(pendingCwd, trimmedPath);
    try {
      return fs.realpathSync(absolutePath);
    } catch {
      return absolutePath;
    }
  }

  /**
   * Build an unsafe fallback result.
   */
  private buildUnsafeResult(reason: string, guidance: string): StructuredValidationResult {
    return {
      decision: "unsafe",
      reason,
      guidance,
    };
  }

  /**
   * Generate summary for the tool call after validation.
   */
  private async generateSummary(
    validationResult: StructuredValidationResult,
  ): Promise<ToolCallSummary> {
    const prompt = buildSummaryGenerationPrompt({
      toolCallId: this.pendingToolCall.toolCallId,
      toolName: this.pendingToolCall.toolName,
      args: this.pendingToolCall.args,
      validationResult: {
        decision: validationResult.decision,
        reason: validationResult.reason,
      },
    });

    try {
      const response = await this.llmValidator.validate({
        prompt,
        systemPrompt: SUMMARY_GENERATION_SYSTEM_PROMPT,
        temperature: 0.1,
        maxTokens: 4096,
      });

      const parsed = this.parseSummaryResponse(response.content);
      if (parsed) {
        return parsed;
      }
    } catch {
      // Fallback to simple summary if LLM call fails.
    }

    const compactArgs = JSON.stringify(sanitizeValidationPayload(this.pendingToolCall.args));

    return {
      toolCallId: this.pendingToolCall.toolCallId,
      toolName: this.pendingToolCall.toolName,
      summary: `${this.pendingToolCall.toolName}: ${compactArgs}`,
      intentAlignment: "medium",
      riskLevel: validationResult.decision === "unsafe" ? "high" : "low",
      wasBlocked: validationResult.decision === "unsafe",
    };
  }

  /**
   * Parse summary from LLM response.
   */
  private parseSummaryResponse(content: string): ToolCallSummary | null {
    const summaryMatch = content.match(/\[SUMMARY_RESULT\]\s*([\s\S]*?)\s*\[\/SUMMARY_RESULT\]/);
    if (summaryMatch) {
      try {
        const parsed = JSON.parse(summaryMatch[1]);
        if (parsed.toolCallId && parsed.toolName && parsed.summary) {
          return {
            toolCallId: parsed.toolCallId,
            toolName: parsed.toolName,
            summary: parsed.summary,
            intentAlignment: parsed.intentAlignment || "medium",
            riskLevel: parsed.riskLevel || "none",
            wasBlocked: parsed.wasBlocked || false,
          };
        }
      } catch {
        // Ignore malformed JSON.
      }
    }

    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]);
        if (parsed.toolCallId && parsed.toolName && parsed.summary) {
          return {
            toolCallId: parsed.toolCallId,
            toolName: parsed.toolName,
            summary: parsed.summary,
            intentAlignment: parsed.intentAlignment || "medium",
            riskLevel: parsed.riskLevel || "none",
            wasBlocked: parsed.wasBlocked || false,
          };
        }
      } catch {
        // Ignore malformed JSON.
      }
    }
    return null;
  }
}

/**
 * Create a progressive disclosure handler.
 */
export function createProgressiveDisclosureHandler(
  userInstruction: string,
  pendingToolCall: ToolCallInfo,
  summaries: ToolCallSummary[],
  contextHistory: Map<string, ToolCallContext>,
  llmValidator: LlmValidator,
  maxIterations?: number,
): ProgressiveDisclosureHandler {
  return new ProgressiveDisclosureHandler(
    userInstruction,
    pendingToolCall,
    summaries,
    contextHistory,
    llmValidator,
    maxIterations,
  );
}
