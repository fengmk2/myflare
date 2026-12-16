import {
  Route,
  Braces,
  ArrowLeftRight,
  TextCursorInput,
  ShieldCheck,
  Fingerprint,
  CodeXml,
  CornerDownRight,
  CircleAlert,
  Radio,
  Cable,
  FileCode2,
  FileBox,
  Signpost,
  Split,
  PanelsTopLeft,
  Box,
  ShieldX,
  RefreshCw,
  FileJson,
  Database,
  KeyRound,
  HardDrive,
  Boxes,
  Layers,
  ListChecks,
  Workflow,
  Clock,
  Gauge,
  Archive,
  LockKeyhole,
  Code,
  FileCode,
  Users,
  Rss,
} from 'lucide';
import type { IconNode } from 'lucide';
import { fetch as voidFetch } from 'void/client';

export type Values = Record<string, string>;
type Field = { key: string; label: string; initial: string; options?: Array<string>; max?: number };
type RequestSpec = { path: string; method?: string; json?: unknown; form?: Values };
type Json = boolean | number | string | null | Array<Json> | Fields;
type Fields = { [key: string]: Json };
type Reply = { data: Fields | undefined; response: Response; text: string };

// Keep the full JSON payload for the inspector. Checks narrow individual fields at runtime.
const parseJson: (text: string) => Json = JSON.parse;

function fields(value: Json | undefined) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
}

function firstIssue(value: Json | undefined) {
  return Array.isArray(value) ? fields(value[0]) : undefined;
}

export type Check = {
  id: string;
  title: string;
  description: string;
  icon: IconNode;
  file: string;
  fields?: Array<Field>;
  request: (v: Values) => RequestSpec;
  verify?: (reply: Reply, v: Values) => boolean;
  variants?: Array<Values>;
  service?: 'local' | 'durable' | 'companion';
  unconfigured?: boolean;
};
const name = { key: 'name', label: 'Name', initial: 'Luna', max: 64 };
const message = { key: 'message', label: 'Message', initial: 'Hello, Myflare! 👋', max: 256 };
const get = (path: string) => () => ({ path });
const hello = (data: { message?: unknown } | undefined) => data?.message === 'Hello from Void';
const sample = (data: Fields | undefined) =>
  data?.source === 'static' &&
  data.framework === 'Void' &&
  data.platform === 'Myflare' &&
  data.runtime === 'workerd';
const methods = ['GET', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

function service(
  id: string,
  title: string,
  icon: IconNode,
  description: string,
  companionFile?: string,
): Check {
  return {
    id: 'service-' + id,
    title,
    icon,
    description,
    unconfigured: !!companionFile && !import.meta.env.MYFLARE_HAS_NATIVE,
    service: companionFile
      ? 'companion'
      : ['durable-state', 'rooms', 'live', 'facets'].includes(id)
        ? 'durable'
        : 'local',
    file: companionFile ? '../native/' + companionFile : 'routes/api/services/[id].ts',
    request: get('/api/services/' + id),
    verify: ({ data }) => data?.ok === true,
  };
}

export const groups: Array<{ title: string; items: Array<Check> }> = [
  {
    title: 'Routes and requests',
    items: [
      {
        id: 'greet',
        title: 'Dynamic route',
        icon: Route,
        file: 'routes/api/greet/[name].ts',
        description:
          'Change the name in the path and the tone in the query string to customize your greeting.',
        fields: [name, { key: 'tone', label: 'Tone', initial: 'casual', options: ['casual', 'formal'] }],
        request: (v) => ({ path: '/api/greet/' + encodeURIComponent(v.name.trim()) + '?tone=' + v.tone }),
        verify: ({ data }, v) =>
          data?.name === v.name.trim() &&
          data.tone === v.tone &&
          data.message ===
            (v.tone === 'formal' ? 'Welcome, ' + data.name + '.' : 'Hello, ' + data.name + '!'),
      },
      {
        id: 'echo',
        title: 'JSON body',
        icon: Braces,
        file: 'routes/api/echo.ts',
        description: 'Send a JSON message and check the echoed text and Unicode code point count.',
        fields: [message],
        request: (v) => ({ path: '/api/echo', method: 'POST', json: v }),
        verify: ({ data }, v) => data?.message === v.message && data.length === Array.from(v.message).length,
      },
      {
        id: 'form',
        title: 'Form submission',
        icon: TextCursorInput,
        file: 'routes/api/form.ts',
        description: 'Submit a URL-encoded form and check that the server reads your name correctly.',
        fields: [name],
        request: (v) => ({ path: '/api/form', method: 'POST', form: v }),
        verify: ({ data }, v) => data?.name === v.name.trim() && data.message === 'Hello, ' + data.name + '!',
      },
      {
        id: 'methods',
        title: 'HTTP methods',
        icon: ArrowLeftRight,
        file: 'routes/api/methods.ts',
        description: 'Choose a method to see how the route responds. Run all checks to try all six methods.',
        fields: [{ key: 'method', label: 'Method', initial: 'PUT', options: methods }],
        variants: methods.map((method) => ({ method })),
        request: (v) => ({ path: '/api/methods', method: v.method }),
        verify: ({ data, text, response }, v) =>
          v.method === 'OPTIONS'
            ? response.status === 204 &&
              !text &&
              ['allow', 'access-control-allow-methods'].every((key) =>
                methods.every((m) => response.headers.get(key)?.split(/,\s*/).includes(m)),
              )
            : response.status === 200 && (v.method === 'HEAD' ? !text : data?.method === v.method),
      },
      {
        id: 'validate',
        title: 'Query validation',
        icon: ShieldCheck,
        file: 'routes/api/validate.ts',
        description:
          'Zod accepts integers from 1 to 100. Try 101 to see a 400 response that identifies the invalid field.',
        fields: [{ key: 'limit', label: 'Limit', initial: '3', max: 16 }],
        variants: [{ limit: '3' }, { limit: '101' }],
        request: (v) => ({ path: '/api/validate?limit=' + encodeURIComponent(v.limit) }),
        verify: ({ data, response }, v) => {
          const n = Number(v.limit);
          return Number.isInteger(n) && n >= 1 && n <= 100
            ? response.status === 200 && data?.limit === n
            : response.status === 400 && firstIssue(firstIssue(data?.issues)?.issues)?.path === 'limit';
        },
      },
    ],
  },
  {
    title: 'Local services',
    items: [
      service(
        'd1',
        'D1 database',
        Database,
        'Use void/db to read a seed row from the local D1 database and verify the migration ran.',
      ),
      service(
        'kv',
        'Workers KV',
        KeyRound,
        'Write a JSON value through void/kv and check that the stored value matches.',
      ),
      service(
        'r2',
        'R2 object storage',
        HardDrive,
        'Store a text object with void/storage and read it back from the local bucket.',
      ),
      service(
        'durable-state',
        'Durable Objects',
        Boxes,
        'Increment a counter in a SQLite-backed Durable Object and inspect its new value.',
      ),
      service(
        'facets',
        'Durable Object facets',
        Layers,
        'Call a child object inside a Durable Object and check its own SQLite counter.',
      ),
      service(
        'rooms',
        'WebSocket rooms',
        Users,
        'Call the inspect action on the Void room at /api/room and read its active connection count.',
      ),
      service(
        'live',
        'Live publishing',
        Rss,
        'Publish an event to a Void Live topic. This check verifies that the publisher accepts the event.',
      ),
      service(
        'queues',
        'Queues',
        ListChecks,
        'Send a job to a local queue and wait for the consumer to confirm delivery.',
      ),
      service(
        'workflows',
        'Workflows',
        Workflow,
        'Run a workflow and check the result of a durable step that can safely replay.',
      ),
      service(
        'cron',
        'Cron triggers',
        Clock,
        'Read the last scheduled run. The job runs every minute in UTC. A new deployment may need a minute to record its first run.',
      ),
      service(
        'rate-limit',
        'Rate limits',
        Gauge,
        'Check the shared demo key. Both allowed and throttled requests confirm that the local rate limiter responded.',
      ),
      service(
        'cache',
        'Cache API',
        Archive,
        'Write a response to the local cache and read it back with caches.default.match().',
      ),
      service(
        'secrets',
        'Secrets Store',
        LockKeyhole,
        'Check that the Worker can read a demo marker from Secrets Store. The response only reports whether it is configured.',
      ),
    ],
  },
  {
    title: 'Native companion',
    items: [
      service(
        'worker-loader',
        'Dynamic Workers',
        Code,
        'Load a Worker at runtime and inspect its response from a separate JavaScript isolate.',
        'index.ts',
      ),
      service(
        'python',
        'Python Workers',
        FileCode,
        'Run Python on Pyodide and inspect the SHA-256 digest of a sample message.',
        'entry.py',
      ),
    ],
  },
  {
    title: 'Request handling',
    items: [
      {
        id: 'context',
        title: 'Middleware',
        icon: Fingerprint,
        file: 'routes/api/_middleware.ts',
        description:
          'Compare the request ID in the response body with the X-Request-Id header set by middleware.',
        request: get('/api/context'),
        verify: ({ data, response }) =>
          !!data?.requestId && data.requestId === response.headers.get('x-request-id'),
      },
      {
        id: 'typed',
        title: 'Typed client',
        icon: CodeXml,
        file: 'routes/api/hello.ts',
        description:
          'Call /api/hello with void/client and read the JSON response using the type inferred from the route.',
        request: get('/api/hello'),
      },
      {
        id: 'redirect',
        title: 'API redirect',
        icon: CornerDownRight,
        file: 'routes/api/redirect.ts',
        description: 'Follow the redirect to /api/hello and check the final URL and message.',
        request: get('/api/redirect'),
        verify: ({ data, response }) =>
          response.redirected && new URL(response.url).pathname === '/api/hello' && hello(data),
      },
      {
        id: 'error',
        title: 'Error handling',
        icon: CircleAlert,
        file: 'routes/api/error.ts',
        description:
          'Trigger a deliberate error. The check passes when the server returns HTTP 422 with the code DEMO_ERROR.',
        request: get('/api/error?status=422'),
        verify: ({ data, response }) => {
          const error = fields(data?.error);
          return response.status === 422 && error?.code === 'DEMO_ERROR' && error.status === 422;
        },
      },
      {
        id: 'missing',
        title: 'Missing route',
        icon: ShieldX,
        file: 'public/_redirects',
        description: 'Request an unknown API path and check that it returns HTTP 404.',
        request: get('/api/missing'),
        verify: ({ response }) => response.status === 404,
      },
    ],
  },
  {
    title: 'Real-time connections',
    items: [
      {
        id: 'events',
        title: 'Server-sent events',
        icon: Radio,
        file: 'routes/api/events.ts',
        description:
          'Watch void/sse send four progress updates about 250 ms apart and check that they arrive in order.',
        request: get('/api/events'),
      },
      {
        id: 'socket',
        title: 'WebSocket echo',
        icon: Cable,
        file: 'routes/api/socket.ts',
        description:
          'Upgrade the HTTP connection and send a message. A native WebSocketPair echoes it once and closes.',
        fields: [message],
        request: () => ({ path: '/api/socket', method: 'WS' }),
      },
    ],
  },
  {
    title: 'Rendering and assets',
    items: [
      {
        id: 'render',
        title: 'Server-rendered HTML',
        icon: FileCode2,
        file: 'routes/api/render.ts',
        description:
          'Render a page with void/html. Try a name with < and > to see how the server escapes HTML.',
        fields: [name],
        request: (v) => ({ path: '/api/render?name=' + encodeURIComponent(v.name) }),
        verify: ({ response, text }, v) =>
          response.headers.get('content-type')?.includes('text/html') === true &&
          new DOMParser().parseFromString(text, 'text/html').querySelector('h1')?.textContent ===
            'Hello, ' + v.name.trim() + '!',
      },
      {
        id: 'asset',
        title: 'Static asset headers',
        icon: FileBox,
        file: 'public/_headers',
        description:
          'Fetch sample.json and verify the X-Myflare-Asset header and 60-second cache policy set in _headers.',
        request: get('/sample.json'),
        verify: ({ data, response }) =>
          sample(data) &&
          response.headers.get('x-myflare-asset') === 'sample' &&
          /\bmax-age=60\b/.test(response.headers.get('cache-control') ?? ''),
      },
      {
        id: 'head',
        title: 'Asset metadata',
        icon: RefreshCw,
        file: 'public/sample.json',
        description: 'Send a HEAD request and check for an ETag and an empty response body.',
        request: () => ({ path: '/sample.json', method: 'HEAD' }),
        verify: ({ text, response }) => !text && !!response.headers.get('etag'),
      },
      {
        id: 'cache',
        title: 'Conditional request',
        icon: FileJson,
        file: 'public/_headers',
        description:
          'Read the ETag with HEAD, then send it in If-None-Match. Expect HTTP 304 with an empty body.',
        request: get('/sample.json'),
      },
      {
        id: 'forward',
        title: 'Static redirect',
        icon: Signpost,
        file: 'public/_redirects',
        description:
          'Follow the redirect to sample.json and check that the URL keeps the original query string.',
        request: get('/go/sample?code=42'),
        verify: ({ data, response }) =>
          sample(data) &&
          response.redirected &&
          new URL(response.url).pathname === '/sample.json' &&
          new URL(response.url).searchParams.get('code') === '42',
      },
      {
        id: 'rewrite',
        title: 'Path rewrite',
        icon: Split,
        file: 'public/_redirects',
        description:
          'Read sample.json through an alias and verify that the request URL stays at /data/sample.',
        request: get('/data/sample'),
        verify: ({ data, response }) =>
          sample(data) && !response.redirected && new URL(response.url).pathname === '/data/sample',
      },
      {
        id: 'spa',
        title: 'SPA fallback',
        icon: PanelsTopLeft,
        file: 'public/_redirects',
        description:
          'Open a deep link under /client/* and verify that the rewrite serves the app’s entry page.',
        request: get('/client/settings'),
        verify: ({ text, response }) =>
          !response.redirected &&
          !!response.headers.get('content-type')?.includes('text/html') &&
          text.includes('<title>' + document.title + '</title>'),
      },
    ],
  },
  {
    title: 'Runtime',
    items: [
      {
        id: 'config',
        title: 'Environment variables',
        icon: Box,
        file: 'void.config.ts',
        description:
          'Read public text and JSON variables from c.env and check that arrays and numbers keep their types.',
        request: get('/api/config'),
        verify: ({ data }) => {
          const options = fields(data?.options);
          return (
            data?.name === 'Myflare' &&
            options?.maxLength === 256 &&
            JSON.stringify(options.tones) === '["casual","formal"]'
          );
        },
      },
    ],
  },
];

export type Result = {
  ok: boolean;
  status: string;
  body: string;
  headers?: string;
  ms?: number;
  details?: string;
};
const pretty = (data: unknown) => JSON.stringify(data, null, 2);
const socketUrl = () => (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/socket';

function socket(message: string): Promise<Result> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(socketUrl());
    let echo: string | undefined;
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('WebSocket timed out'));
    }, 12_000);
    ws.onopen = () => ws.send(message);
    ws.onmessage = (event) => {
      if (typeof event.data === 'string') {
        echo = event.data;
      }
    };
    ws.onclose = (event) => {
      clearTimeout(timer);
      resolve({
        ok: event.code === 1000 && echo === message,
        status: 'WS ' + event.code,
        body: pretty({ sent: message, received: echo, closeCode: event.code, reason: event.reason }),
      });
    };
  });
}

function options(spec: RequestSpec): RequestInit {
  if (spec.json) {
    return {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(spec.json),
    };
  }
  if (spec.form) {
    return {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(spec.form).toString(),
    };
  }
  return spec.method ? { method: spec.method } : {};
}

export function snippet(check: Check, v: Values) {
  const spec = check.request(v);
  if (check.id === 'cache') {
    return "const meta = await fetch('/sample.json', { method: 'HEAD', cache: 'no-store' });\nconst etag = meta.headers.get('etag');\nconst res = await fetch('/sample.json', {\n  headers: { 'If-None-Match': etag }, cache: 'no-store'\n});\nconsole.log(res.status);";
  }
  if (check.id === 'typed') {
    return "import { fetch } from 'void/client';\n\nconst { message } = await fetch('/api/hello');";
  }
  if (check.id === 'socket') {
    return (
      'const ws = new WebSocket(' +
      JSON.stringify(socketUrl()) +
      ');\nws.onopen = () => ws.send(' +
      JSON.stringify(v.message) +
      ');\nws.onmessage = e => console.log(e.data);'
    );
  }
  if (check.id === 'events') {
    return "const stream = new EventSource('/api/events');\nstream.onmessage = e => {\n  const event = JSON.parse(e.data);\n  console.log(event);\n  if (event.step === event.total) stream.close();\n};";
  }
  return (
    'const res = await fetch(' +
    JSON.stringify(spec.path) +
    (spec.method ? ', ' + pretty(options(spec)) : '') +
    ');\nconsole.log(res.status, await res.text());'
  );
}

async function execute(check: Check, v: Values, progress: (body: string) => void): Promise<Result> {
  if (check.id === 'socket') {
    return socket(v.message);
  }
  if (check.id === 'typed') {
    const data = await voidFetch('/api/hello', { timeout: 12_000 });
    return { ok: hello(data), status: 'Parsed', body: pretty(data) };
  }
  const spec = check.request(v);
  const init: RequestInit = { ...options(spec), signal: AbortSignal.timeout(12_000), cache: 'no-store' };
  if (check.id === 'cache') {
    const meta = await fetch(spec.path, { ...init, method: 'HEAD' });
    const etag = meta.headers.get('etag');
    if (!meta.ok || !etag) {
      throw new Error('Could not read the asset ETag');
    }
    init.headers = { 'If-None-Match': etag };
  }
  const response = await fetch(spec.path, init);
  const headers = Array.from(response.headers, ([key, value]) => key + ': ' + value).join('\n');
  const status =
    String(response.status) +
    ' ' +
    (response.statusText ||
      (
        {
          200: 'OK',
          204: 'No Content',
          304: 'Not Modified',
          400: 'Bad Request',
          404: 'Not Found',
          422: 'Unprocessable Content',
        } as Record<number, string>
      )[response.status] ||
      '');
  if (
    check.id === 'events' &&
    response.body &&
    response.headers.get('content-type')?.includes('text/event-stream')
  ) {
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let body = '';
    for (;;) {
      const part = await reader.read();
      if (part.done) {
        break;
      }
      body += part.value;
      progress(body);
    }
    const events = body
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => fields(parseJson(line.slice(5))));
    return {
      ok: response.ok && events.length === 4 && events.every((e, i) => e?.step === i + 1 && e.total === 4),
      status,
      headers,
      body,
    };
  }
  const text = await response.text();
  if (check.id === 'cache') {
    return { ok: response.status === 304 && !text, status, headers, body: text };
  }
  const payload =
    text && response.headers.get('content-type')?.includes('json') ? parseJson(text) : undefined;
  const data = fields(payload);
  const ok =
    (['validate', 'error', 'missing'].includes(check.id) ||
      response.status === (spec.method === 'OPTIONS' ? 204 : 200)) &&
    !!check.verify?.({ data, response, text }, v);
  return {
    ok,
    status,
    headers,
    body: payload === undefined ? text : pretty(payload),
    details:
      check.service && !ok && typeof data?.error === 'string'
        ? data.error
        : response.redirected
          ? 'Final URL ' + response.url
          : undefined,
  };
}

export async function run(check: Check, values: Values, progress: (body: string) => void): Promise<Result> {
  const start = performance.now();
  try {
    const result = await execute(check, values, progress);
    return { ...result, ms: Math.round(performance.now() - start) };
  } catch (error) {
    return {
      ok: false,
      status: 'Request failed',
      body: String(error),
      ms: Math.round(performance.now() - start),
    };
  }
}
