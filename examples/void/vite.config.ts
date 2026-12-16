import cloudflare from '@cloudflare/oxlint-config/vite-plus';
import { defineConfig, lazyPlugins } from 'vite-plus';
import { voidPlugin } from 'void';
import { nativeOrigin } from './companion';

export default defineConfig({
  fmt: { singleQuote: true, printWidth: 110, ignorePatterns: ['void.lock.json'] },
  lint: {
    extends: [cloudflare],
    env: cloudflare.env,
    ignorePatterns: cloudflare.ignorePatterns,
  },
  plugins: lazyPlugins(() => [voidPlugin()]),
  define: {
    // Only the server route references this constant. Keep it out of import.meta.env.
    __NATIVE_ORIGIN__: JSON.stringify(nativeOrigin),
    'import.meta.env.MYFLARE_HAS_NATIVE': JSON.stringify(!!nativeOrigin),
  },
});
