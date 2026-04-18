/**
 * Intent Validation Integration
 *
 * Integrates the validation module with OpenClaw's execution flow.
 * - Initializes validation controller per run
 * - Wires onReasoningEnd callback for plan validation
 *
 * Tool call validation is handled via the before_tool_call hook system.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createLlmValidatorFromEnv } from "./llm-validator.js";
import type { LlmValidator, HistoricalRunContext } from "./types.js";
import { createClosedLoopController, type ClosedLoopController } from "../closed-loop/controller.js";
import { getValidationStateManager } from "./validation-state.js";
import { getRunStateAccessor } from "../closed-loop/context-bridge.js";
import { queryRecentRunsBySession, type AuditRunSummary } from "../../infra/audit-logger.js";

const log = createSubsystemLogger("security/integration");

// ============================================================================
// Validation Integration State
// ============================================================================

let validationController: ClosedLoopController | undefined;
let llmValidator: LlmValidator | undefined;
let isEnabled = false;

/**
 * Initialize the validation module.
 * Called once at startup.
 */
export function initIntentValidation(): void {
  if (isEnabled) {return;}

  const enabled = process.env.OPENCLAW_INTENT_VALIDATION_ENABLED;
  if (!enabled || enabled === "0" || enabled === "false") {
    log.info("Intent validation is disabled");
    return;
  }

  llmValidator = createLlmValidatorFromEnv();
  if (!llmValidator) {
    log.warn("Failed to create LLM validator, validation disabled");
    return;
  }

  validationController = createClosedLoopController({ llmValidator });
  isEnabled = true;
  log.info("Intent validation initialized");
}

/**
 * Check if intent validation is enabled.
 */
export function isIntentValidationEnabled(): boolean {
  return isEnabled;
}

/**
 * Get the validation controller.
 */
export function getValidationController(): ClosedLoopController | undefined {
  return validationController;
}

/**
 * Initialize validation state for a new run.
 * Should be called at the start of each run.
 */
export function initValidationForRun(runId: string, sessionKey?: string): void {
  if (!isEnabled) {return;}

  const stateManager = getValidationStateManager();
  stateManager.create(runId);

  const stateAccessor = getRunStateAccessor();
  stateAccessor.initRun(runId, sessionKey);

  log.info(`Initialized validation state for run ${runId}`);
}

/**
 * Initialize validation state for a new run with historical context.
 * Should be called at the start of each run.
 * Loads recent runs from audit log to provide historical context for validation.
 */
export async function initValidationForRunWithHistory(runId: string, sessionKey?: string): Promise<void> {
  if (!isEnabled) {return;}

  const stateManager = getValidationStateManager();
  stateManager.create(runId);

  const stateAccessor = getRunStateAccessor();
  stateAccessor.initRun(runId, sessionKey);

  // Load historical runs for context
  if (sessionKey) {
    try {
      const auditRuns: AuditRunSummary[] = await queryRecentRunsBySession(sessionKey, 5);
      // Convert AuditRunSummary[] to HistoricalRunContext[]
      const historicalRuns: HistoricalRunContext[] = auditRuns.map((run) => ({
        runId: run.runId,
        startedAt: run.startedAt,
        userPrompt: run.userPrompt,
        thinkingBlocks: run.thinkingBlocks,
        toolCalls: run.toolCalls,
        validations: run.validations,
        assistantTexts: run.assistantTexts,
      }));
      stateAccessor.setHistoricalRuns(runId, historicalRuns);
      log.info(`Loaded ${historicalRuns.length} historical runs for validation`);
    } catch (error) {
      log.warn(`Failed to load historical runs: ${error}`);
    }
  }

  log.info(`Initialized validation state for run ${runId}`);
}

/**
 * Set user instruction for validation context.
 */
export function setUserInstruction(runId: string, instruction: string): void {
  if (!isEnabled) {return;}

  const stateAccessor = getRunStateAccessor();
  stateAccessor.setUserInstruction(runId, instruction);
}

/**
 * Update thinking content for validation context.
 * Called when thinking blocks are streamed.
 */
export function updateThinkingContent(runId: string, content: string): void {
  if (!isEnabled) {return;}

  const stateAccessor = getRunStateAccessor();
  stateAccessor.onThinkingUpdate(runId, content);
}

/**
 * Get the onReasoningEnd callback for subscription.
 * This triggers plan validation when thinking ends.
 */
export function getOnReasoningEndCallback(runId: string): (() => Promise<void>) | undefined {
  if (!isEnabled || !validationController) {
    return undefined;
  }

  const controller = validationController;
  return async () => {
    await controller.onThinkingComplete(runId);
  };
}

/**
 * Handle before tool call validation.
 * This should be called from the before_tool_call hook.
 */
export async function handleBeforeToolCallValidation(
  toolName: string,
  toolCallId: string,
  params: unknown,
  ctx: { runId?: string; sessionKey?: string; sessionId?: string; agentId?: string },
): Promise<{ blocked: boolean; reason?: string; guidance?: string; params?: unknown }> {
  if (!isEnabled || !validationController) {
    return { blocked: false, params };
  }

  // Register the tool call before validation - this sets firstToolCallId
  // so that isFirstToolCall() works correctly for plan validation gating
  const stateAccessor = getRunStateAccessor();
  if (ctx.runId && toolCallId) {
    stateAccessor.onToolCallStart(ctx.runId, toolCallId, toolName, params as Record<string, unknown>);
  }

  const result = await validationController.onBeforeToolCall(toolName, toolCallId, params, ctx);

  if (result.blocked) {
    return { blocked: true, reason: result.reason, guidance: result.guidance };
  }

  return { blocked: false, params: result.params };
}

/**
 * Clean up validation state for a run.
 * Should be called at the end of each run.
 */
export function cleanupValidationForRun(runId: string): void {
  if (!isEnabled) {return;}

  const stateManager = getValidationStateManager();
  stateManager.remove(runId);

  const stateAccessor = getRunStateAccessor();
  stateAccessor.removeRun(runId);

  log.info(`Cleaned up validation state for run ${runId}`);
}
