import { test } from 'node:test';
import assert from 'node:assert/strict';
import { symlink, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, md } from '../helpers/vault.mjs';
import { Knowledge } from '../../packages/search/index.ts';

test('parent symlink replacement is excluded and stale index cannot return prior bytes', async (t) => {
  const f = await fixture(t);
  const outside = await fixture(t);
  await f.put('Folder/Note.md', md('note', 'allowed'));
  await outside.put('Note.md', md('note', 'PRIVATE_SENTINEL'));
  const k = new Knowledge(f.root);
  t.after(() => k.close());
  assert.equal(k.search({ query: 'allowed' }).length, 1);
  await rename(join(f.root, 'Folder'), join(f.root, 'Stored'));
  await symlink(outside.root, join(f.root, 'Folder'));
  assert.throws(() => k.vault.read('Folder/Note.md'), /Note unavailable/);
  assert.equal(k.search({ query: 'PRIVATE_SENTINEL' }).length, 0);
});
