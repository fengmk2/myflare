import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { createExecutable } from './process-executable.ts';
import { appName, home } from './project.ts';
import { serviceDigest } from './service-manifest.ts';
import type { ServiceSpec } from './service-manifest.ts';
import { isRecord } from './values.ts';

const run = promisify(execFile);
const root = join(home, '.services');
const mac = process.platform === 'darwin';
const sandbox = mac ? '/usr/bin/sandbox-exec' : '/usr/bin/bwrap';

export interface Service {
  app: string;
  host: string;
  name: string;
  spec: ServiceSpec;
}

const limit = (n: unknown, initial: number, max: number) => {
  if (n === undefined) {
    return initial;
  }
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > max) {
    throw new Error('Invalid service budget.');
  }
  return n;
};

// Only the operator may grant capabilities. A release cannot supply paths,
// environment variables, executables, sandbox profiles or port numbers.
function permissions({ app, host, name, spec }: Service) {
  const path = join(root, 'policy.json');
  let rule: unknown = {};
  if (existsSync(path)) {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 65_536 || stat.mode & 0o077 || stat.uid !== process.getuid?.()) {
      throw new Error('Local service policy must be a private, owner-controlled file.');
    }
    const rules: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(rules)) {
      throw new Error('Invalid local service policy.');
    }
    const id = app + '/' + name;
    if (Object.hasOwn(rules, id)) {
      rule = rules[id];
      if (!isRecord(rule) || rule.host !== host || rule.runtime !== spec.runtime) {
        throw new Error('Local service host or runtime does not match the host policy.');
      }
    }
  }
  if (
    !isRecord(rule) ||
    Object.keys(rule).some(
      (key) =>
        ![
          'host',
          'runtime',
          'gateway',
          'https',
          'node',
          'readState',
          'sha256',
          'memoryMiB',
          'diskMiB',
          'cpuPercent',
        ].includes(key),
    ) ||
    [rule.gateway, rule.https, rule.node].some((v) => v !== undefined && typeof v !== 'boolean')
  ) {
    throw new Error('Invalid local service capabilities.');
  }
  if (rule.sha256 !== undefined && rule.sha256 !== serviceDigest(app, name, spec)) {
    throw new Error('This service does not match the locally pinned approval digest.');
  }
  const subdir = rule.readState;
  if (
    subdir !== undefined &&
    (typeof subdir !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(subdir))
  ) {
    throw new Error('Only one app-local state subdirectory can be granted.');
  }
  if (!mac && (rule.gateway || rule.https)) {
    throw new Error('Network grants require the macOS service sandbox.');
  }
  return {
    gateway: rule.gateway === true,
    https: rule.https === true,
    node: spec.runtime === 'node' || rule.node === true,
    state: subdir === undefined ? '' : join(home, app, 'state', subdir),
    memoryMiB: limit(rule.memoryMiB, 512, 8192),
    diskMiB: limit(rule.diskMiB, 512, 8192),
    cpuPercent: limit(rule.cpuPercent, 200, 1600),
  };
}

function location(service: Service) {
  // Include the host independently of the portable approval digest.
  const { app, name, host, spec } = service;
  const digest = serviceDigest(app, name, spec);
  const version = createHash('sha256')
    .update(host + '\n' + digest)
    .digest('hex');
  return { dir: join(root, app, version), digest };
}

function privateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    realpathSync(dir) !== join(realpathSync(home), dir.slice(home.length))
  ) {
    throw new Error('Unsafe local service directory.');
  }
}

export function revokeServices(app: string) {
  if (existsSync(root)) {
    privateDir(root);
    rmSync(join(root, app), { recursive: true, force: true });
  }
}

// Accept a deliberately narrow PEP 723 subset. The only installer inputs
// derived from a release are exact package pins, never uv flags or URLs.
export function pythonPins(source: string) {
  const lines = source.split(/\r?\n/);
  const start = lines.indexOf('# /// script');
  if (start === -1) {
    return [];
  }
  const end = lines.indexOf('# ///', start + 1);
  if (end < 0 || lines.indexOf('# /// script', start + 1) !== -1) {
    throw new Error('Invalid Python metadata.');
  }
  let deps: unknown;
  for (const line of lines.slice(start + 1, end)) {
    if (/^#\s*(?:requires-python\s*=\s*"[0-9.,<>=!~ ]+")?\s*$/.test(line)) {
      continue;
    }
    const match = /^#\s*dependencies\s*=\s*(\[.*\])\s*$/.exec(line);
    if (!match || deps !== undefined) {
      throw new Error('Use one JSON array of pinned dependencies.');
    }
    deps = JSON.parse(match[1]);
  }
  if (deps === undefined) {
    return [];
  }
  if (!Array.isArray(deps) || deps.length > 32) {
    throw new Error('Invalid Python pins.');
  }
  return deps.map((value: unknown) => {
    if (
      typeof value !== 'string' ||
      value.length > 160 ||
      !/^[a-z0-9][a-z0-9._-]*(?:\[[a-z0-9_-]+(?:,[a-z0-9_-]+)*\])?==[0-9][a-z0-9._+-]*$/i.test(value)
    ) {
      throw new Error('Use exact Python package pins (name==version).');
    }
    return value;
  });
}

async function preparePython(dir: string, source: string) {
  const deps = pythonPins(source);
  const env = {
    HOME: homedir(),
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    UV_NO_PROGRESS: '1',
  };
  const venv = join(dir, 'venv');
  const opts = { cwd: '/', env, timeout: 90_000, maxBuffer: 256 * 1024 };
  try {
    await run(
      'uv',
      ['venv', '--python', '3.12', '--managed-python', '--no-config', '--no-project', venv],
      opts,
    );
    if (deps.length) {
      await run(
        'uv',
        [
          'pip',
          'install',
          '--no-config',
          '--no-sources',
          '--only-binary',
          ':all:',
          '--link-mode',
          'copy',
          '--python',
          join(venv, 'bin/python'),
          '--',
          ...deps,
        ],
        opts,
      );
    }
  } catch {
    throw new Error('Cannot prepare managed Python 3.12 with uv. Check uv and pinned wheel availability.');
  }
}

function assertSandbox() {
  if (!['darwin', 'linux'].includes(process.platform) || !existsSync(sandbox)) {
    throw new Error('The required local service sandbox is unavailable.');
  }
}

// Materialize once at approval. Never run uv or an installer on boot,
// restart, health check or a request carrying an unapproved digest.
export async function prepareService(service: Service, authorize: boolean) {
  assertSandbox();
  permissions(service);
  const { dir, digest } = location(service);
  const marker = join(dir, 'approved');
  if (!existsSync(marker)) {
    if (!authorize) {
      throw new Error('Local service approval required for ' + service.name + ' (' + digest + ').');
    }
    privateDir(root);
    privateDir(dirname(dir));
    rmSync(dir, { recursive: true, force: true });
    privateDir(dir);
    try {
      const source = Buffer.from(service.spec.source, 'base64');
      writeFileSync(join(dir, basename(service.spec.entry)), source, { flag: 'wx', mode: 0o400 });
      if (service.spec.runtime === 'python') {
        await preparePython(dir, source.toString('utf8'));
      }
      writeFileSync(marker, digest, { flag: 'wx', mode: 0o400 });
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }
  verifiedEntry(service);
}

function verifiedEntry(service: Service) {
  const { dir, digest } = location(service);
  const entry = join(dir, basename(service.spec.entry));
  if (!existsSync(join(dir, 'approved'))) {
    throw new Error('Local service approval missing.');
  }
  privateDir(dir);
  if (
    !lstatSync(entry).isFile() ||
    readFileSync(join(dir, 'approved'), 'utf8') !== digest ||
    readFileSync(entry).toString('base64') !== service.spec.source
  ) {
    throw new Error('Local service integrity check failed.');
  }
  return realpathSync(entry);
}

type Grants = ReturnType<typeof permissions>;
function macProfile(dir: string, scratch: string, python: string, node: string, rules: Grants, port: number) {
  const profile = [
    '(version 1)(deny default)(import "system.sb")',
    '(allow file-read-metadata)(allow sysctl-read)',
    '(allow file-read* (subpath (param "CODE")))',
    '(allow file-read* file-write* (subpath (param "SCRATCH")))',
    '(allow signal (target self) (target children))',
  ];
  const params = ['-D', 'CODE=' + dir, '-D', 'SCRATCH=' + scratch];
  if (python) {
    params.push('-D', 'PY=' + python);
    profile.push(
      '(allow process-fork)',
      '(allow file-read* file-map-executable (subpath (param "PY")) (subpath (param "CODE")))',
      '(allow process-exec (subpath (param "PY")) (subpath (param "CODE")))',
    );
  }
  if (rules.node) {
    params.push('-D', 'NODE=' + node);
    profile.push('(allow file-read* file-map-executable process-exec (literal (param "NODE")))');
  }
  if (rules.state) {
    params.push('-D', 'STATE=' + rules.state);
    profile.push('(allow file-read* (subpath (param "STATE")))');
  }
  if (rules.gateway) {
    profile.push('(allow network-outbound (remote tcp "localhost:' + port + '"))');
  }
  if (rules.https) {
    profile.push(
      '(allow network-outbound (remote tcp "*:443") (literal "/private/var/run/mDNSResponder"))',
      '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.SystemConfiguration.DNSConfiguration") (global-name "com.apple.SystemConfiguration.configd"))',
    );
  }
  return ['-p', profile.join('\n'), ...params];
}

function linuxProfile(dir: string, scratch: string, python: string, node: string, rules: Grants) {
  const args = [
    '--unshare-all',
    '--die-with-parent',
    '--cap-drop',
    'ALL',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
  ];
  for (const path of [
    '/usr',
    '/lib',
    '/lib64',
    '/etc/ld.so.cache',
    dir,
    python,
    rules.node ? node : '',
    rules.state,
  ]) {
    if (path && existsSync(path) && !(path.startsWith('/usr/') && path !== '/usr')) {
      args.push('--ro-bind', path, path);
    }
  }
  args.push('--bind', scratch, scratch, '--chdir', scratch, '--');
  return args;
}

// Keep executable files in the read-only code tree, never in writable scratch.
// Recreate the venv layout around each named interpreter so it finds the
// approved packages and, on macOS, its executable-relative shared library.
function serviceExecutable(launcher: string, label: string, node: string, python: string, prefix: string) {
  if (!python) {
    const file = join(launcher, label);
    createExecutable(node, file);
    return file;
  }
  const venv = dirname(dirname(python));
  mkdirSync(join(launcher, 'bin'));
  mkdirSync(join(launcher, 'lib'));
  copyFileSync(join(venv, 'pyvenv.cfg'), join(launcher, 'pyvenv.cfg'));
  symlinkSync(join(venv, 'lib/python3.12'), join(launcher, 'lib/python3.12'));
  const library = 'lib/libpython3.12.dylib';
  if (mac && existsSync(join(prefix, library))) {
    symlinkSync(join(prefix, library), join(launcher, library));
  }
  const file = join(launcher, 'bin', label);
  createExecutable(realpathSync(python), file);
  return file;
}

export function spawnService(service: Service, port: number, test = false) {
  assertSandbox();
  const rules = permissions(service);
  const { spec, host } = service;
  const entry = verifiedEntry(service);
  const dir = dirname(entry);
  const node = realpathSync(process.execPath);
  const python = spec.runtime === 'python' ? join(dir, 'venv/bin/python') : '';
  const prefix = python ? dirname(dirname(realpathSync(python))) : '';
  if (rules.state) {
    const base = realpathSync(home);
    const leaf = join(base, service.app, 'state', basename(rules.state));
    const stateRoot = dirname(leaf);
    if (!existsSync(stateRoot) || realpathSync(stateRoot) !== stateRoot) {
      throw new Error('Missing or unsafe application state.');
    }
    if (!existsSync(leaf)) {
      mkdirSync(leaf, { mode: 0o700 });
    }
    if (realpathSync(leaf) !== leaf || !lstatSync(leaf).isDirectory()) {
      throw new Error('Missing or unsafe granted state directory.');
    }
    rules.state = leaf;
  }
  const scratch = mkdtempSync(join(realpathSync(root), 'run-'));
  let launcher: string | undefined;
  const clean = () => {
    if (launcher) {
      rmSync(launcher, { recursive: true, force: true });
    }
    rmSync(scratch, { recursive: true, force: true });
  };
  try {
    const label = (test ? 'mf-test-' : 'mf-') + appName(service.name) + '@' + appName(service.app);
    launcher = mkdtempSync(join(dir, '.process-'));
    const executable = serviceExecutable(launcher, label, node, python, prefix);
    const profile = mac
      ? macProfile(dir, scratch, prefix, python ? node : executable, rules, port)
      : linuxProfile(dir, scratch, prefix, node, rules);
    const argv = python ? [executable, '-I', '-B', entry] : [executable, '--no-addons', entry];
    // A new Node binary can spend seconds in macOS executable verification.
    // Signal interpreter startup on otherwise discarded stdout before loading
    // the entrypoint, so that time cannot satisfy the startup grace period.
    const waitForNode = mac && !python && !test;
    if (waitForNode) {
      argv.splice(1, 0, `--import=data:text/javascript,process.stdout.write('1')`);
    }
    for (const arg of spec.args ?? []) {
      argv.push(arg === '${MYFLARE_HOST}' ? host : arg === '${MYFLARE_PORT}' ? String(port) : arg);
    }
    if (test) {
      argv.push('--self-test');
    }
    const child = spawn(sandbox, [...profile, ...argv], {
      cwd: scratch,
      // macOS launchd reaps the job's process group if the gateway dies.
      // Linux uses a separate session plus bubblewrap's parent-death signal.
      detached: !mac,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        HOME: scratch,
        TMPDIR: scratch,
        PATH: rules.node ? dirname(node) : '/usr/bin',
        LANG: 'en_US.UTF-8',
        PYTHONSAFEPATH: '1',
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONNOUSERSITE: '1',
        MYFLARE_BUSY_FILE: join(scratch, '.myflare-busy'),
        MYFLARE_HOST: host,
        MYFLARE_PORT: String(port),
        ...(rules.state ? { MYFLARE_HOME: realpathSync(home) } : null),
      },
    });
    const ready = waitForNode
      ? new Promise<void>((resolve) => {
          child.stdout.once('data', () => resolve());
        })
      : Promise.resolve();
    return { child, scratch, clean, rules, ready };
  } catch (error) {
    clean();
    throw error;
  }
}
