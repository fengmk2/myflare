import type { GatewayMetrics } from './metrics.ts';
import type { TrendSeries } from './trend-store.ts';

interface Service {
  name: string;
  runtime: 'node' | 'python';
  status: string;
  pid: number | null;
  startedAt: number | null;
  restarts: number;
  sha256: string;
  selfTest: boolean;
}

interface Usage {
  cpuPercent: number;
  rssKiB: number;
  processes: number;
}

interface Resources extends Usage {
  sampledAt: number;
  worker: Usage;
  services: Array<Usage & { name: string }>;
}

interface App extends ReturnType<GatewayMetrics['snapshot']> {
  name: string;
  host: string;
  url: string;
  status: 'running' | 'sleeping' | 'starting' | 'stopping' | 'stopped';
  mode: 'auto' | 'always' | 'ondemand';
  reason: string;
  canSleep: boolean;
  idleTimeout: number;
  idleSince: number | null;
  sleepCount: number;
  wakeCount: number;
  lastWakeMs: number | null;
  rollback: boolean;
  pid: number | null;
  startedAt: number | null;
  services?: Array<Service>;
  resources?: Resources | null;
}

interface Snapshot {
  apps: Array<App>;
  gateway: Usage;
  now: number;
  startedAt: number;
  port: number;
  domain?: string;
  deployEnabled?: boolean;
  localServicesEnabled?: boolean;
  serviceAutoApprove?: boolean;
  maxDeploymentBytes?: number;
  chunkBytes?: number;
}

interface Release {
  name: string;
  target?: string;
  bytes: ArrayBuffer;
  sha256: string;
  mode: 'create' | 'update';
}

// Only called on values returned by JSON.parse or Response.json.
type Json = string | number | boolean | null | Array<Json> | JsonObject;
interface JsonObject {
  [key: string]: Json | undefined;
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isService(value: unknown): value is Service {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    (value.runtime === 'node' || value.runtime === 'python') &&
    typeof value.status === 'string' &&
    (value.pid === null || typeof value.pid === 'number') &&
    (value.startedAt === null || typeof value.startedAt === 'number') &&
    typeof value.restarts === 'number' &&
    typeof value.sha256 === 'string' &&
    typeof value.selfTest === 'boolean'
  );
}

function isUsage(value: unknown): value is Usage {
  return (
    isRecord(value) &&
    typeof value.cpuPercent === 'number' &&
    typeof value.rssKiB === 'number' &&
    typeof value.processes === 'number'
  );
}

function isResources(value: unknown): value is Resources {
  return (
    isRecord(value) &&
    isUsage(value) &&
    typeof value.sampledAt === 'number' &&
    isUsage(value.worker) &&
    Array.isArray(value.services) &&
    value.services.every((s) => isRecord(s) && typeof s.name === 'string' && isUsage(s))
  );
}

function isApp(value: unknown): value is App {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.host === 'string' &&
    typeof value.url === 'string' &&
    (value.status === 'running' ||
      value.status === 'sleeping' ||
      value.status === 'starting' ||
      value.status === 'stopping' ||
      value.status === 'stopped') &&
    (value.mode === 'auto' || value.mode === 'always' || value.mode === 'ondemand') &&
    typeof value.reason === 'string' &&
    typeof value.canSleep === 'boolean' &&
    typeof value.idleTimeout === 'number' &&
    (value.idleSince === null || typeof value.idleSince === 'number') &&
    typeof value.sleepCount === 'number' &&
    typeof value.wakeCount === 'number' &&
    (value.lastWakeMs === null || typeof value.lastWakeMs === 'number') &&
    typeof value.rollback === 'boolean' &&
    (value.pid === null || typeof value.pid === 'number') &&
    (value.startedAt === null || typeof value.startedAt === 'number') &&
    (value.lastRequestAt === null || typeof value.lastRequestAt === 'number') &&
    (value.avgMs === null || typeof value.avgMs === 'number') &&
    typeof value.requests === 'number' &&
    typeof value.sockets === 'number' &&
    typeof value.errors === 'number' &&
    (value.resources === undefined || value.resources === null || isResources(value.resources)) &&
    (value.services === undefined || (Array.isArray(value.services) && value.services.every(isService))) &&
    Array.isArray(value.minutes) &&
    value.minutes.length === 30 &&
    value.minutes.every((n) => typeof n === 'number')
  );
}

function isSnapshot(value: unknown): value is Snapshot {
  return (
    isRecord(value) &&
    Array.isArray(value.apps) &&
    value.apps.every(isApp) &&
    isUsage(value.gateway) &&
    typeof value.now === 'number' &&
    typeof value.startedAt === 'number' &&
    typeof value.port === 'number' &&
    (value.domain === undefined || typeof value.domain === 'string') &&
    (value.deployEnabled === undefined || typeof value.deployEnabled === 'boolean') &&
    (value.localServicesEnabled === undefined || typeof value.localServicesEnabled === 'boolean') &&
    (value.serviceAutoApprove === undefined || typeof value.serviceAutoApprove === 'boolean') &&
    (value.maxDeploymentBytes === undefined || typeof value.maxDeploymentBytes === 'number') &&
    (value.chunkBytes === undefined || typeof value.chunkBytes === 'number')
  );
}

function isLogs(value: unknown): value is { logs: string } {
  return isRecord(value) && typeof value.logs === 'string';
}

function isTrend(value: unknown): value is TrendSeries {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.range === 'string' &&
    typeof value.now === 'number' &&
    typeof value.stepMs === 'number' &&
    value.stepMs >= 60_000 &&
    typeof value.count === 'number' &&
    Number.isInteger(value.count) &&
    value.count > 0 &&
    value.count <= 180 &&
    Array.isArray(value.points) &&
    value.points.length <= value.count &&
    value.points.every(
      (p) =>
        isRecord(p) &&
        typeof p.at === 'number' &&
        typeof p.requests === 'number' &&
        typeof p.errors === 'number' &&
        (p.avgMs === null || typeof p.avgMs === 'number') &&
        (p.cpuPercent === null || typeof p.cpuPercent === 'number') &&
        (p.rssKiB === null || typeof p.rssKiB === 'number'),
    )
  );
}

function $<T extends HTMLElement = HTMLElement>(selector: string) {
  const found = document.querySelector<T>(selector);
  if (!found) {
    throw new Error('Missing element ' + selector);
  }
  return found;
}

const local = location.hostname === '127.0.0.1';
let token: string | null = null;
if (local) {
  token = location.hash.slice(1) || sessionStorage.getItem('myflare');
  if (token) {
    sessionStorage.setItem('myflare', token);
  }
  history.replaceState(null, '', '/');
}
let data: Snapshot | undefined;
let selected: string | undefined;
let refreshing = false;
const auto = $<HTMLInputElement>('#auto');
const search = $<HTMLInputElement>('#search');
const trendApp = $<HTMLSelectElement>('#trend-app');
const gatewayName = trendApp.options[1].value;
const trendMetric = $<HTMLSelectElement>('#trend-metric');
const trendMetricControl = $('#trend-metric-control');
const rangeButtons = document.querySelectorAll<HTMLButtonElement>('[data-range]');
const chart = $('#plot');
let range = '30m';
let trend: TrendSeries | undefined;
let trendRequest: Promise<TrendSeries> | undefined;
let cursor: number | undefined;
let logsRequest: Promise<{ logs: string }> | undefined;
const count = (n: number) => n.toLocaleString('en-US');
const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

const latency = (app: App) => (app.avgMs === null ? '—' : app.avgMs.toFixed(1) + ' ms');
function cpu(usage?: Usage | null) {
  if (!usage?.processes) {
    return '—';
  }
  const n = usage.cpuPercent;
  return n > 0 && n < 0.1 ? '<0.1%' : n.toFixed(1) + '%';
}
function memory(usage?: Usage | null) {
  if (!usage?.processes) {
    return '—';
  }
  const n = usage.rssKiB;
  if (n < 1024) {
    return count(n) + ' KiB';
  }
  return n < 1024 ** 2 ? (n / 1024).toFixed(1) + ' MiB' : (n / 1024 ** 2).toFixed(2) + ' GiB';
}
const statusLabel = (status: string) => status.charAt(0).toUpperCase() + status.slice(1);
const modeLabels = { auto: 'Auto', always: 'Always on', ondemand: 'On demand' };
const runtimeLabel = (app: App) =>
  app.mode === 'auto' && !app.canSleep ? 'Auto · Always on' : modeLabels[app.mode];
const drawer = $<HTMLDialogElement>('#details');
const upload = $<HTMLDialogElement>('#upload');
const pack = $<HTMLInputElement>('#package');
const publish = $<HTMLButtonElement>('#publish');
const confirmUpdate = $<HTMLInputElement>('#confirm');
let release: Release | undefined;
let uploading = false;
function elapsed(sec: number) {
  if (sec < 60) {
    return sec + 's';
  }
  if (sec < 3600) {
    return Math.floor(sec / 60) + 'm' + (sec % 60 ? ' ' + (sec % 60) + 's' : '');
  }
  if (sec < 86_400) {
    return Math.floor(sec / 3600) + 'h ' + (Math.floor(sec / 60) % 60) + 'm';
  }
  return Math.floor(sec / 86_400) + 'd ' + (Math.floor(sec / 3600) % 24) + 'h';
}
function duration(start: number | null) {
  return data && start !== null ? elapsed(Math.max(0, Math.floor((data.now - start) / 1000))) : '—';
}
function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string) {
  const el = document.createElement(tag);
  if (text !== undefined) {
    el.textContent = text;
  }
  if (cls) {
    el.className = cls;
  }
  return el;
}
function icon(id: string) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#' + id);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}
function showStatus(badge: HTMLElement, state: string, text = statusLabel(state)) {
  badge.className = 'nkzw-badge';
  badge.textContent = text;
  badge.dataset.state = state;
  if (state === 'running' || state === 'stopped') {
    badge.dataset.tone = state === 'running' ? 'success' : 'danger';
  } else {
    delete badge.dataset.tone;
  }
}
function connection(text: string, state: string) {
  showStatus($('#connection'), state, text);
}
function signIn() {
  auto.checked = false;
  if (drawer.open) {
    drawer.close();
  }
  if (upload.open) {
    upload.close();
  }
  data = undefined;
  trend = trendRequest = undefined;
  trendApp.length = 2;
  $('#gateway-usage span').textContent = '';
  showTrendMessage('');
  $<HTMLTableSectionElement>('.apps tbody').replaceChildren();
  $<HTMLTableSectionElement>('#resource-table tbody').replaceChildren();
  $('#logs').textContent = '';
  $('#content').hidden = $('#warning').hidden = true;
  $('#login').hidden = false;
  connection('Signed out', '');
  if (local) {
    sessionStorage.removeItem('myflare');
  } else {
    $('#command').hidden = true;
    $('#instructions').textContent = 'Sign in with your authorized Cloudflare account to continue.';
    $('#sign-in').hidden = false;
    $('#sign-in').onclick = () => location.reload();
  }
}
async function api<T>(path: string, validate: (value: unknown) => value is T): Promise<T> {
  const res = await fetch(path, {
    headers: {
      ...(local && { Authorization: 'Bearer ' + token }),
      ...(path === '/api/apps' && { 'Myflare-Status-Version': '2' }),
    },
    redirect: 'manual',
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 401 || res.status === 403 || res.type === 'opaqueredirect') {
    signIn();
    throw new Error('Authorization needed');
  }
  if (!res.ok) {
    throw new Error('Could not read dashboard data');
  }
  const json: unknown = await res.json();
  if (!validate(json)) {
    throw new Error('Unexpected dashboard data');
  }
  return json;
}
const metrics = ['requests', 'errors', 'avgMs', 'cpuPercent', 'rssKiB'] as const;
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 });
const dateLabel = new Intl.DateTimeFormat('en-GB', { month: 'short', day: 'numeric' });

function showTrendMessage(text: string) {
  const message = element('p', text);
  message.id = 'quiet';
  chart.replaceChildren(message);
  chart.setAttribute('aria-disabled', 'true');
  chart.setAttribute('aria-label', 'Inspect trend');
  chart.removeAttribute('aria-valuetext');
  chart.removeAttribute('aria-valuenow');
  chart.tabIndex = -1;
  chart.onpointerleave = chart.onblur = null;
  chart.onkeydown = chart.onpointerdown = chart.onpointermove = chart.onfocus = null;
  $('#reading').textContent = '';
  $('#interval').textContent = '';
}

// Restart the path after each gap. A brief run with just one sample still
// gets a visible point, even when the surrounding hours were spent asleep.
function drawSeries(values: Array<number | null>, top: number) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.classList.add('series');
  svg.setAttribute('viewBox', '0 0 ' + values.length + ' 100');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  let line = '';
  let area = '';
  for (let i = 0; i < values.length; i++) {
    const n = values[i];
    if (n === null) {
      continue;
    }
    const start = i === 0 || values[i - 1] === null;
    const end = i === values.length - 1 || values[i + 1] === null;
    const point = i + 0.5 + ' ' + (100 - (n / top) * 100);
    line += (start ? 'M' : 'L') + point;
    if (start) {
      area += 'M' + (i + 0.5) + ' 100';
    }
    area += 'L' + point + (end ? 'V100Z' : '');
  }
  const fill = document.createElementNS(ns, 'path');
  fill.setAttribute('d', area);
  fill.classList.add('area');
  fill.setAttribute('stroke', 'none');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', line);
  svg.append(fill, path);
  chart.append(svg);
}

function plot() {
  if (!data || (trendApp.value && !trend)) {
    return;
  }
  const metric = (trend && metrics.find((key) => key === trendMetric.value)) || 'requests';
  const size = trend?.count ?? Number.parseInt(range, 10);
  const step = trend?.stepMs ?? 60_000;
  const now = trend?.now ?? data.now;
  const first = Math.floor(now / step) * step - (size - 1) * step;
  const points = new Map(trend?.points.map((point) => [point.at, point]));
  const { apps } = data;
  const values = Array.from({ length: size }, (_, i) => {
    if (!trend) {
      return apps.reduce((n, app) => n + app.minutes[30 - size + i], 0);
    }
    return points.get(first + i * step)?.[metric] ?? null;
  });
  const max = Math.max(...values.map((v) => v ?? 0));
  const memoryUnit = max >= 1024 ** 2 ? 'GiB' : 'MiB';
  const divisor = metric !== 'rssKiB' ? 1 : memoryUnit === 'MiB' ? 1024 : 1024 ** 2;
  const unit =
    metric === 'rssKiB' ? ' ' + memoryUnit : metric === 'avgMs' ? ' ms' : metric === 'cpuPercent' ? '%' : '';
  const volume = metric === 'requests' || metric === 'errors';
  const label = metric === 'avgMs' ? 'Latency' : trend ? trendMetric.selectedOptions[0].text : 'Requests';
  const scale = Math.max(volume ? 1 : 0.01, 10 ** (Math.floor(Math.log10(max / divisor || 1)) - 1));
  const tick = Math.max(1, Math.ceil(max / divisor / (3 * scale))) * scale;
  const interval =
    step === 60_000 ? 'minute' : step < 3_600_000 ? '15 minutes' : step === 3_600_000 ? 'hour' : '6 hours';
  $('#interval').textContent =
    label + (volume ? ' per ' : ' · average per ') + interval + (unit ? ' (' + unit.trim() + ')' : '');
  const resource = metric === 'cpuPercent' || metric === 'rssKiB';
  const summary = !trend
    ? 'Choose an application for up to 30 days of history'
    : volume
      ? count(values.reduce<number>((sum, n) => sum + (n ?? 0), 0)) + ' total'
      : resource
        ? 'Sampled every minute while running'
        : trend.name === gatewayName
          ? 'Time to completed response'
          : 'Time to response headers';
  function format(n: number | null) {
    if (n === null) {
      return 'No data';
    }
    if (volume) {
      return count(n);
    }
    return (n > 0 && n / divisor < 0.01 ? '<0.01' : (n / divisor).toFixed(2)) + unit;
  }
  chart.replaceChildren();
  chart.removeAttribute('aria-disabled');
  chart.tabIndex = 0;
  chart.setAttribute('aria-label', trendApp.selectedOptions[0].text + ' · ' + label);
  chart.setAttribute('aria-valuemax', String(size - 1));
  for (let i = 0; i <= 3; i++) {
    const line = element('div', undefined, 'gridline');
    line.style.bottom = (i * 100) / 3 + '%';
    line.append(element('span', compact.format(i * tick)));
    chart.append(line);
  }
  const top = 3 * tick * divisor;
  if (!volume) {
    drawSeries(values, top);
  }
  const bars = element('div', undefined, volume ? 'bars' : 'bars samples');
  const ticks = matchMedia('(max-width:540px)').matches ? 2 : 4;
  const labels = new Set(Array.from({ length: ticks + 1 }, (_, i) => Math.round((i * (size - 1)) / ticks)));
  values.forEach((n, i) => {
    const time = first + i * step;
    const bar = element('div', undefined, 'bucket');
    if (n !== null) {
      const fill = element('i');
      const percent = (n * 100) / top + '%';
      if (volume) {
        fill.style.height = percent;
        if (n) {
          fill.style.minHeight = '2px';
        }
      } else {
        fill.style.bottom = percent;
        if (typeof values[i - 1] !== 'number' && typeof values[i + 1] !== 'number') {
          fill.className = 'isolated';
        }
      }
      bar.append(fill);
    }
    if (labels.has(i)) {
      bar.append(
        element('span', i === size - 1 ? 'Now' : step >= 3_600_000 ? dateLabel.format(time) : clock(time)),
      );
    }
    bars.append(bar);
  });
  chart.append(bars);
  if (!max && (volume || values.every((n) => n === null))) {
    const message = element(
      'p',
      resource
        ? 'No running samples in this window'
        : metric === 'errors'
          ? 'No 5xx responses recorded'
          : 'No requests recorded in this window',
    );
    message.id = 'quiet';
    chart.append(message);
  }
  function inspect(index?: number) {
    cursor = index;
    const i = index ?? size - 1;
    bars.querySelector('.current')?.classList.remove('current');
    if (index !== undefined) {
      bars.children[i].classList.add('current');
    }
    const at = first + i * step;
    const text =
      dateLabel.format(at) +
      ' ' +
      clock(at) +
      ' – ' +
      (i === size - 1 ? 'now' : clock(at + step)) +
      ' · ' +
      format(values[i]);
    $('#reading').textContent = index === undefined ? summary : text;
    chart.setAttribute('aria-valuenow', String(i));
    chart.setAttribute('aria-valuetext', text);
  }
  chart.onpointermove = chart.onpointerdown = (event) => {
    const bounds = chart.getBoundingClientRect();
    inspect(
      Math.max(0, Math.min(size - 1, Math.floor(((event.clientX - bounds.left) * size) / bounds.width))),
    );
  };
  chart.onpointerleave = (event) => {
    if (event.pointerType === 'mouse') {
      inspect();
    }
  };
  chart.onfocus = () => inspect(cursor ?? size - 1);
  chart.onblur = () => inspect();
  chart.onkeydown = (event) => {
    const i = cursor ?? size - 1;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowDown':
        inspect(Math.max(0, i - 1));
        break;
      case 'ArrowRight':
      case 'ArrowUp':
        inspect(Math.min(size - 1, i + 1));
        break;
      case 'Home':
        inspect(0);
        break;
      case 'End':
        inspect(size - 1);
        break;
      default:
        return;
    }
    event.preventDefault();
  };
  inspect(cursor);
}

async function updateTrends(reset = false) {
  if (!data) {
    return;
  }
  const options = trendApp.options;
  if (
    options.length !== data.apps.length + 2 ||
    data.apps.some((app, i) => options[i + 2].value !== app.name)
  ) {
    const previous = trendApp.value;
    trendApp.length = 2;
    for (const app of data.apps) {
      trendApp.add(new Option(app.name, app.name));
    }
    if (previous === gatewayName || data.apps.some((app) => app.name === previous)) {
      trendApp.value = previous;
    } else if (previous) {
      reset = true;
      range = '30m';
    }
  }
  const name = trendApp.value;
  if (reset) {
    trend = trendRequest = cursor = undefined;
  }
  trendMetricControl.hidden = !name;
  $('#gateway-note').hidden = name !== gatewayName;
  for (const button of rangeButtons) {
    button.hidden = !name && !button.dataset.range?.endsWith('m');
    button.setAttribute('aria-pressed', String(button.dataset.range === range));
  }
  if (!name) {
    return plot();
  }
  if (trendRequest) {
    return;
  }
  if (!trend) {
    showTrendMessage('Loading trends…');
  }
  const path = name === gatewayName ? '/api/gateway' : '/api/apps/' + encodeURIComponent(name);
  const request = (trendRequest = api(path + '/trends?range=' + range, isTrend));
  try {
    const result = await request;
    if (request !== trendRequest) {
      return;
    }
    if (result.name !== name || result.range !== range) {
      throw new Error('Unexpected trend response');
    }
    trend = result;
    plot();
  } catch {
    if (request === trendRequest) {
      trend = undefined;
      showTrendMessage('Trends unavailable. Try refreshing.');
    }
  } finally {
    if (request === trendRequest) {
      trendRequest = undefined;
    }
  }
}
const sortKeys = ['cpuPercent', 'rssKiB'] as const;
let sort: { key: (typeof sortKeys)[number]; order: 'ascending' | 'descending' } | undefined;
function sortHeaders() {
  for (const key of sortKeys) {
    const header = $('th[data-sort="' + key + '"]');
    const button = $<HTMLButtonElement>('th[data-sort="' + key + '"] button');
    const order = sort?.key === key ? sort.order : undefined;
    if (order) {
      header.setAttribute('aria-sort', order);
    } else {
      header.removeAttribute('aria-sort');
    }
    const label = key === 'cpuPercent' ? 'CPU' : 'memory (RSS)';
    button.title =
      order === 'ascending'
        ? 'Clear sorting'
        : 'Sort by ' + label + (order ? ', lowest first' : ', highest first');
    button.onclick = () => {
      sort = order === 'ascending' ? undefined : { key, order: order ? 'ascending' : 'descending' };
      sortHeaders();
      table();
    };
  }
}
function table() {
  if (!data) {
    return;
  }
  const term = search.value.trim().toLowerCase();
  const filter = $<HTMLSelectElement>('#status').value;
  const items = data.apps.filter(
    (app) => (!filter || app.status === filter) && (app.name.includes(term) || app.host.includes(term)),
  );
  if (sort) {
    const { key, order } = sort;
    items.sort((a, b) => {
      const left = a.resources?.processes ? a.resources[key] : undefined;
      const right = b.resources?.processes ? b.resources[key] : undefined;
      if (left === undefined || right === undefined) {
        return Number(left === undefined) - Number(right === undefined);
      }
      return order === 'ascending' ? left - right : right - left;
    });
  }
  const previousFocus = document.activeElement?.getAttribute('data-app');
  const body = $<HTMLTableSectionElement>('.apps tbody');
  body.replaceChildren();
  $('#total').textContent = String(items.length);
  $('#empty').hidden = !!items.length;
  $('#empty').textContent = data.apps.length
    ? 'No applications match your filters.'
    : 'Deploy your first Worker with myflare deploy.';
  for (const app of items) {
    const row = body.insertRow();
    const name = element('button', app.name);
    name.dataset.app = app.name;
    name.setAttribute('aria-label', 'View ' + app.name + ' details and logs');
    const link = element('a', app.host);
    link.append(icon('out'));
    link.href = app.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const info = element('div');
    info.append(name, link);
    info.className = 'app';
    row.insertCell().append(info);
    const badge = element('span');
    showStatus(badge, app.status);
    row.insertCell().append(badge);
    const runtime = row.insertCell();
    runtime.className = 'runtime';
    runtime.title = app.reason;
    runtime.append(element('span', runtimeLabel(app)), element('span', app.reason, 'reason'));
    const values = [
      ['CPU', cpu(app.resources)],
      ['Memory (RSS)', memory(app.resources)],
      ['Uptime', duration(app.startedAt)],
      ['Requests', count(app.requests)],
      ['5xx', count(app.errors)],
      ['Avg latency', latency(app)],
      ['Sockets', count(app.sockets)],
    ];
    for (const [label, value] of values) {
      const cell = row.insertCell();
      cell.textContent = value;
      cell.dataset.label = label;
      if (label === '5xx' && app.errors) {
        cell.className = 'alert';
      }
    }
    row.insertCell().append(icon('arrow'));
    row.onclick = (event) => {
      if (event.composedPath().includes(link)) {
        return;
      }
      selected = app.name;
      $('#logs').textContent = 'Reading logs…';
      drawer.showModal();
      void details();
    };
    if (previousFocus === app.name) {
      name.focus({ preventScroll: true });
    }
  }
}
function showLogs(pre: HTMLElement, logs: string) {
  const follow = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
  const text = logs || 'No log entries yet.';
  if (pre.textContent !== text) {
    pre.textContent = text;
    if (follow) {
      pre.scrollTop = pre.scrollHeight;
    }
  }
}

function serviceCard(app: string, name: string) {
  const url = '/api/apps/' + encodeURIComponent(app) + '/services/' + encodeURIComponent(name);
  const card = element('article', undefined, 'nkzw-panel service');
  const heading = element('div', undefined, 'spread');
  const state = element('span');
  heading.append(element('h4', name), state);
  const meta = element('p', undefined, 'nkzw-muted');
  const blocked = element(
    'p',
    'Check the service approval and sandbox settings on the gateway.',
    'nkzw-muted',
  );
  const digest = element('details');
  const hash = element('code');
  digest.append(element('summary', 'Service SHA-256', 'nkzw-muted'), hash);
  const actions = element('div', undefined, 'nkzw-row');
  const logs = element('button', 'Logs', 'nkzw-button');
  const test = element('button', 'Self-test', 'nkzw-button');
  const restart = element('button', 'Restart', 'nkzw-button');
  const stop = element('button', 'Stop', 'nkzw-button');
  stop.dataset.tone = 'danger';
  actions.append(logs, test, restart, stop);
  const message = element('p');
  message.setAttribute('role', 'status');
  const output = element('pre');
  output.tabIndex = 0;
  output.hidden = true;
  output.setAttribute('aria-label', name + ' service events');
  logs.setAttribute('aria-expanded', 'false');
  card.append(heading, meta, blocked, digest, actions, message, output);

  let reading = false;
  let busy = false;
  let sleeping = false;
  async function readEvents() {
    if (reading || output.hidden) {
      return;
    }
    reading = true;
    try {
      showLogs(output, (await api(url + '/logs', isLogs)).logs);
    } catch {
      output.textContent = 'Service logs unavailable. Try refreshing.';
    } finally {
      reading = false;
    }
  }
  function toggleEvents(open: boolean) {
    output.hidden = !open;
    logs.setAttribute('aria-expanded', String(open));
    if (open && !output.textContent) {
      output.textContent = 'Reading service logs…';
    }
    void readEvents();
  }
  logs.onclick = () => toggleEvents(output.hidden === true);
  async function run(action: 'restart' | 'stop' | 'self-test') {
    if (busy || local || !data?.deployEnabled || !data.localServicesEnabled) {
      return;
    }
    const prompt =
      sleeping && action === 'restart'
        ? 'Wake ' + app + ' and its local services?'
        : (action === 'stop' ? 'Stop ' : 'Restart ') + name + ' for ' + app + '?';
    if (action !== 'self-test' && !window.confirm(prompt)) {
      return;
    }
    busy = test.disabled = restart.disabled = stop.disabled = true;
    message.className = 'nkzw-muted';
    message.textContent = action === 'self-test' ? 'Starting self-test…' : 'Waiting for the gateway…';
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Myflare-Service': 'control' },
        body: JSON.stringify({ action }),
        credentials: 'same-origin',
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(90_000),
      });
      if (response.status === 401 || response.status === 403 || response.type === 'opaqueredirect') {
        return signIn();
      }
      const payload: unknown = await response.json();
      if (!response.ok || !isRecord(payload) || typeof payload.result !== 'string') {
        message.className = 'alert';
        message.textContent = 'Request rejected. Check the service logs before retrying.';
      } else {
        message.textContent = payload.result;
      }
      if (action === 'self-test' || !response.ok) {
        toggleEvents(true);
      }
    } catch {
      message.className = 'alert';
      message.textContent = 'No confirmation received. Check the service status before retrying.';
    } finally {
      busy = false;
      void refresh();
    }
  }
  restart.onclick = () => run('restart');
  stop.onclick = () => run('stop');
  test.onclick = () => run('self-test');

  function update(service: Service) {
    const { runtime, status, startedAt, restarts, pid } = service;
    const running = status === 'running';
    sleeping = status === 'sleeping';
    const failed = ['stopped', 'unhealthy', 'failed'].includes(status);
    showStatus(state, running || sleeping ? status : failed ? 'stopped' : 'waiting', statusLabel(status));
    meta.textContent = [
      runtime === 'node' ? 'Node.js' : 'Python',
      pid && 'PID ' + pid,
      startedAt && 'Up ' + duration(startedAt),
      count(restarts) + (restarts === 1 ? ' restart' : ' restarts'),
    ]
      .filter(Boolean)
      .join(' · ');
    hash.textContent = service.sha256;
    blocked.hidden = status !== 'blocked';
    const writable = !local && data?.deployEnabled && data.localServicesEnabled && status !== 'blocked';
    restart.hidden = stop.hidden = !writable;
    test.hidden = !writable || !service.selfTest;
    restart.textContent = sleeping ? 'Wake' : 'Restart';
    restart.disabled = busy;
    stop.disabled = busy || (!pid && status !== 'retrying');
    test.disabled = busy || !(running || sleeping);
    test.title = sleeping ? 'Wakes the app and its services before testing' : '';
    void readEvents();
  }
  return { card, update };
}

// Keep the same controls, keyboard focus and log position across five-second polls.
const serviceCards = new Map<string, ReturnType<typeof serviceCard>>();
function renderServices(app: App) {
  const services = app.services ?? [];
  $('#services').hidden = services.length === 0;
  const sleeping = services.filter((s) => s.status === 'sleeping').length;
  const running = services.filter((s) => s.status === 'running').length;
  $('#service-count').textContent =
    running + ' / ' + services.length + ' running' + (sleeping ? ' · ' + sleeping + ' sleeping' : '');
  for (const [name, view] of serviceCards) {
    if (!services.some((s) => s.name === name)) {
      view.card.remove();
      serviceCards.delete(name);
    }
  }
  for (const service of services) {
    let view = serviceCards.get(service.name);
    if (!view) {
      view = serviceCard(app.name, service.name);
      serviceCards.set(service.name, view);
      $('#service-list').append(view.card);
    }
    view.update(service);
  }
}

function renderResources(app: App) {
  const usage = app.resources;
  const available = Boolean(usage?.processes);
  $('#resource-table').hidden = $('#resource-note').hidden = !available;
  const body = $<HTMLTableSectionElement>('#resource-table tbody');
  body.replaceChildren();
  if (!usage?.processes) {
    $('#sample').textContent = app.pid ? 'Sample unavailable' : 'No active process';
    return;
  }
  $('#sample').textContent = 'Sampled ' + new Date(usage.sampledAt).toLocaleTimeString('en-GB');
  function addRow(label: string, values: Usage) {
    const row = body.insertRow();
    const name = element('th', label);
    name.scope = 'row';
    row.append(name);
    row.insertCell().textContent = count(values.processes);
    row.insertCell().textContent = cpu(values);
    row.insertCell().textContent = memory(values);
  }
  addRow('Worker', usage.worker);
  for (const service of usage.services) {
    addRow(service.name, service);
  }
  if (usage.services.length) {
    addRow('Total', usage);
  }
}

async function details() {
  const app = data?.apps.find((a) => a.name === selected);
  if (!app) {
    return drawer.close();
  }
  $('#app-name').textContent = app.name;
  $<HTMLAnchorElement>('#external').href = app.url;
  $('#external span').textContent = app.host;
  showStatus($('#state'), app.status);
  $('#mode').textContent = runtimeLabel(app);
  $('#reason').textContent = app.reason;
  renderResources(app);
  const fields = [
    ['Process ID', app.pid ? String(app.pid) : '—'],
    ['Uptime', duration(app.startedAt)],
    ['Idle time', duration(app.idleSince)],
    ['Idle timeout', app.canSleep ? elapsed(app.idleTimeout) : 'Disabled'],
    ['Sleeps / wakes', count(app.sleepCount) + ' / ' + count(app.wakeCount)],
    ['Last wake duration', app.lastWakeMs === null ? '—' : count(app.lastWakeMs) + ' ms'],
    ['Requests', count(app.requests)],
    ['Server errors (5xx)', count(app.errors)],
    ['Avg. time to headers', latency(app)],
    ['Open WebSockets', count(app.sockets)],
    ['Last request', app.lastRequestAt ? new Date(app.lastRequestAt).toLocaleString('en-GB') : 'None yet'],
    ['Previous release', app.rollback ? 'Available' : 'None'],
  ];
  $('#details dl').replaceChildren(
    ...fields.map(([key, value]) => {
      const field = element('div');
      field.append(element('dt', key), element('dd', value));
      return field;
    }),
  );
  renderServices(app);
  const request = (logsRequest = api('/api/apps/' + encodeURIComponent(app.name) + '/logs', isLogs));
  try {
    const { logs } = await request;
    if (request !== logsRequest || !drawer.open) {
      return;
    }
    showLogs($('#logs'), logs);
  } catch {
    if (request === logsRequest) {
      $('#logs').textContent = 'Logs unavailable. Try refreshing.';
    }
  }
}
async function refresh() {
  if (refreshing || !$('#login').hidden) {
    return;
  }
  refreshing = $<HTMLButtonElement>('#refresh').disabled = true;
  try {
    data = await api('/api/apps', isSnapshot);
    $('#content').hidden = false;
    const enabled = !local && data.deployEnabled === true;
    $('#deploy').hidden = !enabled;
    $('#read-only').hidden = enabled;
    if (enabled) {
      $('#deploy-limit').textContent = byteLimit(deploymentLimits().max);
    }
    if (!enabled && upload.open) {
      upload.close();
    }
    $('#warning').hidden = true;
    connection('Gateway online', 'running');
    $('#uptime').textContent = 'Port ' + data.port + '  ·  Up for ' + duration(data.startedAt);
    $('#gateway-usage').hidden = false;
    $('#gateway-usage span').textContent =
      '· ' + cpu(data.gateway) + ' CPU · ' + memory(data.gateway) + ' RSS';
    $('#running').textContent = String(data.apps.filter((a) => a.status === 'running').length);
    $('#sleeping').textContent = String(data.apps.filter((a) => a.status === 'sleeping').length);
    $('#deployed').textContent = '/ ' + data.apps.length;
    for (const key of ['requests', 'errors', 'sockets'] as const) {
      $('#' + key).textContent = count(data.apps.reduce((n, app) => n + app[key], 0));
    }
    $('#updated').textContent = 'Updated ' + new Date(data.now).toLocaleTimeString('en-GB');
    void updateTrends();
    table();
    if (drawer.open) {
      await details();
    }
  } catch {
    if ($('#login').hidden) {
      connection('Disconnected', 'stopped');
      $('#warning').textContent = data
        ? 'Gateway unavailable. Showing the last successful reading.'
        : 'Could not reach the gateway. Reopen the dashboard if the gateway has restarted.';
      $('#warning').hidden = false;
    }
  } finally {
    refreshing = $<HTMLButtonElement>('#refresh').disabled = false;
  }
}
function report(message: string, style = '') {
  const box = $('#deploy-result');
  box.className = 'nkzw-note';
  box.dataset.tone = style === 'alert' ? 'danger' : style === 'success' ? 'success' : 'neutral';
  box.hidden = !message;
  box.textContent = message;
  return box;
}
function clearRelease() {
  $('#filename').textContent = 'Select a .myflare package';
  release = undefined;
  $('#review').hidden = publish.disabled = true;
  confirmUpdate.checked = false;
  publish.textContent = 'Deploy';
  report('');
}
function validHost(host: unknown): host is string {
  return (
    typeof host === 'string' &&
    host.length <= 253 &&
    host.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
  );
}
const MiB = 1024 * 1024;
function deploymentLimits() {
  const max = data?.maxDeploymentBytes;
  const chunk = data?.chunkBytes;
  if (
    typeof max === 'number' &&
    typeof chunk === 'number' &&
    [max, chunk].every((n) => Number.isSafeInteger(n) && n > 0)
  ) {
    return { max, chunk };
  }
  return { max: 32 * MiB, chunk: 32 * MiB };
}
function byteLimit(bytes: number) {
  return bytes % MiB === 0 ? count(bytes / MiB) + ' MiB' : count(bytes) + ' bytes';
}
function tooLarge(max: number) {
  report('The package exceeds the ' + byteLimit(max) + ' limit.', 'alert');
}
$('#deploy').onclick = () => {
  if (!local && data?.deployEnabled === true && !uploading) {
    clearRelease();
    pack.value = '';
    $<HTMLButtonElement>('#cancel-deploy').textContent = 'Cancel';
    pack.disabled = publish.hidden = false;
    upload.showModal();
  }
};
$<HTMLButtonElement>('#dismiss').onclick = $<HTMLButtonElement>('#cancel-deploy').onclick = () =>
  upload.close();
upload.oncancel = (event) => {
  if (uploading) {
    event.preventDefault();
  }
};
upload.onclose = () => {
  pack.value = '';
  clearRelease();
};
confirmUpdate.onchange = () => {
  publish.disabled = !release || uploading || !confirmUpdate.checked;
};
pack.onchange = async () => {
  clearRelease();
  const file = pack.files?.[0];
  if (!file) {
    return;
  }
  $('#filename').textContent = file.name;
  if (!/\.myflare$/i.test(file.name)) {
    return report('Choose a .myflare package.', 'alert');
  }
  const { max } = deploymentLimits();
  if (file.size > max) {
    return tooLarge(max);
  }
  report('Checking package…');
  try {
    const bytes = await file.arrayBuffer();
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    if (pack.files?.[0] !== file || !upload.open) {
      return;
    }
    const sha256 = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!isRecord(parsed) || !data) {
      throw new Error('Invalid release');
    }
    const { action, name, host, bundle } = parsed;
    if (
      action !== 'deploy' ||
      typeof name !== 'string' ||
      !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name) ||
      !isRecord(bundle) ||
      !isRecord(bundle.config) ||
      bundle.config.name !== name ||
      typeof bundle.source !== 'string'
    ) {
      throw new Error('Invalid release');
    }
    if (bundle.native) {
      return report('Native workerd packages require deployment from the gateway host.', 'alert');
    }
    const existing = data.apps.find((app) => app.name === name);
    const services = bundle.services === undefined ? {} : bundle.services;
    if (!isRecord(services)) {
      throw new Error('Invalid services');
    }
    const names = Object.keys(services);
    if (names.length > 8 || names.some((id) => !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(id))) {
      throw new Error('Invalid service names');
    }
    if (names.length && !data.localServicesEnabled) {
      return report('Local services are disabled on this gateway.', 'alert');
    }
    if (existing?.services?.some((service) => !names.includes(service.name))) {
      return report('This update omits an existing service. Only a local deployment can remove it.', 'alert');
    }
    $('#deploy-services').hidden = $('#service-warning').hidden = !names.length;
    $('#service-warning').className = data.serviceAutoApprove ? 'alert' : 'nkzw-muted';
    $('#service-warning').textContent = data.serviceAutoApprove
      ? 'Automatic approval is enabled. This upload can run new or changed programs on the gateway. Review their code and dependencies before deploying.'
      : 'Before deploying, make sure the gateway administrator has approved these scripts and their dependencies.';
    $('#deploy-services dd').textContent = names.join(', ');
    const target = host ?? existing?.host ?? (data.domain ? name + '.' + data.domain : undefined);
    if (host === null || (target !== undefined && (!validHost(target) || target === location.hostname))) {
      return report('This package specifies an invalid or reserved hostname.', 'alert');
    }
    if (existing && existing.host !== target) {
      return report('An update must keep the existing hostname.', 'alert');
    }
    if (data.apps.some((app) => app.host === target && app.name !== name)) {
      return report('Another app uses this hostname.', 'alert');
    }
    const migrations = bundle.migrations ?? [];
    if (!Array.isArray(migrations)) {
      throw new Error('Invalid migrations');
    }
    const files = migrations.map((m: unknown) => {
      if (!isRecord(m) || typeof m.binding !== 'string' || typeof m.name !== 'string') {
        throw new Error('Invalid migration');
      }
      return m.binding + ' · ' + m.name;
    });
    $('#deploy-app').textContent = name;
    $('#deploy-host').textContent = target ?? 'Gateway default';
    $('#deploy-bytes').textContent = count(bytes.byteLength) + ' bytes';
    $('#deploy-count').textContent = count(files.length);
    $('#deploy-files').hidden = $('#migration-warning').hidden = !files.length;
    $('#deploy-files dd').textContent = files.join('\n');
    $('#digest').textContent = sha256;
    $('#replace-release').hidden = !existing;
    $('#replace-release span').textContent = 'Replace the current release of ' + name + ' on ' + target + '.';
    $('#review').hidden = false;
    publish.textContent = existing ? 'Update app' : 'Create app';
    publish.disabled = !!existing;
    release = { name, target, bytes, sha256, mode: existing ? 'update' : 'create' };
    report('');
  } catch {
    if (pack.files?.[0] === file) {
      report('Could not read this package. Choose a valid Myflare release.', 'alert');
    }
  }
};
publish.onclick = async () => {
  if (
    uploading ||
    !release ||
    local ||
    data?.deployEnabled !== true ||
    (release.mode === 'update' && !confirmUpdate.checked)
  ) {
    return;
  }
  const { name, target, bytes, mode, sha256 } = release;
  const { max, chunk } = deploymentLimits();
  const total = bytes.byteLength;
  if (total > max) {
    return tooLarge(max);
  }
  release = undefined;
  uploading =
    pack.disabled =
    publish.disabled =
    confirmUpdate.disabled =
    $<HTMLButtonElement>('#dismiss').disabled =
    $<HTMLButtonElement>('#cancel-deploy').disabled =
      true;
  report('Deploying ' + name + '…');
  let final = false;
  try {
    const id = total > chunk ? crypto.randomUUID() : null;
    let result: JsonObject | undefined;
    for (let start = 0; start < total; start += chunk) {
      if (!upload.open || data?.deployEnabled !== true) {
        return;
      }
      const end = Math.min(start + chunk, total);
      final = end === total;
      const headers = new Headers({ 'Content-Type': 'application/json', 'X-Myflare-Deploy': mode });
      if (id) {
        headers.set('Content-Type', 'application/octet-stream');
        headers.set('X-Myflare-Upload', id);
        headers.set('X-Myflare-SHA256', sha256);
        headers.set('X-Myflare-Range', 'bytes ' + start + '-' + (end - 1) + '/' + total);
        const bar = element('progress');
        bar.max = total;
        bar.value = start;
        bar.setAttribute('aria-label', 'Package upload');
        report(
          'Uploading ' +
            name +
            ' · Part ' +
            (1 + start / chunk) +
            ' of ' +
            Math.ceil(total / chunk) +
            ' · ' +
            Math.floor((100 * start) / total) +
            '% confirmed',
        ).append(bar);
      }
      const response = await fetch('/api/deploy', {
        method: 'POST',
        headers,
        body: id ? new Uint8Array(bytes, start, end - start) : bytes,
        redirect: 'manual',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: AbortSignal.timeout(180_000),
      });
      if (response.status === 401 || response.status === 403 || response.type === 'opaqueredirect') {
        return signIn();
      }
      const payload: unknown = await response.json().catch(() => null);
      result = isRecord(payload) ? payload : undefined;
      if (!response.ok) {
        const fallback =
          new Map([
            [409, 'The app or upload changed. Refresh and review the package.'],
            [413, 'The package or upload part exceeds the gateway limit.'],
            [429, 'Too many requests. Wait before starting a new deployment.'],
          ]).get(response.status) ?? 'Request failed.';
        const reason = typeof result?.error === 'string' ? result.error.slice(0, 240) : fallback;
        report('Deployment rejected (HTTP ' + response.status + '). ' + reason, 'alert');
        return;
      }
      if (response.status !== 200) {
        throw new Error();
      }
      if (!final && (result?.received !== end || result.total !== total)) {
        report('Upload stopped. The gateway did not confirm the expected byte range.', 'alert');
        return;
      }
    }
    if (typeof result?.url !== 'string') {
      throw new Error('Invalid deployment receipt');
    }
    const url = new URL(result.url);
    if (
      result.name !== name ||
      result.status !== 'running' ||
      result.sha256 !== sha256 ||
      (target && result.host !== target) ||
      result.host !== url.hostname ||
      (url.protocol !== 'http:' && url.protocol !== 'https:')
    ) {
      throw new Error();
    }
    const link = element('a', url.origin);
    link.href = url.origin;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.append(icon('out'));
    report(name + ' is running.', 'success').append(link);
  } catch {
    report(
      final
        ? 'Deployment status is unknown. Check the application before submitting again.'
        : 'Upload stopped before the final part. Check your connection before starting again.',
      'alert',
    );
  } finally {
    uploading =
      $<HTMLButtonElement>('#dismiss').disabled =
      $<HTMLButtonElement>('#cancel-deploy').disabled =
      confirmUpdate.disabled =
        false;
    $<HTMLButtonElement>('#cancel-deploy').textContent = 'Close';
    publish.hidden = true;
    if (upload.open) {
      void refresh();
    }
  }
};
$('#close').onclick = () => drawer.close();
drawer.onclose = () => {
  selected = logsRequest = undefined;
  serviceCards.clear();
  $('#service-list').replaceChildren();
  $('#logs').textContent = '';
};
drawer.onclick = (event) => {
  if (event.target === drawer && event.clientX < drawer.getBoundingClientRect().left) {
    drawer.close();
  }
};
search.oninput = () => {
  $('#clear-search').hidden = !search.value;
  table();
};
$('#clear-search').onclick = () => {
  search.value = '';
  $('#clear-search').hidden = true;
  search.focus();
  table();
};
$<HTMLSelectElement>('#status').onchange = table;
sortHeaders();
$<HTMLButtonElement>('#refresh').onclick = refresh;
auto.onchange = () => {
  if (auto.checked) {
    void refresh();
  }
};
trendApp.onchange = () => {
  if (!trendApp.value || trendMetricControl.hidden) {
    range = trendApp.value ? '24h' : '30m';
  }
  void updateTrends(true);
};
trendMetric.onchange = plot;
function openTrends(name: string) {
  trendApp.value = name;
  if (trendMetricControl.hidden) {
    range = '24h';
  }
  void updateTrends(true);
  trendApp.focus({ preventScroll: true });
  $('.traffic').scrollIntoView({ block: 'center' });
}
$('#gateway-usage').onclick = () => {
  trendMetric.value = 'cpuPercent';
  openTrends(gatewayName);
};
$('#view-trends').onclick = () => {
  if (selected) {
    drawer.close();
    openTrends(selected);
  }
};
for (const button of rangeButtons) {
  button.onclick = () => {
    range = button.dataset.range ?? '30m';
    void updateTrends(true);
  };
}
function tick() {
  if (auto.checked && !document.hidden) {
    void refresh();
  }
}
document.addEventListener('visibilitychange', tick);
setInterval(tick, 5000);
if (local && !token) {
  signIn();
} else {
  void refresh();
}
