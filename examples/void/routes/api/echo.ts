import { defineHandler } from 'void';
import { readBody } from './_input';

export const POST = defineHandler(async c => {
  const body = await readBody(c.req.raw, 'application/json');
  if (body instanceof Response) return body;
  let message: unknown;
  try {
    message = JSON.parse(body)?.message;
  } catch {
    return c.json({ error: 'Invalid JSON' }, 400);
  }
  if (typeof message !== 'string' || !message.trim() || Array.from(message).length > 256) {
    return c.json({ error: 'Use a message of 1–256 characters' }, 400);
  }
  return { message, length: Array.from(message).length };
});
