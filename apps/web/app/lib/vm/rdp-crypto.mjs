/**
 * RDP パスワードなどの機密値を AES-256-GCM で暗号化 / 復号する。
 *
 * 保存形式（文字列）:
 *   v1.<iv base64url>.<authTag base64url>.<ciphertext base64url>
 *
 * - 鍵は 32 バイト（AES-256）。環境変数 `RDP_ENC_KEY` に
 *   hex（64 文字）/ base64 / `hex:` `base64:` 前置きのいずれかで渡す。
 * - このファイルはアプリ（TypeScript）と移行スクリプト（Node .mjs）の
 *   両方から読み込むため、実装はここ 1 箇所だけに置く。
 *   （型は rdp-crypto.d.mts で与える）
 */
import crypto from "node:crypto";

export const ENCRYPTION_VERSION = "v1";
const IV_BYTES = 12; // GCM 推奨
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/**
 * 鍵文字列を 32 バイトの Buffer に変換する。
 * @param {string} raw
 * @returns {Buffer}
 */
export function parseKey(raw) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error("RDP_ENC_KEY is empty");
  }
  const value = raw.trim();
  let buf;

  if (value.startsWith("hex:")) {
    buf = Buffer.from(value.slice(4), "hex");
  } else if (value.startsWith("base64:")) {
    buf = Buffer.from(value.slice(7), "base64");
  } else if (/^[0-9a-fA-F]{64}$/.test(value)) {
    buf = Buffer.from(value, "hex");
  } else {
    buf = Buffer.from(value, "base64");
    if (buf.length !== KEY_BYTES) {
      // base64 として解釈できなかった場合の最後の手段（32 文字の raw 文字列）
      buf = Buffer.from(value, "utf8");
    }
  }

  if (buf.length !== KEY_BYTES) {
    throw new Error(
      `RDP_ENC_KEY must decode to ${KEY_BYTES} bytes (got ${buf.length})`
    );
  }
  return buf;
}

/**
 * @param {Buffer | string} key
 * @returns {Buffer}
 */
function toKeyBuffer(key) {
  return typeof key === "string" ? parseKey(key) : key;
}

/**
 * 文字列を暗号化する。
 * @param {string} plaintext
 * @param {Buffer | string} key
 * @returns {string}
 */
export function encryptSecret(plaintext, key) {
  if (typeof plaintext !== "string" || plaintext === "") {
    throw new Error("plaintext must be a non-empty string");
  }
  const keyBuf = toKeyBuffer(key);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", keyBuf, iv, {
    authTagLength: TAG_BYTES,
  });
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    ENCRYPTION_VERSION,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

/**
 * 暗号化文字列かどうか（先頭のバージョンと 4 分割で判定）。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isEncryptedSecret(value) {
  if (typeof value !== "string") return false;
  const parts = value.split(".");
  return parts.length === 4 && parts[0] === ENCRYPTION_VERSION;
}

/**
 * 復号する。改ざん・鍵違いは例外。
 * @param {string} payload
 * @param {Buffer | string} key
 * @returns {string}
 */
export function decryptSecret(payload, key) {
  if (!isEncryptedSecret(payload)) {
    throw new Error("value is not an encrypted secret");
  }
  const [, ivB64, tagB64, dataB64] = payload.split(".");
  const iv = Buffer.from(ivB64, "base64url");
  const tag = Buffer.from(tagB64, "base64url");
  const data = Buffer.from(dataB64, "base64url");

  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error("malformed encrypted secret");
  }

  const decipher = crypto.createDecipheriv("aes-256-gcm", toKeyBuffer(key), iv, {
    authTagLength: TAG_BYTES,
  });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString(
    "utf8"
  );
}

/**
 * 復号できなければ null（表示系で落とさないための安全版）。
 * @param {string | null | undefined} payload
 * @param {Buffer | string | null | undefined} key
 * @returns {string | null}
 */
export function tryDecryptSecret(payload, key) {
  if (!payload || !key) return null;
  try {
    return decryptSecret(payload, key);
  } catch {
    return null;
  }
}
