import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    name: 'void-demo',
    vars: {
      DEMO_NAME: 'Myflare',
      DEMO_OPTIONS: { tones: ['casual', 'formal'], maxLength: 256 },
    },
  },
});
