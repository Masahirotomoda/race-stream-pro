// apps/web/app/api/mediamtx-auth/route.ts
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { normalizeStreamPath } from "@/app/lib/srt/path";
import {
  resolveSrtAuth,
  type SrtLookupPort,
  type SrtPathIndexRow,
} from "@/app/lib/srt/auth";
import { checkSrtWindow, resolveSrtAllowMinutes } from "@/app/lib/srt/window";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type MtxAuthBody = {
  user?: string;
  password?: string;
  ip?: string;
  action?: "publish" | "read" | string;
  path?: string;
  protocol?: "srt" | string;
  query?: string;
};

function mask(s: string, keep = 4) {
  if (!s) return "";
  if (s.length <= keep) return "*".repeat(s.length);
  return "*".repeat(s.length - keep) + s.slice(-keep);
}

function createAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("Supabase admin env missing");
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/**
 * パス名から予約を引くための DB アクセス。
 * 以前のように reservation_resources を全件走査せず、
 * srt_paths（path が主キー）を 1 行だけ引く。
 */
function createLookupPort(admin: ReturnType<typeof createAdminClient>): SrtLookupPort {
  return {
    async findByPath(path: string): Promise<SrtPathIndexRow | null> {
      const { data, error } = await admin
        .from("srt_paths")
        .select("reservation_id, camera_index")
        .eq("path", path)
        .maybeSingle();
      if (error) {
        if (error.code === "42P01") {
          // マイグレーション未適用。デプロイ順の誤りなので明示して落とす。
          console.error(
            "[mediamtx-auth] srt_paths がありません。先に migration_srt_path_index.sql を適用してください"
          );
          throw new Error("srt_paths table missing");
        }
        throw error;
      }
      return (data as SrtPathIndexRow | null) ?? null;
    },

    async findSrtResource(reservationId: string): Promise<unknown | null> {
      const { data, error } = await admin
        .from("reservation_resources")
        .select("data")
        .eq("reservation_id", reservationId)
        .eq("kind", "srt")
        .maybeSingle();
      if (error) throw error;
      return data?.data ?? null;
    },
  };
}

export async function POST(req: Request) {
  let body: MtxAuthBody;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, message: "bad json" }, { status: 400 });
  }
  const protocol = body.protocol ?? "";
  const action = body.action ?? "";
  if (protocol !== "srt" || (action !== "publish" && action !== "read")) {
    return NextResponse.json({ ok: true, skipped: `${protocol}/${action}` });
  }

  const params = new URLSearchParams(body.query ?? "");

  // path は body.path を最優先（MediaMTX がここに入れてくる）
  const streamPath = normalizeStreamPath(body.path ?? params.get("streamid") ?? "");

  // token は body.password を最優先（streamid の user:pass の pass がここに来る）
  const token = body.password ?? params.get("passphrase") ?? "";

  if (!streamPath || !token) {
    console.warn("[mediamtx-auth] missing", {
      hasPath: Boolean(streamPath),
      hasPassword: Boolean(body.password),
      hasPassphraseQuery: Boolean(params.get("passphrase")),
    });
    return NextResponse.json({ ok: false, message: "missing streamid/passphrase" }, { status: 401 });
  }

  // 環境変数が "15m" のような非数値だと、以前は比較が常に成立して全時間帯で
  // 接続できてしまっていた（fail-open）。不正値は既定値に落とす。
  const allow = resolveSrtAllowMinutes({
    SRT_ALLOW_BEFORE_MINUTES: process.env.SRT_ALLOW_BEFORE_MINUTES,
    SRT_ALLOW_AFTER_MINUTES: process.env.SRT_ALLOW_AFTER_MINUTES,
    OBS_BLOCK_MARGIN_MINUTES: process.env.OBS_BLOCK_MARGIN_MINUTES,
  });

  try {
    const admin = createAdminClient();
    const resolution = await resolveSrtAuth(streamPath, token, createLookupPort(admin));

    if (!resolution.ok) {
      // 秘密情報（パスフレーズ）は出さない。パス名と結果だけ。
      console.warn("[mediamtx-auth] rejected", {
        streamPath,
        token: mask(token),
        reason: resolution.code,
      });
      if (resolution.code === "lookup_error") {
        return NextResponse.json({ ok: false, message: "server error" }, { status: 500 });
      }
      return NextResponse.json({ ok: false, message: "Unauthorized" }, { status: 401 });
    }

    const { data: rsv, error: rsvErr } = await admin
      .from("reservations")
      .select("id, status, start_at, end_at")
      .eq("id", resolution.reservationId)
      .single();

    if (rsvErr || !rsv) {
      return NextResponse.json({ ok: false, message: "Unauthorized" }, { status: 401 });
    }

    if (rsv.status !== "confirmed") {
      return NextResponse.json({ ok: false, message: `status=${rsv.status}` }, { status: 401 });
    }

    const verdict = checkSrtWindow(rsv.start_at, rsv.end_at, allow, Date.now());
    if (verdict === "too_early") {
      return NextResponse.json({ ok: false, message: "too early" }, { status: 401 });
    }
    if (verdict === "expired") {
      return NextResponse.json({ ok: false, message: "expired" }, { status: 401 });
    }
    if (verdict === "invalid_time") {
      // 予約の時刻が壊れているときは通さない（以前は比較が false で通っていた）。
      console.error("[mediamtx-auth] invalid reservation time", { reservationId: rsv.id });
      return NextResponse.json({ ok: false, message: "server error" }, { status: 500 });
    }

    return NextResponse.json({
      ok: true,
      reservation_id: rsv.id,
      camera_index: resolution.cameraIndex,
    });
  } catch (e) {
    console.error("[mediamtx-auth] exception", e);
    return NextResponse.json({ ok: false, message: "server error" }, { status: 500 });
  }
}
