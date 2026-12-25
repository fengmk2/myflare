import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { transformWithOxc } from 'vite-plus';

// Compile the standalone scripts that workerd embeds in HTML or reads from disk.
// All output stays in dist directories, including when packing the npm tarball.
async function compile(path: string) {
  const { code } = await transformWithOxc(await readFile(path, 'utf8'), path, { target: 'es2024' });
  return code;
}

async function page(template: string, client: string, stylesheet: string) {
  const html = await readFile(template, 'utf8');
  const code = await compile(client);
  const script = '/* MYFLARE_CLIENT */';
  const style = '/* MYFLARE_STYLES */';
  if (!html.includes(script) || !html.includes(style)) {
    throw new Error('Missing script or style slot in ' + template);
  }
  const styles = await inlineStyles(stylesheet);
  const mark = await readFile('website/public/mark.svg', 'base64');
  return html
    .replace(style, () => styles)
    .replaceAll('MYFLARE_MARK', 'data:image/svg+xml;base64,' + mark)
    .replace(script, () => code.replaceAll('</script', String.raw`<\/script`));
}

async function inlineStyles(stylesheet: string) {
  // Keep the existing offline CSP. Apollo's optional web fonts are replaced
  // by the system monospace stack, without fetching any external resources.
  const result = await build({
    entryPoints: [stylesheet],
    bundle: true,
    write: false,
    minify: true,
    loader: { '.woff2': 'empty' },
  });
  const css = result.outputFiles[0].text.replaceAll(/@font-face\{[^}]*\}/g, '');
  const license = await readFile('node_modules/@nkzw/design/LICENSE', 'utf8');
  return ('/*! @nkzw/design\n' + license + '*/\n' + css).replaceAll('</style', String.raw`<\/style`);
}

async function buildGateway() {
  await promisify(execFile)('cargo', [
    'build',
    '--release',
    '--locked',
    '--manifest-path',
    'gateway/Cargo.toml',
    '--target-dir',
    'gateway/target',
  ]);
  const output = 'dist/myflare-gateway-' + process.platform + '-' + process.arch;
  await copyFile('gateway/target/release/myflare-gateway', output);
  await chmod(output, 0o755);
}

export async function buildAssets() {
  await buildGateway();
  const counter = 'examples/counter';
  const native = 'examples/native';
  await Promise.all([
    mkdir(counter + '/dist', { recursive: true }),
    mkdir(native + '/dist', { recursive: true }),
  ]);
  const counterPage = await page(counter + '/index.html', counter + '/client.ts', counter + '/style.css');
  const dynamic = await compile(native + '/dynamic.ts');
  const dashboard = await page('src/dashboard.html', 'src/dashboard-client.ts', 'src/dashboard.css');
  await Promise.all([
    writeFile('dist/dashboard.html', dashboard),
    writeFile('dist/d1.js', await compile('src/d1-worker.ts')),
    writeFile(
      native + '/dist/index.js',
      'const source = ' + JSON.stringify(dynamic) + ';\n' + (await compile(native + '/index.ts')),
    ),
    writeFile(
      counter + '/dist/index.js',
      'const page = ' + JSON.stringify(counterPage) + ';\n' + (await compile(counter + '/index.ts')),
    ),
  ]);
}
