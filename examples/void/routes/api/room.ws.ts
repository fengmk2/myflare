import { defineRoom } from 'void/ws';
import { z } from 'zod';

export default defineRoom({
  messages: {
    client: z.object({ type: z.literal('ping') }),
    server: z.object({ type: z.literal('pong') }),
  },
  async onConnect(ctx) {
    await ctx.connection.send({ type: 'pong' });
    ctx.connection.close(1000, 'Demo complete');
  },
  actions: {
    inspect(ctx) {
      return { connections: Array.from(ctx.room.getConnections()).length };
    },
  },
});
