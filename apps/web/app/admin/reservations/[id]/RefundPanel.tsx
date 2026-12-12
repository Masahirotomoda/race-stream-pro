"use client";

import { useState } from "react";

const STATUS_COLOR: Record<string, string> = {
  unpaid: "#f59e0b",
  paid: "#22c55e",
  refunded: "#9ca3af",
  failed: "#ef4444",
};

const STATUS_LABEL: Record<string, string> = {
  unpaid: "未払い",
  paid: "支払い済み",
  refunded: "返金済み",
  failed: "支払い失敗",
};

function fmt(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
}

/**
 * 管理画面の決済・返金パネル（管理者専用のため日本語のみ）。
 * `payment_status=paid` のときだけ全額返金ボタンを出す。
 */
export default function RefundPanel({
  reservationId,
  paymentStatus,
  amountPaid,
  paidAt,
  receiptUrl,
}: {
  reservationId: string;
  paymentStatus: string | null;
  amountPaid: number | null;
  paidAt: string | null;
  receiptUrl: string | null;
}) {
  const [status, setStatus] = useState(paymentStatus ?? "unpaid");
  const [confirming, setConfirming] = useState(false);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const color = STATUS_COLOR[status] ?? "#9ca3af";
  const statusLabel = STATUS_LABEL[status] ?? status;

  async function handleRefund() {
    setLoading(true);
    setError("");
    setMessage("");
    try {
      const res = await fetch(`/api/admin/reservations/${reservationId}/refund`, {
        method: "POST",
      });
      const json = (await res.json().catch(() => null)) as
        | { error?: string; already_refunded?: boolean; warning?: string }
        | null;
      if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
      setStatus("refunded");
      setMessage("返金しました。");
      setConfirming(false);
    } catch (e) {
      setError(`返金できませんでした: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div>
      <div style={{ display: "flex", gap: 24, flexWrap: "wrap", marginBottom: 14 }}>
        <div>
          <div style={{ fontSize: 12, color: "hsl(var(--muted-foreground))", marginBottom: 4 }}>支払い状況</div>
          <span style={{ fontSize: 13, fontWeight: 700, color, border: `1px solid ${color}66`, background: `${color}1a`, borderRadius: 20, padding: "3px 12px" }}>
            {statusLabel}
          </span>
        </div>
        <div>
          <div style={{ fontSize: 12, color: "hsl(var(--muted-foreground))", marginBottom: 4 }}>入金額</div>
          <div style={{ fontSize: 14, fontWeight: 700 }}>{amountPaid != null ? `¥${Number(amountPaid).toLocaleString()}` : "-"}</div>
        </div>
        <div>
          <div style={{ fontSize: 12, color: "hsl(var(--muted-foreground))", marginBottom: 4 }}>入金日時</div>
          <div style={{ fontSize: 13 }}>{fmt(paidAt)}</div>
        </div>
      </div>

      {receiptUrl && (
        <a href={receiptUrl} target="_blank" rel="noreferrer" style={{ display: "inline-block", fontSize: 13, color: "#60a5fa", marginBottom: 12 }}>
          領収書を見る →
        </a>
      )}

      {status === "paid" && (
        <div>
          {!confirming ? (
            <button
              type="button"
              onClick={() => setConfirming(true)}
              style={{ padding: "10px 22px", borderRadius: 6, fontSize: 13, fontWeight: 700, border: "1px solid rgba(239,68,68,0.4)", background: "rgba(239,68,68,0.1)", color: "#ef4444", cursor: "pointer" }}
            >
              全額返金する
            </button>
          ) : (
            <div style={{ background: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.3)", borderRadius: 8, padding: 14 }}>
              <p style={{ margin: "0 0 12px", fontSize: 13, fontWeight: 700, color: "#ef4444" }}>全額を返金します。よろしいですか？</p>
              <div style={{ display: "flex", gap: 10 }}>
                <button
                  type="button"
                  onClick={() => setConfirming(false)}
                  disabled={loading}
                  style={{ flex: 1, padding: "9px 0", borderRadius: 6, fontSize: 13, fontWeight: 600, border: "1px solid #333", background: "transparent", color: "#bbb", cursor: "pointer" }}
                >
                  戻る
                </button>
                <button
                  type="button"
                  onClick={handleRefund}
                  disabled={loading}
                  style={{ flex: 1, padding: "9px 0", borderRadius: 6, fontSize: 13, fontWeight: 700, border: "none", background: "#e63946", color: "#fff", cursor: loading ? "not-allowed" : "pointer", opacity: loading ? 0.7 : 1 }}
                >
                  {loading ? "返金処理中…" : "全額返金する"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {message && <div style={{ marginTop: 10, fontSize: 13, color: "#22c55e" }}>{message}</div>}
      {error && <div style={{ marginTop: 10, fontSize: 13, color: "#ef4444" }}>{error}</div>}
    </div>
  );
}
