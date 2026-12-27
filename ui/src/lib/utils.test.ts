import { describe, expect, it } from "vitest";
import { visibleRunCostUsd } from "./utils";

describe("visibleRunCostUsd", () => {
  it("shows a booked cost of 0 instead of the whole conversation's total", () => {
    expect(visibleRunCostUsd({ costUsd: 0, rawCostUsd: 4.11 }, { total_cost_usd: 4.11 })).toBe(0);
  });

  it("shows the booked cost of a resumed run", () => {
    expect(visibleRunCostUsd({ costUsd: 6.05, rawCostUsd: 10.68 }, { total_cost_usd: 10.68 })).toBe(6.05);
  });

  it("falls back to the result when the run has no booked cost", () => {
    expect(visibleRunCostUsd({ inputTokens: 5 }, { total_cost_usd: 1.25 })).toBe(1.25);
    expect(visibleRunCostUsd(null, { total_cost_usd: 1.25 })).toBe(1.25);
    expect(visibleRunCostUsd(null, null)).toBe(0);
  });
});
