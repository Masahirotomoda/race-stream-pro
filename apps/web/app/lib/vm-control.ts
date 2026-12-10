import { GoogleAuth, type IdTokenClient } from "google-auth-library";

/**
 * `rsp-vm-control` 呼び出し用のクライアント。
 *
 * 本番は Cloud Run 間の呼び出しなので Google の ID トークンを付ける
 * （audience = VM_CONTROL_URL）。ローカル（localhost / next dev）では
 * トークン無しで動くフォールバックを持つ。
 */

export type VmControlAuthMode = "id_token" | "none";

export function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host.endsWith(".local") ||
      host.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

/**
 * 認証モードの決定。
 * - `VM_CONTROL_AUTH=none|id_token` の明示指定が最優先
 * - それ以外: production かつ非ローカル URL なら id_token
 */
export function resolveAuthMode(
  url: string,
  nodeEnv: string | undefined,
  override?: string | null
): VmControlAuthMode {
  const o = (override ?? "").trim().toLowerCase();
  if (o === "none" || o === "off" || o === "false") return "none";
  if (o === "id_token" || o === "oidc" || o === "true") return "id_token";
  if (!url) return "none";
  if (isLocalUrl(url)) return "none";
  if (nodeEnv && nodeEnv !== "production") return "none";
  return "id_token";
}

type CachedClient = { audience: string; client: IdTokenClient; createdAt: number };
let cachedClient: CachedClient | null = null;
const CLIENT_TTL_MS = 50 * 60 * 1000; // ID トークンは 1 時間

async function getIdTokenClient(audience: string): Promise<IdTokenClient> {
  const now = Date.now();
  if (cachedClient && cachedClient.audience === audience && now - cachedClient.createdAt < CLIENT_TTL_MS) {
    return cachedClient.client;
  }
  const auth = new GoogleAuth({
    scopes: ["https://www.googleapis.com/auth/cloud-platform"],
  });
  const client = await auth.getIdTokenClient(audience);
  cachedClient = { audience, client, createdAt: now };
  return client;
}

/** テスト用にキャッシュを捨てる。 */
export function __resetVmControlClientCache(): void {
  cachedClient = null;
}

export function getVmControlUrl(): string {
  return (process.env.VM_CONTROL_URL ?? "").replace(/\/+$/, "");
}

export async function buildVmControlHeaders(
  url: string,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch
): Promise<Record<string, string>> {
  void fetchImpl;
  const mode = resolveAuthMode(
    url,
    process.env.NODE_ENV,
    process.env.VM_CONTROL_AUTH
  );
  if (mode === "none") return {};
  const client = await getIdTokenClient(url);
  const headers = await client.getRequestHeaders(url);
  const authorization =
    headers["Authorization"] ?? headers["authorization"] ?? "";
  if (!authorization) {
    throw new Error("failed to obtain an ID token for rsp-vm-control");
  }
  return { Authorization: authorization };
}

export class VmControlError extends Error {
  status: number;
  body: string;
  constructor(status: number, body: string, message?: string) {
    super(message ?? `rsp-vm-control responded with HTTP ${status}`);
    this.name = "VmControlError";
    this.status = status;
    this.body = body;
  }
}

/**
 * rsp-vm-control のエンドポイントを呼ぶ。
 * 失敗は VmControlError（非 2xx）または素の Error（接続不可）。
 */
export async function callVmControl<T = unknown>(
  path: string,
  body?: unknown,
  options?: { url?: string; timeoutMs?: number }
): Promise<T> {
  const base = (options?.url ?? getVmControlUrl()).replace(/\/+$/, "");
  if (!base) throw new Error("VM_CONTROL_URL is not configured");

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(await buildVmControlHeaders(base)),
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options?.timeoutMs ?? 540_000);
  try {
    const res = await fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      cache: "no-store",
    });
    const text = await res.text();
    if (!res.ok) {
      throw new VmControlError(res.status, text);
    }
    return (text ? JSON.parse(text) : {}) as T;
  } finally {
    clearTimeout(timeout);
  }
}
