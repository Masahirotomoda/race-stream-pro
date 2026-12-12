import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { isAdmin } from "@/app/lib/admin";
import { createAdminClient } from "@/app/lib/supabase/admin-client";
import { paymentsEnabled } from "@/app/lib/payments/config";
import { buildRefundParams, canRefund } from "@/app/lib/payments/refund";
import { getStripe } from "@/app/lib/payments/stripe";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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

/**
 * POST /api/admin/reservations/[id]/refund
 *
 * 管理者が全額返金する。`payment_status` を `refunded` にするだけで、
 * 予約のステータス（cancel / confirm）は変えない。キャンセルもする場合は
 * 既存のステータス変更 API を別途呼ぶ。
 */
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const user = await getUser();
  if (!user || !isAdmin(user.email)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  if (!paymentsEnabled()) {
    return NextResponse.json({ error: "payments_disabled" }, { status: 503 });
  }
  const stripe = getStripe();
  if (!stripe) {
    return NextResponse.json({ error: "payments_disabled" }, { status: 503 });
  }

  const { id } = await params;
  const admin = createAdminClient();

  const { data: reservation, error } = await admin
    .from("reservations")
    .select("id, payment_status, stripe_payment_intent_id, amount_paid")
    .eq("id", id)
    .maybeSingle();

  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  if (!reservation) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const decision = canRefund({
    paymentStatus: reservation.payment_status ?? null,
    paymentIntentId: reservation.stripe_payment_intent_id ?? null,
  });
  if (!decision.ok) {
    const status = decision.reason === "already_refunded" ? 409 : 400;
    return NextResponse.json({ error: decision.reason }, { status });
  }

  try {
    const refund = await stripe.refunds.create(
      buildRefundParams({
        reservationId: id,
        paymentIntentId: reservation.stripe_payment_intent_id as string,
      })
    );

    const { error: updErr } = await admin
      .from("reservations")
      .update({ payment_status: "refunded" })
      .eq("id", id);
    if (updErr) {
      // 返金自体は成立している。記録だけ失敗したことを返して運用で拾う。
      console.error("[payments] refund succeeded but status update failed:", updErr.message);
      return NextResponse.json(
        { refund_id: refund.id, warning: "refund_record_failed" },
        { status: 200 }
      );
    }

    return NextResponse.json({ refund_id: refund.id, status: refund.status });
  } catch (e) {
    const err = e as { message?: string; code?: string };
    // すでに全額返金済み（二重クリック・Stripe 側での返金）
    if (err.code === "charge_already_refunded") {
      await admin.from("reservations").update({ payment_status: "refunded" }).eq("id", id);
      return NextResponse.json({ already_refunded: true }, { status: 200 });
    }
    console.error("[payments] refund failed:", err.message ?? err);
    return NextResponse.json({ error: err.message ?? "refund_failed" }, { status: 502 });
  }
}
