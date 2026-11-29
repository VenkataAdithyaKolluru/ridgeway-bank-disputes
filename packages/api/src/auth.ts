import { SignJWT, createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { Role, type Actor, type AppConfig } from '@rw/core';

// Staff authentication (spec 8.1): OpenID Connect with PKCE in the browser; the API verifies the
// bank IdP's access token against its JWKS and enforces MFA through the `amr` claim. Short-lived
// tokens; refresh-token rotation and device binding are IdP policy.

export interface Authenticator { verify(token: string): Promise<Actor> }

function actorFrom(p: JWTPayload): Actor {
  const roles = (Array.isArray(p.roles) ? p.roles : []).filter((r): r is Actor['roles'][number] => Role.safeParse(r).success);
  const queues = Array.isArray(p.queues) ? (p.queues as unknown[]).map(String) : [];
  if (!p.sub) throw new Error('Token has no subject');
  return { userId: p.sub, kind: 'human', roles, queues, displayName: typeof p.name === 'string' ? p.name : p.sub };
}

export function oidcAuthenticator(c: AppConfig): Authenticator {
  if (!c.OIDC_ISSUER || !c.OIDC_AUDIENCE || !c.OIDC_JWKS_URL) throw new Error('OIDC_ISSUER, OIDC_AUDIENCE and OIDC_JWKS_URL are required for AUTH_MODE=oidc');
  const jwks = createRemoteJWKSet(new URL(c.OIDC_JWKS_URL));
  return {
    async verify(token) {
      const { payload } = await jwtVerify(token, jwks, { issuer: c.OIDC_ISSUER, audience: c.OIDC_AUDIENCE, maxTokenAge: '15m' });
      if (c.REQUIRE_MFA && !(Array.isArray(payload.amr) && payload.amr.includes('mfa'))) throw new Error('Multi-factor authentication required');
      return actorFrom(payload);
    },
  };
}

// Development sign-in: synthetic users only, refused in production by config validation.
// Separate per-stage personas for H1-H6 isolation and dual control (spec 6.6, 8.2).
export const DEV_USERS: Actor[] = [
  { userId: 'cust.gld1', displayName: 'Customer (demo customer 1)', kind: 'human', roles: ['customer'], queues: [] },
  { userId: 'cust.gld2', displayName: 'Customer (test account 2)', kind: 'human', roles: ['customer'], queues: [] },
  { userId: 'cc.priya', displayName: 'Priya Nair (Contact Agent)', kind: 'human', roles: ['contact_agent'], queues: [] },
  { userId: 'ana.meera', displayName: 'Meera Iyer (Analyst · Stage 2)', kind: 'human', roles: ['analyst'], queues: ['disputes-a', 'disputes-b'] },
  { userId: 'ana.ravi', displayName: 'Ravi Menon (Analyst · Queue B)', kind: 'human', roles: ['analyst'], queues: ['disputes-b'] },
  { userId: 'apr.sana', displayName: 'Sana Khan (Approver 1)', kind: 'human', roles: ['approver'], queues: ['disputes-a', 'disputes-b'] },
  { userId: 'apr.dev', displayName: 'Dev Patel (Approver 2)', kind: 'human', roles: ['approver'], queues: ['disputes-a', 'disputes-b'] },
  { userId: 'lead.arjun', displayName: 'Arjun Rao (Team Lead)', kind: 'human', roles: ['lead'], queues: ['disputes-a', 'disputes-b'] },
  { userId: 'adm.kiran', displayName: 'Kiran Das (Admin 1)', kind: 'human', roles: ['admin'], queues: [] },
  { userId: 'adm.leela', displayName: 'Leela Verma (Admin 2)', kind: 'human', roles: ['admin'], queues: [] },
  { userId: 'conduct.tara', displayName: 'Tara Sen (Conduct & Audit)', kind: 'human', roles: ['conduct', 'auditor'], queues: [] },
];

export function devAuthenticator(secret: string): Authenticator & { issue(userId: string): Promise<string> } {
  const key = new TextEncoder().encode(secret);
  return {
    async issue(userId) {
      const u = DEV_USERS.find((x) => x.userId === userId);
      if (!u) throw new Error('Unknown development user');
      return new SignJWT({ roles: u.roles, queues: u.queues, name: u.displayName, amr: ['pwd', 'mfa'] })
        .setProtectedHeader({ alg: 'HS256' }).setSubject(u.userId).setIssuer('rw-dev').setAudience('rw-api').setIssuedAt().setExpirationTime('15m').sign(key);
    },
    async verify(token) {
      const { payload } = await jwtVerify(token, key, { issuer: 'rw-dev', audience: 'rw-api' });
      return actorFrom(payload);
    },
  };
}
