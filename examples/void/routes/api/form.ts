import { defineHandler } from 'void';
import { readBody, validName } from './_input';

export const POST = defineHandler(async (c) => {
  const body = await readBody(c.req.raw, 'application/x-www-form-urlencoded');
  if (typeof body !== 'string') {
    return body;
  }
  const name = new URLSearchParams(body).get('name')?.trim();
  if (!validName(name)) {
    return c.json({ error: 'Use a name of 1–64 characters' }, 400);
  }
  return { name, message: `Hello, ${name}!` };
});
