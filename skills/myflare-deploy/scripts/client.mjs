// Use the bundler that produced Myflare 0.5.0 releases, even with an older global CLI.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const revision = 'd55922932461066b6bebecb0f9e8affa27edb0d6';
const checkout = resolve(process.env.MYFLARE_CLIENT_DIR ||
  join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'myflare-deploy', revision));

function verify(dir) {
  const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  if (meta.name !== 'myflare' || !['0.5.0', '0.6.0'].includes(meta.version) || !existsSync(join(dir, 'dist/project.js'))) {
    throw new Error('Expected a built Myflare 0.5.0 or 0.6.0 client in ' + dir);
  }
  return meta.version;
}

export function setup() {
  if (!existsSync(checkout) && !process.env.MYFLARE_CLIENT_DIR) {
    mkdirSync(dirname(checkout), { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(dirname(checkout), 'install-'));
    const run = (bin, ...args) => execFileSync(bin, args, {
      cwd: dir, stdio: ['ignore', 'inherit', 'inherit'], timeout: 240_000,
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

export async function client() {
  if (!existsSync(checkout)) throw new Error('Run the skill helper with setup first.');
  verify(checkout);
  return import(pathToFileURL(join(checkout, 'dist/project.js')).href);
}
