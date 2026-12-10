import {
  Route, Braces, ArrowLeftRight, TextCursorInput, ShieldCheck, Fingerprint, CodeXml,
  CornerDownRight, CircleAlert, Radio, Cable, FileCode2, FileBox, Signpost, Split,
  PanelsTopLeft, Box, ShieldX, RefreshCw, FileJson, type IconNode,
} from 'lucide';
import { fetch as voidFetch } from 'void/client';

export type Values = Record<string, string>;
type Field = { key: string; label: string; initial: string; options?: string[]; max?: number };
type RequestSpec = { path: string; method?: string; json?: unknown; form?: Values };
type Reply = { data: any; response: Response; text: string };
export type Check = {
  id: string; title: string; description: string; icon: IconNode; file: string;
  fields?: Field[]; request: (v: Values) => RequestSpec;
  verify?: (reply: Reply, v: Values) => boolean;
  variants?: Values[];
};
const name = { key: 'name', label: '姓名', initial: 'Luna', max: 64 };
const message = { key: 'message', label: '消息', initial: 'Hello, Myflare! 👋', max: 256 };
const get = (path: string) => () => ({ path });
const hello = (data: any) => data?.message === 'Hello from Void';
const sample = (data: any) => data?.source === 'static' && data.framework === 'Void'
  && data.platform === 'Myflare' && data.runtime === 'workerd';
const methods = ['GET', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

export const groups: { title: string; items: Check[] }[] = [
  { title: '路由与请求', items: [
    {
      id: 'greet', title: '动态路由', icon: Route, file: 'routes/api/greet/[name].ts',
      description: '修改路径参数和查询参数，让 Void 用你选择的语言打个招呼。',
      fields: [name, { key: 'lang', label: '语言', initial: 'zh', options: ['zh', 'en'] }],
      request: v => ({ path: '/api/greet/' + encodeURIComponent(v.name.trim()) + '?lang=' + v.lang }),
      verify: ({ data }, v) => data?.name === v.name.trim() && data.lang === v.lang
        && data.message === (v.lang === 'zh' ? '你好，' + data.name + '！' : 'Hello, ' + data.name + '!'),
    },
    {
      id: 'echo', title: 'JSON 请求体', icon: Braces, file: 'routes/api/echo.ts',
      description: '发送一条 JSON 消息，检查服务端回传的内容和 Unicode 字符数。',
      fields: [message], request: v => ({ path: '/api/echo', method: 'POST', json: v }),
      verify: ({ data }, v) => data?.message === v.message && data.length === Array.from(v.message).length,
    },
    {
      id: 'form', title: '表单提交', icon: TextCursorInput, file: 'routes/api/form.ts',
      description: '用 URL 编码提交表单，检查服务端从请求体中读取的姓名。',
      fields: [name], request: v => ({ path: '/api/form', method: 'POST', form: v }),
      verify: ({ data }, v) => data?.name === v.name.trim() && data.message === 'Hello, ' + data.name + '!',
    },
    {
      id: 'methods', title: 'HTTP 方法', icon: ArrowLeftRight, file: 'routes/api/methods.ts',
      description: '切换方法查看路由分发。这个接口只回显方法名，运行全部时会检查六种方法。',
      fields: [{ key: 'method', label: '请求方法', initial: 'PUT', options: methods }],
      variants: methods.map(method => ({ method })),
      request: v => ({ path: '/api/methods', method: v.method }),
      verify: ({ data, text, response }, v) => v.method === 'OPTIONS'
        ? response.status === 204 && !text && ['allow', 'access-control-allow-methods'].every(key =>
          methods.every(m => response.headers.get(key)?.split(/,\s*/).includes(m)))
        : response.status === 200 && (v.method === 'HEAD' ? !text : data?.method === v.method),
    },
    {
      id: 'validate', title: '参数校验', icon: ShieldCheck, file: 'routes/api/validate.ts',
      description: 'Zod 将 limit 转成 1 到 100 的整数。试试 101，预期会收到带字段提示的 400。',
      fields: [{ key: 'limit', label: '数量', initial: '3', max: 16 }],
      variants: [{ limit: '3' }, { limit: '101' }],
      request: v => ({ path: '/api/validate?limit=' + encodeURIComponent(v.limit) }),
      verify: ({ data, response }, v) => {
        const n = Number(v.limit);
        return Number.isInteger(n) && n >= 1 && n <= 100
          ? response.status === 200 && data?.limit === n
          : response.status === 400 && data?.issues?.[0]?.issues?.[0]?.path === 'limit';
      },
    },
    {
      id: 'context', title: '中间件', icon: Fingerprint, file: 'routes/api/_middleware.ts',
      description: '中间件生成请求 ID。对比响应体与 X-Request-Id 响应头，确认上下文正确传递。',
      request: get('/api/context'),
      verify: ({ data, response }) => !!data?.requestId && data.requestId === response.headers.get('x-request-id'),
    },
    {
      id: 'typed', title: '类型安全客户端', icon: CodeXml, file: 'routes/api/hello.ts',
      description: '用 void/client 调用 hello 路由，直接读取根据路由类型推断的 JSON 结果。',
      request: get('/api/hello'),
    },
    {
      id: 'redirect', title: '接口重定向', icon: CornerDownRight, file: 'routes/api/redirect.ts',
      description: '跟随 Void 发出的重定向，检查最终地址和 /api/hello 返回的消息。',
      request: get('/api/redirect'),
      verify: ({ data, response }) => response.redirected && new URL(response.url).pathname === '/api/hello' && hello(data),
    },
    {
      id: 'error', title: '错误处理', icon: CircleAlert, file: 'routes/api/error.ts',
      description: '主动触发业务错误。收到 422 和约定的 DEMO_ERROR 错误码即为通过。',
      request: get('/api/error?status=422'),
      verify: ({ data, response }) => response.status === 422 && data?.error?.code === 'DEMO_ERROR' && data.error.status === 422,
    },
    {
      id: 'missing', title: '未匹配路由', icon: ShieldX, file: 'public/_redirects',
      description: '访问不存在的 API，确认收到 404，避免被单页应用的首页覆盖。',
      request: get('/api/missing'), verify: ({ response }) => response.status === 404,
    },
  ] },
  { title: '实时通信', items: [
    {
      id: 'events', title: 'SSE 事件流', icon: Radio, file: 'routes/api/events.ts',
      description: '通过 void/sse 每隔约 250 毫秒发送一次进度，检查四条事件是否依次到达。',
      request: get('/api/events'),
    },
    {
      id: 'socket', title: 'WebSocket 回声', icon: Cable, file: 'routes/api/socket.ts',
      description: '在 HTTP 路由中创建 WebSocketPair，发送消息并检查回声。此示例不使用房间或持久化状态。',
      fields: [message], request: () => ({ path: '/api/socket', method: 'WS' }),
    },
  ] },
  { title: '渲染与静态资源', items: [
    {
      id: 'render', title: '服务端 HTML', icon: FileCode2, file: 'routes/api/render.ts',
      description: '用 void/html 在服务端生成页面。输入带有 < 和 > 的姓名，检查 HTML 转义效果。',
      fields: [name], request: v => ({ path: '/api/render?name=' + encodeURIComponent(v.name) }),
      verify: ({ response, text }, v) => response.headers.get('content-type')?.includes('text/html') === true &&
        new DOMParser().parseFromString(text, 'text/html').querySelector('h1')?.textContent === 'Hello, ' + v.name.trim() + '!',
    },
    {
      id: 'asset', title: '静态文件与响应头', icon: FileBox, file: 'public/_headers',
      description: '读取 public 中的 JSON，检查 _headers 设置的 X-Myflare-Asset 和 60 秒缓存策略。',
      request: get('/sample.json'),
      verify: ({ data, response }) => sample(data) && response.headers.get('x-myflare-asset') === 'sample'
        && /\bmax-age=60\b/.test(response.headers.get('cache-control') ?? ''),
    },
    {
      id: 'head', title: '资源元数据', icon: RefreshCw, file: 'public/sample.json',
      description: '用 HEAD 获取静态文件的 ETag，同时确认服务端没有传输响应体。',
      request: () => ({ path: '/sample.json', method: 'HEAD' }),
      verify: ({ text, response }) => !text && !!response.headers.get('etag'),
    },
    {
      id: 'cache', title: '条件请求', icon: FileJson, file: 'public/_headers',
      description: '先用 HEAD 取得资源的 ETag，再带上 If-None-Match 请求同一文件，预期返回 304 和空响应体。',
      request: get('/sample.json'),
    },
    {
      id: 'forward', title: '静态重定向', icon: Signpost, file: 'public/_redirects',
      description: '跟随 _redirects 规则跳转到静态文件，检查地址中是否保留原始查询参数。',
      request: get('/go/sample?code=42'),
      verify: ({ data, response }) => sample(data) && response.redirected && new URL(response.url).pathname === '/sample.json'
        && new URL(response.url).searchParams.get('code') === '42',
    },
    {
      id: 'rewrite', title: '路径重写', icon: Split, file: 'public/_redirects',
      description: '通过别名读取 sample.json，检查浏览器中的请求地址保持不变。',
      request: get('/data/sample'),
      verify: ({ data, response }) => sample(data) && !response.redirected && new URL(response.url).pathname === '/data/sample',
    },
    {
      id: 'spa', title: '单页应用回退', icon: PanelsTopLeft, file: 'public/_redirects',
      description: '直接访问 /client/* 下的深层链接，检查显式重写规则能否返回当前应用的入口 HTML。',
      request: get('/client/settings'),
      verify: ({ text, response }) => !response.redirected && !!response.headers.get('content-type')?.includes('text/html')
        && text.includes('<title>' + document.title + '</title>'),
    },
  ] },
  { title: '运行环境', items: [
    {
      id: 'config', title: '环境变量', icon: Box, file: 'void.config.ts',
      description: '从 c.env 读取公开的文本与 JSON 变量，检查数组和数字是否保留原始类型。',
      request: get('/api/config'),
      verify: ({ data }) => data?.name === 'Myflare' && data.options?.maxLength === 256
        && JSON.stringify(data.options.languages) === '["en","zh"]',
    },
  ] },
];

export type Result = { ok: boolean; status: string; body: string; headers?: string; ms?: number; details?: string };
const pretty = (data: unknown) => JSON.stringify(data, null, 2);
const socketUrl = () => (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/socket';

function socket(message: string): Promise<Result> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(socketUrl());
    let echo: string | undefined;
    const timer = setTimeout(() => { ws.close(); reject(new Error('WebSocket 超时')); }, 12000);
    ws.onopen = () => ws.send(message);
    ws.onmessage = event => { echo = event.data; };
    ws.onclose = event => {
      clearTimeout(timer);
      resolve({ ok: event.code === 1000 && echo === message, status: 'WS ' + event.code,
        body: pretty({ sent: message, received: echo, closeCode: event.code, reason: event.reason }) });
    };
  });
}

function options(spec: RequestSpec): RequestInit {
  if (spec.json) return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(spec.json) };
  if (spec.form) return { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(spec.form).toString() };
  return spec.method ? { method: spec.method } : {};
}

export function snippet(check: Check, v: Values) {
  const spec = check.request(v);
  if (check.id === 'cache') return "const meta = await fetch('/sample.json', { method: 'HEAD', cache: 'no-store' });\nconst etag = meta.headers.get('etag');\nconst res = await fetch('/sample.json', {\n  headers: { 'If-None-Match': etag }, cache: 'no-store'\n});\nconsole.log(res.status);";
  if (check.id === 'typed') return "import { fetch } from 'void/client';\n\nconst { message } = await fetch('/api/hello');";
  if (check.id === 'socket') return 'const ws = new WebSocket(' + JSON.stringify(socketUrl()) + ');\nws.onopen = () => ws.send('
    + JSON.stringify(v.message) + ');\nws.onmessage = e => console.log(e.data);';
  if (check.id === 'events') return "const stream = new EventSource('/api/events');\nstream.onmessage = e => {\n  const event = JSON.parse(e.data);\n  console.log(event);\n  if (event.step === event.total) stream.close();\n};";
  return 'const res = await fetch(' + JSON.stringify(spec.path) + (spec.method ? ', ' + pretty(options(spec)) : '')
    + ');\nconsole.log(res.status, await res.text());';
}

async function execute(check: Check, v: Values, progress: (body: string) => void): Promise<Result> {
  if (check.id === 'socket') return socket(v.message);
  if (check.id === 'typed') {
    const data = await voidFetch('/api/hello', { timeout: 12000 });
    return { ok: hello(data), status: '已解析', body: pretty(data) };
  }
  const spec = check.request(v);
  const init: RequestInit = { ...options(spec), signal: AbortSignal.timeout(12000), cache: 'no-store' };
  if (check.id === 'cache') {
    const meta = await fetch(spec.path, { ...init, method: 'HEAD' });
    const etag = meta.headers.get('etag');
    if (!meta.ok || !etag) throw new Error('未能获取资源 ETag');
    init.headers = { 'If-None-Match': etag };
  }
  const response = await fetch(spec.path, init);
  const headers = Array.from(response.headers, ([key, value]) => key + ': ' + value).join('\n');
  const status = String(response.status) + ' ' + (response.statusText || ({
    200: 'OK', 204: 'No Content', 304: 'Not Modified', 400: 'Bad Request', 404: 'Not Found', 422: 'Unprocessable Content',
  } as Record<number, string>)[response.status] || '');
  if (check.id === 'events' && response.body && response.headers.get('content-type')?.includes('text/event-stream')) {
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let body = '';
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      body += part.value;
      progress(body);
    }
    const events = body.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
    return { ok: response.ok && events.length === 4 && events.every((e, i) => e.step === i + 1 && e.total === 4),
      status, headers, body };
  }
  const text = await response.text();
  if (check.id === 'cache') return { ok: response.status === 304 && !text, status, headers, body: text };
  const data = text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : undefined;
  const ok = (['validate', 'error', 'missing'].includes(check.id) || response.status === (spec.method === 'OPTIONS' ? 204 : 200))
    && !!check.verify?.({ data, response, text }, v);
  return { ok, status, headers, body: data === undefined ? text : pretty(data),
    details: response.redirected ? '最终地址 ' + response.url : undefined };
}

export async function run(check: Check, values: Values, progress: (body: string) => void): Promise<Result> {
  const start = performance.now();
  try {
    const result = await execute(check, values, progress);
    return { ...result, ms: Math.round(performance.now() - start) };
  } catch (error) {
    return { ok: false, status: '请求失败', body: String(error), ms: Math.round(performance.now() - start) };
  }
}
