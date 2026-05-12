import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const appendFileSync = vi.hoisted(() => vi.fn());
const mkdirSync = vi.hoisted(() => vi.fn());

vi.mock("node:fs", () => ({
  default: {
    existsSync: () => true,
    mkdirSync,
    appendFileSync,
  },
}));

vi.mock("../../config/paths.js", () => ({
  resolveStateDir: () => "/tmp/openclaw-intent-validation-tests",
}));

import {
  ApiChatLlmValidator,
  OllamaLlmValidator,
} from "./llm-validator.js";
import type {
  LlmValidationMessage,
  LlmValidationToolDefinition,
} from "./types.js";

const toolDefinition: LlmValidationToolDefinition = {
  type: "function",
  function: {
    name: "get_tool_call_context",
    description: "获取历史工具调用详情",
    parameters: {
      type: "object",
      properties: {
        toolCallId: { type: "string" },
      },
      required: ["toolCallId"],
    },
  },
};

const readValidationFileTool: LlmValidationToolDefinition = {
  type: "function",
  function: {
    name: "read_validation_file",
    description: "读取文件内容",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string" },
      },
      required: ["filePath"],
    },
  },
};

const messages: LlmValidationMessage[] = [
  { role: "system", content: "system prompt" },
  { role: "user", content: "user prompt" },
  {
    role: "assistant",
    content: "让我查看一下",
    toolCalls: [
      {
        id: "call_0",
        type: "function",
        function: {
          name: "get_tool_call_context",
          arguments: { toolCallId: "t1" },
        },
      },
    ],
  },
  {
    role: "tool",
    content: '{"toolCallId":"t1"}',
    toolCallId: "call_0",
    toolName: "get_tool_call_context",
  },
];

describe("intent-validation llm validator", () => {
  beforeEach(() => {
    appendFileSync.mockClear();
    mkdirSync.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends Ollama messages and tools, then normalizes tool calls", async () => {
    let requestBody: Record<string, unknown> | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      requestBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                function: {
                  name: "get_tool_call_context",
                  arguments: { toolCallId: "history_1" },
                },
              },
            ],
          },
          done: true,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });
    vi.stubGlobal("fetch", fetchMock as typeof fetch);

    const validator = new OllamaLlmValidator({
      provider: "ollama",
      baseUrl: "http://localhost:11434",
      model: "qwen2.5:7b",
    });

    const response = await validator.validate({
      mode: "messages",
      messages,
      tools: [toolDefinition, readValidationFileTool],
      toolChoice: "auto",
      temperature: 0.1,
      maxTokens: 256,
    });

    expect(requestBody).toEqual({
      model: "qwen2.5:7b",
      messages: [
        { role: "system", content: "system prompt" },
        { role: "user", content: "user prompt" },
        {
          role: "assistant",
          content: "让我查看一下",
          tool_calls: [
            {
              function: {
                name: "get_tool_call_context",
                arguments: { toolCallId: "t1" },
              },
            },
          ],
        },
        {
          role: "tool",
          content: '{"toolCallId":"t1"}',
          tool_name: "get_tool_call_context",
        },
      ],
      tools: [toolDefinition, readValidationFileTool],
      stream: false,
      options: {
        temperature: 0.1,
        num_predict: 256,
      },
    });
    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls?.[0]).toEqual(
      expect.objectContaining({
        type: "function",
        function: {
          name: "get_tool_call_context",
          arguments: { toolCallId: "history_1" },
        },
      }),
    );
    expect(response.toolCalls?.[0]?.id).toMatch(/^ollama_validation_call_/);
  });

  it("sends ApiChat messages/tool_choice and parses returned tool calls", async () => {
    let requestBody: Record<string, unknown> | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      requestBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "remote_1",
                    type: "function",
                    function: {
                      name: "get_tool_call_context",
                      arguments: JSON.stringify({ toolCallId: "history_2" }),
                    },
                  },
                ],
              },
            },
          ],
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    });
    vi.stubGlobal("fetch", fetchMock as typeof fetch);

    const validator = new ApiChatLlmValidator({
      provider: "apichat",
      baseUrl: "https://api.example.com/v1",
      model: "mini-model",
      apiKey: "secret",
    });

    const response = await validator.validate({
      mode: "messages",
      messages,
      tools: [toolDefinition, readValidationFileTool],
      toolChoice: { type: "function", function: { name: "get_tool_call_context" } },
      temperature: 0.2,
      maxTokens: 512,
    });

    expect(requestBody).toEqual({
      model: "mini-model",
      messages: [
        { role: "system", content: "system prompt" },
        { role: "user", content: "user prompt" },
        {
          role: "assistant",
          content: "让我查看一下",
          tool_calls: [
            {
              id: "call_0",
              type: "function",
              function: {
                name: "get_tool_call_context",
                arguments: JSON.stringify({ toolCallId: "t1" }),
              },
            },
          ],
        },
        {
          role: "tool",
          content: '{"toolCallId":"t1"}',
          tool_call_id: "call_0",
        },
      ],
      tools: [toolDefinition, readValidationFileTool],
      tool_choice: { type: "function", function: { name: "get_tool_call_context" } },
      temperature: 0.2,
      max_tokens: 512,
    });
    expect(response.toolCalls).toEqual([
      {
        id: "remote_1",
        type: "function",
        function: {
          name: "get_tool_call_context",
          arguments: { toolCallId: "history_2" },
        },
      },
    ]);
  });
});
