import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { frontmatterSchema } from '../../packages/schemas/frontmatter.ts';
const root = fileURLToPath(new URL('../../example-vault/', import.meta.url));
test('synthetic vault: IDs, private metadata, resolvable wiki links and Unicode', async () => {
  const files = (await readdir(root, { recursive: true })).filter((p) => p.endsWith('.md'));
  assert.equal(files.length, 8);
  const paths = new Set(files.map((p) => p.slice(0, -3)));
  const ids = new Set();
  let missing = 0;
  let unicode = false;
  for (const path of files) {
    const text = await readFile(`${root}/${path}`, 'utf8');
    assert.ok(text.includes('SYNTHETIC TEST DATA'));
    unicode ||= text.includes('مرحبا');
    if (text.startsWith('---\n')) {
      const metadata = frontmatterSchema.parse(parse(text.split('---\n')[1]));
      assert.equal(metadata.visibility, 'private');
      assert.ok(!ids.has(metadata.id));
      ids.add(metadata.id);
    } else missing++;
    for (const match of text.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g))
      assert.ok(paths.has(match[1]), match[1]);
  }
  assert.equal(missing, 1);
  assert.ok(unicode);
});
test('metadata defaults and invalid values fail safely', () => {
  const base = { id: 'test', type: 'general' };
  assert.equal(frontmatterSchema.parse(base).visibility, 'private');
  for (const visibility of ['PUBLIC', '', null])
    assert.equal(frontmatterSchema.safeParse({ ...base, visibility }).success, false);
  assert.equal(frontmatterSchema.safeParse({ ...base, verified_at: '2026-02-30' }).success, false);
  assert.equal(frontmatterSchema.safeParse({ ...base, type: 'invented' }).success, false);
  assert.equal(frontmatterSchema.parse(base).verified_at, undefined);
});
