import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { MiB } from './limits.ts';
import { isRecord } from './values.ts';

export interface RuntimeSettings {
  mode?: 'auto' | 'always' | 'ondemand';
  idleTimeout?: number;
}

interface Manifest {
  runtime?: RuntimeSettings;
  services?: Record<string, ServiceSpec>;
}

// Timeouts are whole seconds. Validate the same bounds for local projects,
// offline packages, remote deployments and restored releases.
export function validateRuntime(value: unknown): asserts value is RuntimeSettings | undefined {
  if (value === undefined) {
    return;
  }
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => key !== 'mode' && key !== 'idleTimeout') ||
    (value.mode !== undefined &&
      value.mode !== 'auto' &&
      value.mode !== 'always' &&
      value.mode !== 'ondemand')
  ) {
    throw new Error('Expected runtime settings with mode auto, always or ondemand and optional idleTimeout.');
  }
  const seconds = value.idleTimeout;
  if (
    seconds !== undefined &&
    (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 604_800)
  ) {
    throw new Error('Expected runtime.idleTimeout to be an integer from 1 to 604800 seconds.');
  }
}

export interface ServiceSpec {
  runtime: 'node' | 'python';
  python?: '3.12';
  entry: string;
  args?: Array<string>;
  restart?: 'always' | 'on-failure' | 'never';
  healthCheck?: {
    path: string;
    expect: Record<string, string | number | boolean>;
  };
  selfTest?: boolean;
  // The approval covers the script bytes, including inline Python dependencies.
  source: string;
}

const keys = new Set(['runtime', 'python', 'entry', 'args', 'restart', 'healthCheck', 'selfTest']);
const reserved = new Set(['__proto__', 'constructor', 'prototype']);
const printable = (value: unknown): value is string =>
  typeof value === 'string' && !/[\p{Cc}\p{Cs}]/u.test(value);

function validArgument(value: unknown) {
  return (
    printable(value) &&
    Buffer.byteLength(value) <= 1024 &&
    (!value.includes('$') || value === '${MYFLARE_HOST}' || value === '${MYFLARE_PORT}')
  );
}

function validHealthCheck(check: unknown) {
  if (
    !isRecord(check) ||
    Object.keys(check).some((key) => key !== 'path' && key !== 'expect') ||
    typeof check.path !== 'string' ||
    check.path.length > 256 ||
    !/^\/[A-Za-z0-9/_.-]*$/.test(check.path) ||
    check.path.includes('//') ||
    check.path.split('/').some((part) => part === '.' || part === '..') ||
    !isRecord(check.expect)
  ) {
    return false;
  }
  const fields = Object.entries(check.expect);
  return (
    fields.length > 0 &&
    fields.length <= 16 &&
    fields.every(
      ([name, value]) =>
        /^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(name) &&
        !reserved.has(name) &&
        (typeof value === 'boolean' ||
          Number.isFinite(value) ||
          (printable(value) && Buffer.byteLength(value) <= 256)),
    )
  );
}

function validateDeclaration(spec: unknown): asserts spec is Omit<ServiceSpec, 'source'> {
  if (
    !isRecord(spec) ||
    Object.keys(spec).some((key) => !keys.has(key)) ||
    typeof spec.entry !== 'string' ||
    !/^services\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}\.(?:py|[cm]?js)$/.test(spec.entry) ||
    (spec.runtime !== 'python' && spec.runtime !== 'node') ||
    (spec.runtime === 'python') !== spec.entry.endsWith('.py') ||
    (spec.python !== undefined && (spec.runtime !== 'python' || spec.python !== '3.12')) ||
    (spec.args !== undefined &&
      (!Array.isArray(spec.args) || spec.args.length > 32 || !spec.args.every(validArgument))) ||
    (spec.restart !== undefined &&
      spec.restart !== 'always' &&
      spec.restart !== 'never' &&
      spec.restart !== 'on-failure') ||
    (spec.selfTest !== undefined && typeof spec.selfTest !== 'boolean') ||
    (spec.healthCheck !== undefined && !validHealthCheck(spec.healthCheck))
  ) {
    throw new Error('Invalid local service declaration. Specify a Node.js or Python script under services/.');
  }
}

function serviceEntries(services: unknown) {
  if (!isRecord(services)) {
    throw new Error('Expected a local services object.');
  }
  const entries = Object.entries(services);
  if (!entries.length || entries.length > 8) {
    throw new Error('Declare between 1 and 8 local services.');
  }
  for (const [name] of entries) {
    if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name) || reserved.has(name)) {
      throw new Error('Invalid local service name.');
    }
  }
  return entries;
}

function checkScript(bytes: Buffer) {
  if (!bytes.length || bytes.length > MiB || !isUtf8(bytes) || bytes.includes(0)) {
    throw new Error('Local service scripts must be non-empty UTF-8 files up to 1 MiB.');
  }
}

// Validate the wire format on the host as well as in the CLI. Never load the
// entry path from the host file system when accepting an uploaded release.
export function validateServices(
  services: unknown,
  assets?: unknown,
): asserts services is Record<string, ServiceSpec> | undefined {
  if (services === undefined) {
    return;
  }
  const scripts = new Set<string>();
  for (const [, spec] of serviceEntries(services)) {
    if (!isRecord(spec)) {
      throw new Error('Invalid local service.');
    }
    const { source, ...declaration } = spec;
    validateDeclaration(declaration);
    if (typeof source !== 'string' || source.length > Math.ceil(MiB / 3) * 4) {
      throw new Error('Missing or oversized local service source.');
    }
    const bytes = Buffer.from(source, 'base64');
    checkScript(bytes);
    if (bytes.toString('base64') !== source) {
      throw new Error('Invalid local service source encoding.');
    }
    scripts.add(source);
  }
  if (
    isRecord(assets) &&
    Object.values(assets).some((value) => typeof value === 'string' && scripts.has(value))
  ) {
    throw new Error('Keep local service scripts outside the public assets directory.');
  }
}

export function collectManifest(folder: string): Manifest {
  const file = join(folder, 'myflare.json');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) {
    return {};
  }
  if (!stat.isFile() || stat.size > 64 * 1024) {
    throw new Error('Expected a regular myflare.json file up to 64 KiB.');
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // JSON.parse errors can contain excerpts of arguments from the manifest.
    throw new Error('Cannot read myflare.json. Expected valid JSON.');
  }
  if (
    !isRecord(manifest) ||
    !Object.keys(manifest).length ||
    Object.keys(manifest).some((key) => key !== 'services' && key !== 'runtime')
  ) {
    throw new Error('Expected services or runtime in myflare.json.');
  }
  const { runtime } = manifest;
  validateRuntime(runtime);
  if (manifest.services === undefined) {
    return { runtime };
  }
  const root = realpathSync(folder);
  const services = new Map<string, ServiceSpec>();
  for (const [name, declaration] of serviceEntries(manifest.services)) {
    validateDeclaration(declaration);
    const path = join(root, declaration.entry);
    const info = lstatSync(path);
    if (!info.isFile() || info.size > MiB || realpathSync(path) !== path) {
      throw new Error(
        'Expected a regular local service file under services/ up to 1 MiB. Symlinks are unsupported.',
      );
    }
    const bytes = readFileSync(path);
    checkScript(bytes);
    services.set(name, { ...declaration, source: bytes.toString('base64') });
  }
  return { runtime, services: Object.fromEntries(services) };
}

export function collectServices(folder: string): Record<string, ServiceSpec> | undefined {
  return collectManifest(folder).services;
}

// Fixed field order and explicit defaults make approvals stable when another
// machine reformats the manifest or deploys an unrelated Worker update.
export function serviceDigest(app: string, name: string, spec: ServiceSpec) {
  const health = spec.healthCheck;
  const identity = [
    'myflare-service-v1',
    app,
    name,
    spec.runtime,
    spec.python ?? (spec.runtime === 'python' ? '3.12' : null),
    spec.entry,
    spec.args ?? [],
    spec.restart ?? 'always',
    spec.selfTest ?? false,
    health?.path ?? null,
    health
      ? Object.keys(health.expect)
          .sort()
          .map((key) => [key, health.expect[key]])
      : [],
    spec.source,
  ];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}
