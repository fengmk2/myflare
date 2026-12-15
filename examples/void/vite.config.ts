import { defineConfig } from 'vite';
import { voidPlugin } from 'void';
import { nativeOrigin } from './companion';

export default defineConfig({
  plugins: [voidPlugin()],
  define: {
    // Only the server route references this constant. Keep it out of import.meta.env.
    __NATIVE_ORIGIN__: JSON.stringify(nativeOrigin),
    'import.meta.env.MYFLARE_HAS_NATIVE': JSON.stringify(!!nativeOrigin),
  },
});
