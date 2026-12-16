import { defineHandler } from 'void';
import { eventStream } from 'void/sse';

export const GET = defineHandler((c) => {
  return eventStream(
    async (stream) => {
      const total = 4;
      for (let step = 1; step <= total; step++) {
        if (step > 1) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 250);
          });
        }
        if (stream.signal.aborted) {
          return;
        }
        await stream.send({ data: { step, total } });
      }
    },
    { signal: c.req.raw.signal, keepAlive: false },
  );
});
