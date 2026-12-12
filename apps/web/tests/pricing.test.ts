import { describe, expect, it } from "vitest";
import {
  billableBlocks,
  blocksForMinutes,
  calcPrice,
  calcPriceForMinutes,
  unitPrice,
} from "../app/lib/pricing";

const PLAN = { price_per_15m: 500 };

describe("billable blocks", () => {
  it("counts 15-minute blocks and rounds partial blocks up", () => {
    expect(blocksForMinutes(15)).toBe(1);
    expect(blocksForMinutes(30)).toBe(2);
    expect(blocksForMinutes(60)).toBe(4);
    expect(blocksForMinutes(16)).toBe(2);
    expect(blocksForMinutes(1)).toBe(1);
    expect(blocksForMinutes(0)).toBe(0);
    expect(blocksForMinutes(-15)).toBe(0);
    expect(blocksForMinutes(Number.NaN)).toBe(0);
  });

  it("measures a period and rounds up to the next block", () => {
    const start = "2026-01-10T00:00:00.000Z";
    expect(billableBlocks(start, "2026-01-10T01:00:00.000Z")).toBe(4);
    expect(billableBlocks(start, "2026-01-10T01:10:00.000Z")).toBe(5);
    expect(billableBlocks(start, "2026-01-10T00:10:00.000Z")).toBe(1);
  });

  it("returns 0 for an invalid or reversed period", () => {
    const start = "2026-01-10T01:00:00.000Z";
    expect(billableBlocks(start, start)).toBe(0);
    expect(billableBlocks(start, "2026-01-10T00:00:00.000Z")).toBe(0);
    expect(billableBlocks("not-a-date", start)).toBe(0);
    expect(billableBlocks(null, start)).toBe(0);
  });
});

describe("calcPrice", () => {
  it("multiplies the 15-minute unit price by the block count", () => {
    expect(
      calcPrice(PLAN, "2026-01-10T00:00:00+09:00", "2026-01-10T02:00:00+09:00")
    ).toBe(4000);
  });

  it("charges at least one block for a short booking", () => {
    expect(
      calcPrice(PLAN, "2026-01-10T00:00:00+09:00", "2026-01-10T00:05:00+09:00")
    ).toBe(500);
  });

  it("returns 0 when the plan or the period is invalid", () => {
    expect(calcPrice(null, "2026-01-10T00:00:00Z", "2026-01-10T01:00:00Z")).toBe(0);
    expect(calcPrice({ price_per_15m: 0 }, "2026-01-10T00:00:00Z", "2026-01-10T01:00:00Z")).toBe(0);
    expect(calcPrice(PLAN, "2026-01-10T00:00:00Z", "2026-01-10T00:00:00Z")).toBe(0);
  });

  it("gives the same result as the duration-based helper for whole minutes", () => {
    // 新規画面（分数指定）と編集画面（期間指定）で金額が食い違わないこと
    for (const minutes of [15, 30, 45, 60, 75, 90, 120, 150, 180, 240]) {
      const start = new Date("2026-01-10T00:00:00Z");
      const end = new Date(start.getTime() + minutes * 60 * 1000);
      expect(calcPrice(PLAN, start, end)).toBe(calcPriceForMinutes(PLAN, minutes));
    }
  });

  it("never returns a fractional yen amount", () => {
    const price = calcPrice({ price_per_15m: 333 }, "2026-01-10T00:00:00Z", "2026-01-10T00:20:00Z");
    expect(Number.isInteger(price)).toBe(true);
    expect(price).toBe(666);
  });
});

describe("unitPrice", () => {
  it("accepts a positive finite price only", () => {
    expect(unitPrice({ price_per_15m: 500 })).toBe(500);
    expect(unitPrice({ price_per_15m: 0 })).toBeNull();
    expect(unitPrice({ price_per_15m: -1 })).toBeNull();
    expect(unitPrice({ price_per_15m: null })).toBeNull();
    expect(unitPrice(undefined)).toBeNull();
  });
});
