import type { JsonObject, JsonValue } from './values.ts';
import { maxBinaryBytes } from './limits.ts';
import { readBuildOutput } from '@cloudflare/build-output-utils';
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export function collectAssets(root: string) {
  if (!lstatSync(root).isDirectory()) {
    throw new Error('Expected an asset directory: ' + root);
  }
  const files = new Map<string, string>();
  let bytes = 0;
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      throw new Error('Symlinks are not supported in assets: ' + entry.name);
    }
    if (!entry.isFile()) {
      continue;
    }
    const path = join(entry.parentPath, entry.name);
    const key = relative(root, path);
    if (
      key
        .split('/')
        .some((part) =>
          ['.git', '.vite', '.wrangler', '.cloudflare', '.myflare', 'node_modules'].includes(part),
        )
    ) {
      continue;
    }
    if (/^\.(env|dev\.vars|npmrc)(\.|$)|\.(?:pem|key|sqlite)$/.test(entry.name)) {
      throw new Error('Remove private files from assets: ' + key);
    }
    bytes += statSync(path).size;
    if (bytes > maxBinaryBytes) {
      throw new Error('Static files exceed the 256 MiB encoded deployment limit');
    }
    files.set(key, readFileSync(path, 'base64'));
  }
  return Object.fromEntries(files);
}

export async function readWorkerBuild(folder: string) {
  const { workers, containers } = await readBuildOutput(folder);
  if (Object.keys(workers).length !== 1 || containers.length) {
    throw new Error('Deploy a single Worker build without containers.');
  }
  const { config, bundleDir, assetsDir } = workers.default;
  const { manifest } = config;
  const main = manifest?.mainModule;
  if (!main || !bundleDir || !config.compatibilityDate) {
    throw new Error(
      'Expected a Worker entry point and compatibility date. Build with the Cloudflare target.',
    );
  }
  const entry = resolve(bundleDir, main);
  if (!entry.startsWith(bundleDir + '/') || !Object.hasOwn(manifest.modules, main)) {
    throw new Error('Invalid Worker entry point: ' + main);
  }
  const vars = new Map<string, JsonValue>();
  const mapped: JsonObject = {
    name: config.name,
    compatibility_date: config.compatibilityDate,
    compatibility_flags: config.compatibilityFlags,
  };
  const classes = new Map<string, JsonValue>();
  for (const [key, value] of Object.entries(config.exports ?? {})) {
    if (value.type === 'worker' || value.type === 'workflow') {
      continue;
    }
    if (
      value.type !== 'durable-object' ||
      value.state === 'transferred' ||
      value.state === 'expecting-transfer'
    ) {
      throw new Error('Unsupported build export: ' + key);
    }
    classes.set(
      key,
      value.state === 'renamed'
        ? { type: value.type, state: value.state, renamed_to: value.renamedTo }
        : value,
    );
  }
  const producers = [],
    consumers = [],
    objects = [],
    crons = [];
  const databases = [],
    namespaces = [],
    buckets = [],
    workflows = [],
    limits = [],
    secrets = [];
  let assetBinding: string | undefined;
  for (const [binding, value] of Object.entries(config.env ?? {})) {
    switch (value.type) {
      case 'text':
      case 'json':
        vars.set(binding, value.value);
        break;
      case 'assets':
        if (!assetsDir || assetBinding) {
          throw new Error('Invalid assets binding: ' + binding);
        }
        assetBinding = binding;
        break;
      case 'd1':
        // Void uses the same "local" placeholder for different resources.
        databases.push({
          binding,
          database_name: value.name,
          database_id: value.id === 'local' ? undefined : value.id,
        });
        break;
      case 'kv':
        namespaces.push({ binding, id: !value.id || value.id === 'local' ? binding : value.id });
        break;
      case 'r2':
        buckets.push({ binding, bucket_name: value.name || binding });
        break;
      case 'queue':
        if (value.deliveryDelay) {
          throw new Error('workerd cannot configure queue deliveryDelay: ' + binding);
        }
        producers.push({ binding, queue: value.name || binding });
        break;
      case 'rate-limit':
        limits.push({ name: binding, namespace_id: value.namespace, simple: value.simple });
        break;
      case 'secrets-store-secret':
        secrets.push({ binding, store_id: value.storeId, secret_name: value.secretName });
        break;
      case 'durable-object':
      case 'workflow':
        if (value.worker !== config.name) {
          throw new Error('Cross-Worker binding requires config.capnp: ' + binding);
        }
        if (value.type === 'workflow') {
          workflows.push({ binding, name: value.name, class_name: value.exportName });
        } else {
          objects.push({ name: binding, class_name: value.exportName });
        }
        break;
      case 'unsafe:durable_object_namespace': {
        // Void can emit this shape for local namespaces during Wrangler conversion.
        const { class_name, ...rest } = value;
        if (typeof class_name !== 'string' || Object.keys(rest).some((k) => !['type', 'dev'].includes(k))) {
          throw new Error('Invalid local Durable Object: ' + binding);
        }
        objects.push({ name: binding, class_name });
        break;
      }
      case 'worker-loader':
        throw new Error('Dynamic Workers need a native config.capnp deployment: ' + binding);
      default:
        throw new Error('Unsupported build binding: ' + binding + ' (' + value.type + ')');
    }
  }
  for (const trigger of config.triggers ?? []) {
    if (trigger.type === 'fetch') {
      continue;
    }
    if (trigger.type === 'scheduled') {
      crons.push(trigger.schedule);
    } else if (trigger.type === 'queue') {
      consumers.push({
        queue: trigger.name,
        dead_letter_queue: trigger.deadLetterQueue,
        max_batch_size: trigger.maxBatchSize,
        max_batch_timeout: trigger.maxBatchTimeout,
        max_concurrency: trigger.maxConcurrency,
        max_retries: trigger.maxRetries,
        retry_delay: trigger.retryDelay,
        visibility_timeout_ms: trigger.visibilityTimeoutMs,
      });
    } else {
      throw new Error('Unsupported build trigger: ' + trigger.type);
    }
  }
  if (databases.length) {
    mapped.d1_databases = databases;
  }
  if (namespaces.length) {
    mapped.kv_namespaces = namespaces;
  }
  if (buckets.length) {
    mapped.r2_buckets = buckets;
  }
  if (limits.length) {
    mapped.ratelimits = limits;
  }
  if (secrets.length) {
    mapped.secrets_store_secrets = secrets;
  }
  if (workflows.length) {
    mapped.workflows = workflows;
  }
  if (objects.length) {
    mapped.durable_objects = { bindings: objects };
  }
  mapped.vars = Object.fromEntries(vars);
  if (classes.size) {
    mapped.exports = Object.fromEntries(classes);
  }
  if (crons.length) {
    mapped.triggers = { crons };
  }
  if (consumers.length || producers.length) {
    mapped.queues = { producers, consumers };
  }
  if (assetsDir) {
    mapped.assets = {
      directory: './public',
      binding: assetBinding,
      html_handling: config.assets?.htmlHandling,
      not_found_handling: config.assets?.notFoundHandling,
      run_worker_first: config.assets?.runWorkerFirst,
      base_path: config.assets?.basePath,
    };
  }
  return { entry, assets: assetsDir ? collectAssets(assetsDir) : undefined, config: mapped };
}
