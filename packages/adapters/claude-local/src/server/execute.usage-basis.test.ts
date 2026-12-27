import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

vi.mock("@paperclipai/adapter-utils/server-utils", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>(
    "@paperclipai/adapter-utils/server-utils",
  );
  return {
    ...actual,
    ensureCommandResolvable: vi.fn(async () => undefined),
    resolveCommandForLogs: vi.fn(async () => "claude"),
    runChildProcess: vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: JSON.stringify({
        type: "result",
        session_id: "claude-session-1",
        result: "hello",
        total_cost_usd: 38.9548,
        usage: { input_tokens: 1, cache_read_input_tokens: 8_305_191, output_tokens: 22_805 },
      }),
      stderr: "",
      pid: 123,
      startedAt: new Date().toISOString(),
    })),
  };
});

import { execute } from "./execute.js";

it("labels Claude's cost as a conversation total and its tokens as per run", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-basis-"));
  try {
    const result = await execute({
      runId: "run-1",
      agent: { id: "agent-1", companyId: "company-1", name: "Claude", adapterType: "claude_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { command: "claude", cwd, env: { CLAUDE_CONFIG_DIR: cwd, PAPERCLIP_HOME: cwd } },
      context: {},
      onLog: async () => {},
    });

    expect(result).toMatchObject({
      costUsd: 38.9548,
      costBasis: "session_cumulative",
      usageBasis: "per_run",
      usage: { cachedInputTokens: 8_305_191, outputTokens: 22_805 },
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
