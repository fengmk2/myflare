import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    name: 'void-demo',
    compatibility_date: '2026-10-01',
    vars: {
      DEMO_NAME: 'Myflare',
      DEMO_OPTIONS: { tones: ['casual', 'formal'], maxLength: 256 },
    },
  },
});
