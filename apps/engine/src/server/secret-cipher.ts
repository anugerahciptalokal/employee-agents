import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { getDataLayoutPaths } from '../core/data-root';

const ENCRYPTED_PREFIX = 'enc:v1:';
const ALGORITHM = 'aes-256-gcm';

function getOrCreateEncryptionKey(dataRoot?: string): Buffer {
  const keyPath = resolve(getDataLayoutPaths(dataRoot).secretsDir, '.connectors.key');
  if (existsSync(keyPath)) {
    const raw = readFileSync(keyPath, 'utf-8').trim();
    const buf = Buffer.from(raw, 'hex');
    if (buf.length === 32) {
      return buf;
    }
  }
  const key = randomBytes(32);
  mkdirSync(resolve(keyPath, '..'), { recursive: true });
  writeFileSync(keyPath, key.toString('hex'), { encoding: 'utf-8', mode: 0o600 });
  return key;
}

export function isEncryptedSecret(value: string | undefined | null): boolean {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_PREFIX);
}

export function encryptSecret(plainText: string, dataRoot?: string): string {
  if (!plainText) return plainText;
  if (isEncryptedSecret(plainText)) return plainText;
  const key = getOrCreateEncryptionKey(dataRoot);
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf-8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${ENCRYPTED_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(
  stored: string,
  dataRoot?: string
): { value: string; migrated: boolean } {
  if (!stored) return { value: '', migrated: false };
  if (!isEncryptedSecret(stored)) {
    return { value: stored, migrated: true };
  }
  const rest = stored.slice(ENCRYPTED_PREFIX.length);
  const parts = rest.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted secret payload.');
  }
  const [ivHex, tagHex, cipherHex] = parts;
  const key = getOrCreateEncryptionKey(dataRoot);
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(cipherHex, 'hex')),
    decipher.final()
  ]);
  return { value: decrypted.toString('utf-8'), migrated: false };
}

export function encryptRecordValues(
  record: Record<string, string> | undefined,
  dataRoot?: string
): Record<string, string> | undefined {
  if (!record) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    out[k] = encryptSecret(v, dataRoot);
  }
  return out;
}

export function decryptRecordValues(
  record: Record<string, string> | undefined,
  dataRoot?: string
): { record: Record<string, string> | undefined; migrated: boolean } {
  if (!record) return { record: undefined, migrated: false };
  const out: Record<string, string> = {};
  let migrated = false;
  for (const [k, v] of Object.entries(record)) {
    const res = decryptSecret(v, dataRoot);
    out[k] = res.value;
    if (res.migrated) migrated = true;
  }
  return { record: out, migrated };
}
