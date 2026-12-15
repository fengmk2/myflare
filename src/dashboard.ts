import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, STATUS_CODES } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import type { accessConfig } from './access.ts';
import { appName } from './project.ts';
import { DeploymentError } from './remote.ts';

const maxDeploymentBytes = 32 * 1024 * 1024;

const dashboardPage = readFileSync(new URL('./dashboard.html', import.meta.url), 'utf8');
const policy = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  "connect-src 'self'", 'img-src data:', "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
].join('; ');

export async function startDashboard(
  port: number, read: () => object, logs: (name: string) => string, access?: ReturnType<typeof accessConfig>,
  deploy?: (body: Buffer, mode: 'create' | 'update', email: string, assertion: string) => Promise<unknown>,
) {
  const token = randomBytes(32).toString('base64url');
  const bearer = Buffer.from('Bearer ' + token);
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', policy);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    function fail(status: number, message = STATUS_CODES[status]) {
      if (!req.complete) res.shouldKeepAlive = false;
      res.writeHead(status).end(JSON.stringify({ error: message }));
    }

    const { host, origin, 'sec-fetch-site': site } = req.headers;
    const remote = access && host === access.host ? access : undefined;
    // A redirect from Access may enter the dashboard via a cross-site navigation.
    // Only allow that for the shell. All API calls must originate on this host.
    const navigation = remote && req.url === '/' && req.headers['sec-fetch-mode'] === 'navigate';
    if (req.headersDistinct.host?.length !== 1 || (!remote && host !== address.host) ||
        (origin !== undefined && origin !== (remote ? 'https://' + remote.host : address.origin)) ||
        (!navigation && site !== undefined && site !== 'same-origin' && site !== 'none')) return fail(403);
    const upload = req.url === '/api/deploy';
    if (upload && (!remote?.deployEmail || !deploy)) return fail(403);
    if (req.method !== (upload ? 'POST' : 'GET')) {
      res.setHeader('Allow', upload ? 'POST' : 'GET');
      return fail(405);
    }
    let email: string | null = null;
    let assertion: string | undefined;
    if (remote) {
      const assertions = req.headersDistinct['cf-access-jwt-assertion'];
      if (assertions?.length !== 1) return fail(403);
      assertion = assertions[0];
      email = await remote.verify(assertion).catch(() => null);
      if (!email) return fail(403);
    } else if (req.url !== '/') {
      const auth = Buffer.from(req.headers.authorization ?? '');
      if (req.headersDistinct.authorization?.length !== 1 ||
          auth.length !== bearer.length || !timingSafeEqual(auth, bearer)) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        return fail(401);
      }
    }
    // A local bearer only permits reads, even if the gateway has a deployment callback.
    const publish = remote?.deployEmail && email === remote.deployEmail ? deploy : undefined;
    if (upload) {
      if (!publish || !email || !assertion) return fail(403);
      const modes = req.headersDistinct['x-myflare-deploy'];
      const mode = modes?.[0];
      if (modes?.length !== 1 || (mode !== 'create' && mode !== 'update')) return fail(400);
      const types = req.headersDistinct['content-type'];
      if (types?.length !== 1 || !/^application\/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?$/i.test(types[0]) ||
          req.headersDistinct['content-encoding']) return fail(415);
      if (Number(req.headers['content-length']) > maxDeploymentBytes) return fail(413);
      const chunks: Buffer[] = [];
      let bytes = 0;
      try {
        // Preserve the socket on early exit so the client receives the size error.
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          bytes += chunk.length;
          if (bytes > maxDeploymentBytes) return fail(413);
          chunks.push(chunk);
        }
      } catch {
        return fail(400);
      }
      if (!bytes || !req.complete) return fail(400);
      try {
        return res.end(JSON.stringify(await publish(Buffer.concat(chunks, bytes), mode, email, assertion)));
      } catch (error) {
        return error instanceof DeploymentError ? fail(error.status, error.message) : fail(500);
      }
    }
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(dashboardPage);
    }

    if (req.url === '/api/apps') {
      try {
        const snapshot = read();
        return res.end(JSON.stringify(publish ? { ...snapshot, deployEnabled: true } : snapshot));
      } catch {
        return fail(500);
      }
    }

    // Match the raw request target before any URL normalization or decoding.
    const match = req.url?.match(/^\/api\/apps\/([^/]+)\/logs$/);
    if (!match) return fail(404);
    try {
      res.end(JSON.stringify({ logs: logs(appName(match[1])) }));
    } catch {
      fail(404);
    }
  });

  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = new URL('http://127.0.0.1:' + (server.address() as AddressInfo).port);
  address.hash = token;
  return { server, url: address.href };
}
