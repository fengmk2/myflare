import assert from 'node:assert/strict';
import { isRecord } from '../skills/myflare-deploy/scripts/access.ts';

export function parseSkillOutput(stdout: string) {
  const output: unknown = JSON.parse(stdout);
  assert.ok(isRecord(output));
  return output;
}
