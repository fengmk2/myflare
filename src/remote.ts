import { createHash } from 'node:crypto';
import { appName, hostname, type Bundle } from './project.ts';
import { validateBundle } from './runtime.ts';

export class DeploymentError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const settings = new Set([
  'name', 'main', 'compatibility_date', 'compatibility_flags', 'vars', 'no_bundle',
  'durable_objects', 'exports', 'migrations', 'kv_namespaces', 'r2_buckets', 'triggers',
  'queues', 'workflows', 'd1_databases', 'secrets_store_secrets', 'ratelimits', 'assets',
]);

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function checkFiles(files: unknown) {
  if (files === undefined) return;
  if (!record(files)) throw new Error();
  for (const [key, data] of Object.entries(files)) {
    if (typeof data !== 'string' || key.includes('\\') || key.includes('\0') ||
        key.split('/').some(part => !part || part === '.' || part === '..') ||
        data.length % 4 || Buffer.from(data, 'base64').toString('base64') !== data) throw new Error();
  }
}

// Accept only activatable, already bundled Wrangler releases. The private command
// protocol also supports native configs and host operations that have no HTTP equivalent.
export function parseRelease(body: Buffer) {
  try {
    const input: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    if (!record(input) || input.action !== 'deploy' ||
        Object.keys(input).some(k => !['action', 'name', 'host', 'bundle'].includes(k))) throw new Error();
    const name = appName(input.name);
    if (input.host !== undefined && typeof input.host !== 'string') throw new Error();
    const host = input.host === undefined ? undefined : hostname(input.host);
    const data = input.bundle;
    if (!record(data) || !record(data.config)) throw new Error();
    if (data.native) throw new DeploymentError(400, 'Native workerd configurations require local deployment.');
    if (Object.keys(data).some(k => !['source', 'config', 'assets', 'modules', 'migrations'].includes(k))) {
      throw new Error();
    }
    const config = data.config;
    if (config.name !== name || config.no_bundle !== true || typeof config.compatibility_date !== 'string' ||
        Object.keys(config).some(key => !settings.has(key))) throw new Error();
    if (config.main !== undefined && (typeof config.main !== 'string' ||
        !/^worker\/[^/\\\0]+\.[cm]?js$/.test(config.main))) throw new Error();
    if (config.assets !== undefined || data.assets !== undefined) {
      if (!record(config.assets) || config.assets.directory !== './public' || !record(data.assets)) throw new Error();
    }
    checkFiles(data.assets);
    checkFiles(data.modules);
    const bundle = data as unknown as Bundle;
    validateBundle(bundle);
    const sha256 = createHash('sha256').update(body).digest('hex');
    return { name, host, bundle, sha256 };
  } catch (error) {
    if (error instanceof DeploymentError) throw error;
    throw new DeploymentError(400, 'Invalid deployment package. Rebuild with the Myflare deployment skill.');
  }
}

export type Mode = 'create' | 'update';

// Call under the gateway's deployment queue, together with activation.
export function checkTarget(
  mode: Mode, requested: string | undefined, current: string | undefined,
) {
  if (mode === 'create' && current) throw new DeploymentError(409, 'This app already exists. Choose update to replace it.');
  if (mode === 'update' && !current) throw new DeploymentError(409, 'The app to update does not exist.');
  if (requested && current && requested !== current) {
    throw new DeploymentError(409, 'Remote updates must keep the current hostname.');
  }
}
