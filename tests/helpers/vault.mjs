import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
export async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'knowledge-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    async put(path, body) {
      const file = join(root, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, body);
    },
  };
}
export function md(id, body, metadata = '') {
  return `---\nid: ${id}\ntype: general\n${metadata}---\n# ${id}\n${body}\n`;
}
