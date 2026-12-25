import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Boxes,
  Check as Tick,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleOff,
  CircleX,
  Copy,
  FlaskConical,
  Lightbulb,
  LoaderCircle,
  Play,
  Send,
  X,
  createElement,
} from 'lucide';
import type { IconNode } from 'lucide';
import { groups, run, snippet } from './checks';
import type { Check, Result, Values } from './checks';
import { unsupported } from './unsupported';
import './app.css';

function $<T extends HTMLElement = HTMLElement>(query: string) {
  const element = document.querySelector<T>(query);
  if (!element) {
    throw new Error('Missing element ' + query);
  }
  return element;
}
const icon = (node: IconNode, size = 16) =>
  createElement(node, { width: size, height: size, 'aria-hidden': 'true', 'stroke-width': 1.9 });
const button = (selector: string) => $<HTMLButtonElement>(selector);
const picker = $<HTMLSelectElement>('#picker');
const testSelect = $('#test-select');
const featureSelect = $('#feature-select');
testSelect.append(icon(ChevronDown, 12));
featureSelect.append(icon(ChevronDown, 12));
const testList = $('#tests-list');
const featurePicker = $<HTMLSelectElement>('#unsupported-picker');
const featureList = $('#unsupported-list');
const testPanel = $('#test-panel');
const all = button('#all');
const send = button('#send');
const checks = groups.flatMap((g) => g.items);
const runnable = checks.filter((check) => !check.unconfigured);
const results = new Map<Check, Result>();
const pending = new Map<Check, string>();
const defaults = (check: Check) => Object.fromEntries((check.fields ?? []).map((f) => [f.key, f.initial]));
const inputs = new Map<Check, Values>(checks.map((c) => [c, defaults(c)]));
const valuesFor = (check: Check) => inputs.get(check) ?? defaults(check);
let current = checks[0];
let feature = unsupported[0];
let batch = false;
let tab = 'body';
let displayed = '';

$('#about').prepend(icon(BookOpen, 17));
$('.tools a').append(icon(ArrowUpRight));
$('#source').append(icon(ArrowUpRight, 15));
$('#copy').append(icon(Copy));
$('#close').append(icon(X, 20));
$('#about').onclick = () => $<HTMLDialogElement>('dialog').showModal();
$('#close').onclick = () => $<HTMLDialogElement>('dialog').close();
$('#count').textContent = String(checks.length);
$('#unsupported-count').textContent = String(unsupported.length);
$('.unsupported-badge').prepend(icon(CircleOff, 15));
$('#alternative h3').prepend(icon(Lightbulb, 17));
$('#docs').append(icon(ArrowUpRight, 15));
$('#back').prepend(icon(ArrowLeft, 15));
$('#browse').append(icon(ArrowRight, 15));
$('#tests-mode').onclick = $('#back').onclick = () => {
  location.hash = current.id;
};
$('#unsupported-mode').onclick = () => {
  location.hash = feature.id;
};
$('#browse').onclick = () => {
  $<HTMLDialogElement>('dialog').close();
  location.hash = feature.id;
};

for (const group of groups) {
  const label = document.createElement('h3');
  label.textContent = group.title;
  testList.append(label);
  const options = document.createElement('optgroup');
  options.label = group.title;
  picker.append(options);
  for (const check of group.items) {
    const link = document.createElement('button');
    link.className = 'nkzw-button';
    link.dataset.variant = 'quiet';
    link.dataset.id = check.id;
    link.append(icon(check.icon, 17), check.title, document.createElement('span'));
    link.onclick = () => {
      location.hash = check.id;
    };
    testList.append(link);
    options.append(new Option(check.title, check.id));
  }
}
picker.onchange = () => {
  location.hash = picker.value;
};

for (const item of unsupported) {
  const link = document.createElement('a');
  link.className = 'nkzw-button';
  link.dataset.variant = 'quiet';
  link.href = '#' + item.id;
  link.append(item.title, icon(ChevronRight, 16));
  featureList.append(link);
  featurePicker.add(new Option(item.title, item.id));
}
featurePicker.onchange = () => {
  location.hash = featurePicker.value;
};

function update() {
  let passed = 0,
    failed = 0;
  for (const check of checks) {
    const result = results.get(check);
    const state = check.unconfigured
      ? 'skipped'
      : pending.has(check)
        ? 'busy'
        : !result
          ? 'idle'
          : result.ok
            ? 'pass'
            : 'fail';
    if (state === 'pass') {
      passed++;
    }
    if (state === 'fail') {
      failed++;
    }
    const link = button('[data-id="' + check.id + '"]');
    link.setAttribute('aria-current', String(check === current));
    if (link.dataset.state === state) {
      continue;
    }
    link.dataset.state = state;
    const status = {
      skipped: 'Not configured',
      busy: 'Running',
      idle: 'Ready',
      pass: 'Passed',
      fail: 'Failed',
    }[state];
    link.setAttribute('aria-label', check.title + ' · ' + status);
    link.lastElementChild?.replaceChildren(
      icon(
        {
          skipped: CircleOff,
          busy: LoaderCircle,
          idle: CircleDashed,
          pass: CircleCheck,
          fail: CircleX,
        }[state],
        15,
      ),
    );
    $('#picker option[value="' + check.id + '"]').textContent = check.title + ' · ' + status;
  }
  $('#stats').textContent =
    passed +
    ' / ' +
    runnable.length +
    ' passed' +
    (failed ? '  ·  ' + failed + ' failed' : '') +
    (checks.length > runnable.length ? '  ·  ' + (checks.length - runnable.length) + ' skipped' : '');
  all.disabled = batch || !!pending.size;
  all.replaceChildren(icon(batch ? LoaderCircle : Play), batch ? 'Running…' : 'Run all');
  send.disabled = !!current.unconfigured || !!testPanel.hidden || batch || pending.has(current);
  send.replaceChildren(
    icon(pending.has(current) ? LoaderCircle : Send),
    pending.has(current) ? 'Sending' : 'Send request',
  );
  document
    .querySelectorAll<HTMLInputElement | HTMLSelectElement>('#fields input, #fields select')
    .forEach((input) => {
      input.disabled = send.disabled;
    });
  renderResponse();
}

function renderCode(text: string) {
  const pre = $('#output');
  pre.replaceChildren();
  // Keep every response, including server-rendered markup, inert in the inspector.
  const json = /^[{[]/.test(text);
  for (const line of text.trimEnd().split('\n')) {
    const row = document.createElement('span');
    if (json) {
      const tokens = line.split(/("(?:\\.|[^"\\])*"(?=:)?|-?\d+(?:\.\d+)?|true|false|null)/g);
      tokens.forEach((token, i) => {
        if (i % 2 === 0) {
          return row.append(token);
        }
        const value = document.createElement('em');
        value.className = tokens[i + 1]?.startsWith(':')
          ? 'key'
          : token.startsWith('"')
            ? 'string'
            : 'number';
        value.textContent = token;
        row.append(value);
      });
    } else {
      row.textContent = line;
    }
    pre.append(row, '\n');
  }
}

function renderResponse() {
  if (testPanel.hidden) {
    return;
  }
  const result = results.get(current);
  const busy = pending.has(current);
  const hasHeaders = !['socket', 'typed'].includes(current.id);
  button('[data-tab="headers"]').hidden = !hasHeaders;
  if (!hasHeaders && tab === 'headers') {
    tab = 'body';
  }
  document
    .querySelectorAll<HTMLButtonElement>('[data-tab]')
    .forEach((el) => el.setAttribute('aria-pressed', String(el.dataset.tab === tab)));
  const state = $('#status');
  state.dataset.tone = !result ? 'neutral' : result.ok ? 'success' : 'danger';
  state.textContent = busy ? 'Sending…' : (result?.status ?? 'Ready');
  if (result) {
    state.prepend(icon(result.ok ? CircleCheck : CircleX, 14));
  }
  $('#elapsed').textContent = result ? result.ms + ' ms' : '';
  displayed =
    tab === 'snippet'
      ? snippet(current, valuesFor(current))
      : tab === 'headers'
        ? (result?.headers ?? '')
        : (result?.body ?? pending.get(current) ?? '');
  renderCode(
    displayed ||
      (busy
        ? 'Waiting for response…'
        : !result
          ? 'Send a request to see the result.'
          : tab === 'body'
            ? '(Empty response body)'
            : '(No response headers)'),
  );
  button('#copy').disabled = !displayed;
  $('#details').textContent =
    result?.details ??
    (result && !result.ok ? 'Check failed. Review the response and request parameters.' : '');
  const frame = $<HTMLIFrameElement>('iframe');
  frame.hidden = !(current.id === 'render' && result?.ok && tab === 'body');
  if (!frame.hidden && frame.srcdoc !== displayed) {
    frame.srcdoc = displayed;
  }
}

function address() {
  const spec = current.request(valuesFor(current));
  $('#method').textContent = spec.method ?? 'GET';
  $('#path').textContent = spec.path;
  $('#path').title = spec.path;
}

function fields() {
  $('#fields').replaceChildren();
  const values = valuesFor(current);
  for (const field of current.fields ?? []) {
    const label = document.createElement('label');
    label.append(field.label);
    if (field.label.toLowerCase() !== field.key) {
      const key = document.createElement('code');
      key.textContent = field.key;
      label.append(key);
    }
    let input: HTMLInputElement | HTMLSelectElement;
    if (field.options) {
      input = document.createElement('select');
      for (const value of field.options) {
        input.add(new Option(value[0].toUpperCase() + value.slice(1), value));
      }
    } else {
      input = document.createElement('input');
      input.maxLength = field.max ?? 64;
      input.required = true;
      input.autocomplete = 'off';
    }
    input.value = values[field.key];
    input.name = field.key;
    input.oninput = () => {
      values[field.key] = input.value;
      if (!field.options) {
        const invalid =
          !input.value.trim() || (current.id === 'greet' && /^\.{1,2}$/.test(input.value.trim()));
        input.setCustomValidity(invalid ? 'Enter a valid value.' : '');
      }
      results.delete(current);
      address();
      update();
    };
    if (field.options) {
      const select = document.createElement('span');
      select.className = 'nkzw-select';
      select.dataset.variant = 'outline';
      select.append(input, icon(ChevronDown, 12));
      label.append(select);
    } else {
      input.className = 'nkzw-input';
      label.append(input);
    }
    $('#fields').append(label);
  }
  address();
}

async function test(check: Check, suite = false) {
  if (check.unconfigured || pending.has(check)) {
    return;
  }
  results.delete(check);
  pending.set(check, '');
  update();
  const values = valuesFor(check);
  const attempts = [
    values,
    ...(suite ? (check.variants ?? []) : []).filter((v) =>
      Object.keys(v).some((key) => values[key] !== v[key]),
    ),
  ];
  const replies: Array<Result> = [];
  for (const values of attempts) {
    const result = await run(check, values, (body) => {
      pending.set(check, body);
      if (check === current) {
        renderResponse();
      }
    });
    replies.push(result);
  }
  const result = replies[0];
  if (attempts.length > 1) {
    result.ok = replies.every((r) => r.ok);
    result.details = replies
      .map((r, i) => (r.ok ? '✓ ' : '✕ ') + Object.values(attempts[i]).join(' ') + ' → ' + r.status)
      .join('    ');
  }
  pending.delete(check);
  results.set(check, result);
  update();
}

function select() {
  const id = location.hash.slice(1);
  const item = unsupported.find((entry) => entry.id === id);
  testPanel.hidden = testList.hidden = testSelect.hidden = !!item;
  $('#feature-panel').hidden = featureList.hidden = featureSelect.hidden = !item;
  $('#tests-mode').setAttribute('aria-pressed', String(!item));
  $('#unsupported-mode').setAttribute('aria-pressed', String(!!item));
  if (item) {
    feature = item;
    featurePicker.value = item.id;
    featureList.querySelectorAll('a').forEach((link) => {
      link.setAttribute('aria-current', String(link.hash === location.hash));
    });
    $('#feature-title').textContent = item.title;
    $('#reason').textContent = item.reason;
    $('#alternative').hidden = !item.alternative;
    $('#alternative p').textContent = item.alternative ?? '';
    const docs = $<HTMLAnchorElement>('#docs');
    docs.hidden = !item.docs;
    if (item.docs) {
      docs.href = item.docs;
    } else {
      docs.removeAttribute('href');
    }
    update();
    return;
  }
  // Keep links to feature notes useful when a service gains a live check.
  const checkId = id.replace(/^unsupported-/, 'service-');
  current = checks.find((c) => c.id === checkId) ?? checks[0];
  picker.value = current.id;
  tab = 'body';
  $('#symbol').replaceChildren(icon(current.icon, 23));
  $('#test-panel h2').textContent = current.title;
  $('#description').textContent = current.description;
  const note = $('#service-note');
  note.hidden = !current.service;
  $('form').hidden = $('.response').hidden = !!current.unconfigured;
  if (current.unconfigured) {
    note.replaceChildren(
      icon(CircleOff, 16),
      'Native companion not configured. Set MYFLARE_NATIVE_ORIGIN to the companion origin and rebuild the app. This check is skipped.',
    );
  } else if (current.service === 'durable') {
    note.replaceChildren(
      icon(Boxes, 16),
      'Durable Objects · This service runs on one host without automatic failover.',
    );
  } else if (current.service) {
    note.replaceChildren(
      icon(FlaskConical, 16),
      current.service === 'companion'
        ? 'Experimental · Runs on a separate native workerd deployment.'
        : 'Experimental · This service runs on one host without automatic failover.',
    );
  }
  $<HTMLAnchorElement>('#source').href =
    'https://github.com/fengmk2/myflare/blob/main/examples/void/' + current.file;
  fields();
  update();
  if (
    !batch &&
    !pending.has(current) &&
    !results.has(current) &&
    $<HTMLFormElement>('form').checkValidity()
  ) {
    void test(current);
  }
}

all.onclick = async () => {
  batch = true;
  if (testPanel.hidden) {
    location.hash = current.id;
  }
  results.clear();
  for (const check of checks) {
    inputs.set(check, defaults(check));
  }
  fields();
  const queue = [current, ...checks.filter((c) => c !== current)];
  async function worker() {
    for (let check = queue.shift(); check; check = queue.shift()) {
      await test(check, true);
    }
  }
  try {
    await Promise.all([worker(), worker(), worker()]);
  } finally {
    batch = false;
    update();
  }
};
$('form').onsubmit = (e) => {
  e.preventDefault();
  if (testPanel.hidden) {
    return;
  }
  tab = 'body';
  void test(current);
};
document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((el) => {
  el.onclick = () => {
    tab = el.dataset.tab ?? 'body';
    renderResponse();
  };
});
$('#copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(displayed);
    $('#copy').replaceChildren(icon(Tick));
    setTimeout(() => $('#copy').replaceChildren(icon(Copy)), 1500);
  } catch {
    const range = document.createRange();
    range.selectNodeContents($('#output'));
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
    $('#details').textContent = 'Text selected. Use your keyboard shortcut to copy it.';
  }
};
window.addEventListener('hashchange', select);
select();
