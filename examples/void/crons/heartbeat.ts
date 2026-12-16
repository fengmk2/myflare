import { defineScheduled } from 'void';
import { kv } from 'void/kv';

export const cron = '* * * * *';

export default defineScheduled(async (controller) => {
  await kv.put('demo:heartbeat', controller.scheduledTime);
});
