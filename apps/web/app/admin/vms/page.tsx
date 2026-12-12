"use client";

import { useEffect, useState, type CSSProperties } from "react";

interface VmReservation {
  id: string;
  status: string;
  provision_status: string | null;
  plan_key: string;
  gcp_instance_name: string | null;
  gcp_instance_zone: string | null;
  start_at: string;
  end_at: string;
  user_id: string;
  windows_obs: {
    rdp_host?: string;
    rdp_port?: number;
    username?: string;
    rdp_password?: string | null;
  } | null;
}

interface ProvisionJob {
  id: string;
  reservation_id: string;
  action: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

type Badge = { color: string; bg: string };

const STATUS_BADGE: Record<string, Badge> = {
  queued: { color: "#f59e0b", bg: "rgba(245,158,11,0.12)" },
  running: { color: "#60a5fa", bg: "rgba(96,165,250,0.12)" },
  succeeded: { color: "#22c55e", bg: "rgba(34,197,94,0.12)" },
  failed: { color: "#ef4444", bg: "rgba(239,68,68,0.12)" },
  // 旧データ
  error: { color: "#ef4444", bg: "rgba(239,68,68,0.12)" },
};

const PROVISION_BADGE: Record<string, Badge> = {
  queued: { color: "#f59e0b", bg: "rgba(245,158,11,0.12)" },
  provisioning: { color: "#60a5fa", bg: "rgba(96,165,250,0.12)" },
  provisioned: { color: "#22c55e", bg: "rgba(34,197,94,0.12)" },
  deprovisioning: { color: "#f59e0b", bg: "rgba(245,158,11,0.12)" },
  deprovisioned: { color: "#9ca3af", bg: "rgba(156,163,175,0.12)" },
  failed: { color: "#ef4444", bg: "rgba(239,68,68,0.12)" },
  // 旧データ
  error: { color: "#ef4444", bg: "rgba(239,68,68,0.12)" },
};

const MUTED: CSSProperties = { color: "hsl(var(--muted-foreground))" };

const card: CSSProperties = { background: "#111", border: "1px solid #222", borderRadius: 12, overflow: "hidden", marginBottom: 32 };
const cardHeader: CSSProperties = { padding: "14px 20px", borderBottom: "1px solid #1e1e1e", display: "flex", justifyContent: "space-between", alignItems: "center" };
const sectionTitle: CSSProperties = { fontSize: 13, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", ...MUTED };
const table: CSSProperties = { width: "100%", borderCollapse: "collapse", minWidth: 900 };
const th: CSSProperties = { padding: "10px 16px", fontSize: 13, fontWeight: 700, textAlign: "left", whiteSpace: "nowrap", ...MUTED };
const td: CSSProperties = { padding: "12px 16px", fontSize: 13, color: "#bbb", borderBottom: "1px solid #161616", verticalAlign: "middle" };
const mono: CSSProperties = { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12, color: "#888" };

function badgeStyle(b: Badge | undefined): CSSProperties {
  return {
    display: "inline-block",
    padding: "2px 8px",
    borderRadius: 4,
    fontSize: 12,
    fontWeight: 700,
    color: b?.color ?? "#9ca3af",
    background: b?.bg ?? "rgba(156,163,175,0.12)",
  };
}

export default function AdminVmsPage() {
  const [reservations, setReservations] = useState<VmReservation[]>([]);
  const [jobs, setJobs] = useState<ProvisionJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [jobLoading, setJobLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function fetchReservations() {
    try {
      const res = await fetch("/api/admin/vms");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setReservations(data.reservations ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "取得エラー");
    } finally {
      setLoading(false);
    }
  }

  async function fetchJobs() {
    try {
      const res = await fetch("/api/admin/vms/jobs");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setJobs(data.jobs ?? []);
    } catch {
      // ジョブ取得失敗は軽微なエラーとして無視
    } finally {
      setJobLoading(false);
    }
  }

  useEffect(() => {
    fetchReservations();
    fetchJobs();

    const interval = setInterval(() => {
      fetchReservations();
      fetchJobs();
    }, 30_000); // 30 秒ごとに自動更新

    return () => clearInterval(interval);
  }, []);

  async function handleManualProvision(reservationId: string, action: "provision" | "deprovision") {
    const label = action === "provision" ? "プロビジョニング" : "デプロビジョニング";
    if (!confirm(`予約 ${reservationId.slice(0, 8)}... を${label}しますか？`)) return;

    try {
      const method = action === "provision" ? "POST" : "DELETE";
      const res = await fetch(`/api/admin/reservations/${reservationId}/vm-provision`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: action === "provision" ? JSON.stringify({ action }) : undefined,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
      if (json?.skipped) {
        alert(`⚠ 実行しませんでした（${json.reason ?? "already active"}）`);
      } else {
        alert(`✅ ${label}ジョブをキューに追加しました`);
      }
      fetchReservations();
      fetchJobs();
    } catch (e) {
      alert(`❌ エラー: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const actionButton = (bg: string): CSSProperties => ({
    padding: "4px 10px",
    background: bg,
    color: "#fff",
    fontSize: 12,
    fontWeight: 700,
    border: "none",
    borderRadius: 6,
    cursor: "pointer",
  });

  return (
    <div style={{ minHeight: "100vh", background: "hsl(var(--background))", color: "hsl(var(--foreground))" }}>
      <main style={{ maxWidth: 1200, margin: "0 auto", padding: "32px 24px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 28, gap: 16, flexWrap: "wrap" }}>
          <div>
            <h1 style={{ margin: "0 0 4px", fontSize: 22, fontWeight: 800 }}>VM 稼働状況ダッシュボード</h1>
            <p style={{ margin: 0, fontSize: 13, ...MUTED }}>
              Windows OBS VM の払い出し状況とプロビジョニングジョブを 30 秒ごとに更新します
            </p>
          </div>
          <button
            onClick={() => { fetchReservations(); fetchJobs(); }}
            style={{ padding: "8px 16px", background: "#e63946", color: "#fff", fontSize: 13, fontWeight: 700, border: "none", borderRadius: 8, cursor: "pointer" }}
          >
            🔄 更新
          </button>
        </div>

        {/* 予約一覧テーブル */}
        <section style={card}>
          <div style={{ height: 3, background: "linear-gradient(90deg, #e63946, #ff6b6b, transparent)" }} />
          <div style={cardHeader}>
            <span style={sectionTitle}>Windows OBS 予約一覧</span>
            <span style={{ fontSize: 13, ...MUTED }}>{reservations.length} 件</span>
          </div>
          {loading ? (
            <div style={{ padding: 40, textAlign: "center", fontSize: 13, ...MUTED }}>読み込み中...</div>
          ) : error ? (
            <div style={{ padding: 40, textAlign: "center", fontSize: 13, color: "#ef4444" }}>エラー: {error}</div>
          ) : reservations.length === 0 ? (
            <div style={{ padding: 40, textAlign: "center", fontSize: 13, color: "#666" }}>対象予約なし</div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table style={table}>
                <thead>
                  <tr style={{ borderBottom: "1px solid #1e1e1e" }}>
                    {["予約 ID", "予約ステータス", "VM ステータス", "GCP インスタンス", "RDP 接続先", "開始", "終了", "操作"].map((h) => (
                      <th key={h} style={th}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {reservations.map((r) => (
                    <tr key={r.id}>
                      <td style={{ ...td, ...mono }}>{r.id.slice(0, 8)}...</td>
                      <td style={td}>
                        <span style={{ display: "inline-block", padding: "2px 8px", borderRadius: 4, fontSize: 12, fontWeight: 700, color: "#bbb", background: "#1e1e1e" }}>
                          {r.status}
                        </span>
                      </td>
                      <td style={td}>
                        {r.provision_status ? (
                          <span style={badgeStyle(PROVISION_BADGE[r.provision_status])}>{r.provision_status}</span>
                        ) : (
                          <span style={{ color: "#444" }}>—</span>
                        )}
                      </td>
                      <td style={td}>
                        {r.gcp_instance_name ? (
                          <span title={r.gcp_instance_zone ?? ""} style={mono}>{r.gcp_instance_name}</span>
                        ) : (
                          <span style={{ color: "#444" }}>—</span>
                        )}
                      </td>
                      <td style={{ ...td, ...mono }}>
                        {r.windows_obs?.rdp_host ? (
                          <>
                            {r.windows_obs.rdp_host}:{r.windows_obs.rdp_port ?? 3389}
                            {r.windows_obs.username ? ` (${r.windows_obs.username})` : ""}
                            {r.windows_obs.rdp_password ? (
                              <>
                                {" "}
                                <span style={{ color: "#666" }}>/ pw:</span>{" "}
                                <span style={{ color: "#ccc" }}>{r.windows_obs.rdp_password}</span>
                              </>
                            ) : null}
                          </>
                        ) : (
                          <span style={{ color: "#444" }}>—</span>
                        )}
                      </td>
                      <td style={{ ...td, whiteSpace: "nowrap" }}>{new Date(r.start_at).toLocaleString("ja-JP")}</td>
                      <td style={{ ...td, whiteSpace: "nowrap" }}>{new Date(r.end_at).toLocaleString("ja-JP")}</td>
                      <td style={td}>
                        <div style={{ display: "flex", gap: 8 }}>
                          {!r.provision_status || r.provision_status === "deprovisioned" ? (
                            <button onClick={() => handleManualProvision(r.id, "provision")} style={actionButton("#16a34a")}>
                              起動
                            </button>
                          ) : (
                            <button onClick={() => handleManualProvision(r.id, "deprovision")} style={actionButton("#dc2626")}>
                              削除
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* ジョブログテーブル */}
        <section style={{ ...card, marginBottom: 0 }}>
          <div style={{ height: 3, background: "linear-gradient(90deg, #e63946, #ff6b6b, transparent)" }} />
          <div style={cardHeader}>
            <span style={sectionTitle}>プロビジョニングジョブログ</span>
            <span style={{ fontSize: 13, ...MUTED }}>{jobs.length} 件</span>
          </div>
          {jobLoading ? (
            <div style={{ padding: 40, textAlign: "center", fontSize: 13, ...MUTED }}>読み込み中...</div>
          ) : jobs.length === 0 ? (
            <div style={{ padding: 40, textAlign: "center", fontSize: 13, color: "#666" }}>ジョブなし</div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table style={table}>
                <thead>
                  <tr style={{ borderBottom: "1px solid #1e1e1e" }}>
                    {["ジョブ ID", "予約 ID", "アクション", "ステータス", "試行回数", "エラー", "作成日時"].map((h) => (
                      <th key={h} style={th}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {jobs.map((j) => (
                    <tr key={j.id}>
                      <td style={{ ...td, ...mono }}>{j.id.slice(0, 8)}...</td>
                      <td style={{ ...td, ...mono }}>{j.reservation_id.slice(0, 8)}...</td>
                      <td style={td}>
                        <span style={{ display: "inline-block", padding: "2px 8px", borderRadius: 4, fontSize: 12, fontWeight: 700, color: "#a78bfa", background: "rgba(167,139,250,0.12)" }}>
                          {j.action}
                        </span>
                      </td>
                      <td style={td}>
                        <span style={badgeStyle(STATUS_BADGE[j.status])}>{j.status}</span>
                      </td>
                      <td style={{ ...td, textAlign: "center" }}>{j.attempts}</td>
                      <td style={{ ...td, color: "#ef4444", maxWidth: 260 }}>
                        {j.last_error ? (
                          <span title={j.last_error} style={{ display: "inline-block", maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", verticalAlign: "bottom" }}>
                            {j.last_error}
                          </span>
                        ) : (
                          <span style={{ color: "#444" }}>—</span>
                        )}
                      </td>
                      <td style={{ ...td, whiteSpace: "nowrap" }}>{new Date(j.created_at).toLocaleString("ja-JP")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
