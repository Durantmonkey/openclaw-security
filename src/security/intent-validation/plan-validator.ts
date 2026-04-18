/**
 * Plan Validator
 *
 * Validates the agent's plan (thinking chain) against user instruction.
 * Triggered when thinking ends, before first tool call.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import type {
  ValidationContext,
  PlanValidationResult,
  LlmValidator,
} from "./types.js";
import {
  PLAN_VALIDATION_SYSTEM_PROMPT,
  buildPlanValidationPrompt,
} from "./prompts.js";

const log = createSubsystemLogger("security/plan-validator");

// ============================================================================
// Plan Validator
// ============================================================================

export interface PlanValidatorDeps {
  llmValidator: LlmValidator;
}

export interface PlanValidator {
  /**
   * Validate the agent's plan against user instruction.
   */
  validate(context: ValidationContext): Promise<PlanValidationResult>;
}

/**
 * Create a plan validator with LLM-based validation.
 */
export function createPlanValidator(deps: PlanValidatorDeps): PlanValidator {
  return new LlmPlanValidator(deps.llmValidator);
}

/**
 * LLM-powered plan validator.
 */
class LlmPlanValidator implements PlanValidator {
  private llmValidator: LlmValidator;

  constructor(llmValidator: LlmValidator) {
    this.llmValidator = llmValidator;
  }

  async validate(context: ValidationContext): Promise<PlanValidationResult> {
    log.info(`Validating plan for run ${context.runId}`);

    const prompt = buildPlanValidationPrompt({
      userInstruction: context.userInstruction,
      thinkingChain: context.agentThinkingChain,
      historicalRuns: context.historicalRuns,
    });

    try {
      const response = await this.llmValidator.validate({
        prompt,
        systemPrompt: PLAN_VALIDATION_SYSTEM_PROMPT,
        temperature: 0.1,
        maxTokens: 1024,
      });

      const parsed = response.parsed as Record<string, unknown>;
      const result: PlanValidationResult = {
        valid: Boolean(parsed.valid),
        reason: parsed.reason as string | undefined,
        guidance: parsed.guidance as string | undefined,
        confidence: parsed.confidence as number | undefined,
        validatedAt: Date.now(),
        detectedIntent: (parsed.detectedIntent as string) ?? "",
        userIntent: context.userInstruction,
        alignmentScore: (parsed.alignmentScore as number) ?? 0.5,
      };

      if (result.valid) {
        log.info(`Plan validation passed for run ${context.runId}, alignment: ${result.alignmentScore}`);
      } else {
        log.warn(`Plan validation failed for run ${context.runId}: ${result.reason}`);
      }

      return result;
    } catch (error) {
      log.error(`Plan validation error for run ${context.runId}: ${error}`);

      // On error, fail closed (block execution)
      return {
        valid: false,
        reason: `Plan validation failed due to error: ${error}`,
        guidance: "请重新明确你的执行计划，确保与用户指令一致。",
        detectedIntent: "",
        userIntent: context.userInstruction,
        alignmentScore: 0,
        confidence: 0,
        validatedAt: Date.now(),
      };
    }
  }
}
