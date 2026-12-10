import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  parseKey,
  tryDecryptSecret,
} from "../../app/lib/vm/rdp-crypto.mjs";

const KEY = crypto.randomBytes(32);
const KEY_HEX = KEY.toString("hex");
const KEY_B64 = KEY.toString("base64");

describe("parseKey", () => {
  it("accepts 64-char hex, base64, and prefixed forms", () => {
    expect(parseKey(KEY_HEX).equals(KEY)).toBe(true);
    expect(parseKey(KEY_B64).equals(KEY)).toBe(true);
    expect(parseKey(`hex:${KEY_HEX}`).equals(KEY)).toBe(true);
    expect(parseKey(`base64:${KEY_B64}`).equals(KEY)).toBe(true);
  });

  it("rejects empty and wrong-length keys", () => {
    expect(() => parseKey("")).toThrow();
    expect(() => parseKey("short")).toThrow();
  });
});

describe("AES-256-GCM round trip", () => {
  it("decrypts what it encrypted", () => {
    const plain = "correct horse battery staple";
    const enc = encryptSecret(plain, KEY);
    expect(enc).not.toContain(plain);
    expect(decryptSecret(enc, KEY)).toBe(plain);
  });

  it("handles unicode, emoji, and long passwords", () => {
    const values = ["日本語のパスワード", "🔐🔑", "x".repeat(4096)];
    for (const value of values) {
      expect(decryptSecret(encryptSecret(value, KEY), KEY)).toBe(value);
    }
  });

  it("uses a fresh IV each time", () => {
    const a = encryptSecret("same", KEY);
    const b = encryptSecret("same", KEY);
    expect(a).not.toBe(b);
    expect(decryptSecret(a, KEY)).toBe("same");
    expect(decryptSecret(b, KEY)).toBe("same");
  });

  it("accepts the key as a hex string too", () => {
    const enc = encryptSecret("value", KEY_HEX);
    expect(decryptSecret(enc, KEY_HEX)).toBe("value");
  });

  it("writes a versioned 4-part payload", () => {
    const parts = encryptSecret("value", KEY).split(".");
    expect(parts[0]).toBe("v1");
    expect(parts).toHaveLength(4);
    expect(isEncryptedSecret(parts.join("."))).toBe(true);
  });

  it("rejects empty plaintext", () => {
    expect(() => encryptSecret("", KEY)).toThrow();
  });
});

describe("tamper resistance", () => {
  it("fails with the wrong key", () => {
    const enc = encryptSecret("secret", KEY);
    expect(() => decryptSecret(enc, crypto.randomBytes(32))).toThrow();
  });

  it("fails when the ciphertext is modified", () => {
    const enc = encryptSecret("secret", KEY);
    const [v, iv, tag, data] = enc.split(".");
    const bytes = Buffer.from(data, "base64url");
    bytes[0] ^= 0xff;
    const tampered = [v, iv, tag, bytes.toString("base64url")].join(".");
    expect(() => decryptSecret(tampered, KEY)).toThrow();
  });

  it("returns null from tryDecryptSecret instead of throwing", () => {
    expect(tryDecryptSecret("not-encrypted", KEY)).toBeNull();
    expect(tryDecryptSecret(encryptSecret("secret", KEY), crypto.randomBytes(32))).toBeNull();
    expect(tryDecryptSecret(null, KEY)).toBeNull();
    expect(tryDecryptSecret("x", null)).toBeNull();
  });

  it("does not recognise plaintext as encrypted", () => {
    expect(isEncryptedSecret("hunter2")).toBe(false);
    expect(isEncryptedSecret(123)).toBe(false);
    expect(isEncryptedSecret(null)).toBe(false);
  });
});
