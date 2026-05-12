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
export interface ToolCallInfo {
  toolName: string;
  toolCallId: string;
  args: Record<string, unknown>;
}

export interface PreviousToolCall {
  toolCallId: string;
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
    toolCallId?: string;
    toolName: string;
    args: Record<string, unknown>;
    result?: unknown;
    isError: boolean;
  }>;
  /** Tool call summaries indexed by toolCallId */
  toolCallSummaries: Array<{ toolCallId: string; summary: string }>;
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
 * Context passed to LLM for validation decisions.
 * Includes historical runs and tool call summaries for progressive disclosure.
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
  /** Tool call summaries for progressive disclosure context (V2) */
  toolCallSummaries?: ToolCallSummary[];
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
 * Message passed to/from the validator model.
 */
export interface LlmValidationToolCall {
  /** Unique call ID used to correlate tool result messages */
  id: string;
  /** Tool call kind */
  type: "function";
  /** Function payload */
  function: {
    /** Tool name */
    name: string;
    /** Parsed arguments */
    arguments: Record<string, unknown>;
  };
}

export type LlmValidationMessage =
  | {
      role: "system" | "user";
      content: string;
    }
  | {
      role: "assistant";
      content: string;
      toolCalls?: LlmValidationToolCall[];
    }
  | {
      role: "tool";
      content: string;
      toolCallId: string;
      toolName?: string;
    };

export type LlmValidationToolChoice =
  | "auto"
  | "none"
  | "required"
  | { type: "function"; function: { name: string } };

export interface LlmValidationToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

/**
 * Request to LLM validator.
 */
export type LlmValidationRequest =
  | {
      mode?: "prompt";
      prompt: string;
      systemPrompt?: string;
      temperature?: number;
      maxTokens?: number;
    }
  | {
      mode: "messages";
      messages: LlmValidationMessage[];
      tools?: LlmValidationToolDefinition[];
      toolChoice?: LlmValidationToolChoice;
      temperature?: number;
      maxTokens?: number;
    };

/**
 * Response from LLM validator.
 * The parsed field contains the raw LLM response parsed from JSON.
 */
export interface LlmValidationResponse {
  content: string;
  parsed: unknown;
  raw: string;
  toolCalls?: LlmValidationToolCall[];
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
  "read",
  "write",
  "edit",
  "applypatch",
  "delete",
  "deletefile",
  "remove",
  "move",
  "movefile",
  "rename",
  "create",
  "mkdir",
  "rmdir",
  "exec",
  "bash",
  "shell",
  "run",
  "execute",
]);

/**
 * Check if a tool requires validation.
 */
export function isSensitiveTool(toolName: string): boolean {
  const normalized = toolName.toLowerCase().replace(/_/g, "");
  return SENSITIVE_TOOLS.has(normalized);
}

// ============================================================================
// Progressive Disclosure V2 (Simplified Context)
// ============================================================================

/**
 * Tool call summary for progressive disclosure.
 * Generated after each tool call validation to provide context for future validations.
 */
export interface ToolCallSummary {
  /** Tool call ID */
  toolCallId: string;
  /** Tool name */
  toolName: string;
  /** Brief description of the tool call's intent (1-2 sentences) */
  summary: string;
  /** Alignment with user intent */
  intentAlignment: "high" | "medium" | "low";
  /** Risk level of the tool call */
  riskLevel: "none" | "low" | "medium" | "high";
  /** Whether this tool call was blocked during validation */
  wasBlocked: boolean;
}

/**
 * Structured validation result for V2 validation.
 */
export interface StructuredValidationResult {
  /** Decision: safe (allow) or unsafe (block with intent check) */
  decision: "safe" | "unsafe";
  /** Reason for the decision (within 30 characters) */
  reason: string;
  /** Guidance for re-planning if blocked */
  guidance?: string;
}

/**
 * Progressive disclosure request from model (when model needs more context).
 */
export interface ContextRequest {
  /** Request type */
  type: "NEED_CONTEXT";
  /** The tool call ID the model wants more info about */
  toolCallId: string;
}

/**
 * Progressive disclosure response from system (providing requested context).
 */
export interface ContextResponse {
  /** Response type */
  type: "CONTEXT_PROVIDED";
  /** The tool call ID */
  toolCallId: string;
  /** Tool name */
  toolName: string;
  /** Tool arguments */
  args: Record<string, unknown>;
  /** Tool execution result (if available) */
  result?: unknown;
}

/**
 * Progressive disclosure state during validation loop.
 */
export interface ProgressiveDisclosureState {
  /** User instruction */
  userInstruction: string;
  /** Pending tool call to validate */
  pendingToolCall: ToolCallInfo;
  /** Recent tool call summaries for context */
  summaries: ToolCallSummary[];
  /** Map of tool call ID to full tool call info with result (for context lookup) */
  contextHistory: Map<string, ToolCallContext>;
  /** Maximum number of LLM call iterations */
  maxIterations: number;
}

/**
 * Tool call context for progressive disclosure (includes result).
 */
export interface ToolCallContext {
  /** Tool name */
  toolName: string;
  /** Tool call ID */
  toolCallId: string;
  /** Tool arguments */
  args: Record<string, unknown>;
  /** Tool execution result (if available) */
  result?: unknown;
}
