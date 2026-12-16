function element<T extends HTMLElement>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) {
    throw new Error('Missing element ' + selector);
  }
  return el;
}
const display = element<HTMLElement>('.display');
const output = element<HTMLOutputElement>('output');
const statusLabel = element<HTMLElement>('.status');
const button = element<HTMLButtonElement>('button');
const error = element<HTMLElement>('.error');
let busy = false;
let latest = -1;
let socket: WebSocket | undefined;
let retry: number | undefined;
let retryDelay = 1000;
let heartbeat: number | undefined;
let deadline: number | undefined;

function showCount(data: unknown) {
  if (!data || typeof data !== 'object' || !('count' in data) || typeof data.count !== 'number') {
    return;
  }
  const { count } = data;
  // A slower HTTP response can arrive after a newer WebSocket broadcast.
  if (!Number.isSafeInteger(count) || count <= latest) {
    return;
  }
  latest = count;
  render(count);
  output.value = String(count);
}

function render(value: string | number) {
  const digits = String(value).padStart(6, '0');
  display.style.setProperty('--digits', String(digits.length));
  display.replaceChildren(
    ...Array.from(digits, (number) => {
      const digit = document.createElement('span');
      digit.className = 'digit';
      digit.textContent = number;
      return digit;
    }),
  );
}

async function update(method: 'GET' | 'POST') {
  if (busy) {
    return;
  }
  busy = true;
  button.disabled = true;
  try {
    const response = await fetch('/api/count', { method, signal: AbortSignal.timeout(8000) });
    if (!response.ok) {
      throw new Error();
    }
    showCount(await response.json());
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
    error.textContent =
      method === 'POST'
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
  if (socket) {
    return;
  }
  if (!navigator.onLine) {
    statusLabel.textContent = 'Offline';
    statusLabel.className = 'status offline';
    return;
  }
  clearTimeout(retry);
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = (socket = new WebSocket(protocol + '//' + location.host + '/api/live'));
  function reconnect() {
    if (socket !== ws) {
      return;
    }
    disconnect();
    void update('GET');
    retry = window.setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 15_000);
  }
  deadline = window.setTimeout(reconnect, 8000);
  ws.onclose = reconnect;
  ws.onmessage = (event) => {
    if (socket !== ws) {
      return;
    }
    clearTimeout(deadline);
    clearTimeout(heartbeat);
    if (event.data !== 'pong') {
      if (typeof event.data === 'string') {
        showCount(JSON.parse(event.data));
      }
      statusLabel.textContent = 'Live';
      statusLabel.className = 'status live';
      error.textContent = '';
      button.disabled = busy;
      retryDelay = 1000;
    }
    heartbeat = window.setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        return reconnect();
      }
      ws.send('ping');
      deadline = window.setTimeout(reconnect, 8000);
    }, 25_000);
  };
}

render('––––––');
connect();
button.addEventListener('click', () => {
  void update('POST');
});
setInterval(() => {
  if (!document.hidden && !statusLabel.classList.contains('live')) {
    void update('GET');
  }
}, 10_000);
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
    void update('GET');
  }
});
