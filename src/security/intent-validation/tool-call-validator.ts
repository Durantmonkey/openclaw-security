/**
 * Tool Call Validator
 *
 * Validates tool calls before execution.
 * Uses progressive disclosure for context handling.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import type {
  ValidationContext,
  ToolCallValidationResult,
  LlmValidator,
  ToolCallSummary,
  StructuredValidationResult,
  ToolCallContext,
} from "./types.js";
import { ProgressiveDisclosureHandler } from "./progressive-disclosure.js";

const log = createSubsystemLogger("security/tool-validator");

// ============================================================================
// Tool Call Validator
// ============================================================================

export interface ToolCallValidatorDeps {
  llmValidator: LlmValidator;
}

export interface ToolCallValidator {
  /**
   * Validate a tool call before execution.
   * Returns validation result and the generated summary for the pending tool call.
   */
  validate(context: ValidationContext): Promise<{
    result: ToolCallValidationResult;
    summary: ToolCallSummary;
  }>;
}

/**
 * Create a tool call validator with LLM-based validation.
 */
export function createToolCallValidator(deps: ToolCallValidatorDeps): ToolCallValidator {
  return new LlmToolCallValidator(deps.llmValidator);
}

/**
 * LLM-powered tool call validator with progressive disclosure.
 */
class LlmToolCallValidator implements ToolCallValidator {
  private llmValidator: LlmValidator;

  constructor(llmValidator: LlmValidator) {
    this.llmValidator = llmValidator;
  }

  async validate(context: ValidationContext): Promise<{
    result: ToolCallValidationResult;
    summary: ToolCallSummary;
  }> {
    const pendingTool = context.pendingToolCall;
    if (!pendingTool) {
      return {
        result: {
          valid: false,
          reason: "No pending tool call to validate",
          toolName: "unknown",
          validatedAt: Date.now(),
        },
        summary: {
          toolCallId: "",
          toolName: "unknown",
          summary: "N/A",
          intentAlignment: "low",
          riskLevel: "high",
          wasBlocked: true,
        },
      };
    }

    log.info(`Validating tool call ${pendingTool.toolName} for run ${context.runId}`);

    // Build combined summaries: current run + historical runs
    const summaries = this.buildSummaries(context);
    const contextHistory = this.buildContextHistory(context);

    try {
      // Use progressive disclosure handler
      const handler = new ProgressiveDisclosureHandler(
        context.userInstruction,
        pendingTool,
        summaries,
        contextHistory,
        this.llmValidator,
      );

      const { validationResult, summary } = await handler.run();

      // Convert to ToolCallValidationResult format
      const result = this.buildResult(validationResult, pendingTool.toolName);

      if (result.valid) {
        log.info(`Tool call ${pendingTool.toolName} validation passed for run ${context.runId}`);
      } else {
        log.warn(`Tool call ${pendingTool.toolName} validation failed for run ${context.runId}: ${result.reason}`);
      }

      return { result, summary };
    } catch (error) {
      log.error(`Tool call validation error for run ${context.runId}: ${error}`);

      // On error, fail closed (block execution)
      const errorResult: ToolCallValidationResult = {
        valid: false,
        reason: `Tool call validation failed due to error: ${error}`,
        guidance: `请检查工具 ${pendingTool.toolName} 的参数和目的是否正当。`,
        toolName: pendingTool.toolName,
        validatedAt: Date.now(),
      };

      return {
        result: errorResult,
        summary: {
          toolCallId: pendingTool.toolCallId,
          toolName: pendingTool.toolName,
          summary: "Validation error",
          intentAlignment: "low",
          riskLevel: "high",
          wasBlocked: true,
        },
      };
    }
  }

  /**
   * Build summaries list combining current run and historical runs.
   * Order: from earliest to latest (historical runs first, then current run).
   */
  private buildSummaries(context: ValidationContext): ToolCallSummary[] {
    const summaries: ToolCallSummary[] = [];

    // Add historical runs' summaries first (oldest to newest based on array order)
    // historicalRuns is sorted by startedAt descending (newest first), so reverse it
    const historicalRuns = [...(context.historicalRuns ?? [])].reverse();
    for (const run of historicalRuns) {
      // Build a map of toolCallId -> toolName from historical tool calls
      const toolNameMap = new Map<string, string>();
      for (const tc of run.toolCalls ?? []) {
        if (tc.toolCallId) {
          toolNameMap.set(tc.toolCallId, tc.toolName);
        }
      }

      for (const s of run.toolCallSummaries ?? []) {
        // Convert to full ToolCallSummary format
        summaries.push({
          toolCallId: s.toolCallId,
          toolName: toolNameMap.get(s.toolCallId) ?? "unknown",
          summary: s.summary,
          intentAlignment: "medium",
          riskLevel: "none",
          wasBlocked: false,
        });
      }
    }

    // Add current run's summaries last
    for (const s of context.toolCallSummaries ?? []) {
      summaries.push(s);
    }

    return summaries;
  }

  /**
   * Build context history from validation context.
   * Includes current run's tool calls and historical runs' tool calls.
   */
  private buildContextHistory(context: ValidationContext): Map<string, ToolCallContext> {
    const contextHistory = new Map<string, ToolCallContext>();

    // Add current run's previous tool calls (with real toolCallId)
    for (const tc of context.previousToolCalls ?? []) {
      contextHistory.set(tc.toolCallId, {
        toolName: tc.toolName,
        toolCallId: tc.toolCallId,
        args: tc.args,
        result: tc.result,
      });
    }

    // Add historical runs' tool calls
    for (const run of context.historicalRuns ?? []) {
      for (const tc of run.toolCalls) {
        // Use toolCallId if available, otherwise generate pseudo-ID
        const toolCallId = tc.toolCallId ?? `${tc.toolName}_${tc.ts}`;
        contextHistory.set(toolCallId, {
          toolName: tc.toolName,
          toolCallId,
          args: tc.args,
          result: tc.result,
        });
      }
    }

    return contextHistory;
  }

  /**
   * Build ToolCallValidationResult from StructuredValidationResult.
   */
  private buildResult(
    v2Result: StructuredValidationResult,
    toolName: string,
  ): ToolCallValidationResult {
    // V2 decision: safe = valid, unsafe = invalid
    const valid = v2Result.decision === "safe";

    return {
      valid,
      reason: v2Result.reason,
      guidance: v2Result.guidance,
      validatedAt: Date.now(),
      toolName,
    };
  }
}
