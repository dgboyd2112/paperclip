import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres cost correction tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

/** Runs the real script, as the landing does. */
async function runScript(...args: string[]) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["cli/node_modules/tsx/dist/cli.mjs", "scripts/correct-session-cost-overcount.ts", ...args],
    { cwd: repoRoot },
  );
  return stdout;
}

// The Dispatcher's real history: conversation total and raw cached tokens of each finished run.
const HISTORY: Array<[string, number, number]> = [
  ["2026-11-07", 4.6355, 8_556_059],
  ["2026-11-14", 10.687, 11_528_595],
  ["2026-11-21", 17.24, 11_435_745],
  ["2026-11-28", 23.8757, 9_383_993],
  ["2026-12-05", 31.0291, 7_971_923],
  ["2026-12-13", 38.9548, 8_305_191],
  ["2026-12-19", 46.5782, 6_108_959],
  ["2026-12-26", 54.0421, 3_981_165],
];

describeEmbeddedPostgres("correct-session-cost-overcount", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-correct-session-cost-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  }, 60_000);

  const correct = (...args: string[]) => runScript("--database-url", tempDb!.connectionString, ...args);

  async function createAgent(adapterType = "claude_local") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: `Agent ${agentId}`,
      role: "engineer",
      status: "idle",
      adapterType,
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(agentRuntimeState).values({ agentId, companyId, adapterType });
    return { companyId, agentId };
  }

  /** Stores a finished run the way the code before BUILD-0281 did. */
  async function insertOldRun(
    agent: { companyId: string; agentId: string },
    input: { at: Date; total: number; rawCached: number; bookedCached: number; provider?: string; ledgerRows?: number },
  ) {
    const id = randomUUID();
    const provider = input.provider ?? "anthropic";
    await db.insert(heartbeatRuns).values({
      id,
      ...agent,
      status: "succeeded",
      sessionIdAfter: "conversation-1",
      createdAt: input.at,
      usageJson: {
        inputTokens: 5,
        cachedInputTokens: input.bookedCached,
        outputTokens: 7,
        rawInputTokens: 5,
        rawCachedInputTokens: input.rawCached,
        rawOutputTokens: 7,
        ...(input.rawCached === input.bookedCached ? {} : { usageSource: "session_delta" }),
        provider,
        costUsd: input.total,
      },
      resultJson: { total_cost_usd: input.total },
    });
    const costCents = Math.round(input.total * 100);
    for (let row = 0; row < (input.ledgerRows ?? 1); row += 1) {
      await db.insert(costEvents).values({
        ...agent,
        heartbeatRunId: id,
        provider,
        model: "test-model",
        inputTokens: 5,
        cachedInputTokens: input.bookedCached,
        outputTokens: 7,
        costCents,
        occurredAt: input.at,
      });
      const [state] = await db.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, agent.agentId));
      await db.update(agentRuntimeState).set({
        totalCostCents: state.totalCostCents + costCents,
        totalInputTokens: state.totalInputTokens + 5,
        totalCachedInputTokens: state.totalCachedInputTokens + input.bookedCached,
        totalOutputTokens: state.totalOutputTokens + 7,
      }).where(eq(agentRuntimeState.agentId, agent.agentId));
    }
    return id;
  }

  async function snapshot(agentId: string) {
    const events = await db.select().from(costEvents).where(eq(costEvents.agentId, agentId));
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))
      .orderBy(heartbeatRuns.createdAt);
    const [state] = await db.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, agentId));
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const [company] = await db.select().from(companies).where(eq(companies.id, agent.companyId));
    return {
      cents: events.reduce((sum, event) => sum + event.costCents, 0),
      cached: events.reduce((sum, event) => sum + event.cachedInputTokens, 0),
      usage: runs.map((run) => run.usageJson as Record<string, unknown>),
      state,
      agentMonth: agent.spentMonthlyCents,
      companyMonth: company.spentMonthlyCents,
    };
  }

  it("corrects the eight-run history once, and only with apply", async () => {
    const agent = await createAgent();
    let previousRaw = 0;
    for (const [day, total, rawCached] of HISTORY) {
      const bookedCached = rawCached >= previousRaw ? rawCached - previousRaw : rawCached;
      await insertOldRun(agent, { at: new Date(`${day}T12:00:00Z`), total, rawCached, bookedCached });
      previousRaw = rawCached;
    }
    const before = await snapshot(agent.agentId);
    expect(before.cents).toBe(22705);

    const dryRun = await correct();
    expect(dryRun).toContain(`Database: host 127.0.0.1, port ${new URL(tempDb!.connectionString).port}, name paperclip`);
    expect(dryRun).toMatch(/2026-11 +56\.45 +23\.88 +-32\.57\n/);
    expect(dryRun).toMatch(/2026-12 +170\.60 +30\.16 +-140\.44\n/);
    // The first run was booked right, so its ledger row stays.
    expect(dryRun).toContain("Would change 7 cost_events rows and 8 heartbeat_runs rows.");
    expect(await snapshot(agent.agentId)).toEqual(before);

    expect(await correct("--apply")).toContain("Changed 7 cost_events rows and 8 heartbeat_runs rows.");

    const after = await snapshot(agent.agentId);
    const rawCachedTotal = HISTORY.reduce((sum, [, , rawCached]) => sum + rawCached, 0);
    expect(after.cents).toBe(5404);
    expect(after.cached).toBe(rawCachedTotal);
    expect(after.state).toMatchObject({
      totalCostCents: 5404,
      totalInputTokens: 40,
      totalCachedInputTokens: rawCachedTotal,
      totalOutputTokens: 56,
    });
    after.usage.forEach((usage, index) => {
      expect(usage.rawCostUsd).toBe(HISTORY[index][1]);
      expect(usage.costUsd).toBeCloseTo(HISTORY[index][1] - (HISTORY[index - 1]?.[1] ?? 0), 6);
      expect(usage.cachedInputTokens).toBe(HISTORY[index][2]);
      expect(usage).not.toHaveProperty("usageSource");
    });

    expect(await correct("--apply")).toContain("Changed 0 cost_events rows and 0 heartbeat_runs rows.");
    expect(await snapshot(agent.agentId)).toEqual(after);
  }, 30_000);

  it("uses runs before 2026-10-15 only as baselines and recomputes the current month", async () => {
    const agent = await createAgent();
    await insertOldRun(agent, { at: new Date("2026-10-14T12:00:00Z"), total: 3, rawCached: 10, bookedCached: 10 });
    await insertOldRun(agent, { at: new Date(), total: 5, rawCached: 20, bookedCached: 10 });

    await correct("--apply");

    const after = await snapshot(agent.agentId);
    expect(after.usage[0]).not.toHaveProperty("rawCostUsd");
    expect(after.usage[1]).toMatchObject({ costUsd: 2, rawCostUsd: 5 });
    expect(after.cents).toBe(500);
    expect(after.agentMonth).toBe(200);
    expect(after.companyMonth).toBe(200);
  }, 30_000);

  it("leaves other adapters, other providers and unclear ledger rows alone", async () => {
    const codex = await createAgent("codex_local");
    const formerCodex = await createAgent();
    const unclear = await createAgent();
    const rows = { rawCached: 20, bookedCached: 10 };
    const at = (day: number) => new Date(Date.UTC(2026, 10, day));
    await insertOldRun(codex, { at: at(1), total: 1, ...rows });
    await insertOldRun(codex, { at: at(2), total: 3, ...rows });
    await insertOldRun(formerCodex, { at: at(1), total: 1, ...rows, provider: "openai" });
    await insertOldRun(formerCodex, { at: at(2), total: 3, ...rows, provider: "openai" });
    const noRow = await insertOldRun(unclear, { at: at(1), total: 1, ...rows, ledgerRows: 0 });
    const twoRows = await insertOldRun(unclear, { at: at(2), total: 3, ...rows, ledgerRows: 2 });
    const before = await Promise.all([codex, formerCodex, unclear].map((agent) => snapshot(agent.agentId)));

    const report = await correct("--apply");

    expect(report).toMatch(new RegExp(`SKIPPED: run ${noRow} .* has 0 cost_events rows`));
    expect(report).toMatch(new RegExp(`SKIPPED: run ${twoRows} .* has 2 cost_events rows`));
    expect(await Promise.all([codex, formerCodex, unclear].map((agent) => snapshot(agent.agentId)))).toEqual(before);
  }, 30_000);

  it("refuses to run without a database url", async () => {
    await expect(runScript("--apply")).rejects.toThrow("--database-url <url> is required");
  }, 30_000);
});
