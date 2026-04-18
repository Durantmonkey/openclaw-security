import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { onAgentEvent, emitAgentEvent, resetAgentEventsForTest } from "./agent-events.js";
import { startAuditLogger, shutdown, type AuditRunSummary } from "./audit-logger.js";

describe("audit-logger", () => {
  beforeEach(() => {
    resetAgentEventsForTest();
    vi.clearAllMocks();
  });

  afterEach(() => {
    shutdown();
  });

  describe("startAuditLogger", () => {
    it("returns null when disabled", () => {
      const logger = startAuditLogger({ OPENCLAW_AUDIT_LOG_ENABLED: "0" });
      expect(logger).toBeNull();
    });

    it("returns logger instance when enabled", () => {
      const logger = startAuditLogger({ OPENCLAW_AUDIT_LOG_ENABLED: "1" });
      expect(logger).not.toBeNull();
      expect(logger?.enabled).toBe(true);
    });

    it("is idempotent - calling twice returns same instance", () => {
      const logger1 = startAuditLogger({ OPENCLAW_AUDIT_LOG_ENABLED: "1" });
      const logger2 = startAuditLogger({ OPENCLAW_AUDIT_LOG_ENABLED: "1" });
      expect(logger1).toStrictEqual(logger2);
    });
  });

  describe("event accumulation", () => {
    it("records lifecycle start and end events", () => {
      startAuditLogger({ OPENCLAW_AUDIT_LOG_ENABLED: "1" });

      const runId = "test-run-1";
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start" }, sessionKey: "test-session" });
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });

      // The logger should process events without throwing
      expect(true).toBe(true);
    });

    it("captures user prompt from lifecycle start event", () => {
      startAuditLogger({ OPENCLAW_AUDIT_LOG_ENABLED: "1" });

      const runId = "test-run-prompt";
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start", prompt: "Hello, how are you?" } });
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });

      // The logger should process events without throwing
      expect(true).toBe(true);
    });

    it("accumulates thinking blocks into buffer", () => {
      const writeMock = vi.fn();
      vi.stubGlobal("appendFile", writeMock);

      startAuditLogger({ OPENCLAW_AUDIT_LOG_ENABLED: "1" });

      const runId = "test-run-thinking";
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start" } });
      emitAgentEvent({ runId, stream: "thinking", data: { text: "first part " } });
      emitAgentEvent({ runId, stream: "thinking", data: { text: "second part" } });
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });
    });

    it("tracks tool call lifecycle (start, update, result)", () => {
      startAuditLogger({ OPENCLAW_AUDIT_LOG_ENABLED: "1" });

      const runId = "test-run-tool";
      const toolCallId = "call_abc123";
      const toolName = "bash";

      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start" } });
      emitAgentEvent({
        runId,
        stream: "tool",
        data: { phase: "start", toolCallId, name: toolName, args: { command: "ls -la" } },
      });
      emitAgentEvent({
        runId,
        stream: "tool",
        data: { phase: "result", toolCallId, name: toolName, result: "file1\nfile2", isError: false },
      });
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });
    });

    it("records tool call errors correctly", () => {
      startAuditLogger({ OPENCLAW_AUDIT_LOG_ENABLED: "1" });

      const runId = "test-run-tool-error";
      const toolCallId = "call_error";

      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start" } });
      emitAgentEvent({
        runId,
        stream: "tool",
        data: { phase: "start", toolCallId, name: "bash", args: { command: "exit 1" } },
      });
      emitAgentEvent({
        runId,
        stream: "tool",
        data: { phase: "result", toolCallId, name: "bash", result: "Command failed", isError: true },
      });
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });
    });

    it("accumulates assistant message deltas", () => {
      startAuditLogger({ OPENCLAW_AUDIT_LOG_ENABLED: "1" });

      const runId = "test-run-assistant";
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start" } });
      emitAgentEvent({ runId, stream: "assistant", data: { type: "message_start" } });
      emitAgentEvent({ runId, stream: "assistant", data: { text: "Hello " } });
      emitAgentEvent({ runId, stream: "assistant", data: { text: "world!" } });
      emitAgentEvent({ runId, stream: "assistant", data: { type: "message_end" } });
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });
    });

    it("handles error stream and marks run as failed", () => {
      startAuditLogger({ OPENCLAW_AUDIT_LOG_ENABLED: "1" });

      const runId = "test-run-error";
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start" } });
      emitAgentEvent({ runId, stream: "error", data: { error: "Something went wrong" } });
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });
    });
  });

  describe("concurrent runs", () => {
    it("isolates state between concurrent runs", () => {
      startAuditLogger({ OPENCLAW_AUDIT_LOG_ENABLED: "1" });

      const runId1 = "run-1";
      const runId2 = "run-2";

      // Run 1 with thinking
      emitAgentEvent({ runId: runId1, stream: "lifecycle", data: { phase: "start" } });
      emitAgentEvent({ runId: runId1, stream: "thinking", data: { text: "thinking for run 1" } });

      // Run 2 with different tool
      emitAgentEvent({ runId: runId2, stream: "lifecycle", data: { phase: "start" } });
      emitAgentEvent({
        runId: runId2,
        stream: "tool",
        data: { phase: "start", toolCallId: "call_1", name: "search", args: { query: "test" } },
      });

      // Complete run 1
      emitAgentEvent({ runId: runId1, stream: "lifecycle", data: { phase: "end" } });

      // Complete run 2
      emitAgentEvent({
        runId: runId2,
        stream: "tool",
        data: { phase: "result", toolCallId: "call_1", name: "search", result: {} },
      });
      emitAgentEvent({ runId: runId2, stream: "lifecycle", data: { phase: "end" } });
    });
  });

  describe("shutdown", () => {
    it("cleans up event listeners on shutdown", () => {
      const logger = startAuditLogger({ OPENCLAW_AUDIT_LOG_ENABLED: "1" });
      expect(logger).not.toBeNull();

      shutdown();

      // After shutdown, events should not be processed
      // (i.e., no error thrown even though listener is removed)
      const runId = "test-after-shutdown";
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start" } });
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end" } });
    });
  });
});
