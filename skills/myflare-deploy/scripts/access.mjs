import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const legacyLimit = 32 * 1024 * 1024;

export function deploymentLimits({ maxDeploymentBytes, chunkBytes }) {
  for (const size of [maxDeploymentBytes, chunkBytes]) {
    if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0)) {
      throw new Error('Invalid gateway deployment limits.');
    }
  }
  if (maxDeploymentBytes === undefined || chunkBytes === undefined) {
    // Only use chunked uploads when the gateway advertises both limits.
    const limit = Math.min(legacyLimit, maxDeploymentBytes ?? legacyLimit);
    return { maxDeploymentBytes: limit, chunkBytes: limit };
  }
  return { maxDeploymentBytes, chunkBytes };
}

export function adminOrigin(value) {
  if (value === undefined) {
    try {
      value = readFileSync(join(homedir(), '.config', 'myflare', 'admin'), 'utf8').trim();
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Cannot read the private Myflare admin configuration.');
      throw new Error('Set MYFLARE_ADMIN or pass --admin with your trusted HTTPS admin origin.');
    }
  }
  // The deployment host must be operator-supplied. Never derive it from the project or release.
  if (typeof value === 'string' && /^https:\/\/[a-z0-9.-]+(?::\d+)?\/?$/i.test(value)) {
    try { return new URL(value).origin; } catch { /* Invalid host or port. */ }
  }
  throw new Error('Specify a single HTTPS admin origin without credentials, path, query or fragment.');
}

function cloudflared(args, login) {
  // Only cloudflared stores the login. Never pass a JWT to another process as an argument.
  const result = spawnSync('cloudflared', ['access', ...args], {
    stdio: ['ignore', login ? 'ignore' : 'pipe', 'ignore'],
    encoding: 'utf8', timeout: login ? 300_000 : 30_000, maxBuffer: 64 * 1024,
  });
  if (result.error?.code === 'ENOENT') throw new Error('Install cloudflared to sign in with Cloudflare Access.');
  if (result.error || result.status !== 0) return;
  return login ? true : result.stdout.trim();
}

export function accessClient(target, login = false) {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('HTTPS certificate verification is required.');
  if (login) {
    console.error('Complete Cloudflare Access login in your browser for ' + target);
    if (!cloudflared(['login', '--quiet', target], true)) {
      throw new Error('Login failed. For headless sign-in, run cloudflared access login --quiet ' + target + ' in a terminal.');
    }
  }
  const token = cloudflared(['token', '--app=' + target], false);
  const signIn = 'Run the skill helper with login --admin ' + target + ' to sign in with Cloudflare Access.';
  if (!token || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw new Error(signIn);

  return async function api(data, update, chunk) {
    const path = data ? '/api/deploy' : '/api/apps';
    const response = await fetch(target + path, {
      method: data ? 'POST' : 'GET', redirect: 'manual', signal: AbortSignal.timeout(180_000),
      headers: {
        'CF-Access-Token': token, Accept: 'application/json',
        ...(data && {
          'Content-Type': chunk ? 'application/octet-stream' : 'application/json',
          'X-Myflare-Deploy': update ? 'update' : 'create',
        }),
        ...(chunk && {
          'X-Myflare-Upload': chunk.id, 'X-Myflare-SHA256': chunk.sha256, 'X-Myflare-Range': chunk.range,
        }),
      },
      body: data,
    }).catch(() => { throw new Error('Cannot reach the HTTPS gateway at ' + target + path + '.'); });
    const { status } = response;
    if (status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || '')) {
      await response.body?.cancel();
      if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
        throw new Error('Access denied or login expired (HTTP ' + status + '). ' + signIn);
      }
      if (status === 400) throw new Error('Invalid release or hostname. Check the deployment plan and rebuild.');
      if (status === 409) throw new Error('Deployment conflict. Check the app name, existing hostname, update mode and upload state.');
      if (status === 413) throw new Error('Deployment exceeds the gateway upload limit.');
      if (status === 422) throw new Error('Activation failed. Check the app status, bindings and migration history.');
      if (status === 429) throw new Error('The deployment gateway is busy (HTTP 429).');
      throw new Error('Unexpected gateway response to ' + path + ' (HTTP ' + status + '). Check the host log privately.');
    }
    return response.json().catch(() => { throw new Error('The gateway returned invalid JSON.'); });
  };
}

export async function upload(api, { data, summary }, update, chunkBytes) {
  const total = data.length;
  if (total <= chunkBytes) return api(data, update);
  const id = randomUUID();
  for (let start = 0; start < total; start += chunkBytes) {
    const end = Math.min(start + chunkBytes, total);
    const reply = await api(data.subarray(start, end), update, {
      id, sha256: summary.sha256, range: `bytes ${start}-${end - 1}/${total}`,
    });
    if (end === total) return reply;
    if (reply?.received !== end || reply.total !== total) throw new Error('Unexpected upload acknowledgement.');
  }
}
