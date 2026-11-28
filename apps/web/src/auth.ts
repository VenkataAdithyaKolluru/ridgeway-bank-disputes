// OpenID Connect authorisation code flow with PKCE (spec 8.1). Configured with
// VITE_OIDC_AUTHORITY, VITE_OIDC_CLIENT_ID and VITE_OIDC_REDIRECT_URI. The bank IdP enforces MFA
// and rotating refresh tokens; this client keeps the access token in memory only.
const env = import.meta.env as Record<string, string | undefined>;
export const OIDC = { authority: env.VITE_OIDC_AUTHORITY, clientId: env.VITE_OIDC_CLIENT_ID, redirectUri: env.VITE_OIDC_REDIRECT_URI ?? `${location.origin}/` };
export const oidcConfigured = () => Boolean(OIDC.authority && OIDC.clientId);

const b64url = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function beginOidc(): Promise<void> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  sessionStorage.setItem('pkce', JSON.stringify({ verifier, state }));
  const u = new URL(`${OIDC.authority}/authorize`);
  u.search = new URLSearchParams({ response_type: 'code', client_id: OIDC.clientId!, redirect_uri: OIDC.redirectUri, scope: 'openid profile', code_challenge: challenge, code_challenge_method: 'S256', state }).toString();
  location.assign(u.toString());
}

export async function completeOidc(): Promise<string | null> {
  const q = new URLSearchParams(location.search);
  const code = q.get('code');
  if (!code) return null;
  const saved = JSON.parse(sessionStorage.getItem('pkce') ?? 'null') as { verifier: string; state: string } | null;
  sessionStorage.removeItem('pkce');
  if (!saved || saved.state !== q.get('state')) throw new Error('Sign-in state did not match');
  const res = await fetch(`${OIDC.authority}/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: OIDC.redirectUri, client_id: OIDC.clientId!, code_verifier: saved.verifier }),
  });
  if (!res.ok) throw new Error('Token exchange failed');
  history.replaceState(null, '', location.pathname + location.hash);
  return ((await res.json()) as { access_token: string }).access_token;
}
