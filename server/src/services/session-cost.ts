/**
 * The cost rule for adapters that report `costBasis: "session_cumulative"`: the reported cost is the
 * running total of the whole conversation, so a run is charged only what it added.
 * Used by the live run path and by scripts/correct-session-cost-overcount.ts.
 */

/** The total a run reported. Rows written before `rawCostUsd` existed hold it in `costUsd`. */
export function readReportedCostUsd(usageJson: Record<string, unknown> | null | undefined): number {
  const value = usageJson?.rawCostUsd ?? usageJson?.costUsd;
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

/**
 * `baselineUsd` is the highest total reported by an earlier run of the same conversation. It is not the
 * latest one, because a run can report 0.
 */
export function chargeSessionCost(totalUsd: number, baselineUsd: number) {
  const counterRestarted = totalUsd > 0 && totalUsd < baselineUsd;
  return {
    costUsd: counterRestarted ? totalUsd : Math.max(0, totalUsd - baselineUsd),
    counterRestarted,
  };
}
