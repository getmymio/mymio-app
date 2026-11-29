import { readdir, copyFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Next 16's Windows export may put segment-cache files in directories, while
// next/link requests dotted filenames. Preserve originals and add exact aliases.
// See https://github.com/vercel/next.js/issues/85374. No server fallback is needed.
export async function normalizeExport(root) {
  let count = 0;
  async function flatten(directory, parent, segments = []) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const source = path.join(directory, entry.name);
      const parts = [...segments, entry.name];
      if (entry.isDirectory()) await flatten(source, parent, parts);
      else if (entry.isFile() && entry.name.endsWith('.txt')) {
        const target = path.join(parent, parts.join('.'));
        try {
          const existing = await readFile(target);
          if (!existing.equals(await readFile(source))) throw new Error(`Conflicting Next export payload: ${target}`);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          await copyFile(source, target);
          count++;
        }
      }
    }
  }
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = path.join(directory, entry.name);
      if (entry.name.startsWith('__next')) await flatten(child, directory, [entry.name]);
      else if (entry.name !== '_next') await visit(child);
    }
  }
  await visit(root);
  return count;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.argv[2] ? path.resolve(process.argv[2]) : fileURLToPath(new URL('../out/', import.meta.url));
  console.log(`Prepared local export (${await normalizeExport(root)} navigation payload aliases).`);
}
