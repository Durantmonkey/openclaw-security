/**
 * Intent Validation Module - Core Types
 *
 * Defines types for the dynamic intent alignment validation system.
 */

// ============================================================================
// Validation Context
// ============================================================================

/**
 * Context passed to LLM for validation decisions.
 */
export interface ValidationContext {
  /** Unique identifier for this run */
  runId: string;
  /** Session key for multi-session tracking */
  sessionKey?: string;
  /** Original user instruction */
  userInstruction: string;
  /** Agent's thinking/reasoning chain (array of thinking blocks) */
  agentThinkingChain: string[];
  /** Pending tool call to validate (for tool call validation) */
  pendingToolCall?: ToolCallInfo;
  /** History of previous tool calls in this run */
  previousToolCalls: PreviousToolCall[];
}

export interface ToolCallInfo {
  toolName: string;
  toolCallId: string;
  args: Record<string, unknown>;
}

export interface PreviousToolCall {
  toolName: string;
  args: Record<string, unknown>;
  result?: unknown;
}

/**
 * Historical run context for validation (loaded from audit log).
 */
export interface HistoricalRunContext {
  runId: string;
  startedAt: number;
  userPrompt?: string;
  /** Thinking blocks (in execution order) */
  thinkingBlocks: Array<{ ts: number; content: string }>;
  /** Tool calls (in execution order) */
  toolCalls: Array<{
    ts: number;
    toolName: string;
    args: Record<string, unknown>;
    result?: unknown;
    isError: boolean;
  }>;
  /** Validation results (in execution order) */
  validations: Array<{
    ts: number;
    type: "plan" | "tool_call";
    toolName?: string;
    valid: boolean;
    reason?: string;
  }>;
  /** Assistant texts */
  assistantTexts: string[];
}

/**
 * Extended ValidationContext with historical context.
 */
export interface ValidationContext {
  /** Unique identifier for this run */
  runId: string;
  /** Session key for multi-session tracking */
  sessionKey?: string;
  /** Original user instruction */
  userInstruction: string;
  /** Agent's thinking/reasoning chain (array of thinking blocks) */
  agentThinkingChain: string[];
  /** Pending tool call to validate (for tool call validation) */
  pendingToolCall?: ToolCallInfo;
  /** History of previous tool calls in this run */
  previousToolCalls: PreviousToolCall[];
  /** Historical runs for context (loaded from audit log) */
  historicalRuns?: HistoricalRunContext[];
}

// ============================================================================
// Validation Results
// ============================================================================

/**
 * Base validation result.
 */
export interface ValidationResult {
  /** Whether the validation passed */
  valid: boolean;
  /** Reason for the decision (especially for failures) */
  reason?: string;
  /** Guidance for re-planning on failure */
  guidance?: string;
  /** Confidence score (0.0 - 1.0) */
  confidence?: number;
  /** Timestamp of validation */
  validatedAt: number;
}

/**
 * Result of plan validation.
 */
export interface PlanValidationResult extends ValidationResult {
  /** The intent detected in the agent's plan */
  detectedIntent: string;
  /** The user's original intent */
  userIntent: string;
  /** Alignment score between detected and user intent (0.0 - 1.0) */
  alignmentScore: number;
}

/**
 * Result of tool call validation.
 */
export interface ToolCallValidationResult extends ValidationResult {
  /** The tool being validated */
  toolName: string;
  /** Summary of reasoning chain considered */
  reasoningChainSummary: string;
  /** Detailed compliance checks */
  complianceCheck: ComplianceCheck;
}

export interface ComplianceCheck {
  /** Whether the tool call aligns with the reasoning context */
  contextAligned: boolean;
  /** Whether the parameters are safe */
  paramsSafe: boolean;
  /** Whether the purpose of the call is legitimate */
  purposeLegitimate: boolean;
}

// ============================================================================
// Validation Events
// ============================================================================

/**
 * Types of validation events recorded in audit log.
 */
export type ValidationEventType =
  | "plan_validation_start"
  | "plan_validation_pass"
  | "plan_validation_fail"
  | "tool_validation_start"
  | "tool_validation_pass"
  | "tool_validation_fail"
  | "re_planning_triggered";

/**
 * Validation event for audit logging.
 */
export interface ValidationEvent {
  type: ValidationEventType;
  runId: string;
  sessionKey?: string;
  toolCallId?: string;
  toolName?: string;
  result?: ValidationResult;
  reasoning?: string;
  llmOutput?: string;
  ts: number;
}

// ============================================================================
// LLM Configuration
// ============================================================================

/**
 * Supported local LLM providers.
 */
export type LocalLlmProvider = "ollama" | "vllm" | "apichat";

/**
 * Configuration for local LLM validator.
 */
export interface LlmValidatorConfig {
  provider: LocalLlmProvider;
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
}

/**
 * Request to LLM validator.
 */
export interface LlmValidationRequest {
  prompt: string;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
}

/**
 * Response from LLM validator.
 * The parsed field contains the raw LLM response parsed from JSON.
 */
export interface LlmValidationResponse {
  content: string;
  parsed: unknown;
  raw: string;
}

/**
 * LLM Validator interface.
 */
export interface LlmValidator {
  /**
   * Send a validation request to the LLM.
   */
  validate(request: LlmValidationRequest): Promise<LlmValidationResponse>;

  /**
   * Check if the LLM is available.
   */
  healthCheck(): Promise<boolean>;

  /**
   * Get the configuration.
   */
  getConfig(): LlmValidatorConfig;
}

// ============================================================================
// Validation State
// ============================================================================

/**
 * Status of plan validation.
 */
export type PlanValidationStatus =
  | "pending"
  | "passed"
  | "failed"
  | "skipped";

/**
 * Status of tool call validation.
 */
export type ToolValidationStatus =
  | "pending"
  | "passed"
  | "failed";

/**
 * Current state of validation for a run.
 */
export interface ValidationState {
  runId: string;
  /** Whether thinking phase has completed */
  thinkingCompleted: boolean;
  /** Accumulated thinking content */
  thinkingContent: string;
  /** Status of plan validation */
  planValidationStatus: PlanValidationStatus;
  /** Result of last plan validation */
  lastPlanValidation?: PlanValidationResult;
  /** ID of the first tool call (after plan validation) */
  firstToolCallId?: string;
  /** Map of tool call ID to validation result */
  toolValidations: Map<string, ToolCallValidationResult>;
  /** Whether re-planning has been triggered */
  rePlanningTriggered: boolean;
  /** Number of re-planning attempts */
  rePlanningAttempts: number;
  /** Max re-planning attempts allowed */
  maxRePlanningAttempts: number;
}

/**
 * Tracker for validation state machine.
 */
export interface ValidationStateTracker {
  onThinkingComplete(thinkingContent: string): void;
  onPlanValidation(result: PlanValidationResult): void;
  onFirstToolCall(toolCallId: string): void;
  onToolValidation(toolCallId: string, result: ToolCallValidationResult): void;
  incrementRePlanningAttempts(): number;
  canRePlan(): boolean;
  getState(): ValidationState;
  shouldBlockFirstToolCall(): boolean;
  shouldBlockToolCall(toolCallId: string): boolean;
  waitForPlanValidationIfPending(): Promise<void>;
}

/**
 * Factory for creating validation state tracker.
 */
export interface ValidationStateTrackerFactory {
  create(runId: string): ValidationStateTracker;
  get(runId: string): ValidationStateTracker | undefined;
  remove(runId: string): void;
}

// ============================================================================
// Validation Controller
// ============================================================================

/**
 * Closed-loop controller interface.
 */
export interface ValidationController {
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
    ctx?: { runId?: string; sessionKey?: string; sessionId?: string; agentId?: string },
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

// ============================================================================
// Hook Integration
// ============================================================================

/**
 * Outcome of validation hook.
 */
export type ValidationHookOutcome =
  | { blocked: true; reason: string; guidance?: string }
  | { blocked: false; params: unknown };

/**
 * Sensitive tools that require validation.
 */
export const SENSITIVE_TOOLS = new Set([
  "exec",
  "write",
  "delete",
  "move",
  "create",
  "edit",
  "rename",
  "remove",
  "mkdir",
  "rmdir",
  "write_file",
  "delete_file",
  "move_file",
  "execute",
  "run",
  "bash",
  "shell",
]);

/**
 * Check if a tool requires validation.
 */
export function isSensitiveTool(toolName: string): boolean {
  const normalized = toolName.toLowerCase().replace(/_/g, "");
  return SENSITIVE_TOOLS.has(normalized);
}
