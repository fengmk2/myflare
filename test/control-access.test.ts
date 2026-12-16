import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'vite-plus/test';
import { promisify } from 'node:util';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

test(
  'a protected gateway requires the same Access owner for local mutations',
  { timeout: 30_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'myflare-owner-'));
    const env = { HOME: root, PATH: root + ':' + process.env.PATH, MYFLARE_HOME: join(root, 'home') };
    const settings = {
      ...env,
      MYFLARE_DOMAIN: 'example.test',
      MYFLARE_ACCESS_HOST: 'admin.example.com',
      MYFLARE_ACCESS_TEAM: 'test.cloudflareaccess.com',
      MYFLARE_ACCESS_EMAIL: 'owner@example.com',
      MYFLARE_ACCESS_AUD: 'a'.repeat(64),
      MYFLARE_REMOTE_DEPLOY: '1',
    };
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const key = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256', use: 'sig' };
    const issuer = 'https://' + settings.MYFLARE_ACCESS_TEAM;
    const token = (email: string) =>
      new SignJWT({ email, type: 'app' })
        .setProtectedHeader({ alg: 'RS256', kid: key.kid })
        .setSubject('test-user')
        .setIssuer(issuer)
        .setAudience(settings.MYFLARE_ACCESS_AUD)
        .setNotBefore('0s')
        .setExpirationTime('5m')
        .sign(privateKey);
    const owner = await token(settings.MYFLARE_ACCESS_EMAIL);
    let child: ReturnType<typeof spawn>;
    async function start(serverEnv: NodeJS.ProcessEnv) {
      child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `
      import { serve } from './dist/server.js';
      await serve(0, 0, async url => {
        if (url !== '${issuer}/cdn-cgi/access/certs') throw new Error('Unexpected key source');
        return Response.json({ keys: [${JSON.stringify(key)}] });
      });
      process.send('ready');
      process.disconnect();
    `,
        ],
        { env: serverEnv, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
      );
      await once(child, 'message', { signal: AbortSignal.timeout(10_000) });
    }
    async function stop() {
      if (!child || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      const exit = once(child, 'exit');
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 5000);
      try {
        await exit;
      } finally {
        clearTimeout(force);
      }
    }
    t.onTestFinished(async () => {
      await stop();
      await rm(root, { recursive: true, force: true });
    });
    await start(settings);

    async function denied(command: object, assertion?: string | Array<string>) {
      const req = request({
        socketPath: join(env.MYFLARE_HOME, 'control.sock'),
        method: 'POST',
        agent: false,
        headers: assertion ? { 'CF-Access-Jwt-Assertion': assertion } : {},
      });
      const response = once(req, 'response');
      req.end(JSON.stringify(command));
      const [res] = await response;
      assert.equal(res.statusCode, 403);
      assert.match(await text(res), /Cloudflare Access/);
    }

    await writeFile(
      join(root, 'cloudflared'),
      `#!/bin/sh
[ "$*" = "access token --app=https://admin.example.com" ] || exit 1
printf '%s\\n' "$TEST_ASSERTION"
`,
      { mode: 0o700 },
    );
    const cli = (...args: Array<string>) =>
      promisify(execFile)(process.execPath, ['dist/cli.js', ...args], {
        env: { ...env, TEST_ASSERTION: owner },
        timeout: 10_000,
      });
    const access = ['--access', 'https://admin.example.com'];
    const deploy = ['deploy', 'examples/counter'];
    await assert.rejects(cli(...deploy), /Cloudflare Access/);
    await denied({
      action: 'deploy',
      name: 'native',
      bundle: { native: true, source: 'AA==', config: { name: 'native' } },
    });
    assert.equal((await cli('list')).stdout.trim(), 'No apps deployed.');
    const result = await cli(...deploy, ...access);
    assert.ok(result.stdout.includes('https://counter.example.test'));
    assert.ok(!(result.stdout + result.stderr).includes(owner));
    const route = ['route', 'counter', '--host', 'new.example.test', '--keep-old-host'];
    await assert.rejects(cli(...route), /Cloudflare Access/);
    await denied(
      { action: 'route', name: 'counter', host: 'new.example.test' },
      await token('viewer@example.com'),
    );
    await assert.rejects(
      cli('route', 'counter', '--host', settings.MYFLARE_ACCESS_HOST, ...access),
      /reserved/,
    );
    for (const action of ['deploy', 'delete', 'rollback', 'restart']) {
      await denied({ action, name: 'counter' });
    }
    for (const assertion of ['invalid', await token('viewer@example.com'), [owner, owner]]) {
      await denied({ action: 'delete', name: 'counter' }, assertion);
    }
    assert.match((await cli('list')).stdout, /counter\tcounter\.example\.test\trunning/);
    await cli('logs', 'counter');
    assert.ok(Number(new URL((await cli('dashboard', '--no-open')).stdout.trim()).port) > 0);
    await cli('restart', 'counter', ...access);
    await cli(...route, ...access);
    assert.match((await cli('list')).stdout, /counter\tnew\.example\.test\trunning/);

    // Dropping the environment on restart must not turn an existing registry into an open writer.
    await stop();
    await start(env);
    await denied({ action: 'delete', name: 'counter' });
    await denied({ action: 'route', name: 'counter', host: 'another.example.test' });
    assert.match((await cli('list')).stdout, /counter\tnew\.example\.test\trunning/);
    await stop();
    await start(settings);
    await cli('delete', 'counter', ...access);
    assert.equal((await cli('list')).stdout.trim(), 'No apps deployed.');
  },
);
