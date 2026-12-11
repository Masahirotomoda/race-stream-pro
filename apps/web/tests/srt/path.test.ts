import { describe, expect, it } from "vitest";
import {
  buildSrtPath,
  isKnownSrtPath,
  normalizeStreamPath,
  parseLegacySrtPath,
  parseSrtPath,
  planSrtAuthLookup,
  shortReservationId,
} from "../../app/lib/srt/path";

const RESERVATION_ID = "8f3a2b1c-aaaa-bbbb-cccc-1234567890ab";

describe("buildSrtPath", () => {
  it("uses cam{n}-{first 8 chars of the reservation id}", () => {
    expect(buildSrtPath(1, RESERVATION_ID)).toBe("cam1-8f3a2b1c");
    expect(buildSrtPath(12, RESERVATION_ID)).toBe("cam12-8f3a2b1c");
  });

  it("works with an id that has no hyphens (first 8 chars unchanged)", () => {
    expect(buildSrtPath(2, "8f3a2b1caaaabbbbcccc1234567890ab")).toBe("cam2-8f3a2b1c");
  });

  it("rejects camera numbers outside 1..999", () => {
    expect(() => buildSrtPath(0, RESERVATION_ID)).toThrow();
    expect(() => buildSrtPath(1000, RESERVATION_ID)).toThrow();
    expect(() => buildSrtPath(1.5, RESERVATION_ID)).toThrow();
  });

  it("rejects ids that cannot produce 8 hex chars", () => {
    expect(() => buildSrtPath(1, "short")).toThrow();
    expect(() => buildSrtPath(1, "ZZZZZZZZ-0000")).toThrow();
  });
});

describe("parseSrtPath", () => {
  it("parses the new format", () => {
    expect(parseSrtPath("cam3-8f3a2b1c")).toEqual({ cameraNo: 3, shortId: "8f3a2b1c" });
  });

  it("returns null for legacy or garbage values", () => {
    expect(parseSrtPath(`resv_${RESERVATION_ID}_1`)).toBeNull();
    expect(parseSrtPath("cam1-8f3a2b1")).toBeNull();
    expect(parseSrtPath("cam0-8f3a2b1c")).toBeNull();
    expect(parseSrtPath("")).toBeNull();
  });
});

describe("parseLegacySrtPath", () => {
  it("parses the old worker format with a dashed uuid", () => {
    expect(parseLegacySrtPath(`resv_${RESERVATION_ID}_2`)).toEqual({
      reservationId: RESERVATION_ID,
      cameraNo: 2,
    });
  });

  it("normalises a 32-char id to a uuid", () => {
    expect(parseLegacySrtPath("resv_8f3a2b1caaaabbbbcccc1234567890ab_1")).toEqual({
      reservationId: RESERVATION_ID,
      cameraNo: 1,
    });
  });

  it("returns null for the new format and garbage", () => {
    expect(parseLegacySrtPath("cam1-8f3a2b1c")).toBeNull();
    expect(parseLegacySrtPath("resv_abc_1")).toBeNull();
    expect(parseLegacySrtPath("resv_8f3a2b1c-aaaa-bbbb-cccc-1234567890ab_0")).toBeNull();
  });
});

describe("isKnownSrtPath", () => {
  it("accepts both formats", () => {
    expect(isKnownSrtPath("cam1-8f3a2b1c")).toBe(true);
    expect(isKnownSrtPath(`resv_${RESERVATION_ID}_1`)).toBe(true);
    expect(isKnownSrtPath("something-else")).toBe(false);
  });
});

describe("planSrtAuthLookup", () => {
  it("looks up the index only for the new format", () => {
    expect(planSrtAuthLookup("cam2-8f3a2b1c")).toEqual({
      path: "cam2-8f3a2b1c",
      tryIndex: true,
      legacyReservationId: null,
    });
  });

  it("tries the index first and keeps the legacy reservation id as a fallback", () => {
    expect(planSrtAuthLookup(` resv_${RESERVATION_ID}_4 `)).toEqual({
      path: `resv_${RESERVATION_ID}_4`,
      tryIndex: true,
      legacyReservationId: RESERVATION_ID,
    });
  });

  it("marks unknown values so the caller can reject without a DB call", () => {
    expect(planSrtAuthLookup("nonsense")).toEqual({
      path: "nonsense",
      tryIndex: false,
      legacyReservationId: null,
    });
    expect(planSrtAuthLookup("  ")).toEqual({
      path: "",
      tryIndex: false,
      legacyReservationId: null,
    });
  });
});

describe("normalizeStreamPath", () => {
  it("strips the publish/read prefix from a MediaMTX stream id", () => {
    expect(normalizeStreamPath("publish:cam1-8f3a2b1c:rsp:secret")).toBe("cam1-8f3a2b1c");
    expect(normalizeStreamPath("read:cam2-8f3a2b1c:rsp:secret")).toBe("cam2-8f3a2b1c");
  });

  it("keeps plain paths untouched", () => {
    expect(normalizeStreamPath("cam1-8f3a2b1c")).toBe("cam1-8f3a2b1c");
    expect(normalizeStreamPath("")).toBe("");
  });
});

describe("shortReservationId", () => {
  it("keeps the first 8 characters and lowercases them", () => {
    expect(shortReservationId("8F3A2B1C-aaaa")).toBe("8f3a2b1c");
  });
});
