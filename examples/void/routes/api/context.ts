import { defineHandler } from 'void';

export const GET = defineHandler((c) => {
  c.header('Cache-Control', 'no-store');
  return { requestId: c.get('requestId') };
});
