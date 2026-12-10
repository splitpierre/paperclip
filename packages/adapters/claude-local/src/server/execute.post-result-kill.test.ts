import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  UNMANAGED_BACKGROUND_TASK_LIVENESS_REASON,
  UNMANAGED_BACKGROUND_TASK_STOP_REASON,
} from "@paperclipai/adapter-utils/server-utils";

const { runAdapterExecutionTargetProcess } = vi.hoisted(() => ({
  runAdapterExecutionTargetProcess: vi.fn(),
}));

vi.mock("./acp.js", () => ({
  createClaudeAcpExecutor: () => vi.fn(),
  resolveClaudeExecutionEngineForRun: async () => ({ engine: "cli", explicit: true }),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => undefined),
    ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(async () => undefined),
    resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => "claude"),
    runAdapterExecutionTargetProcess,
  };
});

import { execute } from "./execute.js";

// Skill text an agent read during the run (BUD-1360 evidence). It contains the
// bare word "unauthorized", which the legacy login-prompt regex matched.
const SKILL_TEXT = "The server rejects unknown or unauthorized recipients.";

const CLEANUP_EVIDENCE = {
  kind: "terminal_result_cleanup" as const,
  stopped: true as const,
  stopReason: UNMANAGED_BACKGROUND_TASK_STOP_REASON,
  reason: UNMANAGED_BACKGROUND_TASK_LIVENESS_REASON,
  terminalResultSeen: true,
  signal: "SIGTERM" as const,
  forceKilled: false,
};

function buildProc(input: {
  resultEvent: Record<string, unknown>;
  exitCode: number | null;
  signal?: NodeJS.Signals | null;
  terminalResultCleanup?: typeof CLEANUP_EVIDENCE | null;
}) {
  return {
    exitCode: input.exitCode,
    signal: input.signal ?? null,
    timedOut: false,
    stdout: [
      JSON.stringify({ type: "system", subtype: "init", session_id: "claude-session-1", model: "claude-opus" }),
      JSON.stringify({
        type: "user",
        session_id: "claude-session-1",
        message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: SKILL_TEXT }] },
      }),
      JSON.stringify({ type: "result", session_id: "claude-session-1", ...input.resultEvent }),
    ].join("\n"),
    stderr: "",
    pid: 321,
    startedAt: new Date().toISOString(),
    terminalResultCleanup: input.terminalResultCleanup ?? null,
  };
}

function mockProc(result: ReturnType<typeof buildProc>) {
  runAdapterExecutionTargetProcess.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) =>
    args.includes("--version") ? { ...result, exitCode: 0, stdout: "2.1.284 (Claude Code)" } : result,
  );
}

function buildContext() {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Claude Coder",
      adapterType: "claude_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { engine: "cli" },
    context: {},
    onLog: vi.fn(async () => {}),
  };
}

const SUCCESS_RESULT = { subtype: "success", is_error: false, result: "Opened the PR and handed the issue back." };

describe("claude_local run stopped after a successful result (BUD-1361)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports a clean success, not claude_auth_required, when background-task cleanup SIGTERMs the CLI", async () => {
    mockProc(buildProc({ resultEvent: SUCCESS_RESULT, exitCode: 143, terminalResultCleanup: CLEANUP_EVIDENCE }));

    const result = await execute(buildContext() as never);

    expect(result.errorCode).toBeNull();
    expect(result.errorMessage).toBeNull();
    // The server's run-completion seam marks a run succeeded only for exit 0,
    // no signal and no error message; a succeeded run never enters the
    // provider auth-repair path (that path requires status "failed").
    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.summary).toBe(SUCCESS_RESULT.result);
    expect(result.resultJson).toMatchObject({
      unmanagedBackgroundTask: {
        stopReason: UNMANAGED_BACKGROUND_TASK_STOP_REASON,
        processExitCode: 143,
        processSignal: null,
      },
    });
  });

  it("does not classify the same success as claude_auth_required even without cleanup evidence", async () => {
    mockProc(buildProc({ resultEvent: SUCCESS_RESULT, exitCode: 143 }));

    const result = await execute(buildContext() as never);

    expect(result.errorCode).not.toBe("claude_auth_required");
    // Without the cleanup evidence the adapter cannot tell who sent the
    // signal, so it keeps the raw exit.
    expect(result.exitCode).toBe(143);
  });

  it("still reports claude_auth_required for the CLI's Not logged in result", async () => {
    mockProc(
      buildProc({
        resultEvent: { subtype: "success", is_error: true, result: "Not logged in · Please run /login" },
        exitCode: 1,
      }),
    );

    const result = await execute(buildContext() as never);

    expect(result.errorCode).toBe("claude_auth_required");
    expect(result.exitCode).toBe(1);
  });

  it("still reports claude_auth_required for a 401 authentication_error result", async () => {
    mockProc(
      buildProc({
        resultEvent: {
          subtype: "success",
          is_error: true,
          api_error_status: 401,
          result:
            'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"Invalid bearer token"}}',
        },
        exitCode: 1,
      }),
    );

    const result = await execute(buildContext() as never);

    expect(result.errorCode).toBe("claude_auth_required");
  });

  it("keeps a failed result stopped by cleanup as a failure", async () => {
    mockProc(
      buildProc({
        resultEvent: { subtype: "error_during_execution", is_error: true, result: "API Error: 500" },
        exitCode: 143,
        terminalResultCleanup: CLEANUP_EVIDENCE,
      }),
    );

    const result = await execute(buildContext() as never);

    expect(result.exitCode).toBe(143);
    expect(result.errorMessage).toContain("Claude run failed");
    expect(result.errorCode).not.toBe("claude_auth_required");
  });
});
