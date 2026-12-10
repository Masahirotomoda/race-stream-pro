import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  parseKey,
  tryDecryptSecret,
} from "./rdp-crypto.mjs";

/**
 * RDP パスワードの保存・表示用ヘルパー。
 *
 * DB には平文を置かず、`data.password_enc` に暗号文だけを保存する。
 * 鍵は環境変数 `RDP_ENC_KEY`（Secret Manager `rdp-enc-key` を想定）。
 */

export const RDP_PASSWORD_FIELD = "password_enc";

let cachedKey: Buffer | null | undefined;

/** 環境変数から鍵を読む。未設定なら null（平文保存はしない）。 */
export function getRdpEncKey(): Buffer | null {
  if (cachedKey !== undefined) return cachedKey;
  const raw = process.env.RDP_ENC_KEY;
  if (!raw || raw.trim() === "") {
    cachedKey = null;
    return cachedKey;
  }
  try {
    cachedKey = parseKey(raw);
  } catch (e) {
    console.error("[rdp] RDP_ENC_KEY is invalid:", e instanceof Error ? e.message : e);
    cachedKey = null;
  }
  return cachedKey;
}

/** 鍵未設定なら null を返す（呼び出し側は保存をスキップする）。 */
export function encryptRdpPassword(plaintext: string): string | null {
  const key = getRdpEncKey();
  if (!key) {
    console.error("[rdp] RDP_ENC_KEY is not configured; password will not be stored");
    return null;
  }
  if (!plaintext) return null;
  try {
    return encryptSecret(plaintext, key);
  } catch (e) {
    console.error("[rdp] encrypt failed:", e instanceof Error ? e.message : e);
    return null;
  }
}

/** 表示用。鍵未設定・復号失敗・旧平文は null。 */
export function decryptRdpPassword(value: unknown): string | null {
  if (typeof value !== "string" || !isEncryptedSecret(value)) return null;
  const key = getRdpEncKey();
  if (!key) return null;
  try {
    return decryptSecret(value, key);
  } catch {
    return null;
  }
}

/** テストや移行スクリプト向けの低レベル版。 */
export { tryDecryptSecret };
