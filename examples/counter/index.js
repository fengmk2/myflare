import { DurableObject } from 'cloudflare:workers';

export class Counter extends DurableObject {
  read() {
    return this.ctx.storage.kv.get('count') ?? 0;
  }

  increment() {
    const count = this.read() + 1;
    this.ctx.storage.kv.put('count', count);
    const message = JSON.stringify({ count });
    for (const socket of this.ctx.getWebSockets()) {
      // A client that disconnects mid-broadcast must not fail the increment.
      try { socket.send(message); } catch { /* closed */ }
    }
    return count;
  }

  fetch() {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ count: this.read() }));
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket, message) {
    if (message === 'ping') socket.send('pong');
    else socket.close(1008, 'Read-only subscription');
  }

  webSocketClose(socket) {
    socket.close(1000);
  }
}

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    const method = request.method;
    if (pathname === '/api/live') {
      if (method !== 'GET') return methodNotAllowed('GET');
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected a WebSocket upgrade', { status: 426, headers: { ...headers, Upgrade: 'websocket' } });
      }
      const origin = request.headers.get('Origin');
      if (origin && (!URL.canParse(origin) || new URL(origin).host !== new URL(request.url).host)) {
        return new Response('Forbidden', { status: 403, headers });
      }
      return ctx.exports.Counter.getByName('shared').fetch(request);
    }
    if (pathname === '/api/count') {
      if (method === 'POST' && request.headers.get('Sec-Fetch-Site') === 'cross-site') {
        return new Response('Forbidden', { status: 403, headers });
      }
      if (method !== 'GET' && method !== 'POST') return methodNotAllowed('GET, POST');
      const counter = ctx.exports.Counter.getByName('shared');
      const count = method === 'POST' ? await counter.increment() : await counter.read();
      return Response.json({ count }, { headers });
    }
    if (pathname !== '/' && pathname !== '/health') {
      return new Response('Not found', { status: 404, headers });
    }
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
    if (pathname === '/health') return Response.json({ ok: true }, { headers });
    return new Response(page, {
      headers: {
        ...headers,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'",
      },
    });
  },
};

function methodNotAllowed(allow) {
  return new Response('Method not allowed', { status: 405, headers: { ...headers, Allow: allow } });
}

const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#f7f6f1">
<title>Shared counter · Myflare</title>
<link rel="icon" href="data:,">
<style>
  * { box-sizing: border-box }
  body {
    margin: 0; min-height: 100svh; color: #252521; background: #f7f6f1;
    font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background-image: radial-gradient(#dad9d1 0.7px, transparent 0.9px);
    background-size: 18px 18px;
  }
  header, .row, .route, .brand, .status, button { display: flex; align-items: center }
  header, .row, .route { justify-content: space-between }
  header { max-width: 1160px; margin: auto; padding: 30px 5% }
  .brand { gap: 11px; font-size: 24px; font-weight: 750; letter-spacing: -1.1px }
  .sun {
    width: 31px; height: 31px; border-radius: 50%;
    background: radial-gradient(circle, #ff6026 33%, transparent 35%),
      repeating-conic-gradient(#ff6026 0deg 16deg, transparent 16deg 30deg);
  }
  a { color: inherit; font-size: 15px; font-weight: 550; text-underline-offset: 4px; text-decoration: none }
  a:hover { text-decoration: underline }
  a span { font-size: 18px; margin-left: 3px }
  main { width: min(700px, 91%); margin: clamp(38px, 10svh, 140px) auto 48px }
  article {
    position: relative; container-type: inline-size; padding: clamp(22px, 6vw, 50px);
    background: linear-gradient(150deg, #fffefa, #f0eee6);
    border: 1px solid #c9c7bd; border-radius: 30px;
    box-shadow: inset 0 2px 1px white, inset 0 -4px 3px #e5e3da, 0 3px #c5c3ba,
      0 5px 5px #403c2d1f, 0 22px 38px -16px #403c2d38;
  }
  h1 { font-size: clamp(23px, 5.5cqw, 34px); line-height: 1.15; font-weight: 650; letter-spacing: -.05em; margin: 0 }
  .status { color: #56564f; gap: 8px; font-size: 14px; font-weight: 500 }
  .status::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: #a8a79d }
  .status.live::before { background: #238048; box-shadow: 0 0 0 4px #23804819 }
  .status.offline::before { background: #bc4011 }
  .display {
    display: flex; gap: 1.1%; padding: 1.7%; margin: 5.5% 0 6%;
    background: #181917; border-radius: 3cqw; height: 24cqw;
    box-shadow: inset 0 3px 4px #000, 0 2px 1px #fff, 0 -1px 2px #b7b5ac;
  }
  .digit {
    position: relative; flex: 1; min-width: 0; border-radius: 1.5cqw;
    display: grid; place-items: center; color: #faf9f1; font-weight: 550; line-height: 1;
    font-variant-numeric: tabular-nums; font-size: min(16cqw, calc(96cqw / var(--digits)));
    background: linear-gradient(#363836, #2c2e2b 49.5%, #353734 50%, #262825);
    box-shadow: inset 0 1px 1px #ffffff36, 0 3px 3px #0008;
  }
  .digit::after {
    content: ""; position: absolute; top: 50%; width: 100%; height: 1px;
    background: #10110fbb; box-shadow: 0 1px #ffffff1c;
  }
  .description { color: #5c5c54; max-width: 332px; margin: 0; text-wrap: pretty }
  .controls { gap: 24px }
  button {
    background: linear-gradient(#ff753d, #ff5e21); color: #281607;
    font: inherit; font-weight: 650; letter-spacing: -.02em; cursor: pointer;
    justify-content: center; gap: 20px; padding: 13px 24px; border-radius: 14px;
    border: 1px solid #d74c12; box-shadow: inset 0 1px #ffb089, 0 3px #bd4213, 0 6px 9px #58220c29;
  }
  button:hover { filter: brightness(1.05) }
  button:active { transform: translateY(2px); box-shadow: 0 1px #bd4213 }
  button:focus-visible, a:focus-visible { outline: 3px solid #215fb6; outline-offset: 5px }
  button:disabled { cursor: wait }
  button span { font-size: 20px; line-height: 1; font-weight: 500 }
  .route { margin: 44px 3% 0; color: #63645b; font-size: 14px; font-weight: 500; gap: 14px }
  .route i { flex: 1; border-top: 1px dashed #afafa6; position: relative }
  .route i::after {
    content: ""; position: absolute; right: 0; top: -4px; width: 6px; height: 6px;
    border-top: 1px solid; border-right: 1px solid; transform: rotate(45deg);
  }
  .error { color: #9e330f; margin: 20px 0 0 }
  .error:empty { display: none }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%) }
  @media (max-width: 590px) {
    header { padding-top: 20px }
    article { border-radius: 22px; padding-block: 30px }
    .status { font-size: 12px }
    .controls { flex-direction: column; align-items: stretch; gap: 20px }
    .description { max-width: none; font-size: 15px }
    .display { margin-block: 24px }
    .route { font-size: 12px; gap: 7px; margin-inline: 0 }
    .route span { max-width: 20%; text-align: center }
    .route span:last-child { max-width: 28% }
  }
  @media (max-width: 355px) {
    h1 { font-size: 20px }
    .status { font-size: 11px }
    .row:first-child { flex-wrap: wrap; gap: 8px }
  }
</style>
</head>
<body>
<header>
  <div class="brand"><span class="sun"></span>Myflare</div>
  <a href="https://github.com/fengmk2/myflare">GitHub <span aria-hidden="true">↗</span></a>
</header>
<main>
  <article>
    <div class="row"><h1>Shared counter</h1><span class="status">Connecting</span></div>
    <div class="display" aria-hidden="true"></div>
    <output class="sr" aria-label="Shared count" aria-live="polite"></output>
    <div class="row controls">
      <p class="description">Open a second window and click Increment. WebSockets keep every window in sync.</p>
      <button type="button" disabled>Increment <span aria-hidden="true">+</span></button>
    </div>
    <p class="error" role="alert"></p>
  </article>
  <div class="route" aria-label="Request path">
    <span>Browser</span><i></i><span>Cloudflare Tunnel</span><i></i><span>workerd + SQLite</span>
  </div>
</main>
<script>
  const display = document.querySelector('.display');
  const output = document.querySelector('output');
  const statusLabel = document.querySelector('.status');
  const button = document.querySelector('button');
  const error = document.querySelector('.error');
  let busy = false;
  let latest = -1;
  let socket;
  let retry;
  let retryDelay = 1000;
  let heartbeat;
  let deadline;

  function showCount(count) {
    // A slower HTTP response can arrive after a newer WebSocket broadcast.
    if (!Number.isSafeInteger(count) || count <= latest) return;
    latest = count;
    render(count);
    output.value = String(count);
  }

  function render(value) {
    const digits = String(value).padStart(6, '0');
    display.style.setProperty('--digits', digits.length);
    display.replaceChildren(...Array.from(digits, number => {
      const digit = document.createElement('span');
      digit.className = 'digit';
      digit.textContent = number;
      return digit;
    }));
  }

  async function update(method) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    try {
      const response = await fetch('/api/count', { method, signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error();
      showCount((await response.json()).count);
      if (!statusLabel.classList.contains('live')) {
        statusLabel.textContent = 'Polling';
        statusLabel.className = 'status';
      }
      error.textContent = '';
    } catch {
      if (!statusLabel.classList.contains('live')) {
        statusLabel.textContent = 'Offline';
        statusLabel.className = 'status offline';
      }
      error.textContent = method === 'POST'
        ? 'Could not confirm your click. The counter will refresh automatically.'
        : 'Could not reach the counter. Trying again shortly.';
    } finally {
      busy = false;
      button.disabled = false;
    }
  }

  function disconnect() {
    clearTimeout(retry);
    clearTimeout(deadline);
    clearTimeout(heartbeat);
    const old = socket;
    socket = undefined;
    old?.close();
    statusLabel.className = 'status';
    statusLabel.textContent = 'Connecting';
  }

  function connect() {
    if (socket) return;
    if (!navigator.onLine) {
      statusLabel.textContent = 'Offline';
      statusLabel.className = 'status offline';
      return;
    }
    clearTimeout(retry);
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = socket = new WebSocket(protocol + '//' + location.host + '/api/live');
    function reconnect() {
      if (socket !== ws) return;
      disconnect();
      update('GET');
      retry = setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 15000);
    }
    deadline = setTimeout(reconnect, 8000);
    ws.onclose = reconnect;
    ws.onmessage = event => {
      if (socket !== ws) return;
      clearTimeout(deadline);
      clearTimeout(heartbeat);
      if (event.data !== 'pong') {
        showCount(JSON.parse(event.data).count);
        statusLabel.textContent = 'Live';
        statusLabel.className = 'status live';
        error.textContent = '';
        button.disabled = busy;
        retryDelay = 1000;
      }
      heartbeat = setTimeout(() => {
        if (ws.readyState !== WebSocket.OPEN) return reconnect();
        ws.send('ping');
        deadline = setTimeout(reconnect, 8000);
      }, 25000);
    };
  }

  render('––––––');
  connect();
  button.addEventListener('click', () => update('POST'));
  setInterval(() => {
    if (!document.hidden && !statusLabel.classList.contains('live')) update('GET');
  }, 10000);
  window.addEventListener('online', connect);
  window.addEventListener('offline', () => {
    disconnect();
    statusLabel.textContent = 'Offline';
    statusLabel.className = 'status offline';
  });
  window.addEventListener('pagehide', disconnect);
  window.addEventListener('pageshow', connect);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      connect();
      update('GET');
    }
  });
</script>
</body>
</html>`;
