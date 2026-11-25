import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unlink, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, md } from '../helpers/vault.mjs';
import { Knowledge } from '../../packages/search/index.ts';

test('search filters terms/tags/types, and returns source revisions', async (t) => {
  const f = await fixture(t);
  await f.put(
    'Kite.md',
    md('kite', 'Portable lunar research', 'tags: [moon]\n').replace(
      'type: general',
      'type: project',
    ),
  );
  await f.put('Unclassified.md', '# Unclassified\nمرحبا بالعالم');
  const k = new Knowledge(f.root);
  t.after(() => k.close());
  let r = k.search({ query: 'lunar', tags: ['moon'], types: ['project'] });
  assert.equal(r.length, 1);
  assert.equal(r[0].id, 'kite');
  assert.equal(r[0].revision.length, 64);
  assert.equal(k.search({ query: 'lunar', tags: ['wrong'] }).length, 0);
  assert.equal(k.search({ query: 'مرحبا' })[0].visibility, 'private');
  assert.equal(k.search({ query: '" OR * --' }).length, 0);
  await f.put('Kite.md', md('kite', 'Changed solar evidence'));
  assert.equal(k.search({ query: 'lunar' }).length, 0);
  assert.equal(k.search({ query: 'solar' }).length, 1);
  await rename(join(f.root, 'Kite.md'), join(f.root, 'Moved.md'));
  assert.equal(k.read('kite').path, 'Moved.md');
  await unlink(join(f.root, 'Moved.md'));
  assert.throws(() => k.read('kite'), /Note unavailable/);
  assert.equal(k.search({ query: 'solar' }).length, 0);
});

test('graph resolves aliases/relative links, bounds traversal and quarantines duplicate IDs', async (t) => {
  const f = await fixture(t);
  await f.put(
    'Career/Profile.md',
    md('profile', 'Sam Example [[Kite Alias]] [source](../Research/Search%20Notes.md)').replace(
      'type: general',
      'type: profile',
    ),
  );
  await f.put('Projects/Kite.md', md('kite', '[[Career/Profile]]', 'aliases: [Kite Alias]\n'));
  await f.put('Research/Search Notes.md', md('research', 'Original source'));
  const k = new Knowledge(f.root);
  t.after(() => k.close());
  assert.deepEqual(
    k
      .related('profile', 1)
      .notes.map((n) => n.id)
      .sort(),
    ['kite', 'research'],
  );
  assert.equal(k.search({ query: 'Kite Alias' })[0].id, 'kite');
  const context = k.profile();
  assert.ok(context.sources.some((n) => n.id === 'kite'));
  assert.ok(context.sources.every((n) => n.verification === 'unverified'));
  await f.put('Duplicate.md', md('profile', 'ambiguous'));
  assert.throws(() => k.read('profile'), /Note unavailable/);
  assert.equal(k.search({ query: 'Sam' }).length, 0);
  assert.throws(() => k.related('kite', 99), /Invalid request/);
});

test('background reconciliation observes edits and deletion', async (t) => {
  const f = await fixture(t);
  await f.put('A.md', md('a', 'first'));
  const k = new Knowledge(f.root);
  t.after(() => k.close());
  let reconciliations = 0;
  const reconcile = k.reconcile.bind(k);
  k.reconcile = () => {
    reconciliations++;
    return reconcile();
  };
  k.watch(20);
  await f.put('A.md', md('a', 'second'));
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(reconciliations >= 2);
  assert.equal(k.search({ query: 'second' }).length, 1);
});
