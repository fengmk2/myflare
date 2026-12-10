import { defineHandler } from 'void';
import { z } from 'zod';

export const GET = defineHandler.withValidator({
  query: z.object({ limit: z.coerce.number().int().min(1).max(100) }),
})((_c, { query }) => ({ limit: query.limit }));
