import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const helper = 'skills/myflare-deploy/scripts/myflare.mjs';

test('the skill signs in, sends a release once over HTTPS and checks the receipt', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'myflare-access-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cert = join(root, 'cert.pem');
  const key = join(root, 'key.pem');
  await writeFile(join(root, 'test.cnf'), `[req]
distinguished_name = dn
prompt = no
x509_extensions = extensions
[dn]
CN = localhost
[extensions]
subjectAltName = IP:127.0.0.1
basicConstraints = critical, CA:TRUE
`);
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', key, '-out', cert, '-config', join(root, 'test.cnf')]);

  const calls: { path: string, method: string, token?: string, mode?: string, type?: string, body: string }[] = [];
  const app = { name: 'counter', host: 'demo.example.com', url: 'https://demo.example.com', status: 'running' };
  let deployed = false;
  let scenario = 'ok';
  const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, async (req, res) => {
    const body = await text(req);
    calls.push({ method: req.method!, path: req.url!, body, token: req.headers['cf-access-token'] as string,
      mode: req.headers['x-myflare-deploy'] as string, type: req.headers['content-type'] });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/apps') {
      if (scenario === 'expired') return res.writeHead(403).end('never-print-this');
      return res.end(JSON.stringify({ deployEnabled: scenario !== 'disabled', apps: deployed ? [app] : [] }));
    }
    if (req.url === '/api/deploy') {
      if (scenario === 'redirect') return res.writeHead(307, { Location: '/other' }).end('never-print-this');
      if (scenario === 'disconnect') return res.destroy();
      deployed = true;
      const sha256 = scenario === 'mismatch' ? 'wrong' : createHash('sha256').update(body).digest('hex');
      return res.end(JSON.stringify({ ...app, sha256 }));
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const target = 'https://127.0.0.1:' + address.port;

  // Stand in for the official interactive client. No real account or Internet access is needed.
  const fake = join(root, 'cloudflared');
  await writeFile(fake, `#!/bin/sh
printf '%s\\n' "$*" >> "$CALL_LOG"
case "$*" in
  'access login --quiet ${target}'|'access token --app=${target}') echo fake.private.jwt ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const env = { ...process.env, HOME: root, PATH: root + ':' + process.env.PATH, CALL_LOG: join(root, 'args'),
    MYFLARE_ADMIN: undefined, MYFLARE_SSH: undefined, MYFLARE_CLIENT_DIR: process.cwd(),
    NODE_EXTRA_CA_CERTS: cert, NODE_TLS_REJECT_UNAUTHORIZED: undefined, NODE_USE_ENV_PROXY: undefined };
  async function run(...args: string[]) {
    const { stdout, stderr } = await exec(process.execPath, [helper, ...args], { env, timeout: 10_000 });
    assert.doesNotMatch(stdout + stderr, /fake\.private\.jwt/);
    return JSON.parse(stdout);
  }
  await assert.rejects(run('status'), /Set MYFLARE_ADMIN/);
  await assert.rejects(run('login'), /Set MYFLARE_ADMIN/);
  await mkdir(join(root, '.config/myflare'), { recursive: true });
  await writeFile(join(root, '.config/myflare/admin'), target);
  assert.deepEqual((await run('status')).apps, []);
  await assert.rejects(run('status', '--admin', 'http://invalid.example'), /HTTPS/);
  await assert.rejects(run('status', '--admin', 'https://user@example.com'), /HTTPS/);
  await assert.rejects(run('status', '--admin', target, '--local'), /one destination/);
  await assert.rejects(run('deploy', 'examples/native', '--admin', target), /config.capnp/);
  assert.deepEqual(await run('login', '--admin', target), { target, authenticated: true, deployEnabled: true });
  assert.deepEqual((await readFile(env.CALL_LOG, 'utf8')).trim().split('\n'), [
    'access token --app=' + target, 'access login --quiet ' + target, 'access token --app=' + target,
  ]);
  const file = join(root, 'counter.myflare');
  const plan = await run('pack', 'examples/counter', '--out', file, '--host', app.host);
  const release = await readFile(file, 'utf8');
  const apply = () => run('apply', file, '--admin', target, '--name', app.name, '--sha256', plan.sha256);
  const post = () => calls.filter(call => call.method === 'POST');
  scenario = 'expired';
  await assert.rejects(apply(), /Access denied/);
  scenario = 'disabled';
  await assert.rejects(apply(), /disabled/);
  assert.equal(post().length, 0);
  scenario = 'ok';
  const receipt = await apply();
  assert.equal(receipt.sha256, plan.sha256);
  assert.equal(receipt.url, app.url);
  assert.deepEqual(post(), [{ method: 'POST', path: '/api/deploy', token: 'fake.private.jwt',
    mode: 'create', type: 'application/json', body: release }]);
  assert.deepEqual(calls.slice(-3).map(c => c.path), ['/api/apps', '/api/deploy', '/api/apps']);
  await assert.rejects(apply(), /already exists/);
  assert.equal(post().length, 1);
  const update = () => run('deploy', 'examples/counter', '--update', '--admin', target);
  await update();
  assert.equal(post().at(-1)?.mode, 'update');
  for (const mode of ['redirect', 'disconnect', 'mismatch']) {
    scenario = mode;
    const before = post().length;
    await assert.rejects(update(), (error: Error) => {
      assert.match(error.message, /Check status/);
      assert.doesNotMatch(error.message, /fake\.private\.jwt|never-print-this/);
      return true;
    });
    assert.equal(post().length, before + 1);
  }
  scenario = 'ok';
  app.host = 'demo.localhost';
  app.url = 'http://demo.localhost:8787';
  assert.equal((await update()).url, app.url);
  app.host = 'demo.example.com';
  app.url = 'http://demo.example.com';
  await assert.rejects(update(), /Unexpected gateway app URL/);
  assert.ok(calls.every(call => call.path !== '/other' && call.token === 'fake.private.jwt'));
});
