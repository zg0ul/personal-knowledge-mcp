import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const execFile = promisify(execFileCallback);
const demo = fileURLToPath(new URL('../../scripts/demo.mjs', import.meta.url));

test('demo retrieves real fictional sources without using ambient private configuration', async () => {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-demo-test-'));
  const canary = 'AMBIENT_PRIVATE_CANARY';
  writeFileSync(
    join(root, 'Private.md'),
    `---\nid: synthetic-profile\ntype: profile\n---\n# ${canary}\n`,
  );
  const before = readdirSync(root)
    .sort()
    .map((name) => [name, readFileSync(join(root, name), 'utf8')]);
  try {
    const run = await execFile(process.execPath, [demo], {
      cwd: root,
      timeout: 15000,
      env: {
        ...process.env,
        VAULT_ROOT: root,
        MCP_TRANSPORT: 'http',
        MCP_PORT: '0',
      },
    }).then(
      (result) => ({ ...result, code: 0 }),
      (error) => error,
    );
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /scripted MCP client/i);
    assert.match(run.stdout, /Sam Example/);
    assert.match(run.stdout, /Paper Kite/);
    assert.match(run.stdout, /Career\/Profile\.md/);
    assert.match(run.stdout, /Projects\/Paper Kite\.md/);
    assert.match(run.stdout, /unverified/);
    assert.match(run.stdout, /revision: [a-f0-9]{64}/);
    assert.ok(!run.stdout.includes(canary) && !run.stderr.includes(canary));
    assert.ok(!run.stderr.includes('Sam Example'));
    assert.deepEqual(
      readdirSync(root)
        .sort()
        .map((name) => [name, readFileSync(join(root, name), 'utf8')]),
      before,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
