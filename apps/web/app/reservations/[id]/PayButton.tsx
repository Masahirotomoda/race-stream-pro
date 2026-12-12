"use client";

import { useState } from "react";
import { fillTemplate } from "@/app/lib/i18n/dict";

type Labels = {
  pay: string;
  paying: string;
  pay_error: string;
};

/**
 * 予約詳細の「お支払いへ進む」ボタン。
 * Checkout Session を作り、返ってきた URL へ遷移する。
 */
export default function PayButton({
  reservationId,
  labels,
}: {
  reservationId: string;
  labels: Labels;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function handleClick() {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/payments/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reservation_id: reservationId }),
      });
      const json = (await res.json().catch(() => null)) as { url?: string; error?: string } | null;
      if (!res.ok || !json?.url) throw new Error(json?.error ?? `HTTP ${res.status}`);
      window.location.href = json.url;
    } catch (e) {
      setError(
        fillTemplate(labels.pay_error, {
          error: e instanceof Error ? e.message : String(e),
        })
      );
      setLoading(false);
    }
  }

  return (
    <div>
      <button
        type="button"
        onClick={handleClick}
        disabled={loading}
        style={{
          padding: "12px 28px",
          borderRadius: 6,
          fontSize: 15,
          fontWeight: 700,
          border: "none",
          background: loading ? "#333" : "linear-gradient(135deg, #e63946, #c1121f)",
          color: loading ? "#777" : "#fff",
          cursor: loading ? "not-allowed" : "pointer",
        }}
      >
        {loading ? labels.paying : labels.pay}
      </button>
      {error && (
        <div style={{ marginTop: 10, fontSize: 13, color: "#ef4444" }}>{error}</div>
      )}
    </div>
  );
}
