import { defineHandler } from 'void';
import { validName } from '../_input';

export const GET = defineHandler((c) => {
  const name = c.req.param('name')?.trim();
  const tone = c.req.query('tone') ?? 'casual';
  if (!validName(name) || (tone !== 'casual' && tone !== 'formal')) {
    return c.json({ error: 'Use a name of 1–64 characters and set tone to casual or formal.' }, 400);
  }
  const message = tone === 'formal' ? `Welcome, ${name}.` : `Hello, ${name}!`;
  return { name, tone, message };
});
