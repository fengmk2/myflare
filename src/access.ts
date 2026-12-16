import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import type { FetchImplementation } from 'jose';
import { hostname } from './project.ts';

function isEmail(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 254) {
    return false;
  }
  const [local, domain, extra] = value.split('@');
  if (!domain?.includes('.') || extra !== undefined) {
    return false;
  }
  return (
    local.length <= 64 &&
    /^[^\s@,;*<>.]+(?:\.[^\s@,;*<>.]+)*$/.test(local) &&
    domain.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  );
}

export function accessConfig(env: NodeJS.ProcessEnv, fetchKeys?: FetchImplementation) {
  const {
    MYFLARE_ACCESS_HOST: configuredHost,
    MYFLARE_ACCESS_TEAM: team,
    MYFLARE_ACCESS_AUD: audience,
    MYFLARE_ACCESS_EMAIL: email,
  } = env;
  if (env.MYFLARE_REMOTE_DEPLOY !== undefined && !['0', '1'].includes(env.MYFLARE_REMOTE_DEPLOY)) {
    throw new Error('MYFLARE_REMOTE_DEPLOY must be 0 or 1.');
  }
  const deploy = env.MYFLARE_REMOTE_DEPLOY === '1';
  if (deploy && !email) {
    throw new Error('Remote deployment requires MYFLARE_ACCESS_EMAIL.');
  }
  if ([configuredHost, team, audience, email].every((value) => value === undefined)) {
    return;
  }
  if (!configuredHost || !team || !audience) {
    throw new Error('Set MYFLARE_ACCESS_HOST, MYFLARE_ACCESS_TEAM and MYFLARE_ACCESS_AUD together.');
  }
  const host = hostname(configuredHost, 'MYFLARE_ACCESS_HOST');
  if (!/\.[a-z][a-z0-9-]*$/.test(host) || host.endsWith('.localhost')) {
    throw new Error('MYFLARE_ACCESS_HOST must be a public DNS hostname.');
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/i.test(team)) {
    throw new Error('MYFLARE_ACCESS_TEAM must be a team domain such as myteam.cloudflareaccess.com.');
  }
  if (!/^[a-f0-9]{64}$/i.test(audience)) {
    throw new Error('MYFLARE_ACCESS_AUD must be the 64-character application audience tag.');
  }
  if (email !== undefined && !isEmail(email)) {
    throw new Error('MYFLARE_ACCESS_EMAIL must be a single email address.');
  }

  const issuer = 'https://' + team.toLowerCase();
  const keys = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer), { [customFetch]: fetchKeys });

  async function verify(assertion: string): Promise<string | null> {
    try {
      const { payload } = await jwtVerify(assertion, keys, {
        algorithms: ['RS256'],
        issuer,
        audience,
        requiredClaims: ['exp', 'nbf'],
      });
      // Access service tokens have no user identity, and global sessions use type "org".
      if (payload.type !== 'app' || typeof payload.sub !== 'string' || !payload.sub.trim()) {
        return null;
      }
      if (!isEmail(payload.email) || (email !== undefined && payload.email !== email)) {
        return null;
      }
      return payload.email;
    } catch {
      return null;
    }
  }

  const options: { deployEmail?: string } = deploy ? { deployEmail: email } : {};
  return { host, verify, ...options };
}
