/**
 * Local LLM Validator
 *
 * Integrates with Ollama for local LLM inference.
 * Supports qwen2.5:7b and similar models.
 */

import { randomUUID } from "node:crypto";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveStateDir } from "../../config/paths.js";
import fs from "node:fs";
import path from "node:path";
import type {
  LlmValidatorConfig,
  LlmValidationRequest,
  LlmValidationResponse,
  LlmValidationToolCall,
  LlmValidationToolChoice,
  LlmValidationToolDefinition,
  LlmValidator,
} from "./types.js";

const log = createSubsystemLogger("security/llm-validator");

// Counter for tracking validation sequence numbers
let validationSeq = 0;

// ============================================================================
// Ollama API Types
// ============================================================================

interface OllamaChatTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

interface OllamaChatToolCall {
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
}

interface OllamaChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: OllamaChatToolCall[];
  tool_name?: string;
}

interface OllamaChatRequest {
  model: string;
  messages: OllamaChatMessage[];
  tools?: OllamaChatTool[];
  stream?: boolean;
  options?: {
    temperature?: number;
    num_predict?: number;
  };
}

interface OllamaChatResponse {
  message: {
    role: "assistant";
    content: string;
    tool_calls?: OllamaChatToolCall[];
  };
  done: boolean;
}

interface ApiChatToolCall {
  id?: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

interface ApiChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: ApiChatToolCall[];
  tool_call_id?: string;
}

interface ApiChatResponseChoice {
  message?: {
    content?: string | null;
    tool_calls?: ApiChatToolCall[];
  };
}

function isMessagesRequest(
  request: LlmValidationRequest,
): request is Extract<LlmValidationRequest, { mode: "messages" }> {
  return request.mode === "messages";
}

function parseJsonObject(input: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(input);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore and fall through to empty object.
  }
  return {};
}

function stringifyToolArguments(argumentsValue: Record<string, unknown>): string {
  return JSON.stringify(argumentsValue);
}

function truncateForLog(value: string, maxLength: number = 50): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, maxLength)}...`;
}

function indentBlock(content: string, indent: string = "  "): string {
  return content
    .split("\n")
    .map((line) => `${indent}${line}`)
    .join("\n");
}

function formatJsonBlock(value: unknown, indent: string = "  "): string {
  return indentBlock(JSON.stringify(value, null, 2), indent);
}

function formatTextBlock(value: string, indent: string = "  "): string {
  return indentBlock(value || "(empty)", indent);
}

function formatRequestPreview(request: LlmValidationRequest): string {
  if (!isMessagesRequest(request)) {
    return [
      "systemPrompt:",
      formatTextBlock(truncateForLog(request.systemPrompt ?? "(none)")),
      "prompt:",
      formatTextBlock(request.prompt),
    ].join("\n");
  }

  const lines = ["messages:"];
  for (const [index, message] of request.messages.entries()) {
    lines.push(`  [${index}] role: ${message.role}`);

    if (message.role === "assistant" && message.toolCalls?.length) {
      lines.push("    toolCalls:");
      lines.push(formatJsonBlock(message.toolCalls, "      "));
    }

    if (message.role === "tool") {
      lines.push(`    toolCallId: ${message.toolCallId}`);
      if (message.toolName) {
        lines.push(`    toolName: ${message.toolName}`);
      }
    }

    lines.push("    content:");
    const content =
      message.role === "system" ? truncateForLog(message.content) : message.content;
    lines.push(formatTextBlock(content, "      "));
  }

  if (request.tools?.length) {
    lines.push("tools:");
    lines.push(formatJsonBlock(request.tools));
  }

  if (request.toolChoice !== undefined) {
    lines.push("toolChoice:");
    lines.push(formatJsonBlock(request.toolChoice));
  }

  return lines.join("\n");
}

function formatResponsePreview(payload: unknown): string {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return formatJsonBlock(payload);
  }

  const record = payload as Record<string, unknown>;
  const lines: string[] = [];

  if (typeof record.role === "string") {
    lines.push(`role: ${record.role}`);
  }

  if (typeof record.content === "string") {
    lines.push("content:");
    lines.push(formatTextBlock(record.content));
  }

  if (record.tool_calls !== undefined) {
    lines.push("tool_calls:");
    lines.push(formatJsonBlock(record.tool_calls));
  }

  for (const [key, value] of Object.entries(record)) {
    if (key === "role" || key === "content" || key === "tool_calls") {
      continue;
    }
    lines.push(`${key}:`);
    lines.push(formatJsonBlock(value));
  }

  return lines.join("\n");
}

function logRequest(seq: number, request: LlmValidationRequest): void {
  const logFile = path.join(resolveStateDir(), "logs", "validation.jsonl");
  const logDir = path.dirname(logFile);
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }

  const mode = isMessagesRequest(request) ? "messages" : "prompt";
  const preview = formatRequestPreview(request);

  const logLines = [
    "=".repeat(60),
    `[${seq}] INPUT`,
    `mode: ${mode}`,
    preview,
    "=".repeat(60),
    "",
  ];
  fs.appendFileSync(logFile, logLines.join("\n") + "\n");
}

function logResponse(seq: number, payload: unknown): void {
  const logFile = path.join(resolveStateDir(), "logs", "validation.jsonl");
  const outputLines = [
    `-`.repeat(60),
    `[${seq}] OUTPUT`,
    formatResponsePreview(payload),
    `-`.repeat(60),
    "",
  ];
  fs.appendFileSync(logFile, outputLines.join("\n") + "\n");
}

function normalizeToolDefinitions(
  tools: LlmValidationToolDefinition[] | undefined,
): OllamaChatTool[] | undefined {
  if (!tools || tools.length === 0) {
    return undefined;
  }
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters,
    },
  }));
}

function normalizeOllamaToolCalls(
  toolCalls: OllamaChatToolCall[] | undefined,
): LlmValidationToolCall[] | undefined {
  if (!toolCalls || toolCalls.length === 0) {
    return undefined;
  }
  return toolCalls.map((toolCall) => ({
    id: `ollama_validation_call_${randomUUID()}`,
    type: "function",
    function: {
      name: toolCall.function.name,
      arguments: toolCall.function.arguments,
    },
  }));
}

function normalizeApiToolCalls(
  toolCalls: ApiChatToolCall[] | undefined,
): LlmValidationToolCall[] | undefined {
  if (!toolCalls || toolCalls.length === 0) {
    return undefined;
  }
  return toolCalls.map((toolCall) => ({
    id: toolCall.id ?? `apichat_validation_call_${randomUUID()}`,
    type: "function",
    function: {
      name: toolCall.function.name,
      arguments: parseJsonObject(toolCall.function.arguments),
    },
  }));
}

function normalizePromptResponse(content: string): unknown {
  let jsonStr = content.trim();

  const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (jsonMatch) {
    jsonStr = jsonMatch[1].trim();
  }

  const objectMatch = jsonStr.match(/\{[\s\S]*\}/);
  if (objectMatch) {
    jsonStr = objectMatch[0];
  }

  try {
    return JSON.parse(jsonStr);
  } catch {
    return {
      valid: false,
      reason: `Failed to parse LLM response: ${content.substring(0, 220)}`,
      validatedAt: Date.now(),
    };
  }
}

function normalizeApiToolChoice(
  toolChoice: LlmValidationToolChoice | undefined,
): LlmValidationToolChoice | undefined {
  return toolChoice;
}

// ============================================================================
// Ollama Validator
// ============================================================================

export class OllamaLlmValidator implements LlmValidator {
  private config: Required<LlmValidatorConfig>;

  constructor(config: LlmValidatorConfig) {
    this.config = {
      ...config,
      timeoutMs: config.timeoutMs ?? 30000,
    } as Required<LlmValidatorConfig>;
  }

  async validate(request: LlmValidationRequest): Promise<LlmValidationResponse> {
    validationSeq += 1;
    const seq = validationSeq;

    const url = `${this.config.baseUrl}/api/chat`;
    const body: OllamaChatRequest = {
      model: this.config.model,
      messages: this.buildMessages(request),
      ...(isMessagesRequest(request) && request.tools?.length
        ? { tools: normalizeToolDefinitions(request.tools) }
        : {}),
      stream: false,
      options: {
        temperature: request.temperature ?? 0.1,
        num_predict: request.maxTokens ?? 1024,
      },
    };

    logRequest(seq, request);

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);

      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      clearTimeout(timeout);

      if (!response.ok) {
        throw new Error(`Ollama API error: ${response.status} ${response.statusText}`);
      }

      const data: OllamaChatResponse = await response.json();
      logResponse(seq, data.message);

      const content = data.message.content ?? "";
      const toolCalls = normalizeOllamaToolCalls(data.message.tool_calls);

      return {
        content,
        parsed: normalizePromptResponse(content),
        raw: JSON.stringify(data.message),
        toolCalls,
      };
    } catch (error) {
      log.error(`LLM validation request failed: ${error}`);
      throw error;
    }
  }

  async healthCheck(): Promise<boolean> {
    try {
      const url = `${this.config.baseUrl}/api/tags`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);

      const response = await fetch(url, {
        method: "GET",
        signal: controller.signal,
      });

      clearTimeout(timeout);
      return response.ok;
    } catch {
      return false;
    }
  }

  getConfig(): LlmValidatorConfig {
    return { ...this.config };
  }

  private buildMessages(request: LlmValidationRequest): OllamaChatMessage[] {
    if (!isMessagesRequest(request)) {
      const messages: OllamaChatMessage[] = [];
      if (request.systemPrompt) {
        messages.push({ role: "system", content: request.systemPrompt });
      }
      messages.push({ role: "user", content: request.prompt });
      return messages;
    }

    return request.messages.map((message) => {
      if (message.role === "assistant") {
        return {
          role: "assistant",
          content: message.content,
          ...(message.toolCalls && message.toolCalls.length > 0
            ? {
                tool_calls: message.toolCalls.map((toolCall) => ({
                  function: {
                    name: toolCall.function.name,
                    arguments: toolCall.function.arguments,
                  },
                })),
              }
            : {}),
        };
      }

      if (message.role === "tool") {
        return {
          role: "tool",
          content: message.content,
          ...(message.toolName ? { tool_name: message.toolName } : {}),
        };
      }

      return {
        role: message.role,
        content: message.content,
      };
    });
  }
}

// ============================================================================
// API Chat Validator (OpenAI-compatible API, e.g. MiniMax)
// ============================================================================

export class ApiChatLlmValidator implements LlmValidator {
  private config: Required<LlmValidatorConfig>;

  constructor(config: LlmValidatorConfig) {
    this.config = {
      ...config,
      timeoutMs: config.timeoutMs ?? 60000,
      apiKey: config.apiKey,
    } as Required<LlmValidatorConfig>;
  }

  async validate(request: LlmValidationRequest): Promise<LlmValidationResponse> {
    validationSeq += 1;
    const seq = validationSeq;

    const url = `${this.config.baseUrl}/chat/completions`;
    const body = {
      model: this.config.model,
      messages: this.buildMessages(request),
      ...(isMessagesRequest(request) && request.tools?.length
        ? { tools: normalizeToolDefinitions(request.tools) }
        : {}),
      ...(isMessagesRequest(request) && request.toolChoice
        ? { tool_choice: normalizeApiToolChoice(request.toolChoice) }
        : {}),
      temperature: request.temperature ?? 0.1,
      max_tokens: request.maxTokens ?? 1024,
      stream: false,
      enable_thinking: false,
    };

    logRequest(seq, request);

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (this.config.apiKey) {
        headers.Authorization = `Bearer ${this.config.apiKey}`;
      }

      const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      clearTimeout(timeout);

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`API error: ${response.status} ${response.statusText} - ${errorText}`);
      }

      const data = (await response.json()) as {
        choices?: ApiChatResponseChoice[];
        error?: { message?: string };
      };

      if (data.error) {
        throw new Error(`API error: ${data.error.message}`);
      }

      const message = data.choices?.[0]?.message;
      logResponse(seq, message ?? {});

      const content = message?.content ?? "";
      const toolCalls = normalizeApiToolCalls(message?.tool_calls);

      return {
        content,
        parsed: normalizePromptResponse(content),
        raw: JSON.stringify(message ?? {}),
        toolCalls,
      };
    } catch (error) {
      log.error(`API Chat validation request failed: ${error}`);
      throw error;
    }
  }

  async healthCheck(): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (this.config.apiKey) {
        headers.Authorization = `Bearer ${this.config.apiKey}`;
      }

      const response = await fetch(`${this.config.baseUrl}/models`, {
        method: "GET",
        headers,
        signal: controller.signal,
      });

      clearTimeout(timeout);
      return response.ok;
    } catch {
      return false;
    }
  }

  getConfig(): LlmValidatorConfig {
    return { ...this.config };
  }

  private buildMessages(request: LlmValidationRequest): ApiChatMessage[] {
    if (!isMessagesRequest(request)) {
      const messages: ApiChatMessage[] = [];
      if (request.systemPrompt) {
        messages.push({ role: "system", content: request.systemPrompt });
      }
      messages.push({ role: "user", content: request.prompt });
      return messages;
    }

    return request.messages.map((message) => {
      if (message.role === "assistant") {
        return {
          role: "assistant",
          content: message.content,
          ...(message.toolCalls && message.toolCalls.length > 0
            ? {
                tool_calls: message.toolCalls.map((toolCall) => ({
                  id: toolCall.id,
                  type: "function",
                  function: {
                    name: toolCall.function.name,
                    arguments: stringifyToolArguments(toolCall.function.arguments),
                  },
                })),
              }
            : {}),
        };
      }

      if (message.role === "tool") {
        return {
          role: "tool",
          content: message.content,
          tool_call_id: message.toolCallId,
        };
      }

      return {
        role: message.role,
        content: message.content,
      };
    });
  }
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Create an LLM validator based on configuration.
 */
export function createLlmValidator(config: LlmValidatorConfig): LlmValidator {
  if (config.provider === "ollama") {
    return new OllamaLlmValidator(config);
  }
  if (config.provider === "apichat") {
    return new ApiChatLlmValidator(config);
  }
  throw new Error(`Unsupported LLM provider: ${config.provider}. Only Ollama and apichat are supported.`);
}

/**
 * Create LLM validator from environment variables.
 */
export function createLlmValidatorFromEnv(): LlmValidator | undefined {
  const enabled = process.env.OPENCLAW_INTENT_VALIDATION_ENABLED;
  if (!enabled || enabled === "0" || enabled === "false") {
    return undefined;
  }

  const provider = process.env.OPENCLAW_VALIDATION_LLM_PROVIDER ?? "ollama";
  const baseUrl = process.env.OPENCLAW_VALIDATION_LLM_BASE_URL ?? "http://localhost:11434";
  const model = process.env.OPENCLAW_VALIDATION_LLM_MODEL ?? "qwen2.5:7b";
  const apiKey = process.env.OPENCLAW_VALIDATION_LLM_API_KEY;
  const timeoutMs = provider === "apichat" ? 60000 : 30000;

  return createLlmValidator({
    provider: provider as "ollama" | "apichat",
    baseUrl,
    model,
    apiKey,
    timeoutMs,
  });
}
