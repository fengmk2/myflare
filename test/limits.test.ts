import assert from 'node:assert/strict';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vite-plus/test';
import { collectAssets } from '../src/build-output.ts';
import { deploymentLimits, maxBinaryBytes, maxPackageBytes, MiB } from '../src/limits.ts';
import { bundle } from '../src/project.ts';

test('limits use encoded MiB, cap the chunk size and reject invalid configuration', () => {
  assert.deepEqual(deploymentLimits(), { maxDeploymentBytes: 256 * MiB, chunkBytes: 16 * MiB });
  assert.equal(maxBinaryBytes, 192 * MiB);
  assert.deepEqual(deploymentLimits('8'), { maxDeploymentBytes: 8 * MiB, chunkBytes: 8 * MiB });
  assert.equal(deploymentLimits('200').maxDeploymentBytes, 200 * MiB);
  for (const value of ['0', '-1', '257', '2.5', '', '1e2', '16MB']) {
    assert.throws(() => deploymentLimits(value), /MYFLARE_MAX_DEPLOY_MIB/);
  }
});

test('asset packaging crosses the former 32 MiB limit and rejects oversized files before reading', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'myflare-size-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'asset.bin');
  await writeFile(path, '');
  await truncate(path, 25 * MiB);
  const asset = collectAssets(dir)['asset.bin'];
  assert.equal(asset.length, Math.ceil((25 * MiB) / 3) * 4);
  assert.ok(asset.length > 32 * MiB && asset.length < maxPackageBytes);
  await truncate(path, maxBinaryBytes + 1);
  assert.throws(() => collectAssets(dir), /Static files exceed/);
  await writeFile(
    join(dir, 'wrangler.json'),
    JSON.stringify({
      name: 'prebuilt',
      main: 'index.js',
      no_bundle: true,
      compatibility_date: '2026-01-01',
    }),
  );
  await writeFile(join(dir, 'index.js'), 'export default {}');
  await assert.rejects(bundle(dir), /Prebuilt modules exceed/);
});
