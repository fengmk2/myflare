import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test } from 'vite-plus/test';
import { promisify } from 'node:util';
import { parseSkillOutput } from './skill-output.ts';
import { deploymentLimits } from '../skills/myflare-deploy/scripts/access.ts';
import { serviceDigest } from '../src/service-manifest.ts';

const exec = promisify(execFile);

test('the skill uses a single 32 MiB upload for legacy gateways and validates new limits', () => {
  const limit = 32 * 1024 * 1024;
  assert.deepEqual(deploymentLimits({}), { maxDeploymentBytes: limit, chunkBytes: limit });
  assert.deepEqual(deploymentLimits({ maxDeploymentBytes: 64 }), { maxDeploymentBytes: 64, chunkBytes: 64 });
  for (const chunkBytes of [0, -1, 1.1, '32', null]) {
    assert.throws(() => deploymentLimits({ maxDeploymentBytes: 100, chunkBytes }), /Invalid gateway/);
  }
});

test(
  'the skill signs in, sends a release once over HTTPS and checks the receipt',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'myflare-access-'));
    t.onTestFinished(() => rm(root, { recursive: true, force: true }));
    // Exercise the copied skill independently of the repository's module type.
    await writeFile(join(root, 'package.json'), '{"type":"commonjs"}');
    await cp('skills/myflare-deploy', join(root, 'myflare-deploy'), { recursive: true });
    const helper = join(root, 'myflare-deploy/scripts/myflare.ts');
    const cert = join(root, 'cert.pem');
    const key = join(root, 'key.pem');
    await writeFile(
      join(root, 'test.cnf'),
      `[req]
distinguished_name = dn
prompt = no
x509_extensions = extensions
[dn]
CN = localhost
[extensions]
subjectAltName = IP:127.0.0.1
basicConstraints = critical, CA:TRUE
`,
    );
    await exec('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-keyout',
      key,
      '-out',
      cert,
      '-config',
      join(root, 'test.cnf'),
    ]);

    const calls: Array<{
      path: string;
      method: string;
      token?: string;
      mode?: string;
      type?: string;
      body: Buffer;
      chunk?: { id: string; sha256: string; range: string };
    }> = [];
    const app = {
      name: 'counter',
      host: 'demo.example.com',
      url: 'https://demo.example.com',
      status: 'running',
    };
    let deployed = false;
    let scenario = 'ok';
    let lifecycle: { mode?: string; status?: string; idleTimeout?: number; canSleep?: boolean } = {};
    let capabilities: { localServicesEnabled?: boolean; serviceAutoApprove?: boolean } = {};
    const running = {
      name: 'relay',
      runtime: 'python',
      status: 'running',
      selfTest: true,
      startedAt: 1,
      pid: 42,
      restarts: 0,
    };
    let services: Array<typeof running & { sha256: string; source?: string; logs?: string }> | undefined;
    let limits: { maxDeploymentBytes?: number; chunkBytes?: number } = {};
    async function handle(req: IncomingMessage, res: ServerResponse) {
      const body = await buffer(req);
      function header(key: string) {
        const value = req.headers[key];
        assert.ok(value === undefined || typeof value === 'string');
        return value;
      }
      const id = header('x-myflare-upload');
      const range = header('x-myflare-range');
      const digest = header('x-myflare-sha256');
      let chunk;
      if (id || range || digest) {
        assert.ok(id && range && digest);
        chunk = { id, range, sha256: digest };
      }
      calls.push({
        method: req.method!,
        path: req.url!,
        body,
        token: header('cf-access-token'),
        ...(chunk && { chunk }),
        mode: header('x-myflare-deploy'),
        type: req.headers['content-type'],
      });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/apps') {
        assert.equal(header('myflare-status-version'), '2');
        if (scenario === 'expired') {
          return res.writeHead(403).end('never-print-this');
        }
        return res.end(
          JSON.stringify({
            ...limits,
            ...capabilities,
            deployEnabled: scenario !== 'disabled',
            apps: deployed ? [{ ...app, ...lifecycle, services }] : [],
          }),
        );
      }
      if (req.url === '/api/deploy') {
        if (scenario === 'redirect') {
          return res.writeHead(307, { Location: '/other' }).end('never-print-this');
        }
        if (scenario === 'disconnect') {
          return res.destroy();
        }
        let release = body;
        if (id) {
          const chunks = calls.filter((call) => call.chunk?.id === id);
          release = Buffer.concat(chunks.map((call) => call.body));
          const total = Number(range?.split('/')[1]);
          if (chunks.length === 2 && /^4\d\d$/.test(scenario)) {
            return res.writeHead(+scenario).end('never-print-this');
          }
          if (release.length < total) {
            return res.end(
              JSON.stringify({
                received: scenario === 'wrong offset' ? 0 : release.length,
                total: scenario === 'wrong total' ? 0 : total,
              }),
            );
          }
        }
        if (scenario === '422') {
          return res.writeHead(422).end('never-print-this');
        }
        deployed = true;
        const sha256 = scenario === 'mismatch' ? 'wrong' : createHash('sha256').update(release).digest('hex');
        return res.end(JSON.stringify({ ...app, sha256 }));
      }
      res.writeHead(404).end();
    }
    const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, (req, res) => {
      handle(req, res).catch((error: unknown) => {
        res.destroy(error instanceof Error ? error : undefined);
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const target = 'https://127.0.0.1:' + address.port;

    // Stand in for the official interactive client. No real account or Internet access is needed.
    const fake = join(root, 'cloudflared');
    await writeFile(
      fake,
      `#!/bin/sh
printf '%s\\n' "$*" >> "$CALL_LOG"
case "$*" in
  'access login --quiet ${target}'|'access token --app=${target}') echo fake.private.jwt ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 },
    );
    const env = {
      ...process.env,
      HOME: root,
      PATH: root + ':' + process.env.PATH,
      CALL_LOG: join(root, 'args'),
      MYFLARE_ADMIN: undefined,
      MYFLARE_SSH: undefined,
      MYFLARE_CLIENT_DIR: process.cwd(),
      NODE_EXTRA_CA_CERTS: cert,
      NODE_TLS_REJECT_UNAUTHORIZED: undefined,
      NODE_USE_ENV_PROXY: undefined,
    };
    async function run(...args: Array<string>) {
      const { stdout, stderr } = await exec(process.execPath, [helper, ...args], { env, timeout: 10_000 });
      assert.doesNotMatch(stdout + stderr, /fake\.private\.jwt|never-print-this/);
      return parseSkillOutput(stdout);
    }
    await assert.rejects(run('status'), /Set MYFLARE_ADMIN/);
    await assert.rejects(run('login'), /Set MYFLARE_ADMIN/);
    await mkdir(join(root, '.config/myflare'), { recursive: true });
    await writeFile(join(root, '.config/myflare/admin'), target);
    assert.deepEqual(await run('status'), { target, deployEnabled: true, apps: [] });
    await assert.rejects(run('status', '--admin', 'http://invalid.example'), /HTTPS/);
    await assert.rejects(run('status', '--admin', 'https://user@example.com'), /HTTPS/);
    await assert.rejects(run('status', '--admin', target, '--local'), /one destination/);
    await assert.rejects(run('deploy', 'examples/native', '--admin', target), /config.capnp/);
    assert.deepEqual(await run('login', '--admin', target), {
      target,
      authenticated: true,
      deployEnabled: true,
    });
    assert.deepEqual((await readFile(env.CALL_LOG, 'utf8')).trim().split('\n'), [
      'access token --app=' + target,
      'access login --quiet ' + target,
      'access token --app=' + target,
    ]);
    const file = join(root, 'counter.myflare');
    const plan = await run('pack', 'examples/counter', '--out', file, '--host', app.host);
    const release = await readFile(file);
    const { sha256 } = plan;
    assert.ok(typeof sha256 === 'string');
    const apply = (update = false) =>
      run(
        'apply',
        file,
        '--admin',
        target,
        '--name',
        app.name,
        '--sha256',
        sha256,
        ...(update ? ['--update'] : []),
      );
    const post = () => calls.filter((call) => call.method === 'POST');
    scenario = 'expired';
    await assert.rejects(apply(), /Access denied/);
    scenario = 'disabled';
    await assert.rejects(apply(), /disabled/);
    scenario = 'ok';
    limits = { maxDeploymentBytes: release.length - 1, chunkBytes: 1024 };
    await assert.rejects(apply(), new RegExp('deployment limit of ' + (release.length - 1) + ' bytes'));
    assert.equal(post().length, 0);
    limits = {};
    const receipt = await apply();
    assert.equal(receipt.sha256, plan.sha256);
    assert.equal(receipt.url, app.url);
    assert.deepEqual(post(), [
      {
        method: 'POST',
        path: '/api/deploy',
        token: 'fake.private.jwt',
        mode: 'create',
        type: 'application/json',
        body: release,
      },
    ]);
    assert.deepEqual(
      calls.slice(-3).map((c) => c.path),
      ['/api/apps', '/api/deploy', '/api/apps'],
    );
    await assert.rejects(apply(), /already exists/);
    assert.equal(post().length, 1);

    limits = { maxDeploymentBytes: release.length, chunkBytes: release.length };
    await apply(true);
    assert.deepEqual(post().slice(1), [{ ...post()[0], mode: 'update' }]);

    const size = Math.ceil(release.length / 3);
    limits.chunkBytes = size;
    deployed = false;
    assert.deepEqual(await run('status'), { target, deployEnabled: true, apps: [], ...limits });
    for (const mode of ['create', 'update']) {
      const before = post().length;
      assert.equal((await apply(mode === 'update')).sha256, plan.sha256);
      const chunks = post().slice(before);
      assert.equal(chunks.length, 3);
      const id = chunks[0].chunk!.id;
      assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.notEqual(id, post()[before - 1].chunk?.id);
      for (const [i, chunk] of chunks.entries()) {
        const start = i * size;
        const end = Math.min(start + size, release.length);
        assert.deepEqual(chunk, {
          method: 'POST',
          path: '/api/deploy',
          token: 'fake.private.jwt',
          mode,
          type: 'application/octet-stream',
          body: release.subarray(start, end),
          chunk: { id, sha256: plan.sha256, range: `bytes ${start}-${end - 1}/${release.length}` },
        });
      }
    }
    for (const [mode, message, count] of [
      ['wrong offset', /acknowledgement/, 1],
      ['wrong total', /acknowledgement/, 1],
      ['409', /conflict/, 2],
      ['413', /upload limit/, 2],
      ['422', /Activation failed/, 2],
      ['429', /busy/, 2],
      ['redirect', /Access denied/, 1],
      ['mismatch', /receipt/, 3],
    ] as const) {
      scenario = mode;
      const before = post().length;
      await assert.rejects(apply(true), (error: Error) => {
        assert.match(error.message, message);
        assert.doesNotMatch(error.message, /fake\.private\.jwt|never-print-this/);
        return true;
      });
      assert.equal(post().length, before + count);
    }
    limits = {};
    scenario = 'ok';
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
    app.url = 'https://demo.example.com';

    // Include a private script in the same release. The helper prints only digests and safe metadata.
    const folder = join(root, 'project');
    const spec = {
      runtime: 'python' as const,
      entry: 'services/relay.py',
      args: ['never-print-this'],
      selfTest: true,
    };
    const script = 'raise RuntimeError("never-print-this")';
    const source = Buffer.from(script).toString('base64');
    const scriptSha256 = createHash('sha256').update(script).digest('hex');
    const approvalSha256 = serviceDigest(app.name, 'relay', { ...spec, source });
    await mkdir(join(folder, 'services'), { recursive: true });
    await mkdir(join(folder, 'public'));
    await writeFile(join(folder, 'public/index.html'), 'ok');
    await writeFile(
      join(folder, 'wrangler.json'),
      JSON.stringify({
        name: app.name,
        compatibility_date: '2026-01-01',
        assets: { directory: 'public' },
      }),
    );
    const runtime = { mode: 'ondemand', idleTimeout: 10 };
    await writeFile(join(folder, 'myflare.json'), JSON.stringify({ runtime, services: { relay: spec } }));
    await writeFile(join(folder, spec.entry), script);
    const preview = await run('plan', folder);
    assert.deepEqual(preview.runtime, runtime);
    assert.deepEqual(preview.services, [
      { name: 'relay', runtime: 'python', entry: spec.entry, scriptSha256, approvalSha256 },
    ]);
    assert.ok(!JSON.stringify(preview).includes(source));
    const serviceFile = join(root, 'private.myflare');
    await run('pack', folder, '--out', serviceFile);
    assert.deepEqual(await run('inspect', serviceFile), preview);
    const invalid = join(root, 'invalid.myflare');
    await writeFile(
      invalid,
      (await readFile(serviceFile, 'utf8')).replace('"idleTimeout":10', '"idleTimeout":0'),
    );
    await assert.rejects(run('inspect', invalid), /runtime.idleTimeout/);

    const deployService = () => run('deploy', folder, '--update');
    const beforeServices = post().length;
    await assert.rejects(deployService(), /Local Services are unavailable/);
    capabilities = { localServicesEnabled: false, serviceAutoApprove: false };
    await assert.rejects(deployService(), /Local Services are unavailable/);
    assert.equal(post().length, beforeServices);
    capabilities.localServicesEnabled = true;
    scenario = '422';
    await assert.rejects(deployService(), (error: Error) => {
      assert.match(error.message, /Local Service policy/);
      assert.doesNotMatch(error.message, /never-print-this/);
      return true;
    });

    scenario = 'ok';
    capabilities.serviceAutoApprove = true;
    services = [{ ...running, sha256: approvalSha256, source, logs: 'never-print-this' }];
    const serviceReceipt = await deployService();
    assert.equal(serviceReceipt.sha256, preview.sha256);
    assert.deepEqual(serviceReceipt.services, [{ ...running, approvalSha256 }]);
    const status = await run('status', '--name', app.name);
    assert.equal(status.localServicesEnabled, true);
    assert.equal(status.serviceAutoApprove, true);
    assert.deepEqual(status.apps, [
      { name: app.name, host: app.host, state: 'running', services: serviceReceipt.services },
    ]);
    const afterServices = post().length;
    await assert.rejects(update(), /remove a Local Service/);
    assert.equal(post().length, afterServices);
    services = [{ ...running, sha256: scriptSha256 }];
    await assert.rejects(deployService(), /expected running version/);
    services = [{ ...running, sha256: approvalSha256, status: 'stopped' }];
    await assert.rejects(deployService(), /expected running version/);
    lifecycle = { ...runtime, status: 'sleeping', canSleep: true };
    services = [{ ...running, sha256: approvalSha256, status: 'sleeping' }];
    const sleeping = await deployService();
    assert.equal(sleeping.state, 'sleeping');
    assert.equal(sleeping.mode, runtime.mode);
    assert.equal(sleeping.idleTimeout, runtime.idleTimeout);
    assert.equal(sleeping.canSleep, true);
    services = [{ ...running, sha256: scriptSha256, status: 'sleeping' }];
    await assert.rejects(deployService(), /expected running version/);
    lifecycle = { mode: 'never-print-this' };
    await assert.rejects(run('status'), /Unexpected gateway runtime settings/);
    assert.ok(calls.every((call) => call.path !== '/other' && call.token === 'fake.private.jwt'));
  },
);

test('the skill refuses an old or stale bundler before it can omit myflare.json', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'myflare-legacy-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'myflare.json'), '{"services":{}}');
  await writeFile(
    join(root, 'dist/project.js'),
    'export function bundle() { throw new Error("bundler called"); }',
  );
  for (const version of ['0.8.2', '0.9.0']) {
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'myflare', type: 'module', version }));
    await assert.rejects(
      exec(process.execPath, ['skills/myflare-deploy/scripts/myflare.ts', 'plan', root], {
        env: { ...process.env, MYFLARE_CLIENT_DIR: root },
      }),
      /Local Services require Myflare 0.9.0/,
    );
  }
});
