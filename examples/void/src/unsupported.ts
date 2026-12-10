export const unsupported: {
  id: string;
  title: string;
  reason: string;
  alternative?: string;
  docs?: string;
}[] = [
  {
    id: 'unsupported-d1',
    title: 'D1 database',
    reason: 'Void uses a D1 binding for SQLite queries. Myflare’s --void importer rejects the DB binding and skips database migrations.',
    docs: 'https://void.cloud/guide/database/d1',
  },
  {
    id: 'unsupported-hyperdrive',
    title: 'PostgreSQL and MySQL',
    reason: 'Void connects to these databases through Hyperdrive in production. The --void importer cannot attach the HYPERDRIVE binding.',
    alternative: 'Expose the queries you need through an HTTPS API and call it with fetch().',
    docs: 'https://void.cloud/guide/database',
  },
  {
    id: 'unsupported-kv',
    title: 'Workers KV',
    reason: 'Void’s key-value client needs a KV namespace. The --void importer rejects namespace bindings.',
    alternative: 'For small, read-only settings, use a JSON variable and redeploy when it changes.',
    docs: 'https://void.cloud/guide/kv',
  },
  {
    id: 'unsupported-r2',
    title: 'R2 object storage',
    reason: 'Void uploads and retrieves objects through an R2 bucket. The --void importer cannot attach the STORAGE binding.',
    alternative: 'For files known at build time, include them in the app’s public directory.',
    docs: 'https://void.cloud/guide/storage',
  },
  {
    id: 'unsupported-durable-state',
    title: 'Durable Objects',
    reason: 'Void generates a Durable Object class and namespace for each durable state module. The --void importer rejects both.',
    alternative: 'Deploy a standalone Worker with a Wrangler config, as in Myflare’s shared counter example.',
    docs: 'https://void.cloud/guide/durable-state',
  },
  {
    id: 'unsupported-rooms',
    title: 'WebSocket rooms',
    reason: 'Void’s .ws.ts routes use a Durable Object for each room. The --void importer cannot load the generated room class.',
    alternative: 'For a single connection, use WebSocketPair in an HTTP route as in the WebSocket echo demo.',
    docs: 'https://void.cloud/guide/websockets',
  },
  {
    id: 'unsupported-live',
    title: 'Live event streams',
    reason: 'Void delivers events across requests through the VOID_LIVE Durable Object namespace. The --void importer rejects this binding.',
    alternative: 'Use void/sse when one request produces the entire stream.',
    docs: 'https://void.cloud/guide/live',
  },
  {
    id: 'unsupported-auth',
    title: 'Managed authentication',
    reason: 'Void stores Better Auth sessions in a database and provisions BETTER_AUTH_SECRET. The --void importer supplies neither resource.',
    docs: 'https://void.cloud/guide/auth',
  },
  {
    id: 'unsupported-secrets',
    title: 'Worker secrets',
    reason: 'Void stores production secrets outside the build. The --void importer reads text and JSON variables from the build and has no secret store integration.',
    docs: 'https://void.cloud/guide/env-vars',
  },
  {
    id: 'unsupported-ai',
    title: 'Workers AI',
    reason: 'Void’s model calls use the Workers AI binding. The --void importer cannot connect that binding to a Cloudflare account.',
    docs: 'https://void.cloud/guide/ai',
  },
  {
    id: 'unsupported-queues',
    title: 'Queues',
    reason: 'Void needs a queue binding to send messages and a consumer trigger to receive batches. The --void importer accepts neither.',
    docs: 'https://void.cloud/guide/queues',
  },
  {
    id: 'unsupported-cron',
    title: 'Cron jobs',
    reason: 'Void registers schedules for jobs in crons/. The --void importer accepts only fetch triggers, so scheduled handlers cannot run.',
    alternative: 'Use an external scheduler to call a protected HTTP endpoint.',
    docs: 'https://void.cloud/guide/jobs',
  },
  {
    id: 'unsupported-workflows',
    title: 'Workflows',
    reason: 'Void exports a Workflow class and adds a binding to start instances. The --void importer rejects these additional exports and bindings.',
    docs: 'https://void.cloud/guide/workflows',
  },
  {
    id: 'unsupported-flags',
    title: 'Remote feature flags',
    reason: 'Cloudflare Flagship evaluates rollout rules through the FLAGS binding. The --void importer cannot attach it.',
    alternative: 'Use the fallback values declared in defineFlags() for fixed behavior.',
    docs: 'https://void.cloud/guide/flags',
  },
  {
    id: 'unsupported-send-email',
    title: 'Sending email',
    reason: 'Void’s sendEmail() uses a Cloudflare email binding on direct deployments. The --void importer rejects that binding.',
    docs: 'https://void.cloud/guide/email/sending',
  },
  {
    id: 'unsupported-receive-email',
    title: 'Receiving email',
    reason: 'Handlers in email/ receive inbound mail events. The --void importer only wires up HTTP requests.',
    docs: 'https://void.cloud/guide/email/receiving',
  },
  {
    id: 'unsupported-images',
    title: 'Image generation',
    reason: 'Void’s ImageResponse renders HTML or JSX through Browser Run in production. The --void importer cannot attach the BROWSER binding.',
    alternative: 'Generate fixed images at build time and serve them as static assets.',
    docs: 'https://void.cloud/guide/image-generation',
  },
  {
    id: 'unsupported-sandboxes',
    title: 'Sandboxes',
    reason: 'Void starts an isolated Cloudflare container for each sandbox. The --void importer rejects builds that include containers.',
    docs: 'https://void.cloud/guide/sandboxes',
  },
];
