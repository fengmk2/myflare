// Use a pinned bundler, independent of any global CLI installation.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord } from './access.ts';

const revision = 'c49933568234d00720f52e4d6d5bd3378a60f864';
const checkout = resolve(
  process.env.MYFLARE_CLIENT_DIR ||
    join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'myflare-deploy', revision),
);

function verify(dir: string) {
  const meta: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  if (
    !isRecord(meta) ||
    meta.name !== 'myflare' ||
    typeof meta.version !== 'string' ||
    !['0.7.0', '0.8.0', '0.8.1'].includes(meta.version) ||
    !existsSync(join(dir, 'dist/project.js'))
  ) {
    throw new Error('Expected a built Myflare 0.7.0, 0.8.0 or 0.8.1 client in ' + dir);
  }
  return meta.version;
}

export function setup() {
  if (!existsSync(checkout) && !process.env.MYFLARE_CLIENT_DIR) {
    mkdirSync(dirname(checkout), { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(dirname(checkout), 'install-'));
    const run = (bin: string, ...args: Array<string>) =>
      execFileSync(bin, args, {
        cwd: dir,
        stdio: ['ignore', 'inherit', 'inherit'],
        timeout: 240_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
    try {
      run('git', 'init', '--quiet');
      run('git', 'fetch', '--quiet', '--depth=1', 'https://github.com/fengmk2/myflare.git', revision);
      run('git', 'checkout', '--quiet', '--detach', revision);
      run('npm', 'ci', '--include=dev', '--no-audit', '--no-fund');
      verify(dir);
      renameSync(dir, checkout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { client: 'myflare@' + verify(checkout), path: checkout };
}

interface Bundler {
  bundle(folder: string, name?: string, useVoid?: boolean): Promise<{ name: string; bundle: unknown }>;
}

function isBundler(value: unknown): value is Bundler {
  return (
    typeof value === 'object' && value !== null && 'bundle' in value && typeof value.bundle === 'function'
  );
}

export async function client(): Promise<Bundler> {
  if (!existsSync(checkout)) {
    throw new Error('Run the skill helper with setup first.');
  }
  verify(checkout);
  const mod: unknown = await import(pathToFileURL(join(checkout, 'dist/project.js')).href);
  if (!isBundler(mod)) {
    throw new Error('Missing Myflare bundler.');
  }
  return mod;
}
