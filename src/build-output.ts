import { readBuildOutput } from '@cloudflare/build-output-utils';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

function collectAssets(root: string) {
  const files: Record<string, string> = Object.create(null);
  let bytes = 0;
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('Symlinks are not supported in assets: ' + entry.name);
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const key = relative(root, path);
    if (key.split('/').some(part => ['.git', '.vite', '.wrangler'].includes(part))) continue;
    if (/^\.(env|dev\.vars)(\.|$)/.test(entry.name)) throw new Error('Remove private files from assets: ' + key);
    bytes += statSync(path).size;
    if (bytes > 24 * 1024 * 1024) throw new Error('Static files exceed the 32 MiB encoded deployment limit');
    files[key] = readFileSync(path, 'base64');
  }
  return files;
}

export async function readWorkerBuild(folder: string) {
  const { workers, containers } = await readBuildOutput(folder);
  if (Object.keys(workers).length !== 1 || containers.length) {
    throw new Error('Deploy a single Worker build without containers.');
  }
  const { config, bundleDir, assetsDir } = workers.default;
  const main = config.manifest?.mainModule;
  if (!main || !bundleDir || !config.compatibilityDate) {
    throw new Error('Expected a Worker entry point and compatibility date. Build with the Cloudflare target.');
  }
  const entry = resolve(bundleDir, main);
  if (!entry.startsWith(bundleDir + '/') || !Object.hasOwn(config.manifest!.modules, main)) {
    throw new Error('Invalid Worker entry point: ' + main);
  }
  if (config.triggers?.some(trigger => trigger.type !== 'fetch') || config.exports && Object.keys(config.exports).length) {
    throw new Error('Myflare currently accepts HTTP Worker builds without extra triggers or exported services.');
  }
  const vars: Record<string, unknown> = Object.create(null);
  let binding: string | undefined;
  for (const [key, value] of Object.entries(config.env ?? {})) {
    if (value.type === 'text' || value.type === 'json') vars[key] = value.value;
    else if (value.type === 'assets' && assetsDir && !binding) binding = key;
    else throw new Error('Unsupported build binding: ' + key + ' (' + value.type + ')');
  }
  return {
    entry,
    assets: assetsDir ? collectAssets(assetsDir) : undefined,
    config: {
      name: config.name,
      compatibility_date: config.compatibilityDate,
      compatibility_flags: config.compatibilityFlags,
      vars,
      assets: assetsDir ? {
        directory: './public',
        binding,
        html_handling: config.assets?.htmlHandling,
        not_found_handling: config.assets?.notFoundHandling,
        run_worker_first: config.assets?.runWorkerFirst,
        base_path: config.assets?.basePath,
      } : undefined,
    },
  };
}
