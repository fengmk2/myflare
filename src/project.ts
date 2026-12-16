import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { maxBinaryBytes } from './limits.ts';
import { collectMigrations } from './migrations.ts';
import { collectAssets, readWorkerBuild } from './build-output.ts';
import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';

export const home = resolve(process.env.MYFLARE_HOME || join(homedir(), '.local', 'share', 'myflare'));
export const control = join(home, 'control.sock');

export interface Bundle {
  config: Record<string, unknown>;
  source: string;
  native?: true;
  modules?: Record<string, string>;
  migrations?: ReturnType<typeof collectMigrations>;
  assets?: Record<string, string>;
}

export function appName(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(value)) {
    throw new Error('Use a name of 1–63 lowercase letters, digits, underscores or hyphens, starting with a letter or digit.');
  }
  return value;
}

export function hostname(value: string, option = '--host'): string {
  if (typeof value !== 'string' || value.length > 253 || !value.split('.').every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw new Error(`Invalid DNS hostname for ${option}: ${value}. Use an exact name such as demo.example.com.`);
  }
  return value.toLowerCase();
}

// Resolve the native executable even when the package manager leaves bin/workerd as a JS launcher.
export const workerd: string = createRequire(import.meta.url)('workerd').default;

function readConfig(file: string) {
  const errors: ParseError[] = [];
  const config = parse(readFileSync(file, 'utf8'), errors, { allowTrailingComma: true });
  if (errors.length) throw new Error(file + ': ' + printParseErrorCode(errors[0].error));
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid config: ' + file);
  return config;
}

function readWrangler(file: string) {
  const config = readConfig(file);
  if ((!config.main && !config.assets?.directory) || !config.compatibility_date) {
    throw new Error('Specify main or assets.directory and compatibility_date in ' + file);
  }
  // The gateway owns routing. Leave unsupported runtime settings for workerd to reject.
  for (const key of ['$schema', 'route', 'routes', 'workers_dev', 'account_id', 'preview_urls', 'observability']) {
    delete config[key];
  }
  let assets;
  if (config.assets) {
    assets = collectAssets(resolve(dirname(file), config.assets.directory));
    config.assets.directory = './public';
  }
  return { entry: config.main && resolve(dirname(file), config.main), config, assets };
}

// Add local declarations to a generated build without editing its output.
function extendConfig(config: Record<string, any>, additions: Record<string, any>, root = true) {
  for (const [key, value] of Object.entries(additions)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key) || root && ['assets', 'main', 'name'].includes(key)) {
      throw new Error('Cannot override ' + key + ' in myflare.jsonc');
    }
    if (Array.isArray(config[key]) && Array.isArray(value)) config[key].push(...value);
    else if (config[key] && typeof config[key] === 'object' && value && typeof value === 'object') {
      extendConfig(config[key], value, false);
    } else config[key] = value;
  }
}

function prebuilt(entry: string) {
  const root = dirname(entry);
  const files: Record<string, string> = Object.create(null);
  let size = 0;
  function walk(dir: string) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (item.name.startsWith('.') || item.name === 'node_modules') continue;
      const path = join(dir, item.name);
      if (item.isDirectory()) walk(path);
      else if (item.isFile() && path !== entry && /\.(?:[cm]?js|wasm|txt|html|sql|bin)$/.test(item.name)) {
        size += statSync(path).size;
        if (size > maxBinaryBytes) throw new Error('Prebuilt modules exceed the deployment limit');
        files[relative(root, path)] = readFileSync(path, 'base64');
      }
    }
  }
  walk(root);
  return files;
}

export async function bundle(folder: string, override?: string, useVoid = false): Promise<{name: string, bundle: Bundle}> {
  const file = ['wrangler.json', 'wrangler.jsonc'].map(name => join(folder, name)).find(f => existsSync(f));
  if (!useVoid && !file && existsSync(join(folder, 'config.capnp'))) {
    const name = appName(override ?? basename(resolve(folder)));
    // Resolve imports and embed modules at deploy time. Only the portable config goes in the registry.
    const { stdout } = await promisify(execFile)(workerd, ['compile', '--config-only', 'config.capnp'], {
      cwd: folder, encoding: 'buffer', maxBuffer: maxBinaryBytes,
    });
    return { name, bundle: { native: true, config: { name }, source: stdout.toString('base64') } };
  }
  const fromBuild = useVoid || !file;
  if (fromBuild && !existsSync(join(folder, '.cloudflare/output/v1'))) {
    throw new Error('Expected a Wrangler config, config.capnp or .cloudflare/output/v1. For Void, build first.');
  }
  const { entry, config, assets } = fromBuild ? await readWorkerBuild(folder) : readWrangler(file);
  const name = appName(override ?? config.name);
  const overlay = join(folder, 'myflare.jsonc');
  let wrapper: string | undefined;
  if (fromBuild && existsSync(overlay)) {
    const { entrypoint, ...additions } = readConfig(overlay);
    extendConfig(config, additions);
    if (entrypoint) wrapper = resolve(folder, entrypoint);
  }
  const migrations = collectMigrations(folder, config);
  const release: Bundle = {
    config: { ...config, name, no_bundle: true }, source: '', assets, migrations,
  };
  if (!entry) return { name, bundle: release };
  if (!fromBuild && config.no_bundle === true && /\.[cm]?js$/.test(entry)) {
    release.config.main = 'worker/' + basename(entry);
    release.source = readFileSync(entry, 'utf8');
    release.modules = prebuilt(entry);
    return { name, bundle: release };
  }

  const loaders = { '.ts': 'ts', '.mts': 'ts', '.tsx': 'tsx', '.jsx': 'jsx' } as const;
  const main = wrapper ?? entry;
  const extension = extname(main) as keyof typeof loaders;
  const result = await build({
    stdin: {
      contents: readFileSync(main, 'utf8'),
      sourcefile: basename(main),
      resolveDir: dirname(main),
      loader: loaders[extension] ?? 'js',
    },
    alias: wrapper ? { 'myflare:worker': entry } : undefined,
    platform: 'neutral',
    conditions: ['workerd', 'worker', 'browser'],
    mainFields: ['module', 'main'],
    target: 'es2024',
    format: 'esm',
    external: ['cloudflare:*', 'node:*'],
    bundle: true,
    write: false,
    logLevel: 'silent',
  });
  release.config.main = 'worker/index.js';
  release.source = result.outputFiles[0].text;
  return { name, bundle: release };
}
