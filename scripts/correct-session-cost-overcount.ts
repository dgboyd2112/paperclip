/**
 * One-time correction for BUILD-0281: runs that resumed a Claude conversation were booked at the whole
 * conversation's cost, and their tokens had the previous run's subtracted.
 *
 *   node cli/node_modules/tsx/dist/cli.mjs scripts/correct-session-cost-overcount.ts --database-url <url> [--apply]
 *
 * Dry run unless --apply is given. There is no default database.
 */
import { createDb } from "../packages/db/src/index.js";
import { chargeSessionCost, readReportedCostUsd } from "../server/src/services/session-cost.js";

const CORRECT_FROM = new Date("2026-10-15T00:00:00.000Z");

type Sql = ReturnType<typeof createDb>["$client"];

type Amounts = { costCents: number; inputTokens: number; cachedInputTokens: number; outputTokens: number };

type RunRow = {
  id: string;
  companyId: string;
  agentId: string;
  agentName: string;
  sessionId: string | null;
  usageJson: Record<string, unknown>;
  selected: boolean;
  events: Array<Amounts & { id: string; month: string }>;
};

type MonthLine = { agentId: string; agentName: string; month: string; bookedCents: number; correctedCents: number };

type CorrectionReport = {
  lines: MonthLine[];
  skipped: Array<{ runId: string; agentName: string; events: number }>;
  restarted: Array<{ runId: string; agentName: string }>;
  ledgerRowsChanged: number;
  runRowsChanged: number;
};

function tokenCount(usageJson: Record<string, unknown>, rawKey: string, key: string) {
  const value = Number(usageJson[rawKey] ?? usageJson[key] ?? 0);
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

async function correctSessionCostOvercount(sql: Sql, opts: { apply: boolean }): Promise<CorrectionReport> {
  const report = await sql.begin(async (transaction) => {
    // postgres.js's TransactionSql type loses its call signature; it is the same tagged template.
    const tx = transaction as unknown as Sql;
    const runs = await tx<RunRow[]>`
      select r.id, r.company_id as "companyId", r.agent_id as "agentId", a.name as "agentName",
        r.session_id_after as "sessionId", r.usage_json as "usageJson",
        (r.created_at >= ${CORRECT_FROM.toISOString()}::timestamptz and r.usage_json->>'provider' = 'anthropic') as selected,
        coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', e.id, 'month', to_char(e.occurred_at at time zone 'UTC', 'YYYY-MM'), 'costCents', e.cost_cents,
            'inputTokens', e.input_tokens, 'cachedInputTokens', e.cached_input_tokens, 'outputTokens', e.output_tokens))
          from cost_events e where e.heartbeat_run_id = r.id
        ), '[]'::jsonb) as events
      from heartbeat_runs r
      join agents a on a.id = r.agent_id
      where a.adapter_type = 'claude_local' and r.usage_json is not null
      order by r.created_at, r.id`;

    const result: CorrectionReport = {
      lines: [],
      skipped: [],
      restarted: [],
      ledgerRowsChanged: 0,
      runRowsChanged: 0,
    };
    const lines = new Map<string, MonthLine>();
    const highestTotal = new Map<string, number>();
    const removedByAgent = new Map<string, Amounts & { companyId: string }>();

    for (const run of runs) {
      const usage = run.usageJson;
      const totalUsd = readReportedCostUsd(usage);
      const conversation = `${run.agentId}:${run.sessionId}`;
      const baselineUsd = run.sessionId ? (highestTotal.get(conversation) ?? 0) : 0;
      if (run.sessionId) highestTotal.set(conversation, Math.max(baselineUsd, totalUsd));
      if (!run.selected) continue;

      const { costUsd, counterRestarted } = chargeSessionCost(totalUsd, baselineUsd);
      const corrected: Amounts = {
        costCents: Math.round(costUsd * 100),
        inputTokens: tokenCount(usage, "rawInputTokens", "inputTokens"),
        cachedInputTokens: tokenCount(usage, "rawCachedInputTokens", "cachedInputTokens"),
        outputTokens: tokenCount(usage, "rawOutputTokens", "outputTokens"),
      };
      const bookedUsd = typeof usage.costUsd === "number" ? usage.costUsd : 0;
      if (run.events.length > 1 || (run.events.length === 0 && bookedUsd > 0)) {
        result.skipped.push({ runId: run.id, agentName: run.agentName, events: run.events.length });
        continue;
      }
      if (counterRestarted) result.restarted.push({ runId: run.id, agentName: run.agentName });

      const [event] = run.events;
      if (event) {
        const lineKey = `${run.agentId}:${event.month}`;
        const line = lines.get(lineKey)
          ?? { agentId: run.agentId, agentName: run.agentName, month: event.month, bookedCents: 0, correctedCents: 0 };
        line.bookedCents += event.costCents;
        line.correctedCents += corrected.costCents;
        lines.set(lineKey, line);

        const removed: Amounts = {
          costCents: event.costCents - corrected.costCents,
          inputTokens: event.inputTokens - corrected.inputTokens,
          cachedInputTokens: event.cachedInputTokens - corrected.cachedInputTokens,
          outputTokens: event.outputTokens - corrected.outputTokens,
        };
        if (Object.values(removed).some((value) => value !== 0)) {
          result.ledgerRowsChanged += 1;
          const sum = removedByAgent.get(run.agentId)
            ?? { companyId: run.companyId, costCents: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
          sum.costCents += removed.costCents;
          sum.inputTokens += removed.inputTokens;
          sum.cachedInputTokens += removed.cachedInputTokens;
          sum.outputTokens += removed.outputTokens;
          removedByAgent.set(run.agentId, sum);
          if (opts.apply) {
            await tx`
              update cost_events set cost_cents = ${corrected.costCents}, input_tokens = ${corrected.inputTokens},
                cached_input_tokens = ${corrected.cachedInputTokens}, output_tokens = ${corrected.outputTokens}
              where id = ${event.id}`;
          }
        }
      }

      const { usageSource, ...kept } = usage;
      const nextUsage: Record<string, unknown> = {
        ...kept,
        inputTokens: corrected.inputTokens,
        cachedInputTokens: corrected.cachedInputTokens,
        outputTokens: corrected.outputTokens,
        costUsd,
        rawCostUsd: totalUsd,
      };
      const changed = usageSource !== undefined
        || Object.keys(nextUsage).some((key) => nextUsage[key] !== usage[key]);
      if (changed) {
        result.runRowsChanged += 1;
        if (opts.apply) {
          await tx`
            update heartbeat_runs set usage_json = ${JSON.stringify(nextUsage)}::text::jsonb where id = ${run.id}`;
        }
      }
    }

    if (opts.apply) {
      for (const [agentId, removed] of removedByAgent) {
        await tx`
          update agent_runtime_state set
            total_cost_cents = total_cost_cents - ${removed.costCents}::bigint,
            total_input_tokens = total_input_tokens - ${removed.inputTokens}::bigint,
            total_cached_input_tokens = total_cached_input_tokens - ${removed.cachedInputTokens}::bigint,
            total_output_tokens = total_output_tokens - ${removed.outputTokens}::bigint
          where agent_id = ${agentId}`;
        // Current UTC month, as getMonthlySpendTotal in server/src/services/costs.ts computes it.
        await tx`
          update agents set spent_monthly_cents = (
            select coalesce(sum(cost_cents), 0) from cost_events
            where company_id = ${removed.companyId} and agent_id = ${agentId}
              and occurred_at >= date_trunc('month', now() at time zone 'UTC') at time zone 'UTC'
              and occurred_at < (date_trunc('month', now() at time zone 'UTC') + interval '1 month') at time zone 'UTC')
          where id = ${agentId}`;
      }
      for (const companyId of new Set([...removedByAgent.values()].map((removed) => removed.companyId))) {
        await tx`
          update companies set spent_monthly_cents = (
            select coalesce(sum(cost_cents), 0) from cost_events
            where company_id = ${companyId}
              and occurred_at >= date_trunc('month', now() at time zone 'UTC') at time zone 'UTC'
              and occurred_at < (date_trunc('month', now() at time zone 'UTC') + interval '1 month') at time zone 'UTC')
          where id = ${companyId}`;
      }
    }

    result.lines = [...lines.values()].sort(
      (left, right) => left.agentName.localeCompare(right.agentName)
        || left.agentId.localeCompare(right.agentId)
        || left.month.localeCompare(right.month),
    );
    return result;
  });
  return report as CorrectionReport;
}

function printReport(report: CorrectionReport, apply: boolean) {
  const usd = (cents: number) => (cents / 100).toFixed(2).padStart(10);
  const row = (name: string, month: string, booked: number, corrected: number) =>
    console.log(`${name.padEnd(28)} ${month.padEnd(8)}${usd(booked)}${usd(corrected)}${usd(corrected - booked)}`);

  console.log(`${"agent".padEnd(28)} ${"month".padEnd(8)}${"booked".padStart(10)}${"corrected".padStart(10)}${"diff".padStart(10)}`);
  for (const line of report.lines) row(line.agentName, line.month, line.bookedCents, line.correctedCents);
  row(
    "TOTAL",
    "",
    report.lines.reduce((sum, line) => sum + line.bookedCents, 0),
    report.lines.reduce((sum, line) => sum + line.correctedCents, 0),
  );
  for (const run of report.restarted) console.log(`counter restarted, whole total kept: run ${run.runId} (${run.agentName})`);
  for (const run of report.skipped) console.log(`SKIPPED: run ${run.runId} (${run.agentName}) has ${run.events} cost_events rows`);
  console.log(
    `${apply ? "Changed" : "Would change"} ${report.ledgerRowsChanged} cost_events rows and ${report.runRowsChanged} heartbeat_runs rows.`,
  );
}

async function main() {
  const flag = process.argv.indexOf("--database-url");
  const databaseUrl = flag >= 0 ? process.argv[flag + 1] : undefined;
  if (!databaseUrl || databaseUrl.startsWith("--")) throw new Error("--database-url <url> is required");
  const apply = process.argv.includes("--apply");

  const target = new URL(databaseUrl);
  console.log(`Database: host ${target.hostname}, port ${target.port || "5432"}, name ${target.pathname.slice(1)}`);
  console.log(apply ? "Mode: APPLY" : "Mode: dry run (nothing is written)");

  const sql = createDb(databaseUrl).$client;
  try {
    printReport(await correctSessionCostOvercount(sql, { apply }), apply);
  } finally {
    await sql.end();
  }
}

void main().catch((error) => {
  console.error(`Correction failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
