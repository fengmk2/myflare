import assert from 'node:assert/strict';
import { test } from 'vite-plus/test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { JWTPayload } from 'jose';
import { accessConfig } from '../src/access.ts';

const env = {
  MYFLARE_ACCESS_HOST: 'Dashboard.Example.com',
  MYFLARE_ACCESS_TEAM: 'my-team.cloudflareaccess.com',
  MYFLARE_ACCESS_AUD: 'a'.repeat(64),
};
const issuer = 'https://' + env.MYFLARE_ACCESS_TEAM;

test('Access is optional but incomplete or malformed settings fail at startup', () => {
  assert.equal(accessConfig({}), undefined);
  assert.throws(() => accessConfig({ MYFLARE_ACCESS_EMAIL: 'user@example.com' }));
  for (const key of Object.keys(env)) {
    assert.throws(() => accessConfig({ ...env, [key]: undefined }));
  }
  for (const host of [
    '*.example.com',
    'https://example.com',
    'localhost',
    'app.localhost',
    '127.0.0.1',
    'app.test:80',
  ]) {
    assert.throws(() => accessConfig({ ...env, MYFLARE_ACCESS_HOST: host }), /MYFLARE_ACCESS_HOST/);
  }
  for (const team of [
    'my.team.cloudflareaccess.com',
    'team.cloudflareaccess.com.evil.test',
    'team.example.com',
    'https://my-team.cloudflareaccess.com',
  ]) {
    assert.throws(() => accessConfig({ ...env, MYFLARE_ACCESS_TEAM: team }), /MYFLARE_ACCESS_TEAM/);
  }
  assert.throws(() => accessConfig({ ...env, MYFLARE_ACCESS_AUD: 'z'.repeat(64) }), /MYFLARE_ACCESS_AUD/);
  for (const email of [
    '',
    '*@example.com',
    'someone',
    'one@example.com,two@example.com',
    'one@-bad.com',
    'a@b.com@c.com',
  ]) {
    assert.throws(() => accessConfig({ ...env, MYFLARE_ACCESS_EMAIL: email }), /MYFLARE_ACCESS_EMAIL/);
  }
});

test('verify a signed Access application identity against a pinned team and application', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const key = { ...(await exportJWK(publicKey)), kid: 'current', alg: 'RS256', use: 'sig' };
  const urls: Array<string> = [];
  async function fetchKeys(url: string) {
    urls.push(url);
    return Response.json({ keys: [key] });
  }

  const now = Math.floor(Date.now() / 1000);
  const email = 'person+demo@example.com';
  const claims = {
    iss: issuer,
    aud: [env.MYFLARE_ACCESS_AUD],
    sub: 'user-id',
    type: 'app',
    email,
    iat: now,
    nbf: now - 1,
    exp: now + 300,
  };
  function sign(overrides: JWTPayload = {}, signingKey = privateKey) {
    return new SignJWT({ ...claims, ...overrides })
      .setProtectedHeader({ alg: 'RS256', kid: key.kid })
      .sign(signingKey);
  }

  const access = accessConfig(env, fetchKeys)!;
  assert.equal(access.host, 'dashboard.example.com');
  const token = await sign();
  assert.equal(await access.verify(token), email);
  assert.equal(await access.verify(await sign({ email: 'other@example.com' })), 'other@example.com');
  for (const overrides of [
    { iss: 'https://other.cloudflareaccess.com' },
    { aud: ['b'.repeat(64)] },
    { exp: now - 1 },
    { nbf: now + 60 },
    { exp: undefined },
    { nbf: undefined },
    { sub: '' },
    { sub: undefined },
    { email: undefined },
    { email: 'invalid' },
    { type: 'org' },
    { type: undefined },
  ]) {
    assert.equal(await access.verify(await sign(overrides)), null, JSON.stringify(overrides));
  }
  const forged = await sign({}, (await generateKeyPair('RS256')).privateKey);
  assert.equal(await access.verify(forged), null);
  const wrongAlgorithm = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', kid: key.kid })
    .sign(new Uint8Array(32));
  assert.equal(await access.verify(wrongAlgorithm), null);
  assert.equal(await access.verify(email), null);
  assert.equal(await access.verify(''), null);
  assert.deepEqual(urls, [issuer + '/cdn-cgi/access/certs']);

  const restricted = accessConfig({ ...env, MYFLARE_ACCESS_EMAIL: email }, fetchKeys)!;
  assert.equal(await restricted.verify(token), email);
  assert.equal(await restricted.verify(await sign({ email: 'other@example.com' })), null);
  const unavailable = accessConfig(env, async () => new Response(null, { status: 503 }))!;
  assert.equal(await unavailable.verify(token), null);
});

test('publishing requires an explicit switch and a pinned Access identity', () => {
  const pinned = { ...env, MYFLARE_ACCESS_EMAIL: 'owner@example.org' };
  assert.equal(accessConfig(pinned)?.deployEmail, undefined);
  assert.equal(accessConfig({ ...pinned, MYFLARE_REMOTE_DEPLOY: '0' })?.deployEmail, undefined);
  assert.equal(accessConfig({ ...pinned, MYFLARE_REMOTE_DEPLOY: '1' })?.deployEmail, 'owner@example.org');
  assert.throws(() => accessConfig({ ...env, MYFLARE_REMOTE_DEPLOY: '1' }), /MYFLARE_ACCESS_EMAIL/);
  assert.throws(() => accessConfig({ MYFLARE_REMOTE_DEPLOY: '1' }), /MYFLARE_ACCESS_EMAIL/);
  assert.throws(() => accessConfig({ ...pinned, MYFLARE_REMOTE_DEPLOY: 'yes' }), /MYFLARE_REMOTE_DEPLOY/);
});
