import { buildAssets } from './scripts/assets.ts';
import cloudflare from '@cloudflare/oxlint-config/vite-plus';
import { defineConfig } from 'vite-plus';

import type { PackUserConfig } from 'vite-plus/pack';

export const pack: PackUserConfig = {
  entry: ['src/cli.ts', 'src/project.ts', 'src/server.ts'],
  format: 'esm',
  platform: 'node',
  target: 'node24',
  dts: false,
  fixedExtension: false,
  onSuccess: buildAssets,
};

export default defineConfig({
  root: 'website',
  fmt: {
    singleQuote: true,
    printWidth: 110,
    ignorePatterns: ['**/dist/**', 'examples/void/**', '**/package-lock.json', '**/fonts/**'],
  },
  lint: {
    extends: [cloudflare],
    env: cloudflare.env,
    ignorePatterns: [...cloudflare.ignorePatterns, '**/dist/**', 'examples/void/**'],
    overrides: [
      {
        files: ['src/{cli,server,runtime}.ts', 'skills/**/scripts/*.ts', 'examples/native/index.ts'],
        rules: { 'no-console': 'off' },
      },
    ],
  },
  pack,
  test: {
    root: import.meta.dirname,
    include: ['test/**/*.test.ts'],
    globalSetup: ['./scripts/prepare-tests.ts'],
    // Several suites run real workerd processes and independent gateways.
    fileParallelism: false,
    restoreMocks: true,
    testTimeout: 30_000,
  },
});
