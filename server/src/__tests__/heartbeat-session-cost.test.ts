import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentRuntimeState,
  companies,
  costEvents,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { logger } from "../middleware/logger.js";
import { heartbeatService } from "../services/heartbeat.ts";

const mockAdapterExecute = vi.hoisted(() => vi.fn());

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres session cost tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const CLAUDE_BASIS = { usageBasis: "per_run", costBasis: "session_cumulative" } as const;

type FakeRun = {
  costUsd?: number | null;
  cachedInputTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  fail?: boolean;
  clearSession?: boolean;
};

describeEmbeddedPostgres("cost and tokens of a resumed conversation", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-session-cost-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 60_000);

  beforeEach(() => {
    mockAdapterExecute.mockReset();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  }, 60_000);

  async function createAgent(input: { adapterType?: string; sessionCompaction?: Record<string, unknown> } = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Dispatcher",
      role: "engineer",
      status: "active",
      adapterType: input.adapterType ?? "claude_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
          ...(input.sessionCompaction ? { sessionCompaction: input.sessionCompaction } : {}),
        },
      },
      permissions: {},
    });
    return agentId;
  }

  /** Sends one adapter result through the real run path and returns what was stored for it. */
  async function runOnce(agentId: string, fake: FakeRun, basis: Record<string, unknown> = CLAUDE_BASIS) {
    const before = await readRuntimeState(agentId);
    mockAdapterExecute.mockImplementationOnce(async () => ({
      exitCode: fake.fail ? 1 : 0,
      signal: null,
      timedOut: false,
      errorMessage: fake.fail ? "Claude exited with code 1" : null,
      sessionId: "conversation-1",
      sessionParams: { sessionId: "conversation-1" },
      sessionDisplayId: "conversation-1",
      provider: "anthropic",
      model: "test-model",
      billingType: "subscription",
      usage: {
        inputTokens: fake.inputTokens ?? 10,
        cachedInputTokens: fake.cachedInputTokens ?? 0,
        outputTokens: fake.outputTokens ?? 10,
      },
      ...("costUsd" in fake ? { costUsd: fake.costUsd } : {}),
      ...(fake.clearSession ? { clearSession: true } : {}),
      ...basis,
    }));
    const wake = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      contextSnapshot: { taskKey: "saturday-briefing" },
    });
    expect(wake).not.toBeNull();
    // The agent leaves "running" only after the ledger and task session are written.
    await vi.waitFor(async () => {
      const [agent] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, agentId));
      const state = await readRuntimeState(agentId);
      expect(state?.lastRunId).toBe(wake!.id);
      expect(agent.status).not.toBe("running");
    }, { timeout: 15_000, interval: 25 });

    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, wake!.id));
    const events = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, wake!.id));
    const after = await readRuntimeState(agentId);
    return {
      status: run.status,
      usageJson: run.usageJson as Record<string, unknown>,
      events,
      runtimeCostIncrease: (after?.totalCostCents ?? 0) - (before?.totalCostCents ?? 0),
    };
  }

  async function readRuntimeState(agentId: string) {
    const [state] = await db.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, agentId));
    return state ?? null;
  }

  async function bookedCents(agentId: string) {
    const rows = await db.select().from(costEvents).where(eq(costEvents.agentId, agentId));
    return rows.reduce((sum, row) => sum + row.costCents, 0);
  }

  it("books the eight real totals of one resumed conversation as 5404 cents, not 22705", async () => {
    const agentId = await createAgent();
    const totals = [4.6355, 10.687, 17.24, 23.8757, 31.0291, 38.9548, 46.5782, 54.0421];

    const runs = [];
    for (const total of totals) runs.push(await runOnce(agentId, { costUsd: total }));

    expect(runs.map((run) => run.usageJson.sessionReused)).toEqual(totals.map((_, index) => index > 0));
    expect(Math.abs((await bookedCents(agentId)) - 5404)).toBeLessThanOrEqual(4);
    // One figure everywhere: run record, ledger row and running total agree to the cent.
    for (const [index, run] of runs.entries()) {
      expect(run.events).toHaveLength(1);
      expect(Math.round(Number(run.usageJson.costUsd) * 100)).toBe(run.events[0].costCents);
      expect(run.runtimeCostIncrease).toBe(run.events[0].costCents);
      expect(run.usageJson.rawCostUsd).toBe(totals[index]);
    }
  }, 60_000);

  it("does not book the whole conversation again after a failed $0 run", async () => {
    const agentId = await createAgent();
    await runOnce(agentId, { costUsd: 4 });
    const failed = await runOnce(agentId, { costUsd: 0, fail: true });
    const resumed = await runOnce(agentId, { costUsd: 5.5 });

    expect(failed.status).toBe("failed");
    expect(failed.usageJson).toMatchObject({ costUsd: 0, rawCostUsd: 0 });
    expect(resumed.usageJson).toMatchObject({ costUsd: 1.5, rawCostUsd: 5.5 });
    expect(await bookedCents(agentId)).toBe(550);
  }, 30_000);

  it("books only the new cost of a resumed run that clears its session", async () => {
    // claude_local returns clearSession when a run stops at the max-turns limit.
    const agentId = await createAgent();
    await runOnce(agentId, { costUsd: 40 });
    const maxTurns = await runOnce(agentId, { costUsd: 42, clearSession: true });

    expect(await bookedCents(agentId)).toBe(4200);
    expect(maxTurns.usageJson).toMatchObject({ costUsd: 2, rawCostUsd: 42 });
  }, 30_000);

  it("books $0 when the total did not change", async () => {
    const agentId = await createAgent();
    await runOnce(agentId, { costUsd: 4.11 });
    const unchanged = await runOnce(agentId, { costUsd: 4.11 });

    expect(unchanged.usageJson).toMatchObject({ costUsd: 0, rawCostUsd: 4.11 });
    expect(await bookedCents(agentId)).toBe(411);
  }, 30_000);

  it("books the whole total of a conversation's first run", async () => {
    const agentId = await createAgent();
    const first = await runOnce(agentId, { costUsd: 4.6355 });

    expect(first.usageJson).toMatchObject({ costUsd: 4.6355, rawCostUsd: 4.6355 });
    expect(await bookedCents(agentId)).toBe(464);
  }, 30_000);

  it("books the whole total and warns when the counter restarted", async () => {
    const warn = vi.spyOn(logger, "warn");
    const agentId = await createAgent();
    await runOnce(agentId, { costUsd: 9 });
    const restarted = await runOnce(agentId, { costUsd: 2 });

    expect(restarted.usageJson).toMatchObject({ costUsd: 2, rawCostUsd: 2 });
    expect(await bookedCents(agentId)).toBe(1100);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ totalUsd: 2, baselineUsd: 9 }),
      expect.stringContaining("restarted"),
    );
    warn.mockRestore();
  }, 30_000);

  it("books $0 when the run reports no cost", async () => {
    const agentId = await createAgent();
    await runOnce(agentId, { costUsd: 4 });
    const missing = await runOnce(agentId, {});

    expect(missing.events.map((event) => event.costCents)).toEqual([0]);
    expect(missing.runtimeCostIncrease).toBe(0);
    expect((await runOnce(agentId, { costUsd: 5 })).usageJson.costUsd).toBe(1);
  }, 30_000);

  it("uses the booked cost of runs written before rawCostUsd existed as the baseline", async () => {
    const agentId = await createAgent();
    await runOnce(agentId, { costUsd: 4 });
    await db.update(heartbeatRuns).set({ usageJson: { costUsd: 4 } }).where(eq(heartbeatRuns.agentId, agentId));

    expect((await runOnce(agentId, { costUsd: 5.5 })).usageJson.costUsd).toBe(1.5);
  }, 30_000);

  it("records per-run tokens as reported", async () => {
    const agentId = await createAgent();
    await runOnce(agentId, { costUsd: 31.0291, cachedInputTokens: 7_971_923, outputTokens: 21_459 });
    const second = await runOnce(agentId, { costUsd: 38.9548, cachedInputTokens: 8_305_191, outputTokens: 22_805 });

    expect(second.usageJson).toMatchObject({
      cachedInputTokens: 8_305_191,
      rawCachedInputTokens: 8_305_191,
      outputTokens: 22_805,
      rawOutputTokens: 22_805,
    });
    expect(second.usageJson).not.toHaveProperty("usageSource");
    expect(second.events[0]).toMatchObject({ cachedInputTokens: 8_305_191, outputTokens: 22_805 });
  }, 30_000);

  it("keeps cost and tokens as before for an adapter that sets neither basis", async () => {
    const agentId = await createAgent({ adapterType: "codex_local" });
    await runOnce(agentId, { costUsd: 1, inputTokens: 100, cachedInputTokens: 1_000, outputTokens: 50 }, {});
    const second = await runOnce(
      agentId,
      { costUsd: 3, inputTokens: 250, cachedInputTokens: 1_600, outputTokens: 70 },
      {},
    );

    expect(second.usageJson).toMatchObject({
      costUsd: 3,
      inputTokens: 150,
      cachedInputTokens: 600,
      outputTokens: 20,
      usageSource: "session_delta",
    });
    expect(second.usageJson).not.toHaveProperty("rawCostUsd");
    expect(second.events[0]).toMatchObject({
      costCents: 300,
      inputTokens: 150,
      cachedInputTokens: 600,
      outputTokens: 20,
    });
    expect(second.runtimeCostIncrease).toBe(300);
  }, 30_000);

  it("still starts a fresh conversation at maxRawInputTokens: 1", async () => {
    const agentId = await createAgent({
      sessionCompaction: { enabled: true, maxSessionRuns: 0, maxRawInputTokens: 1, maxSessionAgeHours: 0 },
    });
    await runOnce(agentId, { costUsd: 4, inputTokens: 1 });
    const second = await runOnce(agentId, { costUsd: 5, inputTokens: 1 });

    expect(second.usageJson).toMatchObject({ freshSession: true, sessionRotated: true });
    expect(mockAdapterExecute.mock.calls[1][0].runtime).toMatchObject({ sessionId: null, sessionDisplayId: null });
  }, 30_000);
});
