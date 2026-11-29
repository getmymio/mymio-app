import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { normalizeExport } from './normalize-export.mjs';

test('Windows segment directories produce the payload URL requested by next/link', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'mymio-export-'));
  try {
    const nested = path.join(root, 'studio', '__next.studio');
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(nested, '__PAGE__.txt'), 'real RSC page payload');
    await writeFile(path.join(root, 'studio', '__next._tree.txt'), 'tree');
    assert.equal(await normalizeExport(root), 1);
    assert.equal(await readFile(path.join(root, 'studio', '__next.studio.__PAGE__.txt'), 'utf8'), 'real RSC page payload');
    assert.equal(await readFile(path.join(nested, '__PAGE__.txt'), 'utf8'), 'real RSC page payload');
    assert.equal(await normalizeExport(root), 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an export with already flat segment files remains unchanged', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'mymio-export-'));
  try {
    await writeFile(path.join(root, '__next.__PAGE__.txt'), 'page');
    assert.equal(await normalizeExport(root), 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
