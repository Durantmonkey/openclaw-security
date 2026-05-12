/**
 * Context Bridge - Real-time RunState Access
 *
 * Maintains real-time view of execution context for validation.
 * Subscribes to agent events and builds live context.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import type {
  ValidationContext,
  ToolCallInfo,
  PreviousToolCall,
  HistoricalRunContext,
  ToolCallSummary,
} from "../intent-validation/types.js";

const log = createSubsystemLogger("security/context-bridge");

// ============================================================================
// Live Run State
// ============================================================================

interface LiveRunState {
  runId: string;
  sessionKey?: string;
  userInstruction?: string;
  /** History of completed thinking rounds */
  thinkingHistory: string[];
  /** Current ongoing thinking content */
  currentThinking: string;
  toolCalls: Map<string, ToolCallInfo>;
  toolCallResults: Map<string, unknown>;
  firstToolCallId?: string;
  /** Historical runs context (loaded from audit log) */
  historicalRuns?: HistoricalRunContext[];
  /** Tool call summaries for progressive disclosure */
  toolCallSummaries: ToolCallSummary[];
}

/**
 * Accesses live RunState during execution.
 */
export class RunStateAccessor {
  private stateByRunId = new Map<string, LiveRunState>();

  /**
   * Initialize tracking for a new run.
   */
  initRun(runId: string, sessionKey?: string): void {
    this.stateByRunId.set(runId, {
      runId,
      sessionKey,
      thinkingHistory: [],
      currentThinking: "",
      toolCalls: new Map(),
      toolCallResults: new Map(),
      toolCallSummaries: [],
    });
    log.info(`Initialized RunStateAccessor for run ${runId}`);
  }

  /**
   * Called when thinking block content is updated.
   */
  onThinkingUpdate(runId: string, content: string): void {
    const state = this.stateByRunId.get(runId);
    if (!state) {
      log.warn(`RunStateAccessor: unknown run ${runId}`);
      return;
    }
    state.currentThinking = content;
  }

  /**
   * Called when thinking block ends.
   * Saves the completed thinking round to history.
   */
  onThinkingComplete(runId: string): void {
    const state = this.stateByRunId.get(runId);
    if (!state) {return;}

    // Save completed thinking to history
    if (state.currentThinking.trim()) {
      state.thinkingHistory.push(state.currentThinking.trim());
      log.info(`Saved thinking round ${state.thinkingHistory.length} for run ${runId}`);
    }
    state.currentThinking = "";
  }

  /**
   * Set user instruction for a run.
   */
  setUserInstruction(runId: string, instruction: string): void {
    const state = this.stateByRunId.get(runId);
    if (!state) {
      log.warn(`RunStateAccessor: unknown run ${runId}`);
      return;
    }
    state.userInstruction = instruction;
  }

  /**
   * Set historical runs context for a run.
   */
  setHistoricalRuns(runId: string, historicalRuns: HistoricalRunContext[]): void {
    const state = this.stateByRunId.get(runId);
    if (!state) {
      log.warn(`RunStateAccessor: unknown run ${runId}`);
      return;
    }
    state.historicalRuns = historicalRuns;
    log.info(`Set ${historicalRuns.length} historical runs for run ${runId}`);
  }

  /**
   * Called when a tool call starts.
   */
  onToolCallStart(runId: string, toolCallId: string, toolName: string, args: Record<string, unknown>): void {
    const state = this.stateByRunId.get(runId);
    if (!state) {
      log.warn(`RunStateAccessor: unknown run ${runId}`);
      return;
    }

    state.toolCalls.set(toolCallId, {
      toolName,
      toolCallId,
      args,
    });

    // Track first tool call
    if (!state.firstToolCallId) {
      state.firstToolCallId = toolCallId;
      log.info(`First tool call for run ${runId}: ${toolName} (${toolCallId})`);
    }
  }

  /**
   * Called when a tool call ends.
   */
  onToolCallEnd(runId: string, toolCallId: string, result: unknown): void {
    const state = this.stateByRunId.get(runId);
    if (!state) {return;}

    state.toolCallResults.set(toolCallId, result);
  }

  /**
   * Get validation context for a run.
   */
  getContext(runId: string): ValidationContext | undefined {
    const state = this.stateByRunId.get(runId);
    if (!state) {
      return undefined;
    }

    // Build previous tool calls list
    const previousToolCalls: PreviousToolCall[] = [];
    for (const [toolCallId, toolCall] of state.toolCalls) {
      const result = state.toolCallResults.get(toolCallId);
      previousToolCalls.push({
        toolCallId,
        toolName: toolCall.toolName,
        args: toolCall.args,
        result,
      });
    }

    return {
      runId: state.runId,
      sessionKey: state.sessionKey,
      userInstruction: state.userInstruction ?? "",
      agentThinkingChain: state.thinkingHistory,
      previousToolCalls,
      historicalRuns: state.historicalRuns,
      toolCallSummaries: state.toolCallSummaries,
    };
  }

  /**
   * Get context with pending tool call.
   */
  getContextWithToolCall(
    runId: string,
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): ValidationContext | undefined {
    const baseContext = this.getContext(runId);
    if (!baseContext) {return undefined;}

    return {
      ...baseContext,
      pendingToolCall: {
        toolName,
        toolCallId,
        args,
      },
    };
  }

  /**
   * Check if this is the first tool call for a run.
   */
  isFirstToolCall(runId: string, toolCallId: string): boolean {
    const state = this.stateByRunId.get(runId);
    return state?.firstToolCallId === toolCallId;
  }

  /**
   * Clean up state for a run.
   */
  removeRun(runId: string): void {
    this.stateByRunId.delete(runId);
    log.info(`Removed RunStateAccessor for run ${runId}`);
  }

  /**
   * Add a tool call summary for progressive disclosure.
   */
  addToolCallSummary(runId: string, summary: ToolCallSummary): void {
    const state = this.stateByRunId.get(runId);
    if (!state) {
      log.warn(`RunStateAccessor: unknown run ${runId}`);
      return;
    }
    state.toolCallSummaries.push(summary);
    log.info(`Added tool call summary for ${summary.toolCallId} (${summary.toolName}) in run ${runId}`);
  }

  /**
   * Get tool call summaries for a run.
   */
  getToolCallSummaries(runId: string): ToolCallSummary[] {
    const state = this.stateByRunId.get(runId);
    if (!state) {
      return [];
    }
    return state.toolCallSummaries;
  }
}

/**
 * Global RunStateAccessor instance.
 */
let globalAccessor: RunStateAccessor | undefined;

export function getRunStateAccessor(): RunStateAccessor {
  if (!globalAccessor) {
    globalAccessor = new RunStateAccessor();
  }
  return globalAccessor;
}
