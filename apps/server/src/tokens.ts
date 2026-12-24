import { createHash, randomBytes } from 'node:crypto';

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Zufälliger Token mit erkennbarem Präfix, z. B. kaba_… oder kcal_… */
export function newToken(prefix: string): { token: string; hash: string; display: string } {
  const token = `${prefix}_${randomBytes(24).toString('base64url')}`;
  return { token, hash: sha256(token), display: token.slice(0, prefix.length + 7) };
}
