import { test } from 'node:test';
import assert from 'node:assert/strict';
import { symlink, link } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, md } from '../helpers/vault.mjs';
import { Vault } from '../../packages/vault-core/vault.ts';

test('vault reads portable metadata, fallback IDs, Unicode, headings and links', async (t) => {
  const f = await fixture(t);
  await f.put(
    'Career/Profile.md',
    md(
      'profile',
      'مرحبا [[Projects/Kite|Kite]] [index](../Research/Search%20Notes.md)\n## Evidence',
      'aliases: [Sam]\n',
    ),
  );
  await f.put('Inbox.md', '# Inbox\nMissing metadata');
  const v = new Vault(f.root);
  const notes = v.scan();
  assert.equal(notes.length, 2);
  const profile = v.read('Career/Profile.md');
  assert.equal(profile.visibility, 'private');
  assert.equal(profile.sourceType, 'unknown');
  assert.equal(profile.verifiedAt, undefined);
  assert.equal(profile.revision.length, 64);
  assert.deepEqual(profile.aliases, ['Sam']);
  assert.ok(profile.headings.includes('Evidence'));
  assert.equal(profile.links.length, 2);
  const inbox = v.read('Inbox.md');
  assert.ok(inbox.id.startsWith('unassigned:'));
  assert.ok(inbox.warnings.includes('missing_frontmatter'));
});

test('vault rejects traversal, hidden files, secrets, symlinks and size excess', async (t) => {
  const f = await fixture(t);
  await f.put('safe.md', md('safe', 'ok'));
  await f.put('.obsidian/leak.md', md('leak', 'sentinel'));
  await f.put('secrets/password.md', md('secret', 'sentinel'));
  await f.put('large.md', 'x'.repeat(262145));
  await symlink(join(f.root, 'safe.md'), join(f.root, 'alias.md'));
  await symlink(f.root, join(f.root, 'loop'));
  await link(join(f.root, 'safe.md'), join(f.root, 'hardlink.md'));
  const v = new Vault(f.root);
  assert.equal(v.scan().length, 0);
  for (const p of [
    '../safe.md',
    '/safe.md',
    '%2e%2e/safe.md',
    'a\\safe.md',
    '.obsidian/leak.md',
    'secrets/password.md',
    'alias.md',
    'hardlink.md',
    'large.md',
  ]) {
    assert.throws(() => v.read(p), /Note unavailable/);
  }
});

test('malformed or ambiguous metadata fails closed with safe warnings', async (t) => {
  const f = await fixture(t);
  await f.put('bad.md', '---\nvisibility: approved-public\nvisibility: private\n---\nsecret');
  await f.put('invalid.md', md('invalid', 'content', 'visibility: mystery\n'));
  const v = new Vault(f.root);
  for (const p of ['bad.md', 'invalid.md']) {
    const n = v.read(p);
    assert.equal(n.visibility, 'private');
    assert.ok(n.warnings.length);
    assert.equal(n.sourceType, 'unknown');
  }
});

test('aggregate byte limit includes metadata-heavy files', async (t) => {
  const f = await fixture(t);
  const large = 'x'.repeat(240000);
  await Promise.all(
    Array.from({ length: 72 }, (_, i) =>
      f.put(`note-${i}.md`, md(`note-${i}`, 'small body', `extra: ${large}\n`)),
    ),
  );
  const v = new Vault(f.root);
  assert.throws(() => v.scan(), /Vault limits exceeded/);
});
