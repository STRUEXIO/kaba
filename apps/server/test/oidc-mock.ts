/** Minimaler OIDC-Anbieter für Tests: meldet sofort die eingestellte Person an */
import http from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

export interface MockUser {
  sub: string;
  email: string;
  name: string;
  email_verified?: boolean;
}

export async function startOidcMock() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const codes = new Map<string, { user: MockUser; nonce?: string; clientId: string; challenge: string }>();
  const state = { user: { sub: 'u-1', email: 'sso@example.com', name: 'SSO Person', email_verified: true } as MockUser };
  let issuer = '';
  let fault: 'nonce' | 'audience' | 'issuer' | null = null;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', issuer);
    const json = (o: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (url.pathname === '/.well-known/openid-configuration') {
      return json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
        jwks_uri: `${issuer}/jwks`,
        id_token_signing_alg_values_supported: ['RS256'],
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
      });
    }
    if (url.pathname === '/jwks') return json({ keys: [jwk] });
    if (url.pathname === '/authorize') {
      const code = randomBytes(12).toString('hex');
      codes.set(code, { user: { ...state.user }, nonce: url.searchParams.get('nonce') ?? undefined, clientId: url.searchParams.get('client_id') ?? '', challenge: url.searchParams.get('code_challenge') ?? '' });
      const back = new URL(url.searchParams.get('redirect_uri')!);
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const p = new URLSearchParams(body);
      const entry = codes.get(p.get('code') ?? '');
      if (!entry) return json({ error: 'invalid_grant' }, 400);
      codes.delete(p.get('code')!);
      if (createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url') !== entry.challenge) return json({ error: 'invalid_grant' }, 400);
      const idToken = await new SignJWT({ email: entry.user.email, name: entry.user.name, email_verified: entry.user.email_verified ?? true, ...(entry.nonce ? { nonce: fault === 'nonce' ? 'wrong' : entry.nonce } : {}) })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(fault === 'issuer' ? issuer + '/wrong' : issuer)
        .setAudience(fault === 'audience' ? 'wrong' : entry.clientId || 'kaba')
        .setSubject(entry.user.sub)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);
      const accessToken = `at-${entry.user.sub}`;
      tokens.set(accessToken, entry.user);
      return json({ access_token: accessToken, token_type: 'Bearer', expires_in: 300, id_token: idToken });
    }
    if (url.pathname === '/userinfo') {
      const user = tokens.get((req.headers.authorization ?? '').replace(/^Bearer /, ''));
      if (!user) return json({ error: 'invalid_token' }, 401);
      return json(user);
    }
    res.writeHead(404);
    res.end();
  });
  const tokens = new Map<string, MockUser>();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  issuer = `http://localhost:${(server.address() as { port: number }).port}`;
  return {
    issuer,
    setFault: (value: typeof fault) => { fault = value; },
    setUser: (u: MockUser) => (state.user = u),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
