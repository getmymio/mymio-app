import {spawnSync} from 'node:child_process';
import {lstat, realpath, rm, stat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {normalizeExport} from '../../web/scripts/normalize-export.mjs';

// Use --check to verify a core export without replacing an open workspace.
const check = process.argv.includes('--check');
const live = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const output = path.resolve(live, check ? '.runtime/desktop-export' : 'out');
const next = fileURLToPath(new URL('../../../node_modules/next/dist/bin/next', import.meta.url));

async function isDirectPath(target) {
  try {
    if (!(await lstat(target)).isDirectory()) throw new Error(`Expected a generated directory: ${target}`);
    const actual = await realpath(target);
    if (actual !== target) throw new Error(`Refusing to modify redirected export path: ${target}`);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

await isDirectPath(path.dirname(output));
await isDirectPath(output);
await isDirectPath(path.join(live, '.next'));

const build = spawnSync(process.execPath, [next, 'build'], {
  cwd: live,
  env: {...process.env, MYMIO_DESKTOP_BUILD_CHECK: check ? '1' : '0'},
  stdio: 'inherit',
});
if (build.error) throw build.error;
if (build.status !== 0) {
  process.exitCode = build.status ?? 1;
} else {
  if (!await isDirectPath(output) || !(await stat(path.join(output, 'voices', 'index.html'))).isFile()) {
    throw new Error(`Missing expected Mymio Live export: ${output}`);
  }
  // The extension repositories prepare their own assets. Legacy links to these
  // directories are handled by Heart and must not be served by the core export.
  for (const directory of ['facecast', 'facecast-v2', 'launchpad', 'studio']) {
    const target = path.join(output, directory);
    if (await isDirectPath(target)) await rm(target, {recursive: true});
  }
  const aliases = await normalizeExport(output);
  console.log(`Prepared core desktop export at ${output} (${aliases} navigation payload aliases).`);
}
