import { defineHandler } from 'void';

export const GET = defineHandler((c) => ({
  name: c.env.DEMO_NAME,
  options: c.env.DEMO_OPTIONS,
}));
