/**
 * Validation State Tracker
 *
 * Manages validation state machine per run.
 */

import type {
  ValidationState,
  ValidationStateTrackerFactory,
  ValidationStateTracker,
  PlanValidationResult,
  ToolCallValidationResult,
} from "./types.js";

// ============================================================================
// Validation State Tracker Implementation
// ============================================================================

/**
 * Implementation of ValidationStateTracker interface.
 */
class ValidationStateTrackerImpl implements ValidationStateTracker {
  private state: ValidationState;
  private planValidationResolve: (() => void) | null = null;
  private planValidationPromise: Promise<void> | null = null;

  constructor(runId: string) {
    this.state = {
      runId,
      thinkingCompleted: false,
      thinkingContent: "",
      planValidationStatus: "pending",
      toolValidations: new Map(),
      rePlanningTriggered: false,
      rePlanningAttempts: 0,
      maxRePlanningAttempts: 2,
    };
  }

  onThinkingComplete(thinkingContent: string): void {
    this.state.thinkingCompleted = true;
    this.state.thinkingContent = thinkingContent;
  }

  /**
   * Wait for plan validation to complete if still pending.
   */
  waitForPlanValidationIfPending(): Promise<void> {
    if (this.state.planValidationStatus !== "pending") {
      return Promise.resolve();
    }
    if (!this.planValidationPromise) {
      this.planValidationPromise = new Promise((resolve) => {
        this.planValidationResolve = resolve;
      });
    }
    return this.planValidationPromise;
  }

  onPlanValidation(result: PlanValidationResult): void {
    this.state.planValidationStatus = result.valid ? "passed" : "failed";
    this.state.lastPlanValidation = result;
    if (!result.valid) {
      this.state.rePlanningTriggered = true;
    }
    // Resolve the waiting promise if any
    if (this.planValidationResolve) {
      this.planValidationResolve();
      this.planValidationResolve = null;
      this.planValidationPromise = null;
    }
  }

  onFirstToolCall(toolCallId: string): void {
    this.state.firstToolCallId = toolCallId;
  }

  onToolValidation(toolCallId: string, result: ToolCallValidationResult): void {
    this.state.toolValidations.set(toolCallId, result);
  }

  incrementRePlanningAttempts(): number {
    this.state.rePlanningAttempts++;
    return this.state.rePlanningAttempts;
  }

  canRePlan(): boolean {
    return this.state.rePlanningAttempts < this.state.maxRePlanningAttempts;
  }

  getState(): ValidationState {
    return { ...this.state };
  }

  shouldBlockFirstToolCall(): boolean {
    return (
      this.state.planValidationStatus === "failed" ||
      this.state.planValidationStatus === "pending"
    );
  }

  shouldBlockToolCall(toolCallId: string): boolean {
    const validation = this.state.toolValidations.get(toolCallId);
    return validation?.valid === false;
  }
}

// ============================================================================
// Run Validation State Manager
// ============================================================================

/**
 * Creates and manages validation state trackers per run.
 */
export class RunValidationStateManager implements ValidationStateTrackerFactory {
  private trackers = new Map<string, ValidationStateTracker>();

  create(runId: string): ValidationStateTracker {
    const tracker = new ValidationStateTrackerImpl(runId);
    this.trackers.set(runId, tracker);
    return tracker;
  }

  get(runId: string): ValidationStateTracker | undefined {
    return this.trackers.get(runId);
  }

  remove(runId: string): void {
    this.trackers.delete(runId);
  }

  /**
   * Get all tracked run IDs.
   */
  getTrackedRuns(): string[] {
    return Array.from(this.trackers.keys());
  }

  /**
   * Clear all trackers (for testing).
   */
  clear(): void {
    this.trackers.clear();
  }
}

// ============================================================================
// Global State Manager
// ============================================================================

let globalStateManager: RunValidationStateManager | undefined;

export function getValidationStateManager(): RunValidationStateManager {
  if (!globalStateManager) {
    globalStateManager = new RunValidationStateManager();
  }
  return globalStateManager;
}
