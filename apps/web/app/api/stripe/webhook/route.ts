import { NextRequest, NextResponse } from "next/server";
import type Stripe from "stripe";
import { createAdminClient } from "@/app/lib/supabase/admin-client";
import { stripeWebhookSecret } from "@/app/lib/payments/config";
import { getStripe } from "@/app/lib/payments/stripe";
import { enqueueProvisionJob } from "@/app/lib/vm/jobs";
import {
  processStripeEvent,
  type ApplyResult,
  type ClaimResult,
  type WebhookStore,
} from "@/app/lib/payments/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 入金前の状態だけを対象にした更新条件（paid / refunded を巻き戻さない）。 */
const PAYABLE_OR = "payment_status.is.null,payment_status.eq.unpaid,payment_status.eq.failed";

/**
 * Supabase と Stripe を使った webhook の副作用。
 * アプリ側の処理はすべて冪等（同じイベント・同じ更新を繰り返しても結果が変わらない）。
 */
function createStore(stripe: Stripe): WebhookStore {
  const admin = createAdminClient();

  return {
    async claimEvent({ eventId, type, reservationId }): Promise<ClaimResult> {
      const { error } = await admin.from("stripe_payment_events").insert({
        event_id: eventId,
        type,
        reservation_id: reservationId,
      });
      if (!error) return "claimed";
      // 23505 = 主キー重複（処理済みイベントの再送）
      if (error.code === "23505") return "duplicate";
      console.error("[stripe] failed to claim event:", error.message);
      return "error";
    },

    async releaseEvent(eventId) {
      const { error } = await admin.from("stripe_payment_events").delete().eq("event_id", eventId);
      if (error) console.error("[stripe] failed to release event:", error.message);
    },

    async markPaid({ reservationId, paymentIntentId, amountPaid, receiptUrl }): Promise<ApplyResult> {
      const { data: current } = await admin
        .from("reservations")
        .select("id, payment_status")
        .eq("id", reservationId)
        .maybeSingle();
      if (!current) return "not_found";
      if (current.payment_status === "paid" || current.payment_status === "refunded") {
        return "already";
      }

      const { data: updated, error } = await admin
        .from("reservations")
        .update({
          payment_status: "paid",
          paid_at: new Date().toISOString(),
          ...(typeof amountPaid === "number" ? { amount_paid: amountPaid } : {}),
          ...(paymentIntentId ? { stripe_payment_intent_id: paymentIntentId } : {}),
          ...(receiptUrl ? { stripe_receipt_url: receiptUrl } : {}),
        })
        .eq("id", reservationId)
        .or(PAYABLE_OR)
        .select("id")
        .maybeSingle();

      if (error) throw new Error(error.message);
      return updated ? "applied" : "already";
    },

    async markFailed({ reservationId, paymentIntentId }): Promise<ApplyResult> {
      const { data: current } = await admin
        .from("reservations")
        .select("id")
        .eq("id", reservationId)
        .maybeSingle();
      if (!current) return "not_found";

      const { data: updated, error } = await admin
        .from("reservations")
        .update({
          payment_status: "failed",
          ...(paymentIntentId ? { stripe_payment_intent_id: paymentIntentId } : {}),
        })
        .eq("id", reservationId)
        .or(PAYABLE_OR)
        .select("id")
        .maybeSingle();

      if (error) throw new Error(error.message);
      return updated ? "applied" : "already";
    },

    async confirmReservation(reservationId) {
      const { data: current, error } = await admin
        .from("reservations")
        .select("id, status")
        .eq("id", reservationId)
        .maybeSingle();
      if (error || !current) return;

      if (current.status === "pending") {
        const { error: updErr } = await admin
          .from("reservations")
          .update({ status: "confirmed" })
          .eq("id", reservationId)
          .eq("status", "pending");
        if (updErr) throw new Error(updErr.message);
      }

      // 入金で確定した予約も、手動確定と同じ経路で VM を払い出す
      if (current.status === "pending" || current.status === "confirmed") {
        await enqueueProvisionJob(admin, reservationId);
      }
    },

    async fetchReceiptUrl(paymentIntentId) {
      try {
        const intent = await stripe.paymentIntents.retrieve(paymentIntentId, {
          expand: ["latest_charge"],
        });
        const charge = intent.latest_charge as Stripe.Charge | null;
        return charge?.receipt_url ?? null;
      } catch (e) {
        console.warn(
          "[stripe] receipt url lookup failed:",
          e instanceof Error ? e.message : e
        );
        return null;
      }
    },
  };
}

/**
 * POST /api/stripe/webhook
 *
 * Stripe ダッシュボードで設定したエンドポイント。
 * - 署名検証（STRIPE_WEBHOOK_SECRET）に失敗したら 400
 * - 処理済みイベントの再送は 200（Stripe に再送させない）
 * - 一時的な失敗は 500（Stripe が再送する）
 */
export async function POST(req: NextRequest) {
  const secret = stripeWebhookSecret();
  if (!secret) {
    return NextResponse.json({ error: "webhook_not_configured" }, { status: 503 });
  }
  const stripe = getStripe();
  if (!stripe) {
    return NextResponse.json({ error: "payments_disabled" }, { status: 503 });
  }

  const signature = req.headers.get("stripe-signature");
  if (!signature) {
    return NextResponse.json({ error: "missing_signature" }, { status: 400 });
  }

  // 署名検証には生のボディが必要（JSON パース前に読む）
  const rawBody = await req.text();

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, secret);
  } catch (e) {
    console.error("[stripe] signature verification failed:", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: "invalid_signature" }, { status: 400 });
  }

  const result = await processStripeEvent(event, createStore(stripe));
  if (result.status === "failed") {
    console.error("[stripe] event processing failed:", result);
    return NextResponse.json({ error: "processing_failed", detail: result.reason }, { status: 500 });
  }
  return NextResponse.json(result);
}
