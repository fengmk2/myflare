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

async function page(template: string, client: string) {
  const html = await readFile(template, 'utf8');
  const code = await compile(client);
  const marker = '/* MYFLARE_CLIENT */';
  if (!html.includes(marker)) {
    throw new Error('Missing script slot in ' + template);
  }
  return html.replace(marker, () => code.replaceAll('</script', String.raw`<\/script`));
}

async function dashboardStyles() {
  // Keep the existing offline CSP. Apollo's optional web fonts are replaced
  // by the system monospace stack, without fetching any external resources.
  const result = await build({
    entryPoints: ['src/dashboard.css'],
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
  const counterPage = await page(counter + '/index.html', counter + '/client.ts');
  const dynamic = await compile(native + '/dynamic.ts');
  // Keep the dashboard self-contained, including when the CLI runs offline.
  const dashboard = await page('src/dashboard.html', 'src/dashboard-client.ts');
  const styles = await dashboardStyles();
  const mark = await readFile('website/public/mark.svg', 'base64');
  await Promise.all([
    writeFile(
      'dist/dashboard.html',
      dashboard
        .replace('/* MYFLARE_STYLES */', () => styles)
        .replaceAll('MYFLARE_MARK', 'data:image/svg+xml;base64,' + mark),
    ),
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
