import { describe, expect, it } from "vitest";
import {
  DEFAULT_ALLOW_AFTER_MINUTES,
  DEFAULT_ALLOW_BEFORE_MINUTES,
  MAX_ALLOW_MINUTES,
  checkSrtWindow,
  parseAllowMinutes,
  resolveSrtAllowMinutes,
  srtWindow,
} from "../../app/lib/srt/window";

describe("parseAllowMinutes", () => {
  it("数値はそのまま使う", () => {
    expect(parseAllowMinutes("15", 99)).toBe(15);
    expect(parseAllowMinutes(" 0 ", 99)).toBe(0);
  });

  it("未設定・空文字は既定値", () => {
    expect(parseAllowMinutes(undefined, 15)).toBe(15);
    expect(parseAllowMinutes(null, 15)).toBe(15);
    expect(parseAllowMinutes("", 15)).toBe(15);
    expect(parseAllowMinutes("   ", 15)).toBe(15);
  });

  it("単位付きなど数値でない値は既定値（以前は NaN で全時間帯が通った）", () => {
    expect(parseAllowMinutes("15m", 15)).toBe(15);
    expect(parseAllowMinutes("15分", 15)).toBe(15);
    expect(parseAllowMinutes("abc", 15)).toBe(15);
    expect(Number.isNaN(parseAllowMinutes("15m", 15))).toBe(false);
  });

  it("負値と上限超えは既定値", () => {
    expect(parseAllowMinutes("-5", 15)).toBe(15);
    expect(parseAllowMinutes(String(MAX_ALLOW_MINUTES + 1), 15)).toBe(15);
    expect(parseAllowMinutes(String(MAX_ALLOW_MINUTES), 15)).toBe(MAX_ALLOW_MINUTES);
  });
});

describe("resolveSrtAllowMinutes", () => {
  it("未設定なら 5分前・15分後", () => {
    expect(resolveSrtAllowMinutes({})).toEqual({
      before: DEFAULT_ALLOW_BEFORE_MINUTES,
      after: DEFAULT_ALLOW_AFTER_MINUTES,
    });
  });

  it("旧名 OBS_BLOCK_MARGIN_MINUTES を終了後の猶予として使う", () => {
    expect(resolveSrtAllowMinutes({ OBS_BLOCK_MARGIN_MINUTES: "30" }).after).toBe(30);
  });

  it("SRT_ALLOW_AFTER_MINUTES が優先される", () => {
    expect(
      resolveSrtAllowMinutes({ SRT_ALLOW_AFTER_MINUTES: "10", OBS_BLOCK_MARGIN_MINUTES: "30" })
        .after
    ).toBe(10);
  });
});

describe("checkSrtWindow", () => {
  const start = "2026-12-12T07:15:00+00:00";
  const end = "2026-12-12T09:15:00+00:00";
  const allow = { before: 5, after: 15 };

  it("窓の内側は ok", () => {
    expect(checkSrtWindow(start, end, allow, Date.parse("2026-12-12T08:00:00Z"))).toBe("ok");
  });

  it("開始5分前から許可する", () => {
    expect(checkSrtWindow(start, end, allow, Date.parse("2026-12-12T07:10:00Z"))).toBe("ok");
    expect(checkSrtWindow(start, end, allow, Date.parse("2026-12-12T07:09:59Z"))).toBe("too_early");
  });

  it("終了15分後まで許可し、それ以降は expired", () => {
    expect(checkSrtWindow(start, end, allow, Date.parse("2026-12-12T09:30:00Z"))).toBe("ok");
    expect(checkSrtWindow(start, end, allow, Date.parse("2026-12-12T09:30:01Z"))).toBe("expired");
  });

  it("時刻が壊れているときは通さない（invalid_time）", () => {
    expect(checkSrtWindow("", end, allow, Date.now())).toBe("invalid_time");
    expect(checkSrtWindow(start, "not-a-date", allow, Date.now())).toBe("invalid_time");
  });

  it("窓の計算は分単位で広がる", () => {
    const w = srtWindow(start, end, allow);
    expect(w.start).toBe(Date.parse("2026-12-12T07:10:00Z"));
    expect(w.end).toBe(Date.parse("2026-12-12T09:30:00Z"));
  });
});
