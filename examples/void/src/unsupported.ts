export const unsupported: Array<{
  id: string;
  title: string;
  reason: string;
  alternative?: string;
  docs?: string;
}> = [
  {
    id: 'unsupported-hyperdrive',
    title: 'PostgreSQL and MySQL',
    reason:
      'Void connects to these databases through Hyperdrive in production. The --void importer cannot attach the HYPERDRIVE binding.',
    alternative: 'Expose the queries you need through an HTTPS API and call it with fetch().',
    docs: 'https://void.cloud/guide/database',
  },
  {
    id: 'unsupported-auth',
    title: 'Managed authentication',
    reason:
      'Void’s managed authentication sets up Better Auth and provisions a signing secret. Myflare can run a local database, but it does not provision authentication for you.',
    docs: 'https://void.cloud/guide/auth',
  },
  {
    id: 'unsupported-secrets',
    title: 'Worker secrets',
    reason:
      'Void stores production secrets outside the build. Myflare’s Void importer cannot populate plain secret_text bindings.',
    alternative: 'Configure a local Secrets Store binding and supply its value when starting Myflare.',
    docs: 'https://void.cloud/guide/env-vars',
  },
  {
    id: 'unsupported-ai',
    title: 'Workers AI',
    reason:
      'Void’s model calls use the Workers AI binding. The --void importer cannot connect that binding to a Cloudflare account.',
    docs: 'https://void.cloud/guide/ai',
  },
  {
    id: 'unsupported-flags',
    title: 'Remote feature flags',
    reason:
      'Cloudflare Flagship evaluates rollout rules through the FLAGS binding. The --void importer cannot attach it.',
    alternative: 'Use the fallback values declared in defineFlags() for fixed behavior.',
    docs: 'https://void.cloud/guide/flags',
  },
  {
    id: 'unsupported-send-email',
    title: 'Sending email',
    reason:
      'Void’s sendEmail() uses a Cloudflare email binding on direct deployments. The --void importer rejects that binding.',
    docs: 'https://void.cloud/guide/email/sending',
  },
  {
    id: 'unsupported-receive-email',
    title: 'Receiving email',
    reason:
      'Handlers in email/ receive inbound mail events. Myflare cannot route incoming mail to a Void Worker.',
    docs: 'https://void.cloud/guide/email/receiving',
  },
  {
    id: 'unsupported-images',
    title: 'Image generation',
    reason:
      'Void’s ImageResponse renders HTML or JSX through Browser Run in production. The --void importer cannot attach the BROWSER binding.',
    alternative: 'Generate fixed images at build time and serve them as static assets.',
    docs: 'https://void.cloud/guide/image-generation',
  },
  {
    id: 'unsupported-sandboxes',
    title: 'Sandboxes',
    reason:
      'Void starts an isolated Cloudflare container for each sandbox. The --void importer rejects builds that include containers.',
    docs: 'https://void.cloud/guide/sandboxes',
  },
];
