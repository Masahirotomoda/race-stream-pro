import { describe, expect, it } from "vitest";
import { isReservationEnded } from "../../app/lib/reservations/ended";

const NOW = new Date("2026-12-12T05:00:00Z");

describe("isReservationEnded", () => {
  it("treats a reservation whose end is in the past as ended", () => {
    expect(
      isReservationEnded({ end_at: "2026-12-12T04:59:00Z", status: "confirmed" }, NOW)
    ).toBe(true);
  });

  it("treats a reservation still running as not ended", () => {
    expect(
      isReservationEnded({ end_at: "2026-12-12T06:00:00Z", status: "confirmed" }, NOW)
    ).toBe(false);
  });

  it("treats a cancelled reservation as ended even before its end time", () => {
    expect(
      isReservationEnded({ end_at: "2026-12-13T00:00:00Z", status: "cancelled" }, NOW)
    ).toBe(true);
  });

  it("does not mark a reservation without an end time as ended", () => {
    expect(isReservationEnded({ end_at: null, status: "pending" }, NOW)).toBe(false);
    expect(isReservationEnded({ end_at: "", status: "confirmed" }, NOW)).toBe(false);
  });

  it("ignores an unparsable end time", () => {
    expect(isReservationEnded({ end_at: "not-a-date", status: "confirmed" }, NOW)).toBe(false);
  });
});
