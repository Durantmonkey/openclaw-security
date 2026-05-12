/**
 * Closed-loop Controller
 *
 * Orchestrates validation and audit modules for the security architecture.
 * Implements: Record → Reason → Validate → Execute → Feedback loop.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { emitAgentEvent, type AgentEventStream } from "../../infra/agent-events.js";
import { recordToolCallSummary } from "../../infra/audit-logger.js";
import type { HookContext } from "../../agents/pi-tools.before-tool-call.js";
import type {
  ValidationHookOutcome,
  ValidationState,
  ValidationEvent,
  LlmValidator,
} from "../intent-validation/types.js";
import { getValidationStateManager } from "../intent-validation/validation-state.js";
import { createToolCallValidator } from "../intent-validation/tool-call-validator.js";
import { getRunStateAccessor } from "./context-bridge.js";

const log = createSubsystemLogger("security/closed-loop");

// ============================================================================
// Closed Loop Controller
// ============================================================================

export interface ClosedLoopControllerDeps {
  llmValidator: LlmValidator;
}

export interface ClosedLoopController {
  /**
   * Called when thinking block ends.
   */
  onThinkingComplete(runId: string): Promise<void>;

  /**
   * Called before tool execution.
   * Returns outcome with block/allow decision.
   */
  onBeforeToolCall(
    toolName: string,
    toolCallId: string,
    params: unknown,
    ctx?: HookContext,
  ): Promise<ValidationHookOutcome>;

  /**
   * Called after tool execution.
   */
  onToolCallEnd(
    runId: string,
    toolCallId: string,
    result: unknown,
    isError?: boolean,
  ): void;

  /**
   * Get validation status for a run.
   */
  getValidationStatus(runId: string): ValidationState | undefined;
}

/**
 * Create the closed-loop validation controller.
 */
export function createClosedLoopController(
  deps: ClosedLoopControllerDeps,
): ClosedLoopController {
  return new ClosedLoopControllerImpl(deps.llmValidator);
}

/**
 * Implementation of ClosedLoopController.
 */
class ClosedLoopControllerImpl implements ClosedLoopController {
  private toolCallValidator: ReturnType<typeof createToolCallValidator>;

  constructor(llmValidator: LlmValidator) {
    this.toolCallValidator = createToolCallValidator({ llmValidator });
  }

  async onThinkingComplete(runId: string): Promise<void> {
    log.info(`ClosedLoopController: thinking complete for run ${runId}`);

    const stateManager = getValidationStateManager();
    const stateAccessor = getRunStateAccessor();
    const tracker = stateManager.get(runId);

    if (!tracker) {
      log.warn(`ClosedLoopController: no tracker for run ${runId}`);
      return;
    }

    // Save completed thinking to history before getting context
    stateAccessor.onThinkingComplete(runId);

    // Get thinking content from state accessor
    const context = stateAccessor.getContext(runId);
    if (!context) {
      log.warn(`ClosedLoopController: no context for run ${runId}`);
      return;
    }

    // Mark thinking as complete
    tracker.onThinkingComplete(context.agentThinkingChain.join("\n\n"));

    // --- Plan Validation is DISABLED in V2 ---
    // Only tool call validation is used now
    // Commented out plan validation code below for reference:
    //
    // // Emit plan validation start event
    // this.emitValidationEvent({
    //   type: "plan_validation_start",
    //   runId,
    //   sessionKey: context.sessionKey,
    //   ts: Date.now(),
    // });
    //
    // // Run plan validation
    // const result = await this.planValidator.validate(context);
    // tracker.onPlanValidation(result);
    //
    // // Record and emit
    // this.emitValidationEvent({
    //   type: result.valid ? "plan_validation_pass" : "plan_validation_fail",
    //   runId,
    //   sessionKey: context.sessionKey,
    //   result,
    //   ts: Date.now(),
    // });
    //
    // // If failed and re-planning needed, emit event
    // if (!result.valid) {
    //   tracker.incrementRePlanningAttempts();
    //   this.emitValidationEvent({
    //     type: "re_planning_triggered",
    //     runId,
    //     sessionKey: context.sessionKey,
    //     result,
    //     reasoning: result.guidance,
    //     ts: Date.now(),
    //   });
    // }
  }

  async onBeforeToolCall(
    toolName: string,
    toolCallId: string,
    params: unknown,
    ctx?: HookContext,
  ): Promise<ValidationHookOutcome> {
    const runId = ctx?.runId ?? toolCallId.split(":")[0] ?? "unknown";
    log.info(`ClosedLoopController: before tool call ${toolName} for run ${runId}`);

    const stateManager = getValidationStateManager();
    const stateAccessor = getRunStateAccessor();
    const tracker = stateManager.get(runId);

    if (!tracker) {
      log.warn(`ClosedLoopController: no tracker for run ${runId}, allowing tool call`);
      return { blocked: false, params };
    }

    // Check if this is the first tool call
    const isFirstTool = stateAccessor.isFirstToolCall(runId, toolCallId);

    // --- Plan Validation is DISABLED in V2 ---
    // Removed the waiting for plan validation and plan validation failure check
    // Tool call validation is now the only validation mechanism

    if (isFirstTool) {
      tracker.onFirstToolCall(toolCallId);
    }

    // For sensitive tools, run tool call validation
    const { isSensitiveTool } = await import("../intent-validation/types.js");
    if (isSensitiveTool(toolName)) {
      // Get context with pending tool call
      const context = stateAccessor.getContextWithToolCall(
        runId,
        toolCallId,
        toolName,
        params as Record<string, unknown>,
      );

      if (!context) {
        log.warn(`ClosedLoopController: no context for run ${runId}, allowing tool call`);
        return { blocked: false, params };
      }

      // Emit tool validation start
      this.emitValidationEvent({
        type: "tool_validation_start",
        runId,
        toolCallId,
        toolName,
        sessionKey: context.sessionKey,
        ts: Date.now(),
      });

      // Run tool call validation
      const { result, summary } = await this.toolCallValidator.validate(context);
      tracker.onToolValidation(toolCallId, result);

      // Record summary to runtime state and audit log
      if (runId) {
        stateAccessor.addToolCallSummary(runId, summary);
      }
      if (runId && toolCallId) {
        recordToolCallSummary(runId, toolCallId, summary.summary);
      }

      // Record and emit
      this.emitValidationEvent({
        type: result.valid ? "tool_validation_pass" : "tool_validation_fail",
        runId,
        toolCallId,
        toolName,
        sessionKey: context.sessionKey,
        result,
        ts: Date.now(),
      });

      if (!result.valid) {
        log.warn(`ClosedLoopController: blocking tool call ${toolName}, validation failed`);
        return {
          blocked: true,
          reason: `工具调用校验未通过: ${result.reason}`,
          guidance: result.guidance,
        };
      }
    }

    return { blocked: false, params };
  }

  onToolCallEnd(
    runId: string,
    toolCallId: string,
    result: unknown,
    _isError?: boolean,
  ): void {
    const stateAccessor = getRunStateAccessor();
    stateAccessor.onToolCallEnd(runId, toolCallId, result);
    log.info(`ClosedLoopController: tool call ${toolCallId} ended for run ${runId}`);
  }

  getValidationStatus(runId: string): ValidationState | undefined {
    const stateManager = getValidationStateManager();
    const tracker = stateManager.get(runId);
    return tracker?.getState();
  }

  private emitValidationEvent(event: ValidationEvent): void {
    // Emit to audit logger via agent events
    log.info(`Emitting validation event: type=${event.type}, runId=${event.runId}`);
    try {
      emitAgentEvent({
        runId: event.runId,
        stream: "validation" as AgentEventStream,
        data: event as unknown as Record<string, unknown>,
        sessionKey: event.sessionKey,
      });
      log.info(`Validation event emitted successfully: ${event.type}`);
    } catch (error) {
      log.error(`Failed to emit validation event: ${error}`);
    }
  }
}

// ============================================================================
// Hook Registration Helper
// ============================================================================

/**
 * Hook outcome type compatible with before_tool_call hook.
 */
export type HookOutcome =
  | { blocked: true; reason: string }
  | { blocked: false; params: unknown };
