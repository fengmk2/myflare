import assert from 'node:assert/strict';
import { glob, readFile } from 'node:fs/promises';
import { test } from 'vite-plus/test';

test('Myflare HTML pages use Apollo and its Select wrapper', async () => {
  const pages = glob('{src,website,examples}/**/*.html', {
    cwd: new URL('../', import.meta.url),
    exclude: ['**/node_modules/**', '**/dist/**', '**/target/**', '**/.*'],
  });
  let count = 0;
  for await (const file of pages) {
    const html = await readFile(new URL('../' + file, import.meta.url), 'utf8');
    if (!/<html\b/i.test(html)) {
      continue;
    }
    count++;
    const root = html.match(/<html\b[^>]*>/i)?.[0] ?? '';
    assert.match(root, /data-nkzw="auto"/, file);
    assert.match(root, /data-nkzw-accent="orange"/, file);
    assert.match(root, /data-nkzw-shape="default"/, file);
    for (const control of html.matchAll(/<select\b/g)) {
      assert.match(
        html.slice(0, control.index),
        /<span\b[^>]*class="[^"]*\bnkzw-select\b[^"]*"[^>]*>\s*$/,
        file,
      );
    }
  }
  assert.ok(count >= 4, 'Expected the website, Admin, Void demo and Counter templates');
});
