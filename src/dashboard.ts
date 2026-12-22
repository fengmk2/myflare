import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, STATUS_CODES } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import type { accessConfig } from './access.ts';
import { appName } from './project.ts';
import { DeploymentError } from './remote.ts';
import { readBody, Uploads } from './uploads.ts';
import { isRecord } from './values.ts';
import { deploymentLimits } from './limits.ts';
import { gatewayName, isTrendRange } from './trend-store.ts';
import type { TrendRange, TrendSeries } from './trend-store.ts';

const dashboardPage = readFileSync(new URL('../dist/dashboard.html', import.meta.url), 'utf8');
const policy = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "connect-src 'self'",
  'img-src data:',
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

type ServiceControl = (
  name: string,
  service: string,
  action: 'logs' | 'restart' | 'stop' | 'self-test',
  assertion?: string,
) => Promise<string>;

export async function startDashboard(
  port: number,
  read: (legacy: boolean) => object | Promise<object>,
  logs: (name: string) => string,
  access?: ReturnType<typeof accessConfig>,
  deploy?: (body: Buffer, mode: 'create' | 'update', email: string, assertion: string) => Promise<object>,
  limits = deploymentLimits(),
  serviceControl?: ServiceControl,
  readTrends?: (name: string, range: TrendRange) => TrendSeries | undefined,
  recordAdmin?: (status: number, elapsedMs: number) => void,
) {
  const uploads = new Uploads(limits);
  let inFlight = 0;
  let serviceWrites = 0;
  const token = randomBytes(32).toString('base64url');
  const bearer = Buffer.from('Bearer ' + token);
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const started = performance.now();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', policy);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    function fail(status: number, message = STATUS_CODES[status]) {
      if (!req.complete) {
        res.shouldKeepAlive = false;
      }
      res.writeHead(status).end(JSON.stringify({ error: message }));
    }

    const { host, origin, 'sec-fetch-site': site } = req.headers;
    const remote = access && host === access.host ? access : undefined;
    // A redirect from Access may enter the dashboard via a cross-site navigation.
    // Only allow that for the shell. All API calls must originate on this host.
    const navigation = remote && req.url === '/' && req.headers['sec-fetch-mode'] === 'navigate';
    if (
      req.headersDistinct.host?.length !== 1 ||
      (!remote && host !== address.host) ||
      (origin !== undefined && origin !== (remote ? 'https://' + remote.host : address.origin)) ||
      (!navigation && site !== undefined && site !== 'same-origin' && site !== 'none')
    ) {
      return fail(403);
    }
    const upload = req.url === '/api/deploy';
    // Match the raw target. A log URL is read-only, even for an authenticated owner.
    const service = req.url?.match(/^\/api\/apps\/([^/]+)\/services\/([^/]+)(\/logs)?$/);
    const serviceWrite = service && !service[3];
    if (upload && (!remote?.deployEmail || !deploy)) {
      return fail(403);
    }
    const method = upload || serviceWrite ? 'POST' : 'GET';
    if (req.method !== method) {
      res.setHeader('Allow', method);
      return fail(405);
    }
    let email: string | null = null;
    let assertion: string | undefined;
    if (remote) {
      const assertions = req.headersDistinct['cf-access-jwt-assertion'];
      if (assertions?.length !== 1) {
        return fail(403);
      }
      assertion = assertions[0];
      email = await remote.verify(assertion).catch(() => null);
      if (!email) {
        return fail(403);
      }
    } else if (req.url !== '/') {
      const auth = Buffer.from(req.headers.authorization ?? '');
      if (
        req.headersDistinct.authorization?.length !== 1 ||
        auth.length !== bearer.length ||
        !timingSafeEqual(auth, bearer)
      ) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        return fail(401);
      }
    }
    // Match the raw target before URL normalization. Successful dashboard
    // refreshes must not keep generating traffic in their own charts.
    const trends = req.url?.match(/^\/api\/(?:gateway|apps\/([^/]+))\/trends\?range=([^&]+)$/);
    const appLogs = req.url?.match(/^\/api\/apps\/([^/]+)\/logs$/);
    if (recordAdmin) {
      const polling = req.url === '/api/apps' || trends || appLogs || service?.[3];
      res.once('finish', () => {
        const status = res.statusCode;
        if (status === 401 || status === 403 || (polling && status < 400)) {
          return;
        }
        recordAdmin(status, performance.now() - started);
      });
    }
    // A local bearer only permits reads, even if the gateway has a deployment callback.
    const publish = remote?.deployEmail && email === remote.deployEmail ? deploy : undefined;
    if (service) {
      if (!serviceControl) {
        return fail(404);
      }
      let name: string;
      let id: string;
      try {
        name = appName(service[1]);
        id = appName(service[2]);
      } catch {
        return fail(404);
      }
      if (!serviceWrite) {
        try {
          const output = await serviceControl(name, id, 'logs');
          return res.end(JSON.stringify({ logs: output.slice(-65_536) }));
        } catch {
          return fail(404);
        }
      }
      const headers = req.headersDistinct;
      if (
        !remote?.deployEmail ||
        email !== remote.deployEmail ||
        !assertion ||
        headers.origin?.length !== 1 ||
        origin !== 'https://' + remote.host ||
        headers['x-myflare-service']?.length !== 1 ||
        headers['x-myflare-service'][0] !== 'control'
      ) {
        return fail(403);
      }
      if (
        headers['content-encoding'] ||
        headers['content-type']?.length !== 1 ||
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers['content-type'][0])
      ) {
        return fail(415);
      }
      if (serviceWrites >= 2) {
        return fail(429);
      }
      serviceWrites++;
      try {
        let input: unknown;
        try {
          input = JSON.parse((await readBody(req, 128)).toString('utf8'));
        } catch (error) {
          return fail(error instanceof DeploymentError ? error.status : 400);
        }
        if (
          !isRecord(input) ||
          Object.keys(input).length !== 1 ||
          (input.action !== 'restart' && input.action !== 'stop' && input.action !== 'self-test')
        ) {
          return fail(400);
        }
        const result = await serviceControl(name, id, input.action, assertion);
        return res.end(JSON.stringify({ result: result.slice(-4096) }));
      } catch (error) {
        return fail(error instanceof DeploymentError ? error.status : 409);
      } finally {
        serviceWrites--;
      }
    }
    if (upload) {
      if (!publish || !email || !assertion) {
        return fail(403);
      }
      const modes = req.headersDistinct['x-myflare-deploy'];
      const mode = modes?.[0];
      if (modes?.length !== 1 || (mode !== 'create' && mode !== 'update')) {
        return fail(400);
      }
      if (inFlight >= 2) {
        return fail(429);
      }
      inFlight++;
      try {
        const input = await uploads.receive(req, mode, email);
        const result = Buffer.isBuffer(input) ? await publish(input, mode, email, assertion) : input;
        return res.end(JSON.stringify(result));
      } catch (error) {
        return error instanceof DeploymentError ? fail(error.status, error.message) : fail(500);
      } finally {
        inFlight--;
      }
    }
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(dashboardPage);
    }

    if (req.url === '/api/apps') {
      try {
        // Older remote deployment skills accept only running and stopped.
        const snapshot = await read(Boolean(remote && req.headers['myflare-status-version'] !== '2'));
        return res.end(JSON.stringify(publish ? { ...snapshot, deployEnabled: true, ...limits } : snapshot));
      } catch {
        return fail(500);
      }
    }

    if (trends) {
      const range = trends[2];
      if (!readTrends || !isTrendRange(range)) {
        return fail(404);
      }
      let name: string;
      try {
        name = trends[1] ? appName(trends[1]) : gatewayName;
      } catch {
        return fail(404);
      }
      const series = readTrends(name, range);
      return series ? res.end(JSON.stringify(series)) : fail(404);
    }

    if (!appLogs) {
      return fail(404);
    }
    try {
      res.end(JSON.stringify({ logs: logs(appName(appLogs[1])) }));
    } catch {
      fail(404);
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(500).end(JSON.stringify({ error: STATUS_CODES[500] }));
      }
    });
  });
  server.once('close', () => uploads.clear());
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const bound = server.address();
  if (!bound || typeof bound === 'string') {
    throw new Error('Dashboard must listen on TCP.');
  }
  const address = new URL('http://127.0.0.1:' + bound.port);
  address.hash = token;
  return { server, url: address.href };
}
