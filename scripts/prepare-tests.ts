import { buildAssets } from './assets.ts';
import { build } from 'vite-plus/pack';
import { pack } from '../vite.config.ts';

// Integration tests spawn the packaged CLI. Always test the current sources.
export default async function setup() {
  await build({ ...pack, onSuccess: undefined, config: false });
  await buildAssets();
}
