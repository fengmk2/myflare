import { defineHandler } from 'void';
import { validName } from '../_input';

export const GET = defineHandler(c => {
  const name = c.req.param('name')?.trim();
  const lang = c.req.query('lang') ?? 'en';
  if (!validName(name) || (lang !== 'en' && lang !== 'zh')) {
    return c.json({ error: 'Use a name of 1–64 characters and lang=en or lang=zh' }, 400);
  }
  const message = lang === 'zh' ? `你好，${name}！` : `Hello, ${name}!`;
  return { name, lang, message };
});
