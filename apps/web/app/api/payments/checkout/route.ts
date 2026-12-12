import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/app/lib/supabase/admin-client";
import { appBaseUrl, paymentsEnabled } from "@/app/lib/payments/config";
import {
  buildCheckoutSessionParams,
  canStartCheckout,
  shouldReuseCheckoutSession,
  type CheckoutReservation,
} from "@/app/lib/payments/checkout";
import type Stripe from "stripe";
import { getStripe } from "@/app/lib/payments/stripe";
import { normalizeLocale } from "@/app/lib/i18n/dict";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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

/** 同時実行に負けた（または DB 更新に失敗した）セッションを失効させる（ベストエフォート）。 */
async function expireNewSession(stripe: Stripe, sessionId: string): Promise<void> {
  try {
    await stripe.checkout.sessions.expire(sessionId);
  } catch (e) {
    console.warn("[payments] failed to expire duplicate session:", sessionId, e instanceof Error ? e.message : e);
  }
}

/**
 * POST /api/payments/checkout
 * body: { reservation_id }
 *
 * 予約作成後に Stripe Checkout Session を作り、決済ページの URL を返す。
 * - 決済が無効な環境では 503（画面側もボタンを出さない）
 * - 金額は reservations.total_price（税込）をそのまま使う
 * - open な既存セッションがあれば再利用する（二重作成しない）
 */
export async function POST(req: NextRequest) {
  if (!paymentsEnabled()) {
    return NextResponse.json({ error: "payments_disabled" }, { status: 503 });
  }
  const stripe = getStripe();
  if (!stripe) {
    return NextResponse.json({ error: "payments_disabled" }, { status: 503 });
  }

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let body: { reservation_id?: string } = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const reservationId = body.reservation_id;
  if (!reservationId) {
    return NextResponse.json({ error: "reservation_id is required" }, { status: 400 });
  }

  const { data: reservation, error } = await supabase
    .from("reservations")
    .select("*")
    .eq("id", reservationId)
    .eq("user_id", user.id)
    .maybeSingle();

  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  if (!reservation) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const r = reservation as CheckoutReservation;
  const decision = canStartCheckout(r);
  if (!decision.ok) {
    return NextResponse.json({ error: decision.reason }, { status: 409 });
  }

  const admin = createAdminClient();

  // ---- 既存セッションの再利用（未払いで開いているものだけ） ----
  if (r.stripe_checkout_session_id) {
    try {
      const existing = await stripe.checkout.sessions.retrieve(r.stripe_checkout_session_id);
      if (shouldReuseCheckoutSession({ status: existing.status, url: existing.url })) {
        return NextResponse.json({ url: existing.url, reused: true });
      }
    } catch (e) {
      // 削除済み・別アカウント等は作り直す
      console.warn("[payments] existing session lookup failed:", e instanceof Error ? e.message : e);
    }
  }

  const { data: profile } = await admin
    .from("profiles")
    .select("locale")
    .eq("id", user.id)
    .maybeSingle();

  try {
    const params = buildCheckoutSessionParams({
      reservation: r,
      baseUrl: appBaseUrl(),
      customerEmail: user.email ?? null,
      locale: normalizeLocale(profile?.locale),
      paymentMethodConfiguration: process.env.STRIPE_PAYMENT_METHOD_CONFIGURATION_ID ?? null,
    });
    const session = await stripe.checkout.sessions.create(params);

    // 二重クリックで 2 本のセッションを作らない: まだ session が付いていない予約だけ更新する。
    // 負けた側は自分が作ったセッションを失効させ、勝った側の URL を返す。
    const { data: attached, error: attachErr } = await admin
      .from("reservations")
      .update({ stripe_checkout_session_id: session.id })
      .eq("id", r.id)
      .is("stripe_checkout_session_id", null)
      .select("id")
      .maybeSingle();

    if (attachErr) {
      console.error("[payments] failed to attach checkout session:", attachErr.message);
      await expireNewSession(stripe, session.id);
      return NextResponse.json({ error: "session_attach_failed" }, { status: 500 });
    }

    if (!attached) {
      // 別のリクエストが先にセッションを付けた（同時実行）。自分の分は使わない。
      await expireNewSession(stripe, session.id);
      const { data: winner } = await admin
        .from("reservations")
        .select("stripe_checkout_session_id")
        .eq("id", r.id)
        .maybeSingle();
      const winnerId = winner?.stripe_checkout_session_id ?? null;
      if (winnerId) {
        try {
          const existing = await stripe.checkout.sessions.retrieve(winnerId);
          if (shouldReuseCheckoutSession({ status: existing.status, url: existing.url })) {
            return NextResponse.json({ url: existing.url, reused: true });
          }
        } catch (e) {
          console.warn("[payments] winner session lookup failed:", e instanceof Error ? e.message : e);
        }
      }
      return NextResponse.json({ error: "checkout_in_progress" }, { status: 409 });
    }

    if (!session.url) {
      return NextResponse.json({ error: "session_url_missing" }, { status: 502 });
    }
    return NextResponse.json({ url: session.url, session_id: session.id });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("[payments] checkout session create failed:", msg);
    return NextResponse.json({ error: msg }, { status: 502 });
  }
}
