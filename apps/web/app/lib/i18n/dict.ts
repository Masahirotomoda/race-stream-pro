/**
 * 予約詳細画面とメールの文言（ja / en / de / fr）。
 *
 * - 画面: 予約詳細のうち SRT / VM まわり（利用者が読む部分）
 * - メール: 予約の受付・確定・キャンセル・時間変更
 *
 * RDP の接続手順はアクセス方式（ファイアウォール等）が保留中のため対象外。
 * 管理画面は運営者専用のため日本語のまま（docs/phase2-user-experience.md 参照）。
 *
 * 依存を持たない純データなので、クライアント／サーバー双方から import できる。
 */

export const SUPPORTED_LOCALES = ["ja", "en", "de", "fr"] as const;
export type AppLocale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_APP_LOCALE: AppLocale = "ja";

/** BCP 47 タグ（en-US など）や null を、対応ロケールに寄せる。 */
export function normalizeLocale(value: unknown): AppLocale {
  if (typeof value !== "string") return DEFAULT_APP_LOCALE;
  const primary = value.trim().toLowerCase().split(/[-_]/)[0];
  return (SUPPORTED_LOCALES as readonly string[]).includes(primary)
    ? (primary as AppLocale)
    : DEFAULT_APP_LOCALE;
}

/** `{name}` 形式のプレースホルダを埋める。 */
export function fillTemplate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (whole, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : whole
  );
}

export type ReservationUiStrings = {
  status: {
    confirmed: string;
    pending: string;
    cancelled: string;
  };
  section: {
    srt: string;
    obsVm: string;
  };
  /** 予約詳細ページの見出し・ボタン（表の項目名はメールと同じ label を使う）。 */
  page: {
    details: string;
    reservationId: string;
    status: string;
    connection: string;
    backToList: string;
    edit: string;
    cancel: string;
    monitorTitle: string;
    monitorDesc: string;
    openMonitor: string;
  };
  /** 予約詳細の決済（Stripe）。決済が有効な環境でのみ表示する。 */
  payment: {
    section: string;
    status: {
      unpaid: string;
      paid: string;
      refunded: string;
      failed: string;
    };
    /** 入金額（税込） */
    paidAmount: string;
    paidAt: string;
    pendingHint: string;
    autoCancelNote: string;
    failedHint: string;
    refundedHint: string;
    successNote: string;
    cancelledNote: string;
    pay: string;
    paying: string;
    payError: string;
    receipt: string;
    cancelPolicy: string;
    cancelPolicyNoRefund: string;
    secureNote: string;
  };
  vm: {
    pollingError: string;
    notAssigned: string;
    preparing: string;
    starting: string;
    retrying: string;
    failed: string;
    deprovisioning: string;
    deprovisioned: string;
    ready: string;
    autoRefresh: string;
    elapsed: string;
    estimatedWait: string;
    attempts: string;
    adminDetail: string;
  };
};

export type EmailStrings = {
  labels: {
    plan: string;
    start: string;
    end: string;
    duration: string;
    total: string;
    streamUrl: string;
    obsScene: string;
    notes: string;
    reservationName: string;
    minutes: string;
    taxIncluded: string;
  };
  status: {
    accepted: string;
    confirmed: string;
    cancelled: string;
    timeChanged: string;
  };
  created: { subject: string; title: string; body: string; note: string };
  confirmed: { subject: string; title: string; body: string; note: string };
  cancelled: { subject: string; title: string; body: string };
  timeChanged: { subject: string; title: string; body: string; note: string };
  /** カメラ担当者へ送る SRT 接続情報メール */
  srtInfo: {
    subject: string;
    heading: string;
    intro: string;
    reservationInfo: string;
    reservationId: string;
    start: string;
    end: string;
    common: string;
    host: string;
    port: string;
    srtMode: string;
    latency: string;
    streamIdLabel: string;
    cameraHeading: string;
    passphraseNote: string;
    appHint: string;
    disclaimer: string;
  };
  footer: string;
};

const jaUi: ReservationUiStrings = {
  status: { confirmed: "確定", pending: "保留中", cancelled: "キャンセル" },
  section: { srt: "SRT 接続情報", obsVm: "Windows OBS VM 接続情報" },
  page: {
    details: "予約詳細",
    reservationId: "予約 ID",
    status: "ステータス",
    connection: "接続情報",
    backToList: "一覧に戻る",
    edit: "編集する",
    cancel: "キャンセル",
    monitorTitle: "配信状態モニター",
    monitorDesc: "ライブプレビュー / 視聴者数 / 配信時間を確認できます。",
    openMonitor: "モニターを開く",
  },
  payment: {
    section: "お支払い",
    status: { unpaid: "未払い", paid: "お支払い済み", refunded: "返金済み", failed: "お支払い失敗" },
    paidAmount: "¥{price} 入金",
    paidAt: "{date} に入金",
    pendingHint: "お支払いが完了すると予約が確定します。",
    autoCancelNote: "未払いのまま{minutes}分経過すると自動でキャンセルされます。",
    failedHint: "お支払いに失敗しました。もう一度お試しください。",
    refundedHint: "この予約は返金済みです。",
    successNote: "お支払いの反映には数秒かかる場合があります。",
    cancelledNote: "決済はキャンセルされました。予約は保留中のままです。",
    pay: "お支払いへ進む",
    paying: "決済ページを準備中…",
    payError: "決済ページを開けませんでした: {error}",
    receipt: "領収書を見る",
    cancelPolicy: "開始 {hours} 時間前までなら、キャンセル時に全額返金されます。",
    cancelPolicyNoRefund: "開始 {hours} 時間前を過ぎたキャンセルは返金されません。",
    secureNote: "決済は Stripe で安全に処理されます。カード情報は当サービスに保存されません。",
  },
  vm: {
    pollingError: "状態取得エラー",
    notAssigned: "VM はまだ割り当てられていません。予約開始時刻に自動的に起動されます。",
    preparing: "VM の起動準備中です",
    starting: "VM を起動しています",
    retrying: "起動に失敗しました。まもなく自動で再試行します。",
    failed: "VM の起動に失敗しました。サポートまでご連絡ください。",
    deprovisioning: "VM を削除しています",
    deprovisioned: "予約終了につき VM は削除されました。",
    ready: "接続できます",
    autoRefresh: "自動的に更新されます（15 秒ごと）",
    elapsed: "経過 {minutes} 分",
    estimatedWait: "起動まであと約 {minutes} 分",
    attempts: "試行回数 {attempts}/{max}",
    adminDetail: "管理者向け詳細",
  },
};

const enUi: ReservationUiStrings = {
  status: { confirmed: "Confirmed", pending: "Pending", cancelled: "Cancelled" },
  section: { srt: "SRT connection details", obsVm: "Windows OBS VM connection details" },
  page: {
    details: "Reservation details",
    reservationId: "Reservation ID",
    status: "Status",
    connection: "Connection details",
    backToList: "Back to list",
    edit: "Edit",
    cancel: "Cancel",
    monitorTitle: "Stream monitor",
    monitorDesc: "Check the live preview, viewer count and streaming time.",
    openMonitor: "Open monitor",
  },
  payment: {
    section: "Payment",
    status: { unpaid: "Unpaid", paid: "Paid", refunded: "Refunded", failed: "Payment failed" },
    paidAmount: "¥{price} paid",
    paidAt: "Paid on {date}",
    pendingHint: "Your reservation is confirmed once the payment is complete.",
    autoCancelNote: "Unpaid reservations are cancelled automatically after {minutes} minutes.",
    failedHint: "The payment failed. Please try again.",
    refundedHint: "This reservation has been refunded.",
    successNote: "The payment can take a few seconds to be reflected here.",
    cancelledNote: "The payment was cancelled. Your reservation is still pending.",
    pay: "Proceed to payment",
    paying: "Opening the payment page…",
    payError: "Could not open the payment page: {error}",
    receipt: "View receipt",
    cancelPolicy: "Cancel up to {hours} hours before the start time for a full refund.",
    cancelPolicyNoRefund: "Cancellations within {hours} hours of the start time are not refunded.",
    secureNote:
      "Payments are processed securely by Stripe. Card details are never stored by this service.",
  },
  vm: {
    pollingError: "Could not load the VM status",
    notAssigned:
      "The VM has not been assigned yet. It starts automatically at the reservation start time.",
    preparing: "Preparing to start the VM",
    starting: "Starting the VM",
    retrying: "The start failed. It will be retried automatically shortly.",
    failed: "The VM failed to start. Please contact support.",
    deprovisioning: "Deleting the VM",
    deprovisioned: "The VM was deleted because the reservation has ended.",
    ready: "Ready to connect",
    autoRefresh: "Updates automatically (every 15 seconds)",
    elapsed: "{minutes} min elapsed",
    estimatedWait: "About {minutes} min until it starts",
    attempts: "Attempt {attempts} of {max}",
    adminDetail: "Details for administrators",
  },
};

const deUi: ReservationUiStrings = {
  status: { confirmed: "Bestätigt", pending: "Ausstehend", cancelled: "Storniert" },
  section: { srt: "SRT-Verbindungsdaten", obsVm: "Windows-OBS-VM-Verbindungsdaten" },
  page: {
    details: "Reservierungsdetails",
    reservationId: "Reservierungs-ID",
    status: "Status",
    connection: "Verbindungsdaten",
    backToList: "Zurück zur Liste",
    edit: "Bearbeiten",
    cancel: "Stornieren",
    monitorTitle: "Stream-Monitor",
    monitorDesc: "Live-Vorschau, Zuschauerzahl und Streamdauer prüfen.",
    openMonitor: "Monitor öffnen",
  },
  payment: {
    section: "Zahlung",
    status: {
      unpaid: "Unbezahlt",
      paid: "Bezahlt",
      refunded: "Erstattet",
      failed: "Zahlung fehlgeschlagen",
    },
    paidAmount: "¥{price} bezahlt",
    paidAt: "Bezahlt am {date}",
    pendingHint: "Ihre Reservierung wird bestätigt, sobald die Zahlung abgeschlossen ist.",
    autoCancelNote:
      "Unbezahlte Reservierungen werden nach {minutes} Minuten automatisch storniert.",
    failedHint: "Die Zahlung ist fehlgeschlagen. Bitte versuchen Sie es erneut.",
    refundedHint: "Diese Reservierung wurde erstattet.",
    successNote: "Die Bestätigung der Zahlung kann einige Sekunden dauern.",
    cancelledNote: "Die Zahlung wurde abgebrochen. Ihre Reservierung bleibt ausstehend.",
    pay: "Zur Zahlung",
    paying: "Zahlungsseite wird geöffnet…",
    payError: "Die Zahlungsseite konnte nicht geöffnet werden: {error}",
    receipt: "Beleg ansehen",
    cancelPolicy:
      "Bei einer Stornierung bis {hours} Stunden vor Beginn wird der volle Betrag erstattet.",
    cancelPolicyNoRefund:
      "Bei einer Stornierung weniger als {hours} Stunden vor Beginn erfolgt keine Erstattung.",
    secureNote:
      "Zahlungen werden sicher von Stripe verarbeitet. Kartendaten werden nicht bei diesem Dienst gespeichert.",
  },
  vm: {
    pollingError: "VM-Status konnte nicht geladen werden",
    notAssigned:
      "Die VM ist noch nicht zugewiesen. Sie startet automatisch zum Beginn der Reservierung.",
    preparing: "VM wird zum Start vorbereitet",
    starting: "VM wird gestartet",
    retrying: "Der Start ist fehlgeschlagen. Es wird in Kürze automatisch erneut versucht.",
    failed: "Die VM konnte nicht gestartet werden. Bitte wenden Sie sich an den Support.",
    deprovisioning: "VM wird gelöscht",
    deprovisioned: "Die VM wurde nach Ende der Reservierung gelöscht.",
    ready: "Verbindung möglich",
    autoRefresh: "Wird automatisch aktualisiert (alle 15 Sekunden)",
    elapsed: "Laufzeit {minutes} Min.",
    estimatedWait: "Noch etwa {minutes} Min. bis zum Start",
    attempts: "Versuch {attempts} von {max}",
    adminDetail: "Details für Administratoren",
  },
};

const frUi: ReservationUiStrings = {
  status: { confirmed: "Confirmée", pending: "En attente", cancelled: "Annulée" },
  section: { srt: "Informations de connexion SRT", obsVm: "Informations de connexion VM Windows OBS" },
  page: {
    details: "Détails de la réservation",
    reservationId: "ID de réservation",
    status: "Statut",
    connection: "Informations de connexion",
    backToList: "Retour à la liste",
    edit: "Modifier",
    cancel: "Annuler",
    monitorTitle: "Moniteur de diffusion",
    monitorDesc: "Affiche l'aperçu en direct, le nombre de spectateurs et la durée de diffusion.",
    openMonitor: "Ouvrir le moniteur",
  },
  payment: {
    section: "Paiement",
    status: {
      unpaid: "Non payé",
      paid: "Payé",
      refunded: "Remboursé",
      failed: "Paiement échoué",
    },
    paidAmount: "¥{price} payés",
    paidAt: "Payé le {date}",
    pendingHint: "Votre réservation sera confirmée dès que le paiement sera terminé.",
    autoCancelNote:
      "Les réservations non payées sont annulées automatiquement après {minutes} minutes.",
    failedHint: "Le paiement a échoué. Veuillez réessayer.",
    refundedHint: "Cette réservation a été remboursée.",
    successNote: "La confirmation du paiement peut prendre quelques secondes.",
    cancelledNote: "Le paiement a été annulé. Votre réservation reste en attente.",
    pay: "Passer au paiement",
    paying: "Ouverture de la page de paiement…",
    payError: "Impossible d'ouvrir la page de paiement : {error}",
    receipt: "Voir le reçu",
    cancelPolicy: "Annulation jusqu'à {hours} heures avant le début : remboursement intégral.",
    cancelPolicyNoRefund:
      "Annulation moins de {hours} heures avant le début : aucun remboursement.",
    secureNote:
      "Les paiements sont traités en toute sécurité par Stripe. Les données de carte ne sont jamais stockées par ce service.",
  },
  vm: {
    pollingError: "Impossible de charger l'état de la VM",
    notAssigned:
      "La VM n'est pas encore attribuée. Elle démarre automatiquement à l'heure de la réservation.",
    preparing: "Préparation du démarrage de la VM",
    starting: "Démarrage de la VM en cours",
    retrying: "Le démarrage a échoué. Une nouvelle tentative automatique aura lieu sous peu.",
    failed: "Le démarrage de la VM a échoué. Veuillez contacter le support.",
    deprovisioning: "Suppression de la VM",
    deprovisioned: "La VM a été supprimée à la fin de la réservation.",
    ready: "Connexion possible",
    autoRefresh: "Mise à jour automatique (toutes les 15 secondes)",
    elapsed: "{minutes} min écoulées",
    estimatedWait: "Encore environ {minutes} min avant le démarrage",
    attempts: "Tentative {attempts} sur {max}",
    adminDetail: "Détails pour les administrateurs",
  },
};

const jaEmail: EmailStrings = {
  labels: {
    plan: "プラン",
    start: "開始日時",
    end: "終了日時",
    duration: "放映時間",
    total: "合計金額",
    streamUrl: "配信 URL",
    obsScene: "OBS シーン",
    notes: "メモ",
    reservationName: "予約名",
    minutes: "分",
    taxIncluded: "（税込）",
  },
  status: {
    accepted: "受付済",
    confirmed: "確定",
    cancelled: "キャンセル",
    timeChanged: "時間変更",
  },
  created: {
    subject: "【RACE STREAM PRO】予約を受け付けました",
    title: "予約を受け付けました",
    body: "ご予約ありがとうございます。内容を確認後、管理者が承認します。確定後に改めてご連絡します。",
    note: "※ 予約が確定するまでサービスはご利用いただけません。",
  },
  confirmed: {
    subject: "【RACE STREAM PRO】予約が確定しました",
    title: "予約が確定しました ✅",
    body: "ご予約が確定しました！開始時刻になりましたら下記の情報でご利用ください。",
    note: "※ ご不明な点がございましたら管理者までお問い合わせください。",
  },
  cancelled: {
    subject: "【RACE STREAM PRO】予約がキャンセルされました",
    title: "予約がキャンセルされました",
    body: "ご予約がキャンセルされました。またのご利用をお待ちしております。",
  },
  timeChanged: {
    subject: "【RACE STREAM PRO】予約時間が変更されました",
    title: "予約時間が変更されました",
    body: "管理者により予約の時間が変更されました。新しい日程をご確認ください。",
    note: "※ 料金も新しい時間に基づいて再計算されています。",
  },
  srtInfo: {
    subject: "【RaceStreamPro】SRT接続情報 Camera {camera} - {start}",
    heading: "SRT 接続情報 — Camera {camera}",
    intro: "この情報を使用してカメラを接続してください",
    reservationInfo: "予約情報",
    reservationId: "予約ID",
    start: "開始",
    end: "終了",
    common: "共通接続情報",
    host: "サーバーホスト",
    port: "ポート",
    srtMode: "SRT Mode",
    latency: "推奨 Latency",
    streamIdLabel: "Larix Broadcaster / LM-Cam に入力する Stream ID",
    cameraHeading: "Camera {camera} — Stream ID",
    passphraseNote: "※ パスフレーズは Stream ID に含まれています。別途入力は不要です。",
    appHint:
      "Larix Broadcaster（推奨）または LM-Cam を使用してください。設定手順は {url} の設定書ページをご参照ください。",
    disclaimer: "この情報は第三者に共有しないでください",
  },
  footer: "このメールは自動送信です。返信はできません。",
};

const enEmail: EmailStrings = {
  labels: {
    plan: "Plan",
    start: "Starts",
    end: "Ends",
    duration: "Duration",
    total: "Total",
    streamUrl: "Stream URL",
    obsScene: "OBS scene",
    notes: "Notes",
    reservationName: "Reservation",
    minutes: "min",
    taxIncluded: "(incl. tax)",
  },
  status: {
    accepted: "Received",
    confirmed: "Confirmed",
    cancelled: "Cancelled",
    timeChanged: "Time changed",
  },
  created: {
    subject: "[RACE STREAM PRO] We received your reservation",
    title: "We received your reservation",
    body: "Thank you for your reservation. An administrator will review it and confirm it shortly.",
    note: "You can use the service once the reservation is confirmed.",
  },
  confirmed: {
    subject: "[RACE STREAM PRO] Your reservation is confirmed",
    title: "Your reservation is confirmed ✅",
    body: "Your reservation is confirmed. At the start time, use the details below.",
    note: "If anything is unclear, please contact the administrator.",
  },
  cancelled: {
    subject: "[RACE STREAM PRO] Your reservation was cancelled",
    title: "Your reservation was cancelled",
    body: "Your reservation was cancelled. We look forward to seeing you again.",
  },
  timeChanged: {
    subject: "[RACE STREAM PRO] Your reservation time changed",
    title: "Your reservation time changed",
    body: "An administrator changed the time of your reservation. Please check the new schedule.",
    note: "The price has been recalculated for the new time.",
  },
  srtInfo: {
    subject: "[RaceStreamPro] SRT connection details — Camera {camera} — {start}",
    heading: "SRT connection details — Camera {camera}",
    intro: "Use these details to connect the camera.",
    reservationInfo: "Reservation",
    reservationId: "Reservation ID",
    start: "Starts",
    end: "Ends",
    common: "Connection details",
    host: "Server host",
    port: "Port",
    srtMode: "SRT mode",
    latency: "Recommended latency",
    streamIdLabel: "Stream ID for Larix Broadcaster / LM-Cam",
    cameraHeading: "Camera {camera} — Stream ID",
    passphraseNote:
      "The passphrase is included in the Stream ID; you do not need to enter it separately.",
    appHint:
      "Use Larix Broadcaster (recommended) or LM-Cam. See the setup guide at {url}.",
    disclaimer: "Do not share this information with third parties.",
  },
  footer: "This email was sent automatically. Please do not reply.",
};

const deEmail: EmailStrings = {
  labels: {
    plan: "Tarif",
    start: "Beginn",
    end: "Ende",
    duration: "Dauer",
    total: "Gesamtbetrag",
    streamUrl: "Stream-URL",
    obsScene: "OBS-Szene",
    notes: "Notizen",
    reservationName: "Reservierung",
    minutes: "Min.",
    taxIncluded: "(inkl. MwSt.)",
  },
  status: {
    accepted: "Eingegangen",
    confirmed: "Bestätigt",
    cancelled: "Storniert",
    timeChanged: "Zeit geändert",
  },
  created: {
    subject: "[RACE STREAM PRO] Ihre Reservierung ist eingegangen",
    title: "Ihre Reservierung ist eingegangen",
    body: "Vielen Dank für Ihre Reservierung. Ein Administrator prüft sie und bestätigt sie in Kürze.",
    note: "Der Dienst ist erst nach Bestätigung der Reservierung nutzbar.",
  },
  confirmed: {
    subject: "[RACE STREAM PRO] Ihre Reservierung ist bestätigt",
    title: "Ihre Reservierung ist bestätigt ✅",
    body: "Ihre Reservierung ist bestätigt. Nutzen Sie zum Beginn die untenstehenden Daten.",
    note: "Bei Fragen wenden Sie sich bitte an den Administrator.",
  },
  cancelled: {
    subject: "[RACE STREAM PRO] Ihre Reservierung wurde storniert",
    title: "Ihre Reservierung wurde storniert",
    body: "Ihre Reservierung wurde storniert. Wir freuen uns auf Ihren nächsten Besuch.",
  },
  timeChanged: {
    subject: "[RACE STREAM PRO] Ihre Reservierungszeit wurde geändert",
    title: "Ihre Reservierungszeit wurde geändert",
    body: "Ein Administrator hat die Zeit Ihrer Reservierung geändert. Bitte prüfen Sie den neuen Termin.",
    note: "Der Preis wurde für die neue Zeit neu berechnet.",
  },
  srtInfo: {
    subject: "[RaceStreamPro] SRT-Verbindungsdaten – Kamera {camera} – {start}",
    heading: "SRT-Verbindungsdaten – Kamera {camera}",
    intro: "Verbinden Sie die Kamera mit diesen Daten.",
    reservationInfo: "Reservierung",
    reservationId: "Reservierungs-ID",
    start: "Beginn",
    end: "Ende",
    common: "Gemeinsame Verbindungsdaten",
    host: "Server-Host",
    port: "Port",
    srtMode: "SRT-Modus",
    latency: "Empfohlene Latenz",
    streamIdLabel: "Stream-ID für Larix Broadcaster / LM-Cam",
    cameraHeading: "Kamera {camera} — Stream-ID",
    passphraseNote:
      "Die Passphrase ist in der Stream-ID enthalten; sie muss nicht separat eingegeben werden.",
    appHint:
      "Verwenden Sie Larix Broadcaster (empfohlen) oder LM-Cam. Anleitung: {url}.",
    disclaimer: "Geben Sie diese Daten nicht an Dritte weiter.",
  },
  footer: "Diese E-Mail wurde automatisch versendet. Antworten sind nicht möglich.",
};

const frEmail: EmailStrings = {
  labels: {
    plan: "Offre",
    start: "Début",
    end: "Fin",
    duration: "Durée",
    total: "Total",
    streamUrl: "URL du flux",
    obsScene: "Scène OBS",
    notes: "Notes",
    reservationName: "Réservation",
    minutes: "min",
    taxIncluded: "(TTC)",
  },
  status: {
    accepted: "Reçue",
    confirmed: "Confirmée",
    cancelled: "Annulée",
    timeChanged: "Horaire modifié",
  },
  created: {
    subject: "[RACE STREAM PRO] Nous avons reçu votre réservation",
    title: "Nous avons reçu votre réservation",
    body: "Merci pour votre réservation. Un administrateur la vérifiera et la confirmera sous peu.",
    note: "Le service est utilisable une fois la réservation confirmée.",
  },
  confirmed: {
    subject: "[RACE STREAM PRO] Votre réservation est confirmée",
    title: "Votre réservation est confirmée ✅",
    body: "Votre réservation est confirmée. À l'heure de début, utilisez les informations ci-dessous.",
    note: "Pour toute question, contactez l'administrateur.",
  },
  cancelled: {
    subject: "[RACE STREAM PRO] Votre réservation a été annulée",
    title: "Votre réservation a été annulée",
    body: "Votre réservation a été annulée. Au plaisir de vous revoir.",
  },
  timeChanged: {
    subject: "[RACE STREAM PRO] L'horaire de votre réservation a changé",
    title: "L'horaire de votre réservation a changé",
    body: "Un administrateur a modifié l'horaire de votre réservation. Merci de vérifier le nouveau créneau.",
    note: "Le tarif a été recalculé pour le nouvel horaire.",
  },
  srtInfo: {
    subject: "[RaceStreamPro] Informations de connexion SRT — Caméra {camera} — {start}",
    heading: "Informations de connexion SRT — Caméra {camera}",
    intro: "Utilisez ces informations pour connecter la caméra.",
    reservationInfo: "Réservation",
    reservationId: "ID de réservation",
    start: "Début",
    end: "Fin",
    common: "Informations communes",
    host: "Hôte du serveur",
    port: "Port",
    srtMode: "Mode SRT",
    latency: "Latence recommandée",
    streamIdLabel: "Stream ID pour Larix Broadcaster / LM-Cam",
    cameraHeading: "Caméra {camera} — Stream ID",
    passphraseNote:
      "La phrase de passe est incluse dans le Stream ID ; aucune saisie séparée n'est nécessaire.",
    appHint:
      "Utilisez Larix Broadcaster (recommandé) ou LM-Cam. Guide de configuration : {url}.",
    disclaimer: "Ne partagez pas ces informations avec des tiers.",
  },
  footer: "Cet e-mail a été envoyé automatiquement. Merci de ne pas répondre.",
};

export const reservationUi: Record<AppLocale, ReservationUiStrings> = {
  ja: jaUi,
  en: enUi,
  de: deUi,
  fr: frUi,
};

export const emailTexts: Record<AppLocale, EmailStrings> = {
  ja: jaEmail,
  en: enEmail,
  de: deEmail,
  fr: frEmail,
};

export function uiText(locale: unknown): ReservationUiStrings {
  return reservationUi[normalizeLocale(locale)];
}

export function mailText(locale: unknown): EmailStrings {
  return emailTexts[normalizeLocale(locale)];
}

/** 予約詳細の表・メールで共通の項目名（plan / start / total など）。 */
export function fieldLabels(locale: unknown): EmailStrings["labels"] {
  return mailText(locale).labels;
}
