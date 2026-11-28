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
// Four consolidated roles. Each persona carries the union of the platform roles it replaces, so every permission
// check in the machine and the API is unchanged. Two accounts for approver and admin exist because the platform
// requires two different people for maker-checker (H4, H6), dual-approved letters (H5) and admin change requests.
export const DEV_USERS: Actor[] = [
  // 1. Customer. Customer portal; each demo account is tied to one customer reference (CUSTOMER_REF_FOR in app.ts).
  { userId: 'cust.gld1', displayName: 'Customer (demo customer 1)', kind: 'human', roles: ['customer'], queues: [] },
  { userId: 'cust.gld2', displayName: 'Customer (test account 2)', kind: 'human', roles: ['customer'], queues: [] },
  // 2. Operations Agent: contact centre plus analyst work in both queues.
  { userId: 'ops.agent', displayName: 'Operations Agent', kind: 'human', roles: ['contact_agent', 'analyst'], queues: ['disputes-a', 'disputes-b'] },
  // 3. Operations Approver: approver plus lead (assignment, risk, batch preparation). Approver 2 is the second person.
  { userId: 'ops.approver1', displayName: 'Operations Approver 1', kind: 'human', roles: ['approver', 'lead'], queues: ['disputes-a', 'disputes-b'] },
  { userId: 'ops.approver2', displayName: 'Operations Approver 2', kind: 'human', roles: ['approver'], queues: [] },
  // 4. Admin: governance, KPIs and audit. Admin B is the second administrator for dual control.
  { userId: 'admin.a', displayName: 'Admin A', kind: 'human', roles: ['admin', 'conduct', 'auditor'], queues: [] },
  { userId: 'admin.b', displayName: 'Admin B', kind: 'human', roles: ['admin', 'conduct', 'auditor'], queues: [] },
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
