import { build } from 'esbuild';
import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';

export const home = resolve(process.env.MYFLARE_HOME || join(homedir(), '.local', 'share', 'myflare'));
export const control = join(home, 'control.sock');

export interface Bundle {
  config: Record<string, unknown>;
  source: string;
}

export function appName(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(value)) {
    throw new Error('Use a name of 1–63 lowercase letters, digits, underscores or hyphens, starting with a letter or digit.');
  }
  return value;
}

export function hostname(value: string): string {
  if (!value || value.length > 253 || !value.split('.').every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw new Error('Pass --host with an exact DNS hostname, for example --host demo.localhost.');
  }
  return value.toLowerCase();
}

export async function bundle(folder: string, override?: string) {
  const file = ['wrangler.json', 'wrangler.jsonc'].map(name => join(folder, name)).find(f => existsSync(f));
  if (!file) throw new Error('Expected wrangler.json or wrangler.jsonc in ' + folder);
  const errors: ParseError[] = [];
  const config = parse(readFileSync(file, 'utf8'), errors, { allowTrailingComma: true });
  if (errors.length) throw new Error(file + ': ' + printParseErrorCode(errors[0].error));
  if (!config?.main || !config.compatibility_date) throw new Error('Specify main and compatibility_date in ' + file);
  const name = appName(override ?? config.name);
  // Routing belongs to the gateway. Leave other unsupported settings for workerd to reject.
  for (const key of ['$schema', 'route', 'routes', 'workers_dev', 'account_id', 'preview_urls', 'observability']) {
    delete config[key];
  }
  const entry = resolve(folder, config.main);
  const loaders = { '.ts': 'ts', '.mts': 'ts', '.tsx': 'tsx', '.jsx': 'jsx' } as const;
  const extension = extname(entry) as keyof typeof loaders;
  const result = await build({
    stdin: {
      contents: readFileSync(entry, 'utf8'),
      sourcefile: basename(entry),
      resolveDir: dirname(entry),
      loader: loaders[extension] ?? 'js',
    },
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
  return {
    name,
    bundle: {
      config: { ...config, name, main: 'index.js', no_bundle: true },
      source: result.outputFiles[0].text,
    },
  };
}
