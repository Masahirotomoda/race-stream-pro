export const ENCRYPTION_VERSION: string;
export function parseKey(raw: string): Buffer;
export function encryptSecret(plaintext: string, key: Buffer | string): string;
export function isEncryptedSecret(value: unknown): boolean;
export function decryptSecret(payload: string, key: Buffer | string): string;
export function tryDecryptSecret(
  payload: string | null | undefined,
  key: Buffer | string | null | undefined
): string | null;
