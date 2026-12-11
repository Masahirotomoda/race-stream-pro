import { describe, expect, it } from "vitest";
import {
  buildSrtResource,
  extractSrtCameras,
  findSrtCameraByPath,
  srtPathRows,
} from "../../app/lib/srt/resource";
import { buildSrtPath } from "../../app/lib/srt/path";

const RESERVATION_ID = "8f3a2b1c-aaaa-bbbb-cccc-1234567890ab";

function rng(): () => string {
  let n = 0;
  return () => `pass${String(++n).padStart(4, "0")}`;
}

describe("buildSrtResource", () => {
  it("creates one item per camera with the unified path name", () => {
    const data = buildSrtResource({
      reservationId: RESERVATION_ID,
      cameraCount: 3,
      maxIds: 5,
      host: "srt.beql.jp",
      port: 20000,
      makePassphrase: rng(),
      now: new Date("2026-12-11T00:00:00Z"),
    });

    expect(data.camera_count).toBe(3);
    expect(data.host).toBe("srt.beql.jp");
    expect(data.port).toBe(20000);
    expect(data.issued_at).toBe("2026-12-11T00:00:00.000Z");
    expect(data.items).toHaveLength(3);
    expect(data.items?.map((i) => i.streamid)).toEqual([
      "cam1-8f3a2b1c",
      "cam2-8f3a2b1c",
      "cam3-8f3a2b1c",
    ]);
    expect(data.items?.[1].streamid).toBe(buildSrtPath(2, RESERVATION_ID));
    expect(data.items?.[0].srt_url).toContain("streamid=cam1-8f3a2b1c");
    expect(data.items?.[0].srt_url).toContain("mode=caller");
  });

  it("never creates fewer than one camera", () => {
    const data = buildSrtResource({
      reservationId: RESERVATION_ID,
      cameraCount: 0,
      maxIds: 5,
      host: "h",
      port: 1,
      makePassphrase: rng(),
    });
    expect(data.items).toHaveLength(1);
  });
});

describe("extractSrtCameras", () => {
  it("reads the current items[] shape", () => {
    const cams = extractSrtCameras({
      items: [
        { camera_index: 1, streamid: "cam1-8f3a2b1c", passphrase: "a" },
        { camera_index: 2, streamid: "cam2-8f3a2b1c", passphrase: "b" },
      ],
    });
    expect(cams).toEqual([
      { cameraIndex: 1, path: "cam1-8f3a2b1c", passphrase: "a" },
      { cameraIndex: 2, path: "cam2-8f3a2b1c", passphrase: "b" },
    ]);
  });

  it("reads the legacy single-camera shape (stream_key)", () => {
    expect(extractSrtCameras({ stream_key: "resv_old_1", passphrase: "p" })).toEqual([
      { cameraIndex: 1, path: "resv_old_1", passphrase: "p" },
    ]);
  });

  it("returns an empty list for junk", () => {
    expect(extractSrtCameras(null)).toEqual([]);
    expect(extractSrtCameras({})).toEqual([]);
    expect(extractSrtCameras("nope")).toEqual([]);
  });
});

describe("findSrtCameraByPath", () => {
  const data = {
    items: [
      { camera_index: 1, streamid: "cam1-8f3a2b1c", passphrase: "a" },
      { camera_index: 2, streamid: "cam2-8f3a2b1c", passphrase: "b" },
    ],
  };

  it("finds a camera by its path", () => {
    expect(findSrtCameraByPath(data, "cam2-8f3a2b1c")?.passphrase).toBe("b");
  });

  it("returns null when the path is not part of the reservation", () => {
    expect(findSrtCameraByPath(data, "cam9-ffffffff")).toBeNull();
    expect(findSrtCameraByPath(data, "")).toBeNull();
  });
});

describe("srtPathRows", () => {
  it("builds index rows for every camera", () => {
    const rows = srtPathRows(RESERVATION_ID, {
      items: [
        { camera_index: 1, streamid: "cam1-8f3a2b1c", passphrase: "a" },
        { camera_index: 2, streamid: "cam2-8f3a2b1c", passphrase: "b" },
      ],
    });
    expect(rows).toEqual([
      { path: "cam1-8f3a2b1c", reservation_id: RESERVATION_ID, camera_index: 1 },
      { path: "cam2-8f3a2b1c", reservation_id: RESERVATION_ID, camera_index: 2 },
    ]);
  });

  it("skips cameras without a path", () => {
    expect(srtPathRows(RESERVATION_ID, { items: [{ camera_index: 1 }] })).toEqual([]);
  });
});
