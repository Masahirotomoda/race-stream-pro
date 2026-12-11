import { NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { createAdminClient } from "@/app/lib/supabase/admin-client";
import { formatEmailDate } from "@/app/lib/email";
import {
  fillTemplate,
  mailText,
  normalizeLocale,
  type AppLocale,
} from "@/app/lib/i18n/dict";

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function sendSrtInfoEmail(to: string, payload: {
  reservationId: string;
  startAt:       string;
  endAt:         string;
  host:          string;
  port:          number;
  cameraIndex:   number;
  item:          { streamid: string; passphrase: string };
  locale:        AppLocale;
  timeZone:      string;
}) {
  const RESEND_API_KEY = process.env.RESEND_API_KEY ?? "";
  const FROM_EMAIL     = process.env.FROM_EMAIL ?? "noreply@beql.jp";

  if (!RESEND_API_KEY) throw new Error("RESEND_API_KEY not configured");

  const t = mailText(payload.locale).srtInfo;
  const startFmt = formatEmailDate(payload.startAt, payload.locale, payload.timeZone);
  const endFmt   = formatEmailDate(payload.endAt,   payload.locale, payload.timeZone);
  const streamId = `publish:${payload.item.streamid}:rsp:${payload.item.passphrase}`;
  const subject  = fillTemplate(t.subject, { camera: payload.cameraIndex, start: startFmt });
  const heading  = fillTemplate(t.heading, { camera: payload.cameraIndex });
  const cameraHeading = fillTemplate(t.cameraHeading, { camera: payload.cameraIndex });
  const appHint = t.appHint.replace(
    "{url}",
    '<a href="https://rsp.beql.jp" style="color:#4895ef;">rsp.beql.jp</a>'
  );

  const html = `
<!DOCTYPE html>
<html lang="${payload.locale}">
<head><meta charset="UTF-8"><title>${esc(heading)}</title></head>
<body style="background:#0f0f13;color:#e8e8f0;font-family:'Noto Sans JP',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;margin:0;padding:0;">
  <div style="max-width:600px;margin:0 auto;padding:32px 24px;">

    <div style="text-align:center;margin-bottom:28px;">
      <div style="display:inline-block;background:#e63946;border-radius:8px;padding:8px 16px;font-size:18px;font-weight:700;color:#fff;">
        🏎 RaceStreamPro
      </div>
      <h1 style="font-size:22px;font-weight:700;margin:16px 0 4px;">${esc(heading)}</h1>
      <p style="color:#888;font-size:14px;margin:0;">${esc(t.intro)}</p>
    </div>

    <div style="background:#1a1a24;border:1px solid #2e2e40;border-radius:10px;padding:16px 20px;margin-bottom:20px;">
      <div style="font-size:11px;color:#888;text-transform:uppercase;letter-spacing:0.08em;margin-bottom:10px;">${esc(t.reservationInfo)}</div>
      <div style="font-size:13px;line-height:2;">
        <div><span style="color:#888;margin-right:8px;">${esc(t.reservationId)}</span><span style="font-family:monospace;color:#60a5fa;">${esc(payload.reservationId.slice(0, 8))}</span></div>
        <div><span style="color:#888;margin-right:8px;">${esc(t.start)}</span>${esc(startFmt)}</div>
        <div><span style="color:#888;margin-right:8px;">${esc(t.end)}</span>${esc(endFmt)}</div>
      </div>
    </div>

    <div style="background:#1a1a24;border:1px solid #2e2e40;border-radius:10px;padding:16px 20px;margin-bottom:20px;">
      <div style="font-size:11px;color:#888;text-transform:uppercase;letter-spacing:0.08em;margin-bottom:10px;">${esc(t.common)}</div>
      <table style="width:100%;border-collapse:collapse;font-size:13px;">
        <tr><td style="padding:6px 0;color:#888;width:160px;">${esc(t.host)}</td><td style="font-family:monospace;font-weight:700;">${esc(payload.host)}</td></tr>
        <tr><td style="padding:6px 0;color:#888;">${esc(t.port)}</td><td style="font-family:monospace;font-weight:700;">${esc(payload.port)}</td></tr>
        <tr><td style="padding:6px 0;color:#888;">${esc(t.srtMode)}</td><td style="font-family:monospace;font-weight:700;">Caller</td></tr>
        <tr><td style="padding:6px 0;color:#888;">${esc(t.latency)}</td><td style="font-family:monospace;font-weight:700;">200 ms</td></tr>
      </table>
    </div>

    <div style="background:#1a1a24;border:1px solid #2e2e40;border-radius:10px;padding:16px 20px;margin-bottom:20px;">
      <div style="font-size:11px;color:#888;text-transform:uppercase;letter-spacing:0.08em;margin-bottom:12px;">
        ${esc(cameraHeading)}
      </div>
      <div style="background:#0f0f18;border-radius:8px;padding:14px 16px;">
        <div style="font-size:11px;color:#888;margin-bottom:6px;">${esc(t.streamIdLabel)}</div>
        <div style="font-family:monospace;font-size:13px;color:#a8d8ea;word-break:break-all;line-height:1.7;">
          ${esc(streamId)}
        </div>
      </div>
      <div style="margin-top:12px;font-size:12px;color:#666;">
        ${esc(t.passphraseNote)}
      </div>
    </div>

    <div style="background:rgba(69,123,157,0.1);border:1px solid rgba(69,123,157,0.25);border-radius:10px;padding:14px 18px;margin-bottom:24px;font-size:13px;line-height:1.8;">
      📱 ${appHint}
    </div>

    <div style="text-align:center;font-size:12px;color:#555;border-top:1px solid #2e2e40;padding-top:16px;">
      © RaceStreamPro — ${esc(t.disclaimer)}
    </div>
  </div>
</body>
</html>`;

  console.log(`[send-srt-info] Sending to ${to} cam=${payload.cameraIndex} host=${payload.host} port=${payload.port} locale=${payload.locale}`);

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${RESEND_API_KEY}`,
      "Content-Type":  "application/json",
    },
    body: JSON.stringify({
      from:    FROM_EMAIL,
      to:      [to],
      subject,
      html,
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    console.error(`[send-srt-info] Resend API error: ${res.status} ${err}`);
    throw new Error(`Resend error ${res.status}: ${err}`);
  }

  const result = await res.json();
  console.log(`[send-srt-info] Resend success: ${JSON.stringify(result)}`);
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  // 認証チェック
  const cookieStore = await cookies();
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() { return cookieStore.getAll(); },
        setAll(cs: any[]) { cs.forEach(({ name, value, options }) => cookieStore.set(name, value, options)); },
      },
    }
  );

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  // 予約を取得
  const admin = createAdminClient();
  const { data: reservation, error: resErr } = await admin
    .from("reservations")
    .select("id, user_id, start_at, end_at")
    .eq("id", id)
    .eq("user_id", user.id)
    .single();

  if (resErr) console.error(`[send-srt-info] reservation fetch error: ${resErr.message}`);
  if (!reservation) return NextResponse.json({ error: "Not found" }, { status: 404 });

  // SRT リソースを取得
  const { data: resource, error: srtErr } = await admin
    .from("reservation_resources")
    .select("data")
    .eq("reservation_id", id)
    .eq("kind", "srt")
    .single();

  if (srtErr) console.error(`[send-srt-info] srt resource fetch error: ${srtErr.message}`);
  if (!resource?.data) return NextResponse.json({ error: "SRT info not found" }, { status: 404 });

  const srtData = resource.data as {
    host:  string;
    port:  number;
    items: Array<{ streamid: string; passphrase: string }>;
  };

  // リクエストボディ
  // cameras: [{ cameraIndex: 1, emails: ["a@example.com", "b@example.com"] }, ...]
  let body: any;
  try {
    body = await req.json();
  } catch (e) {
    console.error(`[send-srt-info] JSON parse error: ${e}`);
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const cameras: Array<{ cameraIndex: number; emails: string[] }> = body.cameras ?? [];

  if (!cameras.length) {
    return NextResponse.json({ error: "No camera targets specified" }, { status: 400 });
  }

  // メールの言語・時刻表示は予約者のプロフィールに合わせる
  const { data: profile } = await admin
    .from("profiles")
    .select("locale, timezone")
    .eq("id", reservation.user_id)
    .maybeSingle();
  const locale = normalizeLocale(profile?.locale);
  const timeZone = (profile?.timezone as string | null) || "Asia/Tokyo";

  const tasks: Array<Promise<void>> = [];

  for (const cam of cameras) {
    const itemIndex = cam.cameraIndex - 1;
    const item = srtData.items?.[itemIndex];
    if (!item) {
      console.warn(`[send-srt-info] camera index ${cam.cameraIndex} not found in items`);
      continue;
    }

    const validEmails = (cam.emails ?? []).filter((e: string) => e.includes("@")).slice(0, 20);
    for (const email of validEmails) {
      tasks.push(
        sendSrtInfoEmail(email, {
          reservationId: reservation.id,
          startAt:       reservation.start_at,
          endAt:         reservation.end_at,
          host:          srtData.host,
          port:          srtData.port,
          cameraIndex:   cam.cameraIndex,
          item,
          locale,
          timeZone,
        })
      );
    }
  }

  if (!tasks.length) {
    return NextResponse.json({ error: "No valid emails" }, { status: 400 });
  }

  const results = await Promise.allSettled(tasks);
  const succeeded = results.filter((r) => r.status === "fulfilled").length;
  const failed    = results.filter((r) => r.status === "rejected").length;

  results.forEach((r, i) => {
    if (r.status === "rejected") {
      console.error(`[send-srt-info] task[${i}] failed: ${r.reason}`);
    }
  });

  console.log(`[send-srt-info] sent=${succeeded} failed=${failed} reservation=${id}`);

  return NextResponse.json({ sent: succeeded, failed, total: tasks.length });
}
