import { describe, expect, it } from "vitest";
import {
  resolveSrtAuth,
  safeCompare,
  type SrtLookupPort,
  type SrtPathIndexRow,
} from "../../app/lib/srt/auth";

const RESERVATION_ID = "8f3a2b1c-aaaa-bbbb-cccc-1234567890ab";

type FakeData = {
  index: Record<string, SrtPathIndexRow>;
  resources: Record<string, unknown>;
};

function makePort(data: FakeData) {
  const calls: string[] = [];
  const port: SrtLookupPort = {
    async findByPath(path: string) {
      calls.push(`index:${path}`);
      return data.index[path] ?? null;
    },
    async findSrtResource(reservationId: string) {
      calls.push(`resource:${reservationId}`);
      return data.resources[reservationId] ?? null;
    },
  };
  return { port, calls };
}

const srtData = {
  items: [
    { camera_index: 1, streamid: "cam1-8f3a2b1c", passphrase: "secret-1" },
    { camera_index: 2, streamid: "cam2-8f3a2b1c", passphrase: "secret-2" },
  ],
};

describe("safeCompare", () => {
  it("returns true only for an identical non-empty value", () => {
    expect(safeCompare("secret-1", "secret-1")).toBe(true);
    expect(safeCompare("secret-1", "secret-2")).toBe(false);
    expect(safeCompare("secret-1", "secret-1-longer")).toBe(false);
    expect(safeCompare("", "")).toBe(false);
  });
});

describe("resolveSrtAuth (new format)", () => {
  it("resolves the reservation from the path index without scanning resources", async () => {
    const { port, calls } = makePort({
      index: { "cam2-8f3a2b1c": { reservation_id: RESERVATION_ID, camera_index: 2 } },
      resources: { [RESERVATION_ID]: srtData },
    });

    const res = await resolveSrtAuth("cam2-8f3a2b1c", "secret-2", port);

    expect(res).toEqual({
      ok: true,
      reservationId: RESERVATION_ID,
      cameraIndex: 2,
      viaIndex: true,
    });
    expect(calls).toEqual([
      "index:cam2-8f3a2b1c",
      `resource:${RESERVATION_ID}`,
    ]);
  });

  it("rejects a wrong passphrase", async () => {
    const { port } = makePort({
      index: { "cam1-8f3a2b1c": { reservation_id: RESERVATION_ID, camera_index: 1 } },
      resources: { [RESERVATION_ID]: srtData },
    });
    const res = await resolveSrtAuth("cam1-8f3a2b1c", "wrong", port);
    expect(res).toEqual({ ok: false, code: "bad_passphrase" });
  });

  it("rejects a path that is not indexed and carries no reservation id", async () => {
    const { port, calls } = makePort({ index: {}, resources: {} });
    const res = await resolveSrtAuth("cam1-deadbeef", "secret-1", port);
    expect(res).toEqual({ ok: false, code: "not_found" });
    expect(calls).toEqual(["index:cam1-deadbeef"]);
  });

  it("rejects unknown paths without touching the database", async () => {
    const { port, calls } = makePort({ index: {}, resources: {} });
    const res = await resolveSrtAuth("garbage", "secret-1", port);
    expect(res).toEqual({ ok: false, code: "invalid_path" });
    expect(calls).toEqual([]);
  });

  it("rejects an empty token before any lookup", async () => {
    const { port, calls } = makePort({ index: {}, resources: {} });
    const res = await resolveSrtAuth("cam1-8f3a2b1c", "", port);
    expect(res).toEqual({ ok: false, code: "bad_passphrase" });
    expect(calls).toEqual([]);
  });
});

describe("resolveSrtAuth (legacy format)", () => {
  const legacyPath = `resv_${RESERVATION_ID}_1`;

  it("still authenticates a legacy path that is already indexed", async () => {
    const { port } = makePort({
      index: { [legacyPath]: { reservation_id: RESERVATION_ID, camera_index: 1 } },
      resources: {
        [RESERVATION_ID]: { stream_key: legacyPath, passphrase: "old-secret" },
      },
    });
    const res = await resolveSrtAuth(legacyPath, "old-secret", port);
    expect(res).toMatchObject({ ok: true, reservationId: RESERVATION_ID, cameraIndex: 1 });
  });

  it("falls back to the reservation id embedded in the path", async () => {
    const { port, calls } = makePort({
      index: {},
      resources: {
        [RESERVATION_ID]: {
          items: [{ camera_index: 1, streamid: legacyPath, passphrase: "old-secret" }],
        },
      },
    });
    const res = await resolveSrtAuth(legacyPath, "old-secret", port);
    expect(res).toEqual({
      ok: true,
      reservationId: RESERVATION_ID,
      cameraIndex: 1,
      viaIndex: false,
    });
    expect(calls).toEqual([`index:${legacyPath}`, `resource:${RESERVATION_ID}`]);
  });

  it("rejects a legacy path whose reservation has no such camera", async () => {
    const { port } = makePort({
      index: {},
      resources: { [RESERVATION_ID]: srtData },
    });
    const res = await resolveSrtAuth(`resv_${RESERVATION_ID}_7`, "secret-1", port);
    expect(res).toEqual({ ok: false, code: "not_found" });
  });

  it("rejects a legacy path with a wrong passphrase", async () => {
    const { port } = makePort({
      index: {},
      resources: {
        [RESERVATION_ID]: { stream_key: legacyPath, passphrase: "old-secret" },
      },
    });
    const res = await resolveSrtAuth(legacyPath, "nope", port);
    expect(res).toEqual({ ok: false, code: "bad_passphrase" });
  });
});

describe("resolveSrtAuth (errors)", () => {
  it("returns lookup_error when the database fails", async () => {
    const port: SrtLookupPort = {
      async findByPath() {
        throw new Error("boom");
      },
      async findSrtResource() {
        return null;
      },
    };
    const res = await resolveSrtAuth("cam1-8f3a2b1c", "secret-1", port);
    expect(res).toEqual({ ok: false, code: "lookup_error" });
  });
});
