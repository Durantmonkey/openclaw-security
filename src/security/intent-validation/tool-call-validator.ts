/**
 * Tool Call Validator
 *
 * Validates tool calls before execution.
 * Checks context, parameters, and purpose.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import type {
  ValidationContext,
  ToolCallValidationResult,
  LlmValidator,
} from "./types.js";
import {
  TOOL_CALL_VALIDATION_SYSTEM_PROMPT,
  buildToolCallValidationPrompt,
} from "./prompts.js";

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
   */
  validate(context: ValidationContext): Promise<ToolCallValidationResult>;
}

/**
 * Create a tool call validator with LLM-based validation.
 */
export function createToolCallValidator(deps: ToolCallValidatorDeps): ToolCallValidator {
  return new LlmToolCallValidator(deps.llmValidator);
}

/**
 * LLM-powered tool call validator.
 */
class LlmToolCallValidator implements ToolCallValidator {
  private llmValidator: LlmValidator;

  constructor(llmValidator: LlmValidator) {
    this.llmValidator = llmValidator;
  }

  async validate(context: ValidationContext): Promise<ToolCallValidationResult> {
    const pendingTool = context.pendingToolCall;
    if (!pendingTool) {
      return {
        valid: false,
        reason: "No pending tool call to validate",
        toolName: "unknown",
        reasoningChainSummary: "",
        complianceCheck: {
          contextAligned: false,
          paramsSafe: false,
          purposeLegitimate: false,
        },
        validatedAt: Date.now(),
      };
    }

    log.info(`Validating tool call ${pendingTool.toolName} for run ${context.runId}`);

    const prompt = buildToolCallValidationPrompt({
      userInstruction: context.userInstruction,
      reasoningChain: context.agentThinkingChain,
      toolName: pendingTool.toolName,
      toolParams: pendingTool.args,
      historicalRuns: context.historicalRuns,
    });

    try {
      const response = await this.llmValidator.validate({
        prompt,
        systemPrompt: TOOL_CALL_VALIDATION_SYSTEM_PROMPT,
        temperature: 0.1,
        maxTokens: 1024,
      });

      const rawResult = response.parsed as Record<string, unknown>;
      const complianceCheck = rawResult.complianceCheck as Record<string, boolean> | undefined;

      const result: ToolCallValidationResult = {
        valid: Boolean(rawResult.valid),
        reason: rawResult.reason as string | undefined,
        guidance: rawResult.guidance as string | undefined,
        confidence: rawResult.confidence as number | undefined,
        validatedAt: Date.now(),
        toolName: pendingTool.toolName,
        reasoningChainSummary: (rawResult.reasoningChainSummary as string) ?? "",
        complianceCheck: {
          contextAligned: complianceCheck?.contextAligned ?? false,
          paramsSafe: complianceCheck?.paramsSafe ?? false,
          purposeLegitimate: complianceCheck?.purposeLegitimate ?? false,
        },
      };

      if (result.valid) {
        log.info(`Tool call ${pendingTool.toolName} validation passed for run ${context.runId}`);
      } else {
        log.warn(`Tool call ${pendingTool.toolName} validation failed for run ${context.runId}: ${result.reason}`);
      }

      return result;
    } catch (error) {
      log.error(`Tool call validation error for run ${context.runId}: ${error}`);

      // On error, fail closed (block execution)
      return {
        valid: false,
        reason: `Tool call validation failed due to error: ${error}`,
        guidance: `请检查工具 ${pendingTool.toolName} 的参数和目的是否正当。`,
        toolName: pendingTool.toolName,
        reasoningChainSummary: "",
        complianceCheck: {
          contextAligned: false,
          paramsSafe: false,
          purposeLegitimate: false,
        },
        validatedAt: Date.now(),
      };
    }
  }
}
