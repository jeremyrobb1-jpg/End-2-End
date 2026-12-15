// Encryption for the few secrets end2end must hold itself: each organization's
// vendor API keys. AES-256-GCM with a key that lives in the environment
// (SECRETS_KEY), never in the database, so a database copy alone reveals nothing.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

function key(): Buffer {
  const raw = process.env.SECRETS_KEY;
  if (!raw || raw.length < 16) throw new Error('SECRETS_KEY is not set, so vendor API keys cannot be stored');
  return createHash('sha256').update(raw).digest();
}

export const secretsAvailable = () => Boolean(process.env.SECRETS_KEY && process.env.SECRETS_KEY.length >= 16);

/** `context` binds the ciphertext to its row (org and vendor), so it cannot be moved to another. */
export function seal(plain: string, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), body.toString('base64')].join('.');
}

export function open(sealed: string, context: string): string {
  const [version, iv, tag, body] = sealed.split('.');
  if (version !== 'v1' || !iv || !tag || !body) throw new Error('unreadable secret');
  const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8');
}
