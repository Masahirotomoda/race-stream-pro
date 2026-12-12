import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/app/lib/supabase/admin-client";
import { paymentsEnabled } from "@/app/lib/payments/config";
import { buildRefundParams, cancellationRefundDecision } from "@/app/lib/payments/refund";
import { expireCheckoutSession, getStripe } from "@/app/lib/payments/stripe";
import { billableBlocks, unitPrice } from "@/app/lib/pricing";
import { isAdmin } from "@/app/lib/admin";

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

/** 決済セッションが付いた予約は、料金に関わる項目を変えられない。 */
const LOCKED_PAYMENT_STATUSES = ["paid", "refunded"];

function sameInstant(a: unknown, b: unknown): boolean {
  const left = typeof a === "string" || a instanceof Date ? new Date(a as string).getTime() : NaN;
  const right = typeof b === "string" || b instanceof Date ? new Date(b as string).getTime() : NaN;
  return Number.isFinite(left) && Number.isFinite(right) && left === right;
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

  const { data: current, error: currentErr } = await supabase
    .from("reservations")
    .select(
      "id, plan_key, start_at, end_at, payment_status, stripe_checkout_session_id"
    )
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();

  if (currentErr) return NextResponse.json({ error: currentErr.message }, { status: 400 });
  if (!current) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const isLocked =
    Boolean(current.stripe_checkout_session_id) ||
    LOCKED_PAYMENT_STATUSES.includes(current.payment_status ?? "");

  const wantsPricedChange =
    (body.plan_key !== undefined && body.plan_key !== current.plan_key) ||
    (body.start_at !== undefined && !sameInstant(body.start_at, current.start_at)) ||
    (body.end_at !== undefined && !sameInstant(body.end_at, current.end_at));

  // 決済を始めた後（または支払い済み）に期間・プランを変えると、
  // Checkout で請求した金額と DB の金額がずれるので拒否する。
  if (isLocked && wantsPricedChange) {
    return NextResponse.json(
      { error: "period_and_plan_are_locked_after_checkout" },
      { status: 409 }
    );
  }

  // 説明系の項目は常に更新できる
  const patch: Record<string, unknown> = {
    name: body.name,
    stream_url: body.stream_url ?? null,
    youtube_broadcast_url: body.youtube_broadcast_url ?? null,
    twitch_channel_url: body.twitch_channel_url ?? null,
    obs_scene: body.obs_scene ?? null,
    notes: body.notes ?? null,
  };

  if (!isLocked) {
    // ---- 金額はサーバー側で確定する（body.total_price は admin 以外は無視）----
    const planKey = body.plan_key ?? current.plan_key;
    const startIso = body.start_at ?? current.start_at;
    const endIso = body.end_at ?? current.end_at;

    const admin = createAdminClient();
    const { data: plan, error: planErr } = await admin
      .from("plans")
      .select("key, price_per_15m, is_active")
      .eq("key", planKey)
      .maybeSingle();
    if (planErr) return NextResponse.json({ error: planErr.message }, { status: 500 });
    // 既存予約が停止済みのプランを使っている場合は、そのまま編集できるようにする
    if (!plan || (plan.is_active === false && planKey !== current.plan_key)) {
      return NextResponse.json({ error: "unknown_plan" }, { status: 400 });
    }

    const blocks = billableBlocks(startIso, endIso);
    if (blocks === 0) {
      return NextResponse.json({ error: "invalid_period" }, { status: 400 });
    }
    const unit = unitPrice(plan);
    if (unit === null) {
      return NextResponse.json({ error: "plan_price_missing" }, { status: 400 });
    }

    const requestedPrice = Number(body.total_price);
    const totalPrice =
      isAdmin(user.email) && Number.isFinite(requestedPrice) && requestedPrice >= 0
        ? Math.round(requestedPrice)
        : Math.round(unit * blocks);

    Object.assign(patch, {
      plan_key: planKey,
      start_at: startIso,
      end_at: endIso,
      total_price: totalPrice,
    });
  }

  // 自分の予約のみ更新可能
  const { data, error } = await supabase
    .from("reservations")
    .update(patch)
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

  const { data: current, error: currentErr } = await supabase
    .from("reservations")
    .select("id, status, payment_status, stripe_checkout_session_id")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();

  if (currentErr) return NextResponse.json({ error: currentErr.message }, { status: 400 });
  if (!current) return NextResponse.json({ error: "Not found" }, { status: 404 });

  // 支払い済み・返金済みの予約を消すと、返金に必要な PaymentIntent ごと失われる
  if (LOCKED_PAYMENT_STATUSES.includes(current.payment_status ?? "")) {
    return NextResponse.json(
      { error: "paid_reservation_cannot_be_deleted" },
      { status: 409 }
    );
  }
  // 決済ページを開いている途中（session 付き pending）も消さない
  if (current.status === "pending" && current.stripe_checkout_session_id) {
    return NextResponse.json(
      { error: "reservation_has_open_checkout_session" },
      { status: 409 }
    );
  }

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

  // 利用者ができるのはキャンセルだけ。confirmed は管理画面と webhook（入金）のみ。
  const allowed = ["cancelled"];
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
