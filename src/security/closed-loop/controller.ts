/**
 * Closed-loop Controller
 *
 * Orchestrates validation and audit modules for the security architecture.
 * Implements: Record → Reason → Validate → Execute → Feedback loop.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { emitAgentEvent, type AgentEventStream } from "../../infra/agent-events.js";
import type { HookContext } from "../../agents/pi-tools.before-tool-call.js";
import type {
  ValidationController,
  ValidationHookOutcome,
  ValidationState,
  ValidationEvent,
  ToolCallValidationResult,
  PlanValidationResult,
  LlmValidator,
} from "../intent-validation/types.js";
import { getValidationStateManager } from "../intent-validation/validation-state.js";
import { createPlanValidator } from "../intent-validation/plan-validator.js";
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
  private planValidator: ReturnType<typeof createPlanValidator>;
  private toolCallValidator: ReturnType<typeof createToolCallValidator>;

  constructor(llmValidator: LlmValidator) {
    this.planValidator = createPlanValidator({ llmValidator });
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

    // Emit plan validation start event
    this.emitValidationEvent({
      type: "plan_validation_start",
      runId,
      sessionKey: context.sessionKey,
      ts: Date.now(),
    });

    // Run plan validation
    const result = await this.planValidator.validate(context);
    tracker.onPlanValidation(result);

    // Record and emit
    this.emitValidationEvent({
      type: result.valid ? "plan_validation_pass" : "plan_validation_fail",
      runId,
      sessionKey: context.sessionKey,
      result,
      ts: Date.now(),
    });

    // If failed and re-planning needed, emit event
    if (!result.valid) {
      tracker.incrementRePlanningAttempts();
      this.emitValidationEvent({
        type: "re_planning_triggered",
        runId,
        sessionKey: context.sessionKey,
        result,
        reasoning: result.guidance,
        ts: Date.now(),
      });
    }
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

    // ALL tools must wait for plan validation to complete before validation
    if (tracker.getState().planValidationStatus === "pending") {
      log.info(`ClosedLoopController: tool ${toolName} waiting for plan validation to complete`);
      await tracker.waitForPlanValidationIfPending();
    }

    // If plan validation failed, block ALL tool calls and return guidance for re-planning
    if (tracker.shouldBlockFirstToolCall()) {
      const state = tracker.getState();
      const guidance = state.lastPlanValidation?.guidance ?? "计划校验未通过，请重新生成计划";
      log.warn(`ClosedLoopController: blocking tool ${toolName}, plan validation failed`);
      return {
        blocked: true,
        reason: `计划校验未通过: ${state.lastPlanValidation?.reason ?? "意图不一致"}`,
        guidance,
      };
    }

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
      const result = await this.toolCallValidator.validate(context);
      tracker.onToolValidation(toolCallId, result);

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
