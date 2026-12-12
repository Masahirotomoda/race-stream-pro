import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { isAdmin } from "@/app/lib/admin";
import { createAdminClient } from "@/app/lib/supabase/admin-client";
import { enqueueDeprovisionJob, enqueueProvisionJob } from "@/app/lib/vm/jobs";
import { expireCheckoutSession } from "@/app/lib/payments/stripe";
import {
  sendConfirmedEmail,
  sendCancelledEmail,
  sendTimeChangedEmail,
} from "@/app/lib/email";

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** キャンセル時に、開いている Stripe Checkout Session を失効させる（ベストエフォート）。 */
async function expireOpenCheckoutSession(
  admin: ReturnType<typeof createAdminClient>,
  reservationId: string
): Promise<void> {
  try {
    const { data } = await admin
      .from("reservations")
      .select("stripe_checkout_session_id")
      .eq("id", reservationId)
      .maybeSingle();
    await expireCheckoutSession(data?.stripe_checkout_session_id);
  } catch (e) {
    console.warn("[payments] checkout session expiry skipped:", e instanceof Error ? e.message : e);
  }
}

async function getUser() {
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
  return (await supabase.auth.getUser()).data.user;
}

async function getReservationWithUser(admin: ReturnType<typeof createAdminClient>, id: string) {
  const { data: r } = await admin
    .from("reservations")
    .select("*, plans(name)")
    .eq("id", id)
    .single();
  if (!r) return null;

  const { data: userData } = await admin.auth.admin.getUserById(r.user_id);
  // メールの言語は profiles.locale（無ければ日本語）
  const { data: profile } = await admin
    .from("profiles")
    .select("locale")
    .eq("id", r.user_id)
    .maybeSingle();
  return {
    reservation: r,
    userEmail: userData?.user?.email ?? null,
    locale: (profile?.locale as string | null) ?? null,
  };
}

// PUT /api/admin/reservations/[id]  時間・料金変更
export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await getUser();
  if (!user || !isAdmin(user.email))
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const { id } = await params;
  const body   = await req.json();
  const admin  = createAdminClient();

  const { data, error } = await admin
    .from("reservations")
    .update({
      start_at:    body.start_at,
      end_at:      body.end_at,
      ...(typeof body.total_price === "number" ? { ...(typeof body.total_price === "number" ? { total_price: body.total_price } : {}) } : {}),
      ...(body.status ? { status: body.status } : {}),
    })
    .eq("id", id)
    .select("*, plans(name)")
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 400 });

  // メール送信
  try {
    const info = await getReservationWithUser(admin, id);
    if (info?.userEmail) {
      const emailData = {
        name:       data.name,
        planName:   data.plans?.name ?? data.plan_key,
        startAt:    data.start_at,
        endAt:      data.end_at,
        totalPrice: data.total_price,
        streamUrl:  data.stream_url,
        obsScene:   data.obs_scene,
        notes:      data.notes,
      };

      if (body.status === "confirmed") {
        await sendConfirmedEmail(info.userEmail, emailData, { locale: info.locale });
        console.log("[email] 予約確定メール送信:", info.userEmail);
      } else if (body.status === "cancelled") {
        await sendCancelledEmail(info.userEmail, emailData, { locale: info.locale });
        console.log("[email] キャンセルメール送信:", info.userEmail);
      } else {
        // ステータス変更なし → 時間変更メール
        await sendTimeChangedEmail(info.userEmail, emailData, { locale: info.locale });
        console.log("[email] 時間変更メール送信:", info.userEmail);
      }
    }
  } catch (emailErr: unknown) {
    console.error("[email] 送信エラー（更新は完了済み）:", emailErr);
  }

    // confirmed なら払い出し、cancelled なら削除をジョブに積む（二重投入はしない）
  try {
    if ((body?.status ?? null) === "confirmed") {
      const jobId = await enqueueProvisionJob(admin, id);
      console.log("[provision] enqueued (PUT)", id, jobId ?? "skipped");
    } else if ((body?.status ?? null) === "cancelled") {
      await expireOpenCheckoutSession(admin, id);
      const jobId = await enqueueDeprovisionJob(admin, id);
      console.log("[deprovision] enqueued (PUT)", id, jobId ?? "skipped");
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error("[provision] enqueue failed (PUT)", msg)
  }


  return NextResponse.json({ item: data });
}

// PATCH /api/admin/reservations/[id]  ステータスのみ変更
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await getUser();
  if (!user || !isAdmin(user.email))
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const { id }     = await params;
  const { status } = await req.json();
  const allowed    = ["pending", "confirmed", "cancelled"];
  if (!allowed.includes(status))
    return NextResponse.json({ error: "Invalid status" }, { status: 400 });

  const admin = createAdminClient();

  const { data, error } = await admin
    .from("reservations")
    .update({ status })
    .eq("id", id)
    .select("*, plans(name)")
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 400 });

  // メール送信
  try {
    const info = await getReservationWithUser(admin, id);
    if (info?.userEmail) {
      const emailData = {
        name:       data.name,
        planName:   data.plans?.name ?? data.plan_key,
        startAt:    data.start_at,
        endAt:      data.end_at,
        totalPrice: data.total_price,
        streamUrl:  data.stream_url,
        obsScene:   data.obs_scene,
        notes:      data.notes,
      };

      if (status === "confirmed") {
        await sendConfirmedEmail(info.userEmail, emailData, { locale: info.locale });
        console.log("[email] 予約確定メール送信:", info.userEmail);
      } else if (status === "cancelled") {
        await sendCancelledEmail(info.userEmail, emailData, { locale: info.locale });
        console.log("[email] キャンセルメール送信:", info.userEmail);
      }
    }
  } catch (emailErr: unknown) {
    console.error("[email] 送信エラー（更新は完了済み）:", emailErr);
  }

    // confirmed なら払い出し、cancelled なら削除をジョブに積む（二重投入はしない）
  try {
    if (status === "confirmed") {
      const jobId = await enqueueProvisionJob(admin, id);
      console.log("[provision] enqueued (PATCH)", id, jobId ?? "skipped");
    } else if (status === "cancelled") {
      await expireOpenCheckoutSession(admin, id);
      const jobId = await enqueueDeprovisionJob(admin, id);
      console.log("[deprovision] enqueued (PATCH)", id, jobId ?? "skipped");
    }
  } catch (e: unknown) {
    console.error("[provision] enqueue failed (PATCH)", errMsg(e));
  }

return NextResponse.json({ item: data });
}

// DELETE /api/admin/reservations/[id]
export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await getUser();
  if (!user || !isAdmin(user.email))
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const { id }  = await params;
  const admin   = createAdminClient();

  // 削除前にユーザーメールを取得
  let userEmail: string | null = null;
  let userLocale: string | null = null;
  let emailData: Parameters<typeof sendCancelledEmail>[1] | null = null;
  try {
    const info = await getReservationWithUser(admin, id);
    if (info) {
      userEmail = info.userEmail;
      userLocale = info.locale;
      emailData = {
        name:       info.reservation.name,
        planName:   info.reservation.plans?.name ?? info.reservation.plan_key,
        startAt:    info.reservation.start_at,
        endAt:      info.reservation.end_at,
        totalPrice: info.reservation.total_price,
        streamUrl:  info.reservation.stream_url,
        obsScene:   info.reservation.obs_scene,
        notes:      info.reservation.notes,
      };
    }
  } catch (_) {}

  const { error } = await admin.from("reservations").delete().eq("id", id);
  if (error) return NextResponse.json({ error: error.message }, { status: 400 });

  // 削除後にキャンセルメール送信
  if (userEmail && emailData) {
    try {
      await sendCancelledEmail(userEmail, emailData, { locale: userLocale });
      console.log("[email] 削除通知メール送信:", userEmail);
    } catch (emailErr: unknown) {
      console.error("[email] 送信エラー:", emailErr);
    }
  }

  return NextResponse.json({ success: true });
}
