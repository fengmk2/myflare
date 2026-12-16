import { defineHandler } from 'void';

export const GET = defineHandler((c) => c.redirect('/api/hello', 302));
