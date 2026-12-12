import { Resend } from "resend";
import { mailText, normalizeLocale, type AppLocale, type EmailStrings } from "@/app/lib/i18n/dict";

export type ReservationEmailData = {
  name:       string;
  planName:   string;
  startAt:    string;
  endAt:      string;
  totalPrice: number;
  streamUrl?: string | null;
  obsScene?:  string | null;
  notes?:     string | null;
};

/** メールの言語・時刻表示。未指定ならこれまで通り日本語。 */
export type EmailOptions = {
  locale?: string | null;
  timeZone?: string;
};

const FROM = process.env.FROM_EMAIL ?? "onboarding@resend.dev";
const DEFAULT_TIME_ZONE = "Asia/Tokyo";

// ★重要：モジュールロード時に new Resend() しない（キー未設定でクラッシュするため）
let _resend: Resend | null = null;

function getResend(): Resend | null {
  const key = process.env.RESEND_API_KEY;
  if (!key) return null;
  if (!_resend) _resend = new Resend(key);
  return _resend;
}

const JA_WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

/**
 * 予約の日時を言語に合わせて整形する。
 * 既定のタイムゾーンは Asia/Tokyo（画面表示と揃える）。
 */
export function formatEmailDate(iso: string, locale: AppLocale, timeZone = DEFAULT_TIME_ZONE): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;

  if (locale === "ja") {
    const parts = new Intl.DateTimeFormat("ja-JP", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      hourCycle: "h23",
    }).formatToParts(d);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" })
      .format(d)
      .slice(0, 3);
    const wdJa = JA_WEEKDAYS[["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(weekday)] ?? "";
    const hh = get("hour").padStart(2, "0");
    const mm = get("minute").padStart(2, "0");
    return `${get("year")}年${Number(get("month"))}月${Number(get("day"))}日（${wdJa}） ${hh}:${mm}`;
  }

  return new Intl.DateTimeFormat(locale, {
    timeZone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(d);
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildHtml(opts: {
  subject:     string;
  statusLabel: string;
  statusColor: string;
  statusBg:    string;
  message:     string;
  r:           ReservationEmailData;
  t:           EmailStrings;
  locale:      AppLocale;
  timeZone:    string;
  note?:       string;
}): string {
  const { t } = opts;
  const durationMin = Math.round(
    (new Date(opts.r.endAt).getTime() - new Date(opts.r.startAt).getTime()) / 60000
  );

  const rows: [string, string][] = [
    [t.labels.plan,     opts.r.planName],
    [t.labels.start,    formatEmailDate(opts.r.startAt, opts.locale, opts.timeZone)],
    [t.labels.end,      formatEmailDate(opts.r.endAt, opts.locale, opts.timeZone)],
    [t.labels.duration, `${durationMin} ${t.labels.minutes}`],
    [t.labels.total,    `¥${opts.r.totalPrice.toLocaleString("en-US")} ${t.labels.taxIncluded}`],
    ...(opts.r.streamUrl ? [[t.labels.streamUrl, opts.r.streamUrl] as [string, string]] : []),
    ...(opts.r.obsScene  ? [[t.labels.obsScene,  opts.r.obsScene]  as [string, string]] : []),
    ...(opts.r.notes     ? [[t.labels.notes,     opts.r.notes]     as [string, string]] : []),
  ];

  const tableRows = rows.map(([label, value], i) => `
    <tr style="background:${i % 2 === 0 ? "#fff" : "#f9f9f9"};">
      <td style="padding:11px 16px;font-size:12px;font-weight:700;color:#888;width:110px;letter-spacing:0.05em;border-right:1px solid #eee;">${escapeHtml(label)}</td>
      <td style="padding:11px 16px;font-size:14px;color:#111;">${escapeHtml(value)}</td>
    </tr>`).join("");

  return `<!DOCTYPE html>
<html lang="${opts.locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(opts.subject)}</title></head>
<body style="margin:0;padding:0;background:#f2f2f2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f2f2f2;padding:40px 16px;">
<tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">
<tr><td style="background:#e63946;padding:22px 32px;">
  <table width="100%" cellpadding="0" cellspacing="0"><tr>
    <td style="font-size:20px;font-weight:800;color:#fff;letter-spacing:0.04em;">🏁 RACE STREAM PRO</td>
    <td align="right">
      <span style="display:inline-block;padding:4px 14px;background:${opts.statusBg};color:${opts.statusColor};border:1.5px solid ${opts.statusColor};border-radius:20px;font-size:12px;font-weight:700;">${escapeHtml(opts.statusLabel)}</span>
    </td>
  </tr></table>
</td></tr>

<tr><td style="padding:28px 32px 4px;"><h1 style="margin:0;font-size:20px;font-weight:800;color:#111;">${escapeHtml(opts.subject)}</h1></td></tr>
<tr><td style="padding:12px 32px 24px;"><p style="margin:0;font-size:14px;color:#555;line-height:1.7;">${escapeHtml(opts.message)}</p></td></tr>

<tr><td style="padding:0 32px 20px;">
  <div style="background:#fef2f2;border-left:4px solid #e63946;padding:14px 18px;border-radius:0 8px 8px 0;">
    <div style="font-size:11px;color:#999;text-transform:uppercase;letter-spacing:0.1em;margin-bottom:5px;">${escapeHtml(t.labels.reservationName)}</div>
    <div style="font-size:17px;font-weight:800;color:#111;">${escapeHtml(opts.r.name)}</div>
  </div>
</td></tr>

<tr><td style="padding:0 32px 24px;">
  <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:8px;overflow:hidden;border-collapse:separate;border-spacing:0;">
    ${tableRows}
  </table>
</td></tr>

${opts.note ? `<tr><td style="padding:0 32px 24px;">
  <p style="margin:0;font-size:13px;color:#888;line-height:1.6;padding:12px 16px;background:#fafafa;border:1px solid #eee;border-radius:6px;">${escapeHtml(opts.note)}</p>
</td></tr>` : ""}

<tr><td style="background:#f7f7f7;padding:18px 32px;border-top:1px solid #eee;">
  <p style="margin:0;font-size:12px;color:#bbb;text-align:center;line-height:1.6;">${escapeHtml(t.footer)}<br>&copy; RACE STREAM PRO</p>
</td></tr>
</table></td></tr></table></body></html>`;
}

async function sendEmail(to: string, subject: string, html: string) {
  const resend = getResend();
  if (!resend) {
    console.warn("[email] RESEND_API_KEY 未設定のため送信をスキップ:", { to, subject });
    return;
  }
  return resend.emails.send({ from: FROM, to, subject, html });
}

function envelope(opts?: EmailOptions) {
  return {
    locale: normalizeLocale(opts?.locale),
    timeZone: opts?.timeZone ?? DEFAULT_TIME_ZONE,
  };
}

export async function sendCreatedEmail(to: string, r: ReservationEmailData, opts?: EmailOptions) {
  const { locale, timeZone } = envelope(opts);
  const t = mailText(locale);
  return sendEmail(
    to,
    t.created.subject,
    buildHtml({
      subject: t.created.title,
      statusLabel: t.status.accepted,
      statusColor: "#d97706",
      statusBg: "rgba(217,119,6,0.12)",
      message: t.created.body,
      r,
      t,
      locale,
      timeZone,
      note: t.created.note,
    })
  );
}

export async function sendConfirmedEmail(to: string, r: ReservationEmailData, opts?: EmailOptions) {
  const { locale, timeZone } = envelope(opts);
  const t = mailText(locale);
  return sendEmail(
    to,
    t.confirmed.subject,
    buildHtml({
      subject: t.confirmed.title,
      statusLabel: t.status.confirmed,
      statusColor: "#16a34a",
      statusBg: "rgba(22,163,74,0.12)",
      message: t.confirmed.body,
      r,
      t,
      locale,
      timeZone,
      note: t.confirmed.note,
    })
  );
}

export async function sendCancelledEmail(to: string, r: ReservationEmailData, opts?: EmailOptions) {
  const { locale, timeZone } = envelope(opts);
  const t = mailText(locale);
  return sendEmail(
    to,
    t.cancelled.subject,
    buildHtml({
      subject: t.cancelled.title,
      statusLabel: t.status.cancelled,
      statusColor: "#dc2626",
      statusBg: "rgba(220,38,38,0.12)",
      message: t.cancelled.body,
      r,
      t,
      locale,
      timeZone,
    })
  );
}

export async function sendTimeChangedEmail(to: string, r: ReservationEmailData, opts?: EmailOptions) {
  const { locale, timeZone } = envelope(opts);
  const t = mailText(locale);
  return sendEmail(
    to,
    t.timeChanged.subject,
    buildHtml({
      subject: t.timeChanged.title,
      statusLabel: t.status.timeChanged,
      statusColor: "#2563eb",
      statusBg: "rgba(37,99,235,0.12)",
      message: t.timeChanged.body,
      r,
      t,
      locale,
      timeZone,
      note: t.timeChanged.note,
    })
  );
}
