// Per-company integration credential encryption (Phase D).
//
// Each buyer company stores its OWN WhatsApp/email/SMS secrets, encrypted at
// rest with AES-256-GCM. The 32-byte key is derived (SHA-256, domain
// separated) from INTEGRATION_ENCRYPTION_KEY when set, otherwise from
// JWT_SECRET. Set INTEGRATION_ENCRYPTION_KEY in Vercel BEFORE companies save
// secrets: rotating it (or JWT_SECRET, when it is the fallback) without
// re-entering credentials makes saved secrets undecryptable. Decryption
// failure is handled gracefully by callers ("re-enter credentials") — this
// module returns null instead of throwing, and never logs secret values.
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

function keyMaterial() {
  const dedicated = process.env.INTEGRATION_ENCRYPTION_KEY;
  if (dedicated && dedicated.length >= 16) return dedicated;
  return process.env.JWT_SECRET || '';
}
export const encryptionKeySource = () =>
  (process.env.INTEGRATION_ENCRYPTION_KEY && process.env.INTEGRATION_ENCRYPTION_KEY.length >= 16)
    ? 'INTEGRATION_ENCRYPTION_KEY' : 'JWT_SECRET (fallback)';
function key() {
  return createHash('sha256').update(`fieldnote-integration-credentials-v1:${keyMaterial()}`).digest();
}
// aad binds a ciphertext to one company + field, so a row copied to another
// tenant (or another field) cannot be decrypted there.
export function encryptSecret(companyId, field, plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(`${companyId}:${field}`));
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`;
}
export function decryptSecret(companyId, field, stored) {
  try {
    if (!stored || typeof stored !== 'string') return null;
    const [version, ivB64, tagB64, ctB64] = stored.split('.');
    if (version !== 'v1' || !ivB64 || !tagB64 || !ctB64) return null;
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(ivB64, 'base64url'));
    decipher.setAAD(Buffer.from(`${companyId}:${field}`));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64url')), decipher.final()]).toString('utf8');
  } catch { return null; }
}
export const secretHint = value => (value ? `••••${String(value).slice(-4)}` : null);
// Constant-time string compare via digests (length-safe).
export function safeEqual(a, b) {
  if (!a || !b) return false;
  const da = createHash('sha256').update(String(a)).digest();
  const db = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(da, db);
}
