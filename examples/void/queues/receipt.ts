import { defineQueue } from 'void';
import { kv } from 'void/kv';

export const maxBatchSize = 1;
export const maxBatchTimeout = 1;
export const maxRetries = 2;

export default defineQueue<number>(async (batch) => {
  for (const message of batch.messages) {
    await kv.put('demo:receipt', message.body);
    message.ack();
  }
});
