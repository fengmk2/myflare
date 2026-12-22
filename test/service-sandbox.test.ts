import assert from 'node:assert/strict';
import { test } from 'vite-plus/test';
import { pythonPins } from '../src/service-sandbox.ts';

const script = (line: string) =>
  '# /// script\n# requires-python = ">=3.12,<3.14"\n# ' + line + '\n# ///\nprint("ok")';

test('Python installation accepts only versioned wheel requirements from a single metadata block', () => {
  assert.deepEqual(pythonPins('print("ok")'), []);
  assert.deepEqual(pythonPins(script('dependencies = ["sample[default]==1.2.3","demo==3.0"]')), [
    'sample[default]==1.2.3',
    'demo==3.0',
  ]);
  for (const source of [
    'dependencies = ["--help"]',
    'dependencies = ["x>=2"]',
    'dependencies = ["x @ https://example.com/x"]',
    'dependencies = ["file:./x"]',
    '[tool.uv]',
    'dependencies = [2]',
  ]) {
    assert.throws(() => pythonPins(script(source)));
  }
  assert.throws(() => pythonPins(script('dependencies = []') + '\n' + script('dependencies = []')));
});
