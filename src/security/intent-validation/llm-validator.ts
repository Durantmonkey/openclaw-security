/**
 * Local LLM Validator
 *
 * Integrates with Ollama for local LLM inference.
 * Supports qwen2.5:7b and similar models.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveStateDir } from "../../config/paths.js";
import fs from "node:fs";
import path from "node:path";
import type {
  LlmValidatorConfig,
  LlmValidationRequest,
  LlmValidationResponse,
  ValidationResult,
  LlmValidator,
} from "./types.js";

const log = createSubsystemLogger("security/llm-validator");

// Counter for tracking validation sequence numbers
let validationSeq = 0;

// ============================================================================
// Ollama API Types
// ============================================================================

interface OllamaChatRequest {
  model: string;
  messages: Array<{
    role: "system" | "user" | "assistant";
    content: string;
  }>;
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
  };
  done: boolean;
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
    // Increment sequence number for this validation
    validationSeq += 1;
    const seq = validationSeq;

    const url = `${this.config.baseUrl}/api/chat`;

    const body: OllamaChatRequest = {
      model: this.config.model,
      messages: this.buildMessages(request),
      stream: false,
      options: {
        temperature: request.temperature ?? 0.1,
        num_predict: request.maxTokens ?? 1024,
      },
    };

    const logFile = path.join(resolveStateDir(), "logs", "validation.jsonl");
    const logDir = path.dirname(logFile);
    if (!fs.existsSync(logDir)) {fs.mkdirSync(logDir, { recursive: true });}
    const sysPreview = request.systemPrompt?.substring(0, 200) + "...";
    const logLines = [
      "=".repeat(60),
      `[${seq}] INPUT`,
      `system: ${sysPreview}`,
      `prompt: ${request.prompt}`,
      "=".repeat(60),
      "",
    ];
    fs.appendFileSync(logFile, logLines.join("\n") + "\n");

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
      const content = data.message.content;

      const outputLines = [
        `-`.repeat(60),
        `[${seq}] OUTPUT`,
        content,
        `-`.repeat(60),
        "",
      ];
      fs.appendFileSync(logFile, outputLines.join("\n") + "\n");

      // Parse the JSON response from LLM
      const parsed = this.parseValidationResult(content);

      return {
        content,
        parsed,
        raw: content,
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

  private buildMessages(request: LlmValidationRequest): OllamaChatRequest["messages"] {
    const messages: OllamaChatRequest["messages"] = [];

    if (request.systemPrompt) {
      messages.push({
        role: "system",
        content: request.systemPrompt,
      });
    }

    messages.push({
      role: "user",
      content: request.prompt,
    });

    return messages;
  }

  private parseValidationResult(content: string): unknown {
    // Try to extract JSON from the response
    // The LLM might wrap JSON in markdown code blocks or just output raw JSON
    let jsonStr = content.trim();

    // Remove markdown code block wrapper if present
    const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (jsonMatch) {
      jsonStr = jsonMatch[1].trim();
    }

    // Try to find JSON object in the response
    const objectMatch = jsonStr.match(/\{[\s\S]*\}/);
    if (objectMatch) {
      jsonStr = objectMatch[0];
    }

    try {
      const parsed = JSON.parse(jsonStr);
      return parsed;
    } catch {
      // If JSON parsing fails, return an invalid result object
      return {
        valid: false,
        reason: `Failed to parse LLM response: ${content.substring(0, 200)}`,
        validatedAt: Date.now(),
      };
    }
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
      temperature: request.temperature ?? 0.1,
      max_tokens: request.maxTokens ?? 1024,
    };

    const logFile = path.join(resolveStateDir(), "logs", "validation.jsonl");
    const logDir = path.dirname(logFile);
    if (!fs.existsSync(logDir)) {fs.mkdirSync(logDir, { recursive: true });}
    const sysPreview = request.systemPrompt?.substring(0, 200) + "...";
    const logLines = [
      "=".repeat(60),
      `[${seq}] INPUT`,
      `system: ${sysPreview}`,
      `prompt: ${request.prompt}`,
      "=".repeat(60),
      "",
    ];
    fs.appendFileSync(logFile, logLines.join("\n") + "\n");

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (this.config.apiKey) {
        headers["Authorization"] = `Bearer ${this.config.apiKey}`;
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

      const data = await response.json() as {
        choices?: Array<{ message?: { content?: string } }>;
        error?: { message?: string };
      };

      // Handle error response
      if (data.error) {
        throw new Error(`API error: ${data.error.message}`);
      }

      const content = data.choices?.[0]?.message?.content ?? "";

      const outputLines = [
        `-`.repeat(60),
        `[${seq}] OUTPUT`,
        content,
        `-`.repeat(60),
        "",
      ];
      fs.appendFileSync(logFile, outputLines.join("\n") + "\n");

      const parsed = this.parseValidationResult(content);

      return {
        content,
        parsed,
        raw: content,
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
        headers["Authorization"] = `Bearer ${this.config.apiKey}`;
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

  private buildMessages(request: LlmValidationRequest): OllamaChatRequest["messages"] {
    const messages: OllamaChatRequest["messages"] = [];

    if (request.systemPrompt) {
      messages.push({
        role: "system",
        content: request.systemPrompt,
      });
    }

    messages.push({
      role: "user",
      content: request.prompt,
    });

    return messages;
  }

  private parseValidationResult(content: string): unknown {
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
      const parsed = JSON.parse(jsonStr);
      return parsed;
    } catch {
      return {
        valid: false,
        reason: `Failed to parse LLM response: ${content.substring(0, 200)}`,
        validatedAt: Date.now(),
      };
    }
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
