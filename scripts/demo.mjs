// A scripted MCP client: all displayed content comes from checked-in fictional notes.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../apps/mcp-server/src/main.ts', import.meta.url))],
  // The SDK inherits only its safe OS environment allowlist. Never spread process.env here.
  env: {
    VAULT_ROOT: fileURLToPath(new URL('../example-vault', import.meta.url)),
    MCP_TRANSPORT: 'stdio',
  },
  stderr: 'pipe',
});
transport.stderr.resume();
const client = new Client(
  { name: 'knowledge-demo', version: '1.0.0' },
  { versionNegotiation: { mode: 'auto' } },
);

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError);
  assert.equal(result.content[0]?.type, 'text');
  return JSON.parse(result.content[0].text);
}

try {
  console.log('personal-knowledge-mcp — demo with fictional notes');
  console.log('A scripted MCP client, with no AI model, credentials or network listener.\n');
  await client.connect(transport);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
    'get_profile_context',
    'get_related_notes',
    'read_note',
    'search_notes',
  ]);
  console.log('Connected to the real read-only MCP server: four tools.\n');

  const hits = await call('search_notes', { query: 'fictional', limit: 5 });
  assert.ok(hits.length > 0);
  console.log('1. Search for "fictional"');
  for (const note of hits) console.log(`   ${note.title} — ${note.path}`);

  const profile = await call('read_note', { id: 'synthetic-profile' });
  console.log('\n2. Read the fictional profile');
  console.log(profile.content.trim());
  console.log(`Source: ${profile.path} | revision: ${profile.revision}`);

  const related = await call('get_related_notes', { id: 'synthetic-profile', depth: 2 });
  assert.ok(related.notes.some((note) => note.id === 'synthetic-project'));
  console.log('\n3. Follow links and backlinks (up to two steps)');
  for (const note of related.notes) console.log(`   ${note.title} — ${note.path}`);

  const context = await call('get_profile_context', {});
  assert.ok(context.sources.some((note) => note.id === 'synthetic-project'));
  console.log('\n4. Retrieve attributed context for an AI client');
  for (const note of context.sources) {
    console.log(`   ${note.title} [${note.verification}]`);
    console.log(`   ${note.excerpt.replace(/\s+/g, ' ').trim().slice(0, 200)}`);
    console.log(`   Source: ${note.path} | revision: ${note.revision}`);
  }
  console.log('\nDemo complete. These are retrieved source excerpts, not an AI-generated answer.');
  console.log(
    'No notes were edited. See docs/setup.md and docs/clients.md to connect your own AI apps.',
  );
} catch {
  console.error('Demo could not complete. Run pnpm install --frozen-lockfile and pnpm check.');
  process.exitCode = 1;
} finally {
  await client.close();
}
