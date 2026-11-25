import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Audit, ToolRuntime, WindowLimit } from '../../packages/operations/runtime.ts';

test('rate budget is fixed-size, resets, and emits only one denial notice per window', () => {
  let time = 0;
  const limit = new WindowLimit(2, 1000, () => time);
  assert.equal(limit.take().allowed, true);
  assert.equal(limit.take().allowed, true);
  assert.deepEqual(limit.take(), { allowed: false, retryAfter: 1, notice: true });
  assert.equal(limit.take().notice, false);
  time = 1000;
  assert.equal(limit.take().allowed, true);
});

test('tool audit omits query/body/token/error sentinels and bounds concurrent execution', async () => {
  const lines = [];
  const audit = new Audit((event) => lines.push(JSON.stringify(event)));
  const runtime = new ToolRuntime('client', audit, { limit: 10, concurrency: 1 });
  let finish;
  const pending = runtime.run('read_note', () => new Promise((resolve) => (finish = resolve)));
  const blocked = await runtime.run('search_notes', () => assert.fail());
  assert.equal(blocked.limited, true);
  finish({
    content: 'PRIVATE_BODY',
    frontmatter: { secret: 'PRIVATE_TOKEN' },
    id: 'valid-note',
    revision: 'a'.repeat(64),
  });
  await pending;
  const error = await runtime.run('read_note', () => {
    throw new Error('PRIVATE_QUERY PRIVATE_TOKEN');
  });
  assert.ok(error.error);
  assert.ok(!lines.join('').includes('PRIVATE_'));
  assert.ok(lines.some((line) => line.includes('valid-note')));
});

test('audit failure blocks admission but completion failure preserves outcome and degrades readiness', async () => {
  let count = 0;
  const first = new ToolRuntime(
    'client',
    new Audit(() => {
      throw new Error('disk');
    }),
  );
  const rejected = await first.run('read_note', () => {
    count++;
  });
  assert.equal(count, 0);
  assert.equal(rejected.auditUnavailable, true);
  let records = 0;
  const runtime = new ToolRuntime(
    'client',
    new Audit(() => {
      if (++records === 2) throw new Error('disk');
    }),
  );
  const outcome = await runtime.run('propose_note_change', () => ({
    status: 'applied',
    revision: 'a'.repeat(64),
  }));
  assert.equal(outcome.value.status, 'applied');
  assert.equal(outcome.auditUnavailable, true);
  assert.equal(runtime.healthy, false);
  const later = await runtime.run('read_note', () => assert.fail());
  assert.ok(later.error);
});

test('audit records keep only allow-listed fields', () => {
  const lines = [];
  const audit = new Audit((event) => lines.push(JSON.stringify(event)));
  audit.record({
    kind: 'http',
    action: 'request',
    clientId: 'client',
    status: 'rejected',
    query: 'PRIVATE_QUERY',
    authorization: 'PRIVATE_TOKEN',
  });
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes('PRIVATE_'));
  assert.equal(
    audit.record({ kind: 'http', action: 'auth_rejected', reason: 'PRIVATE TOKEN' }),
    false,
  );
  assert.equal(audit.healthy, false);
});

test('falsy thrown values are audited as rejected actions', async () => {
  const logs = [];
  const runtime = new ToolRuntime('client', new Audit((event) => logs.push(event)));
  const result = await runtime.run('read_note', () => {
    throw undefined;
  });
  assert.equal(result.failed, true);
  assert.equal(logs.at(-1).status, 'rejected');
});
