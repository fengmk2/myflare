import { defineHandler } from 'void';

export const GET = defineHandler((c) => {
  if (c.req.query('status') !== '422') {
    return c.json({ error: 'Request the demo error with ?status=422' }, 400);
  }
  return c.json(
    {
      error: { code: 'DEMO_ERROR', message: 'Intentional demo error', status: 422 },
    },
    422,
  );
});
