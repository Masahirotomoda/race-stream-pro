"use client";

import { useEffect, useState } from "react";
import LogoutButton from "@/app/components/LogoutButton";
import { useRouter, useParams } from "next/navigation";
import { createBrowserClient } from "@supabase/ssr";
import CalendarPicker from "@/app/components/CalendarPicker";
import { isVmPlanKey } from "@/app/lib/vm/plan";
import { canDeleteVm, canRetryProvision } from "@/app/lib/vm/status-view";
import RefundPanel from "./RefundPanel";

type Plan = { key: string; name: string; price_per_15m: number };
type Reservation = {
  id: string; name: string; plan_key: string;
  start_at: string; end_at: string;
  stream_url?: string; obs_scene?: string; notes?: string;
  status: string; total_price: number; user_id: string;
  payment_status?: string | null;
  amount_paid?: number | null;
  paid_at?: string | null;
  stripe_receipt_url?: string | null;
};

function supabase() {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
  );
}

function toPickerValue(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function calcPrice(plan: Plan | undefined, s: string, e: string): number {
  if (!plan || !s || !e) return 0;
  const diff = (new Date(e).getTime() - new Date(s).getTime()) / (15 * 60 * 1000);
  return diff > 0 ? diff * plan.price_per_15m : 0;
}

function minPlusFifteen(val: string): string {
  const d = new Date(val);
  d.setMinutes(d.getMinutes() + 15);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

type VmOpsState = {
  provision_status:   string | null;
  job_status:         string | null;
  job_attempts:       number;
  job_max_attempts?:  number;
  job_created_at?:    string | null;
  job_error:          string | null;
  is_admin:           boolean;
  active_job:         { id: string; action: string; status: string } | null;
};

const PROVISION_STATUS_LABEL: Record<string, string> = {
  queued:         "起動待ち",
  provisioning:   "起動中",
  provisioned:    "払い出し済み",
  deprovisioning: "削除中",
  deprovisioned:  "削除済み",
  failed:         "失敗",
};

const SKIP_REASON_LABEL: Record<string, string> = {
  not_found:       "予約が見つかりません",
  not_vm_plan:     "VM プランではありません",
  already_active:  "すでに実行中です（二重実行はしません）",
  already_done:    "すでに払い出し済みです",
  cooldown:        "直前に実行済みです。少し待ってからお試しください",
  nothing_to_remove: "削除する VM がありません",
  already_removed: "すでに削除済みです",
  deprovisioning:  "削除処理中です",
};

const STATUS_OPTIONS = [
  { value: "pending",   label: "保留中",     color: "#f59e0b" },
  { value: "confirmed", label: "確定",       color: "#22c55e" },
  { value: "cancelled", label: "キャンセル", color: "#ef4444" },
];

const PLAN_COLOR: Record<string, string> = {
  srt_only: "#60a5fa",
  srt_obs:  "#f59e0b",
};

export default function AdminEditReservationPage() {
  const router = useRouter();
  const params = useParams();
  const id = params.id as string;

  const [plans, setPlans] = useState<Plan[]>([]);
  const [original, setOriginal] = useState<Reservation | null>(null);
  const [startVal, setStartVal] = useState("");
  const [endVal, setEndVal] = useState("");
  const [status, setStatus] = useState("pending");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [error, setError] = useState("");

  // 払い出しの運用操作
  const [vmState, setVmState] = useState<VmOpsState | null>(null);
  const [opsBusy, setOpsBusy] = useState<null | "retry" | "delete">(null);
  const [opsConfirm, setOpsConfirm] = useState<null | "retry" | "delete">(null);
  const [opsMessage, setOpsMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const selectedPlan = plans.find(p => p.key === original?.plan_key);
  const newPrice = calcPrice(selectedPlan, startVal, endVal);
  const originalPrice = original?.total_price ?? 0;
  const priceDiff = newPrice - originalPrice;

  useEffect(() => {
    const sb = supabase();
    Promise.all([
      sb.from("plans").select("*").eq("is_active", true),
      sb.from("reservations").select("*, plans(name, price_per_15m)").eq("id", id).single(),
    ]).then(([plansRes, resRes]) => {
      if (plansRes.data) setPlans(plansRes.data);
      if (resRes.data) {
        const r = resRes.data as Reservation;
        setOriginal(r);
        setStartVal(toPickerValue(r.start_at));
        setEndVal(toPickerValue(r.end_at));
        setStatus(r.status);
      }
      setLoading(false);
    });
  }, [id]);

  async function fetchVmState() {
    try {
      const res = await fetch(`/api/reservations/${id}/provision-status`, { cache: "no-store" });
      if (!res.ok) return;
      setVmState(await res.json());
    } catch {
      // 状態が取れなくても編集操作は続けられる
    }
  }

  useEffect(() => {
    if (!original || !isVmPlanKey(original.plan_key)) return;
    fetchVmState();
    const timer = setInterval(fetchVmState, 15_000);
    return () => clearInterval(timer);
  }, [id, original?.plan_key]);

  async function handleVmAction(kind: "retry" | "delete") {
    setOpsBusy(kind);
    setOpsMessage(null);
    try {
      const res =
        kind === "retry"
          ? await fetch(`/api/admin/reservations/${id}/vm-provision`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "retry-provision" }),
            })
          : await fetch(`/api/admin/reservations/${id}/vm-provision`, { method: "DELETE" });

      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);

      if (json?.skipped) {
        setOpsMessage({
          ok: false,
          text: `実行しませんでした: ${SKIP_REASON_LABEL[json.reason] ?? json.reason}`,
        });
      } else {
        setOpsMessage({
          ok: true,
          text:
            kind === "retry"
              ? "払い出しジョブを queued に戻しました。次回の cron 実行で処理されます。"
              : "削除ジョブを queued に積みました。次回の cron 実行で処理されます。",
        });
      }
      await fetchVmState();
    } catch (e) {
      setOpsMessage({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setOpsBusy(null);
      setOpsConfirm(null);
    }
  }

  async function handleConfirmOnly() {
    setSaving(true);
    setError("");
    try {
      const res = await fetch(`/api/admin/reservations/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "confirmed" }),
      });
      const ct = res.headers.get("content-type") ?? "";
      const raw = await res.text();
      const json = ct.includes("application/json") ? JSON.parse(raw) : null;
      if (!res.ok) throw new Error(json?.error ?? raw.slice(0, 200));
      router.push("/admin/reservations");
    } catch (e: any) {
      setError(e?.message ?? String(e));
      setSaving(false);
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!startVal || !endVal) { setError("開始・終了日時を選択してください"); return; }
    if (new Date(endVal) <= new Date(startVal)) { setError("終了日時は開始日時より後にしてください"); return; }
    setSaving(true); setError("");
    try {
      const res = await fetch(`/api/admin/reservations/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          start_at: new Date(startVal).toISOString(),
          end_at:   new Date(endVal).toISOString(),
          total_price: newPrice,
          status,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "更新に失敗しました");
      router.push("/admin/reservations");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "エラーが発生しました");
      setSaving(false);
    }
  }

  async function handleDelete() {
    setDeleting(true);
    try {
      const res = await fetch(`/api/admin/reservations/${id}`, { method: "DELETE" });
      if (!res.ok) { const j = await res.json(); throw new Error(j.error ?? "削除に失敗しました"); }
      router.push("/admin/reservations");
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "エラーが発生しました");
      setDeleting(false);
      setShowDeleteConfirm(false);
    }
  }

  if (loading) return (
    <div style={{ minHeight: "100vh", background: "hsl(var(--background))", display: "flex", alignItems: "center", justifyContent: "center", color: "hsl(var(--muted-foreground))" }}>
      読み込み中…
    </div>
  );

  return (
    <div style={{ minHeight: "100vh", background: "hsl(var(--background))", color: "hsl(var(--foreground))" }}>
      {/* Header */}
      <header style={{ background: "#111", borderBottom: "1px solid #222", padding: "0 24px", height: 56, display: "flex", justifyContent: "space-between", alignItems: "center", position: "sticky", top: 0, zIndex: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontSize: 22 }}>🏁</span>
            <span style={{ fontWeight: 800, fontSize: 16, letterSpacing: "0.05em", color: "#e63946" }}>RACE STREAM PRO</span>
          </div>
          <span style={{ fontSize: 13, color: "hsl(var(--muted-foreground))", padding: "2px 10px", background: "rgba(230,57,70,0.12)", border: "1px solid rgba(230,57,70,0.3)", borderRadius: 20 }}>管理者</span>
        </div>
        <LogoutButton />
      </header>

      <main style={{ maxWidth: 680, margin: "0 auto", padding: "32px 24px" }}>
        <a href="/admin/reservations" style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, color: "hsl(var(--muted-foreground))", textDecoration: "none", marginBottom: 24 }}>← 予約一覧に戻る</a>

        {/* 予約情報カード（読み取り専用） */}
        <div style={{ background: "#111", border: "1px solid #222", borderRadius: 12, overflow: "hidden", marginBottom: 16 }}>
          <div style={{ height: 3, background: "linear-gradient(90deg, #e63946, #ff6b6b, transparent)" }} />
          <div style={{ padding: "18px 24px" }}>
            <div style={{ fontSize: 13, color: "hsl(var(--muted-foreground))", marginBottom: 4 }}>予約名</div>
            <div style={{ fontSize: 18, fontWeight: 800 }}>{original?.name}</div>
            <div style={{ marginTop: 10, display: "flex", gap: 10, flexWrap: "wrap" }}>
              <span style={{ fontSize: 13, fontWeight: 700, color: PLAN_COLOR[original?.plan_key ?? ""] ?? "#aaa" }}>
                {plans.find(p => p.key === original?.plan_key)?.name ?? original?.plan_key}
              </span>
              <span style={{ fontSize: 13, color: "hsl(var(--muted-foreground))" }}>
                ¥{original?.plan_key ? (plans.find(p => p.key === original.plan_key)?.price_per_15m ?? 0).toLocaleString() : 0} / 15分
              </span>
            </div>
          </div>
        </div>

        {/* 編集フォーム */}
        <div style={{ background: "#111", border: "1px solid #222", borderRadius: 12, overflow: "hidden", marginBottom: 16 }}>
          <div style={{ padding: "14px 24px", borderBottom: "1px solid #1e1e1e", fontSize: 13, fontWeight: 700, color: "hsl(var(--muted-foreground))", letterSpacing: "0.08em", textTransform: "uppercase" }}>時間・ステータス変更</div>
          <div style={{ padding: "20px 24px" }}>
            {error && (
              <div style={{ background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.3)", borderRadius: 6, padding: "10px 14px", marginBottom: 20, fontSize: 13, color: "#ef4444" }}>
                {error}
              </div>
            )}

            <form onSubmit={handleSave} style={{ display: "flex", flexDirection: "column", gap: 20 }}>

              {/* 開始日時 */}
              <CalendarPicker
                label="開始日時 *"
                value={startVal}
                onChange={val => { setStartVal(val); setEndVal(""); }}
              />

              {/* 終了日時 */}
              <CalendarPicker
                label="終了日時 *"
                value={endVal}
                onChange={setEndVal}
                minDatetime={startVal ? minPlusFifteen(startVal) : undefined}
                disabled={!startVal}
              />

              {/* 料金変化プレビュー */}
              {startVal && endVal && (
                <div style={{ background: "#1a1a1a", border: `1px solid ${priceDiff !== 0 ? "rgba(230,57,70,0.3)" : "#2a2a2a"}`, borderRadius: 8, padding: "14px 18px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: priceDiff !== 0 ? 8 : 0 }}>
                    <span style={{ fontSize: 13, color: "hsl(var(--muted-foreground))" }}>新しい料金</span>
                    <span style={{ fontSize: 20, fontWeight: 800, color: "#e63946" }}>¥{newPrice.toLocaleString()}</span>
                  </div>
                  {priceDiff !== 0 && (
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingTop: 8, borderTop: "1px solid #222" }}>
                      <span style={{ fontSize: 13, color: "hsl(var(--muted-foreground))" }}>元の料金</span>
                      <span style={{ fontSize: 13, color: "hsl(var(--muted-foreground))", textDecoration: "line-through" }}>¥{originalPrice.toLocaleString()}</span>
                    </div>
                  )}
                  {priceDiff !== 0 && (
                    <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 6 }}>
                      <span style={{ fontSize: 13, fontWeight: 700, color: priceDiff > 0 ? "#22c55e" : "#ef4444" }}>
                        {priceDiff > 0 ? "+" : ""}¥{priceDiff.toLocaleString()}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {/* ステータス */}
              <div>
                <label style={{ fontSize: 13, fontWeight: 700, color: "hsl(var(--muted-foreground))", letterSpacing: "0.08em", textTransform: "uppercase", display: "block", marginBottom: 10 }}>ステータス</label>
                <div style={{ display: "flex", gap: 8 }}>
                  {STATUS_OPTIONS.map((opt) => (
                    <button key={opt.value} type="button" onClick={() => setStatus(opt.value)}
                      style={{ flex: 1, padding: "10px 8px", borderRadius: 6, fontSize: 13, fontWeight: 700, border: `1px solid ${status === opt.value ? opt.color : "#2a2a2a"}`, background: status === opt.value ? `${opt.color}20` : "transparent", color: status === opt.value ? opt.color : "#666", cursor: "pointer", transition: "all 0.15s" }}>
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* 保存ボタン */}
              <button type="submit" disabled={saving}
                style={{ padding: "13px 0", borderRadius: 6, fontSize: 14, fontWeight: 700, border: "none", background: saving ? "#333" : "linear-gradient(135deg, #e63946, #c1121f)", color: saving ? "#666" : "#fff", cursor: saving ? "not-allowed" : "pointer", transition: "all 0.2s" }}>
                {saving ? "保存中…" : "変更を保存する"}
              </button>
              <button type="button" onClick={handleConfirmOnly} disabled={saving}
                style={{ padding: "13px 0", borderRadius: 6, fontSize: 14, fontWeight: 700, border: "none", background: saving ? "#333" : "linear-gradient(135deg, #e63946, #c1121f)", color: saving ? "#666" : "#fff", cursor: saving ? "not-allowed" : "pointer", transition: "all 0.2s" }}>
                確定する（日時変更なし）
              </button>              
            </form>
          </div>
        </div>

        {/* 払い出しの運用操作（VM プランのみ） */}
        {original && isVmPlanKey(original.plan_key) && (() => {
          const activeJob = Boolean(vmState?.active_job);
          const retryOk = canRetryProvision({
            provisionStatus: vmState?.provision_status ?? null,
            activeJob,
          });
          const deleteOk = canDeleteVm({
            provisionStatus: vmState?.provision_status ?? null,
            activeJob,
          });
          return (
            <div style={{ background: "#111", border: "1px solid #222", borderRadius: 12, overflow: "hidden", marginBottom: 16 }}>
              <div style={{ padding: "14px 24px", borderBottom: "1px solid #1e1e1e", fontSize: 13, fontWeight: 700, color: "hsl(var(--muted-foreground))", letterSpacing: "0.08em", textTransform: "uppercase" }}>
                払い出し操作
              </div>
              <div style={{ padding: "20px 24px" }}>
                {!vmState ? (
                  <p style={{ margin: 0, fontSize: 13, color: "hsl(var(--muted-foreground))" }}>状態を取得中…</p>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                    <div style={{ display: "grid", gridTemplateColumns: "140px 1fr", gap: 8, fontSize: 13 }}>
                      <span style={{ color: "hsl(var(--muted-foreground))" }}>VM の状態</span>
                      <span style={{ fontWeight: 700 }}>
                        {PROVISION_STATUS_LABEL[vmState.provision_status ?? ""] ?? "未払い出し"}
                        {activeJob && (
                          <span style={{ marginLeft: 8, fontSize: 12, fontWeight: 600, color: "#f59e0b" }}>
                            （{vmState.active_job?.action} 実行中）
                          </span>
                        )}
                      </span>
                      <span style={{ color: "hsl(var(--muted-foreground))" }}>直近ジョブ</span>
                      <span>
                        {vmState.job_status ?? "—"}
                        {vmState.job_attempts > 0 && (
                          <span style={{ marginLeft: 8, fontSize: 12, color: "#888" }}>
                            試行 {vmState.job_attempts}/{vmState.job_max_attempts ?? 3}
                          </span>
                        )}
                        {vmState.job_created_at && (
                          <span style={{ marginLeft: 8, fontSize: 12, color: "#666" }}>
                            {new Date(vmState.job_created_at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}
                          </span>
                        )}
                      </span>
                      {vmState.job_error && (
                        <>
                          <span style={{ color: "hsl(var(--muted-foreground))" }}>last_error</span>
                          <span style={{ fontFamily: "monospace", fontSize: 11, color: "#f87171", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                            {vmState.job_error}
                          </span>
                        </>
                      )}
                    </div>

                    {opsMessage && (
                      <div style={{ background: opsMessage.ok ? "rgba(34,197,94,0.1)" : "rgba(239,68,68,0.1)", border: `1px solid ${opsMessage.ok ? "rgba(34,197,94,0.3)" : "rgba(239,68,68,0.3)"}`, borderRadius: 6, padding: "10px 14px", fontSize: 13, color: opsMessage.ok ? "#22c55e" : "#ef4444" }}>
                        {opsMessage.text}
                      </div>
                    )}

                    {opsConfirm ? (
                      <div style={{ background: "rgba(245,158,11,0.08)", border: "1px solid rgba(245,158,11,0.3)", borderRadius: 8, padding: 16 }}>
                        <p style={{ margin: "0 0 12px", fontSize: 13, fontWeight: 700, color: "#f59e0b" }}>
                          {opsConfirm === "retry"
                            ? "払い出しを再実行します。失敗したジョブを queued に戻して再投入します。よろしいですか？"
                            : "VM を今すぐ削除します。実行中の配信は停止します。よろしいですか？"}
                        </p>
                        <div style={{ display: "flex", gap: 10 }}>
                          <button type="button" onClick={() => setOpsConfirm(null)}
                            style={{ flex: 1, padding: "10px 0", borderRadius: 6, fontSize: 13, fontWeight: 600, border: "1px solid #333", background: "transparent", color: "#bbb", cursor: "pointer" }}>
                            戻る
                          </button>
                          <button type="button" onClick={() => handleVmAction(opsConfirm)} disabled={opsBusy !== null}
                            style={{ flex: 1, padding: "10px 0", borderRadius: 6, fontSize: 13, fontWeight: 700, border: "none", background: opsConfirm === "delete" ? "#e63946" : "#f59e0b", color: "#fff", cursor: opsBusy ? "not-allowed" : "pointer", opacity: opsBusy ? 0.7 : 1 }}>
                            {opsBusy ? "実行中…" : "実行する"}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                        <button type="button" onClick={() => setOpsConfirm("retry")} disabled={!retryOk || opsBusy !== null}
                          style={{ padding: "10px 20px", borderRadius: 6, fontSize: 13, fontWeight: 700, border: "1px solid rgba(245,158,11,0.4)", background: "rgba(245,158,11,0.12)", color: retryOk ? "#f59e0b" : "#666", cursor: retryOk && !opsBusy ? "pointer" : "not-allowed" }}>
                          🔁 払い出しを再実行
                        </button>
                        <button type="button" onClick={() => setOpsConfirm("delete")} disabled={!deleteOk || opsBusy !== null}
                          style={{ padding: "10px 20px", borderRadius: 6, fontSize: 13, fontWeight: 700, border: "1px solid rgba(239,68,68,0.4)", background: "rgba(239,68,68,0.1)", color: deleteOk ? "#ef4444" : "#666", cursor: deleteOk && !opsBusy ? "pointer" : "not-allowed" }}>
                          🗑 VM を今すぐ削除
                        </button>
                      </div>
                    )}
                    <p style={{ margin: 0, fontSize: 11, color: "#666" }}>
                      ※ 実行中ジョブがあるときはボタンを無効化しています。同じ操作の連打はサーバー側でも拒否します。
                    </p>
                  </div>
                )}
              </div>
            </div>
          );
        })()}

        {/* 決済・返金 */}
        <div style={{ background: "#111", border: "1px solid #222", borderRadius: 12, overflow: "hidden", marginBottom: 16 }}>
          <div style={{ padding: "14px 24px", borderBottom: "1px solid #1e1e1e", fontSize: 13, fontWeight: 700, color: "hsl(var(--muted-foreground))", letterSpacing: "0.08em", textTransform: "uppercase" }}>決済・返金</div>
          <div style={{ padding: "20px 24px" }}>
            <RefundPanel
              reservationId={id}
              paymentStatus={original?.payment_status ?? "unpaid"}
              amountPaid={original?.amount_paid ?? null}
              paidAt={original?.paid_at ?? null}
              receiptUrl={original?.stripe_receipt_url ?? null}
            />
          </div>
        </div>

        {/* 危険操作ゾーン：削除 */}
        <div style={{ background: "#111", border: "1px solid rgba(239,68,68,0.2)", borderRadius: 12, overflow: "hidden" }}>
          <div style={{ padding: "14px 24px", borderBottom: "1px solid #1e1e1e", fontSize: 13, fontWeight: 700, color: "#ef4444", letterSpacing: "0.08em", textTransform: "uppercase" }}>⚠ 危険な操作</div>
          <div style={{ padding: "20px 24px" }}>
            <p style={{ margin: "0 0 16px", fontSize: 13, color: "hsl(var(--muted-foreground))" }}>削除すると元に戻せません。慎重に操作してください。</p>
            {!showDeleteConfirm ? (
              <button onClick={() => setShowDeleteConfirm(true)}
                style={{ padding: "10px 24px", borderRadius: 6, fontSize: 14, fontWeight: 700, border: "1px solid rgba(239,68,68,0.4)", background: "rgba(239,68,68,0.1)", color: "#ef4444", cursor: "pointer" }}>
                この予約を削除する
              </button>
            ) : (
              <div style={{ background: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.3)", borderRadius: 8, padding: 16 }}>
                <p style={{ margin: "0 0 14px", fontSize: 13, fontWeight: 700, color: "#ef4444" }}>本当に削除しますか？この操作は取り消せません。</p>
                <div style={{ display: "flex", gap: 10 }}>
                  <button onClick={() => setShowDeleteConfirm(false)}
                    style={{ flex: 1, padding: "10px 0", borderRadius: 6, fontSize: 13, fontWeight: 600, border: "1px solid #333", background: "transparent", color: "#bbb", cursor: "pointer" }}>
                    キャンセル
                  </button>
                  <button onClick={handleDelete} disabled={deleting}
                    style={{ flex: 1, padding: "10px 0", borderRadius: 6, fontSize: 13, fontWeight: 700, border: "none", background: "#e63946", color: "hsl(var(--foreground))", cursor: deleting ? "not-allowed" : "pointer", opacity: deleting ? 0.7 : 1 }}>
                    {deleting ? "削除中…" : "削除確定"}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
