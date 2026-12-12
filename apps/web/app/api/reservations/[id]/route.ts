import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/app/lib/supabase/admin-client";
import { paymentsEnabled } from "@/app/lib/payments/config";
import { buildRefundParams, cancellationRefundDecision } from "@/app/lib/payments/refund";
import { expireCheckoutSession, getStripe } from "@/app/lib/payments/stripe";

async function createClient() {
  const cookieStore = await cookies();
  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() { return cookieStore.getAll(); },
        setAll(cs: any[]) { cs.forEach(({ name, value, options }) => cookieStore.set(name, value, options)); },
      },
    }
  );
}

// PUT /api/reservations/[id]
export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const body = await req.json();

  // 自分の予約のみ更新可能
  const { data, error } = await supabase
    .from("reservations")
    .update({
      name: body.name,
      plan_key: body.plan_key,
      start_at: body.start_at,
      end_at: body.end_at,
      stream_url: body.stream_url ?? null,
      youtube_broadcast_url: body.youtube_broadcast_url ?? null,
      twitch_channel_url: body.twitch_channel_url ?? null,
      obs_scene: body.obs_scene ?? null,
      notes: body.notes ?? null,
      total_price: body.total_price,
    })
    .eq("id", id)
    .eq("user_id", user.id)
    .select()
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ item: data });
}

// DELETE /api/reservations/[id]
export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;

  const { error } = await supabase
    .from("reservations")
    .delete()
    .eq("id", id)
    .eq("user_id", user.id);

  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ success: true });
}

// PATCH /api/reservations/[id]  (ステータス更新専用)
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id } = await params;
  const { status } = await req.json();

  const allowed = ["pending", "confirmed", "cancelled"];
  if (!allowed.includes(status)) {
    return NextResponse.json({ error: "Invalid status" }, { status: 400 });
  }

  // 返金判定に使う支払い情報を、更新前に自分の予約として読む
  const { data: current } = await supabase
    .from("reservations")
    .select("id, status, start_at, payment_status, stripe_payment_intent_id, stripe_checkout_session_id")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!current) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const { data, error } = await supabase
    .from("reservations")
    .update({ status })
    .eq("id", id)
    .eq("user_id", user.id)
    .select()
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 400 });

  // ---- 利用者キャンセル時の自動返金（開始 24 時間前まで） ----
  // 返金に失敗してもキャンセル自体は成立させる。運用は管理画面の返金で拾える。
  let refund: { applied: boolean; reason: string } = { applied: false, reason: "not_cancelled" };
  if (status === "cancelled" && paymentsEnabled()) {
    // キャンセル後に古い決済ページから支払われるのを防ぐ
    await expireCheckoutSession(current.stripe_checkout_session_id);

    const decision = cancellationRefundDecision({
      startAt: current.start_at,
      now: new Date(),
      paymentStatus: current.payment_status ?? null,
    });
    refund = { applied: false, reason: decision.reason };

    if (decision.refund && current.stripe_payment_intent_id) {
      const stripe = getStripe();
      if (stripe) {
        try {
          await stripe.refunds.create(
            buildRefundParams({
              reservationId: id,
              paymentIntentId: current.stripe_payment_intent_id,
            })
          );
          const admin = createAdminClient();
          await admin
            .from("reservations")
            .update({ payment_status: "refunded" })
            .eq("id", id);
          refund = { applied: true, reason: decision.reason };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error("[payments] cancellation refund failed:", msg);
          refund = { applied: false, reason: "refund_failed" };
        }
      }
    }
  }

  return NextResponse.json({ item: data, refund });
}
