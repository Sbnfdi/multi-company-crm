// Password hashing: scrypt (Node native, ~50ms) for new hashes; legacy
// bcryptjs hashes (cost 12, ~500ms in pure JS) still verify and are
// transparently upgraded to scrypt on successful login.
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';

const N = 16384, R = 8, P = 1, KEYLEN = 64;
const derive = (password, salt, n, r, p, len) =>
  new Promise((resolve, reject) =>
    scrypt(password, salt, len, { N: n, r, p, maxmem: 256 * n * r * p }, (e, k) => (e ? reject(e) : resolve(k))));

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derive(password, salt, N, R, P, KEYLEN);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export const isLegacyHash = (stored) => typeof stored === 'string' && stored.startsWith('$2');

export async function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  if (isLegacyHash(stored)) {
    try { return await bcrypt.compare(password, stored); } catch { return false; }
  }
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, keyB64] = parts;
  try {
    const expected = Buffer.from(keyB64, 'base64');
    const actual = await derive(password, Buffer.from(saltB64, 'base64'),
      Number(n), Number(r), Number(p), expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch { return false; }
}
