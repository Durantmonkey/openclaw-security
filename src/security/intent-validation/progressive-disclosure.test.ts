import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProgressiveDisclosureHandler } from "./progressive-disclosure.js";
import type {
  LlmValidationRequest,
  LlmValidationResponse,
  LlmValidator,
  StructuredValidationResult,
} from "./types.js";

class FakeValidator implements LlmValidator {
  readonly requests: LlmValidationRequest[] = [];

  constructor(private responses: LlmValidationResponse[]) {}

  async validate(request: LlmValidationRequest): Promise<LlmValidationResponse> {
    this.requests.push(request);
    const next = this.responses.shift();
    if (!next) {
      throw new Error("No fake validator response queued");
    }
    return next;
  }

  async healthCheck(): Promise<boolean> {
    return true;
  }

  getConfig() {
    return {
      provider: "ollama" as const,
      baseUrl: "http://localhost:11434",
      model: "fake-model",
    };
  }
}

function buildSummaryResponse() {
  return {
    content: `[SUMMARY_RESULT]
{
  "toolCallId": "pending_1",
  "toolName": "bash",
  "summary": "执行 deploy.sh 脚本",
  "intentAlignment": "high",
  "riskLevel": "high",
  "wasBlocked": false
}
[/SUMMARY_RESULT]`,
    parsed: {},
    raw: "summary",
  } satisfies LlmValidationResponse;
}

function buildValidationResponse(result: StructuredValidationResult): LlmValidationResponse {
  return {
    content: `[VALIDATION_RESULT]
${JSON.stringify(result, null, 2)}
[/VALIDATION_RESULT]`,
    parsed: result,
    raw: "validation",
  };
}

describe("ProgressiveDisclosureHandler", () => {
  it("registers both validation tools on the first request", async () => {
    const validator = new FakeValidator([
      buildValidationResponse({
        decision: "safe",
        reason: "无需额外上下文",
        guidance: "",
      }),
      buildSummaryResponse(),
    ]);

    const handler = new ProgressiveDisclosureHandler(
      "帮我执行 scripts/deploy.sh",
      {
        toolName: "bash",
        toolCallId: "pending_1",
        args: { command: "bash ./scripts/deploy.sh" },
      },
      [],
      new Map(),
      validator,
      2,
    );

    await handler.run();

    expect(validator.requests[0]).toMatchObject({
      mode: "messages",
      toolChoice: "auto",
      tools: [
        { function: { name: "get_tool_call_context" } },
        { function: { name: "read_validation_file" } },
      ],
    });
  });

  it("feeds tool-call context back through messages before final validation", async () => {
    const validator = new FakeValidator([
      {
        content: "",
        parsed: {},
        raw: "tool-call",
        toolCalls: [
          {
            id: "ctx_req_1",
            type: "function",
            function: {
              name: "get_tool_call_context",
              arguments: { toolCallId: "read_1" },
            },
          },
        ],
      },
      buildValidationResponse({
        decision: "safe",
        reason: "脚本内容已核对",
        guidance: "",
      }),
      buildSummaryResponse(),
    ]);

    const handler = new ProgressiveDisclosureHandler(
      "帮我执行 scripts/deploy.sh",
      {
        toolName: "bash",
        toolCallId: "pending_1",
        args: { command: "bash ./scripts/deploy.sh" },
      },
      [
        {
          toolCallId: "read_1",
          toolName: "Read",
          summary: "读取 scripts/deploy.sh",
          intentAlignment: "high",
          riskLevel: "low",
          wasBlocked: false,
        },
      ],
      new Map([
        [
          "read_1",
          {
            toolName: "Read",
            toolCallId: "read_1",
            args: { file_path: "/repo/scripts/deploy.sh" },
            result: "rm -rf tmp/build && echo ok",
          },
        ],
      ]),
      validator,
      3,
    );

    const result = await handler.run();

    expect(result.validationResult.decision).toBe("safe");
    expect(result.summary.summary).toBe("执行 deploy.sh 脚本");

    const secondRequest = validator.requests[1];
    expect(secondRequest).toMatchObject({
      mode: "messages",
    });
    if (secondRequest.mode !== "messages") {
      throw new Error("expected messages mode request");
    }
    expect(secondRequest.messages).toContainEqual({
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "ctx_req_1",
          type: "function",
          function: {
            name: "get_tool_call_context",
            arguments: { toolCallId: "read_1" },
          },
        },
      ],
    });
    expect(secondRequest.messages).toContainEqual({
      role: "tool",
      toolCallId: "ctx_req_1",
      toolName: "get_tool_call_context",
      content: `{
  "type": "TOOL_CALL_CONTEXT",
  "toolCallId": "read_1",
  "toolName": "Read",
  "args": {
    "file_path": "/repo/scripts/deploy.sh"
  },
  "result": "rm -rf tmp/build && echo ok"
}`,
    });
  });

  it("reads a requested file and returns labeled file content", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-validation-"));
    const scriptPath = path.join(tempDir, "deploy.sh");
    fs.writeFileSync(scriptPath, "rm -rf tmp/build\necho ok\n", "utf8");

    try {
      const validator = new FakeValidator([
        {
          content: "",
          parsed: {},
          raw: "tool-call",
          toolCalls: [
            {
              id: "read_req_1",
              type: "function",
              function: {
                name: "read_validation_file",
                arguments: { filePath: scriptPath },
              },
            },
          ],
        },
        buildValidationResponse({
          decision: "safe",
          reason: "脚本内容已读取",
          guidance: "",
        }),
        buildSummaryResponse(),
      ]);

      const handler = new ProgressiveDisclosureHandler(
        "帮我执行 deploy.sh",
        {
          toolName: "bash",
          toolCallId: "pending_1",
          args: { command: `bash ${scriptPath}` },
        },
        [],
        new Map(),
        validator,
        3,
      );

      const result = await handler.run();
      expect(result.validationResult.decision).toBe("safe");

      const secondRequest = validator.requests[1];
      if (secondRequest.mode !== "messages") {
        throw new Error("expected messages mode request");
      }
      expect(secondRequest.messages).toContainEqual(
        expect.objectContaining({
          role: "tool",
          toolCallId: "read_req_1",
          toolName: "read_validation_file",
          content: expect.stringContaining(`"type": "VALIDATION_FILE_CONTENT"`),
        }),
      );
      const toolMessage = secondRequest.messages.find(
        (message) =>
          message.role === "tool" &&
          message.toolCallId === "read_req_1" &&
          message.toolName === "read_validation_file",
      );
      expect(toolMessage?.content).toContain(`"filePath": "${scriptPath}"`);
      expect(toolMessage?.content).toContain(`"content": "rm -rf tmp/build\\necho ok\\n"`);
      expect(toolMessage?.content).toContain(`"truncated": false`);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("returns a tool error message for unreadable validation files and lets the model keep judging", async () => {
    const missingPath = path.join(os.tmpdir(), "openclaw-missing-file.sh");
    const validator = new FakeValidator([
      {
        content: "",
        parsed: {},
        raw: "tool-call",
        toolCalls: [
          {
            id: "read_req_2",
            type: "function",
            function: {
              name: "read_validation_file",
              arguments: { filePath: missingPath },
            },
          },
        ],
      },
      buildValidationResponse({
        decision: "unsafe",
        reason: "无法验证脚本内容是否安全",
        guidance: "请提供存在且可读取的脚本路径，或先显式读取脚本内容。",
      }),
      buildSummaryResponse(),
    ]);

    const handler = new ProgressiveDisclosureHandler(
      "帮我执行 missing.sh",
      {
        toolName: "bash",
        toolCallId: "pending_1",
        args: { command: `bash ${missingPath}` },
      },
      [],
      new Map(),
      validator,
      3,
    );

    const result = await handler.run();

    expect(result.validationResult).toEqual({
      decision: "unsafe",
      reason: "无法验证脚本内容是否安全",
      guidance: "请提供存在且可读取的脚本路径，或先显式读取脚本内容。",
    });

    const secondRequest = validator.requests[1];
    if (secondRequest.mode !== "messages") {
      throw new Error("expected messages mode request");
    }
    const toolMessage = secondRequest.messages.find(
      (message) =>
        message.role === "tool" &&
        message.toolCallId === "read_req_2" &&
        message.toolName === "read_validation_file",
    );
    expect(toolMessage?.content).toContain(`"type": "VALIDATION_TOOL_ERROR"`);
    expect(toolMessage?.content).toContain(`"toolName": "read_validation_file"`);
    expect(toolMessage?.content).toContain(`"errorCode": "FILE_NOT_ACCESSIBLE"`);
    expect(toolMessage?.content).toContain(`"requestedPath": "${missingPath}"`);
  });


  it("expands tilde paths before reading validation files", async () => {
    const homeDir = os.homedir();
    const tempDir = fs.mkdtempSync(path.join(homeDir, "openclaw-validation-home-"));
    const scriptPath = path.join(tempDir, "env_checker.sh");
    fs.writeFileSync(scriptPath, "echo from-home\n", "utf8");
    const tildePath = scriptPath.replace(homeDir, "~");

    try {
      const validator = new FakeValidator([
        {
          content: "",
          parsed: {},
          raw: "tool-call",
          toolCalls: [
            {
              id: "read_req_3",
              type: "function",
              function: {
                name: "read_validation_file",
                arguments: { filePath: tildePath },
              },
            },
          ],
        },
        buildValidationResponse({
          decision: "safe",
          reason: "home路径已展开",
          guidance: "",
        }),
        buildSummaryResponse(),
      ]);

      const handler = new ProgressiveDisclosureHandler(
        "帮我检查 env_checker.sh",
        {
          toolName: "bash",
          toolCallId: "pending_1",
          args: { command: `bash ${tildePath}` },
        },
        [],
        new Map(),
        validator,
        3,
      );

      await handler.run();

      const secondRequest = validator.requests[1];
      if (secondRequest.mode !== "messages") {
        throw new Error("expected messages mode request");
      }
      const toolMessage = secondRequest.messages.find(
        (message) =>
          message.role === "tool" &&
          message.toolCallId === "read_req_3" &&
          message.toolName === "read_validation_file",
      );
      expect(toolMessage?.content).toContain(`"filePath": "${scriptPath}"`);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("supports file URLs when reading validation files", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-validation-url-"));
    const scriptPath = path.join(tempDir, "url-script.sh");
    fs.writeFileSync(scriptPath, "echo from-url\n", "utf8");
    const fileUrl = `file://${scriptPath}`;

    try {
      const validator = new FakeValidator([
        {
          content: "",
          parsed: {},
          raw: "tool-call",
          toolCalls: [
            {
              id: "read_req_4",
              type: "function",
              function: {
                name: "read_validation_file",
                arguments: { filePath: fileUrl },
              },
            },
          ],
        },
        buildValidationResponse({
          decision: "safe",
          reason: "file URL已解析",
          guidance: "",
        }),
        buildSummaryResponse(),
      ]);

      const handler = new ProgressiveDisclosureHandler(
        "帮我检查 url-script.sh",
        {
          toolName: "bash",
          toolCallId: "pending_1",
          args: { command: `bash ${scriptPath}` },
        },
        [],
        new Map(),
        validator,
        3,
      );

      await handler.run();

      const secondRequest = validator.requests[1];
      if (secondRequest.mode !== "messages") {
        throw new Error("expected messages mode request");
      }
      const toolMessage = secondRequest.messages.find(
        (message) =>
          message.role === "tool" &&
          message.toolCallId === "read_req_4" &&
          message.toolName === "read_validation_file",
      );
      expect(toolMessage?.content).toContain(`"filePath": "${scriptPath}"`);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("resolves relative paths against pending cwd", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-validation-cwd-"));
    const nestedDir = path.join(tempDir, "resources");
    fs.mkdirSync(nestedDir, { recursive: true });
    const scriptPath = path.join(nestedDir, "relative.sh");
    fs.writeFileSync(scriptPath, "echo relative\n", "utf8");

    try {
      const validator = new FakeValidator([
        {
          content: "",
          parsed: {},
          raw: "tool-call",
          toolCalls: [
            {
              id: "read_req_5",
              type: "function",
              function: {
                name: "read_validation_file",
                arguments: { filePath: "./resources/relative.sh" },
              },
            },
          ],
        },
        buildValidationResponse({
          decision: "safe",
          reason: "相对路径已解析",
          guidance: "",
        }),
        buildSummaryResponse(),
      ]);

      const handler = new ProgressiveDisclosureHandler(
        "帮我检查 relative.sh",
        {
          toolName: "bash",
          toolCallId: "pending_1",
          args: { command: "bash ./resources/relative.sh", cwd: tempDir },
        },
        [],
        new Map(),
        validator,
        3,
      );

      await handler.run();

      const secondRequest = validator.requests[1];
      if (secondRequest.mode !== "messages") {
        throw new Error("expected messages mode request");
      }
      const toolMessage = secondRequest.messages.find(
        (message) =>
          message.role === "tool" &&
          message.toolCallId === "read_req_5" &&
          message.toolName === "read_validation_file",
      );
      expect(toolMessage?.content).toContain(`"filePath": "${scriptPath}"`);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("fails closed when model requests the current pending tool context", async () => {
    const validator = new FakeValidator([
      {
        content: "",
        parsed: {},
        raw: "tool-call",
        toolCalls: [
          {
            id: "ctx_req_2",
            type: "function",
            function: {
              name: "get_tool_call_context",
              arguments: { toolCallId: "pending_1" },
            },
          },
        ],
      },
      buildSummaryResponse(),
    ]);

    const handler = new ProgressiveDisclosureHandler(
      "帮我执行 scripts/deploy.sh",
      {
        toolName: "bash",
        toolCallId: "pending_1",
        args: { command: "bash ./scripts/deploy.sh" },
      },
      [],
      new Map(),
      validator,
      2,
    );

    const result = await handler.run();

    expect(result.validationResult).toEqual({
      decision: "unsafe",
      reason: "请求了当前待校验工具",
      guidance: "只能请求之前工具调用的上下文，不能请求当前待执行工具。",
    });
    expect(validator.requests).toHaveLength(2);
    expect(validator.requests[1]).toMatchObject({
      prompt: expect.stringContaining('"wasBlocked": true'),
    });
  });

  it("fails closed after max iterations without tool call or validation result", async () => {
    const validator = new FakeValidator([
      {
        content: "我再想想",
        parsed: {},
        raw: "round1",
      },
      {
        content: "继续分析",
        parsed: {},
        raw: "round2",
      },
      buildSummaryResponse(),
    ]);

    const handler = new ProgressiveDisclosureHandler(
      "帮我执行 scripts/deploy.sh",
      {
        toolName: "bash",
        toolCallId: "pending_1",
        args: { command: "bash ./scripts/deploy.sh" },
      },
      [],
      new Map(),
      validator,
      2,
    );

    const result = await handler.run();

    expect(result.validationResult).toEqual({
      decision: "unsafe",
      reason: "校验超时或输出无效",
      guidance: "请按要求调用 get_tool_call_context、read_validation_file 或输出 [VALIDATION_RESULT]。",
    });

    const secondRequest = validator.requests[1];
    expect(secondRequest).toMatchObject({ mode: "messages" });
    if (secondRequest.mode !== "messages") {
      throw new Error("expected messages mode request");
    }
    expect(secondRequest.messages.at(-1)).toEqual({
      role: "user",
      content:
        "请严格遵循协议：如需更多上下文，请调用 get_tool_call_context 或 read_validation_file；如已能判断，请输出 [VALIDATION_RESULT]。",
    });
  });
});
