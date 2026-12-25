import { trK } from '../locale';
import { MOBILE_REDIRECT, pkceChallenge } from '@kaba/shared/native';
import type { Fetch } from './types';

export interface LoginResult {
  token: string;
  user: { id: string; name: string; email: string };
}

export class AuthError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

const b64url = (bytes: Uint8Array) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** Neue Browser-Anmeldung: Verifier bleibt in der App, nur Challenge und state gehen in den Browser */
export async function startBrowserLogin(
  publicUrl: string,
  random: (n: number) => Uint8Array,
  /** Auf dem Gerät über expo-crypto (Hermes hat kein crypto.subtle) */
  challengeOf: (verifier: string) => Promise<string> = pkceChallenge,
) {
  const verifier = b64url(random(32));
  const state = b64url(random(16));
  const challenge = await challengeOf(verifier);
  const url = `${publicUrl.replace(/\/+$/, '')}/app-verbinden?${new URLSearchParams({ challenge, state }).toString()}`;
  return { url, verifier, state, redirect: MOBILE_REDIRECT };
}

export type BrowserReturn = { ok: true; code: string } | { ok: false; reason: 'cancelled' | 'state' | 'invalid' };

/** Rückkehr kaba://auth?… prüfen: state muss genau zur gestarteten Anmeldung passen */
export function parseBrowserReturn(url: string, expectedState: string): BrowserReturn {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (`${u.protocol}//${u.host}${u.pathname}`.replace(/\/$/, '') !== MOBILE_REDIRECT) return { ok: false, reason: 'invalid' };
  if (u.searchParams.get('state') !== expectedState) return { ok: false, reason: 'state' };
  if (u.searchParams.get('error') === 'cancelled') return { ok: false, reason: 'cancelled' };
  const code = u.searchParams.get('code') ?? '';
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(code)) return { ok: false, reason: 'invalid' };
  return { ok: true, code };
}

async function post(fetchFn: Fetch, url: string, body: unknown): Promise<LoginResult> {
  let res: Response;
  try {
    res = await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body), redirect: 'manual' });
  } catch {
    throw new AuthError(trK("Keine Verbindung zum Server."), 0);
  }
  const data = (await res.json().catch(() => null)) as (LoginResult & { error?: string }) | null;
  if (!res.ok || !data?.token) throw new AuthError(data?.error ?? trK("Anmeldung fehlgeschlagen ({0}).", res.status), res.status);
  return { token: data.token, user: { id: data.user.id, name: data.user.name, email: data.user.email } };
}

export const passwordLogin = (fetchFn: Fetch, baseUrl: string, email: string, password: string, device: string) =>
  post(fetchFn, `${baseUrl}/api/mobile/login`, { email, password, device });

export const exchangeCode = (fetchFn: Fetch, baseUrl: string, code: string, verifier: string, device: string) =>
  post(fetchFn, `${baseUrl}/api/mobile/token`, { code, verifier, device });
