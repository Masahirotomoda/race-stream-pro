import { NextRequest, NextResponse } from "next/server";
import type Stripe from "stripe";
import { createAdminClient } from "@/app/lib/supabase/admin-client";
import { stripeWebhookSecret } from "@/app/lib/payments/config";
import { getStripe } from "@/app/lib/payments/stripe";
import { buildRefundParams } from "@/app/lib/payments/refund";
import { enqueueProvisionJob } from "@/app/lib/vm/jobs";
import {
  processStripeEvent,
  shouldReclaimStaleClaim,
  type ApplyResult,
  type ClaimResult,
  type WebhookStore,
} from "@/app/lib/payments/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 入金前の状態だけを対象にした更新条件（paid / refunded を巻き戻さない）。 */
const PAYABLE_OR = "payment_status.is.null,payment_status.eq.unpaid,payment_status.eq.failed";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Stripe のメタデータから来た予約 ID が実在するときだけ返す。
 * 消えた予約 ID をそのまま事件テーブルへ入れると FK 違反（23503）で恒久 500 になる。
 */
async function existingReservationId(
  admin: ReturnType<typeof createAdminClient>,
  reservationId: string | null
): Promise<string | null> {
  if (!reservationId || !UUID_RE.test(reservationId)) return null;
  const { data } = await admin
    .from("reservations")
    .select("id")
    .eq("id", reservationId)
    .maybeSingle();
  return data?.id ?? null;
}

/**
 * キャンセル済みなのに支払いが成立した予約（30 分自動キャンセルと入金の競合）を返金する。
 * 返金に失敗しても予約は触らず、運用（管理画面の返金）で拾えるようログに残す。
 */
async function refundCancelledAfterPayment(
  admin: ReturnType<typeof createAdminClient>,
  stripe: Stripe,
  reservation: { id: string; stripe_payment_intent_id: string | null }
): Promise<void> {
  if (!reservation.stripe_payment_intent_id) {
    console.error(
      "[payments] cancelled+paid reservation has no payment_intent; manual refund needed:",
      reservation.id
    );
    return;
  }
  try {
    await stripe.refunds.create(
      buildRefundParams({
        reservationId: reservation.id,
        paymentIntentId: reservation.stripe_payment_intent_id,
      })
    );
    const { error } = await admin
      .from("reservations")
      .update({ payment_status: "refunded" })
      .eq("id", reservation.id);
    if (error) throw new Error(error.message);
    console.warn("[payments] auto-refunded payment for already cancelled reservation:", reservation.id);
  } catch (e) {
    console.error(
      "[payments] auto-refund failed (manual refund needed):",
      reservation.id,
      e instanceof Error ? e.message : e
    );
  }
}

/**
 * Supabase と Stripe を使った webhook の副作用。
 * アプリ側の処理はすべて冪等（同じイベント・同じ更新を繰り返しても結果が変わらない）。
 */
function createStore(stripe: Stripe): WebhookStore {
  const admin = createAdminClient();

  return {
    async claimEvent({ eventId, type, reservationId }): Promise<ClaimResult> {
      // 消えた予約・不正な ID で FK 23503 にしない（存在しなければ null で記録する）
      const safeReservationId = await existingReservationId(admin, reservationId);

      const { error } = await admin.from("stripe_payment_events").insert({
        event_id: eventId,
        type,
        reservation_id: safeReservationId,
        status: "received",
      });
      if (!error) return "claimed";

      // 23505 = 主キー重複（再送）。処理済みなら duplicate。
      if (error.code === "23505") {
        const { data: existing, error: readErr } = await admin
          .from("stripe_payment_events")
          .select("status, received_at")
          .eq("event_id", eventId)
          .maybeSingle();
        if (readErr) {
          console.error("[stripe] failed to read claimed event:", readErr.message);
          return "error";
        }
        // claim したままプロセスが落ちた残骸だけ取り直す（適用は冪等なので安全）
        if (!shouldReclaimStaleClaim(existing, new Date())) return "duplicate";

        const { data: reclaimed, error: reclaimErr } = await admin
          .from("stripe_payment_events")
          .update({ received_at: new Date().toISOString() })
          .eq("event_id", eventId)
          .eq("status", "received")
          .select("event_id")
          .maybeSingle();
        if (reclaimErr) {
          console.error("[stripe] failed to reclaim stale event:", reclaimErr.message);
          return "error";
        }
        if (reclaimed) {
          console.warn("[stripe] reclaimed stale event claim:", eventId);
          return "claimed";
        }
        return "duplicate";
      }

      // 23503 = FK 違反（読み取り後に予約が消えた）。予約なしで記録して 500 ループを止める。
      if (error.code === "23503") {
        const { error: retryErr } = await admin.from("stripe_payment_events").insert({
          event_id: eventId,
          type,
          reservation_id: null,
          status: "received",
        });
        if (!retryErr) return "claimed";
        if (retryErr.code === "23505") return "duplicate";
        console.error("[stripe] failed to claim event (fk retry):", retryErr.message);
        return "error";
      }

      console.error("[stripe] failed to claim event:", error.message);
      return "error";
    },

    async releaseEvent(eventId) {
      const { error } = await admin.from("stripe_payment_events").delete().eq("event_id", eventId);
      if (error) console.error("[stripe] failed to release event:", error.message);
    },

    async markProcessed(eventId) {
      const { error } = await admin
        .from("stripe_payment_events")
        .update({ status: "processed", processed_at: new Date().toISOString() })
        .eq("event_id", eventId);
      if (error) throw new Error(error.message);
    },

    async markPaid({ reservationId, paymentIntentId, amountPaid, receiptUrl }): Promise<ApplyResult> {
      const { data: current } = await admin
        .from("reservations")
        .select("id, payment_status, total_price")
        .eq("id", reservationId)
        .maybeSingle();
      if (!current) return "not_found";
      if (current.payment_status === "paid" || current.payment_status === "refunded") {
        return "already";
      }
      // 請求額（Stripe の amount_total）と DB の予約金額がずれたら気づけるようにする
      if (
        typeof amountPaid === "number" &&
        typeof current.total_price === "number" &&
        amountPaid !== current.total_price
      ) {
        console.warn(
          "[payments] amount mismatch:",
          reservationId,
          "reservation.total_price=",
          current.total_price,
          "amount_paid=",
          amountPaid
        );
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
        .select("id, status, payment_status, stripe_payment_intent_id")
        .eq("id", reservationId)
        .maybeSingle();
      if (error || !current) return;

      // 30 分の自動キャンセルと入金が競合した: お金だけ取ってキャンセルのままにしない
      if (current.status === "cancelled" && current.payment_status === "paid") {
        await refundCancelledAfterPayment(admin, stripe, current);
        return;
      }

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
